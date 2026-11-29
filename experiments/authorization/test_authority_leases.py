"""Independent member lease and task grant expiry across restart.

Either deadline rejects a dispatch on its own: a live lease does not rescue an
expired grant and a live grant does not rescue an expired lease. Expiry is
recorded when a decision observes it so a backwards clock step cannot restore a
record the worker already refused. A durable clock floor covers the window a
decision never observed: heartbeats and decisions advance it, and a rollback
between decisions is clamped to it instead of outrunning an expiry.
"""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from authority_store import AuthorityStore, ONLINE


ADAPTER = Path(__file__).with_name("authority_store.py")
PEER = "paired-peer"
CAPABILITY = "project.test"


class IndependentExpiryTest(unittest.TestCase):
    def setUp(self):
        self.directories = []
        self.addCleanup(self._release)
        self.reset()

    def _release(self):
        for directory in self.directories:
            directory.cleanup()

    def reset(self, *, lease=(100, 200), mode=ONLINE, grants=None, member_revoked=False):
        """Build an unrelated workspace so a case starts from stored-only state."""
        directory = tempfile.TemporaryDirectory()
        self.directories.append(directory)
        self.workspace = Path(directory.name)
        self.store = AuthorityStore(self.workspace)
        if lease is not None:
            self.assertTrue(self.store.apply_member(
                PEER, revision=1, lease_issued=lease[0], lease_expires=lease[1], mode=mode,
                revoked=member_revoked))
        for grant_id, window in grants or [("one-task", (100, 150))]:
            self.assertTrue(self.store.apply_grant(
                PEER, grant_id, revision=1, capability=CAPABILITY, issued=window[0],
                expires=window[1]))
        return self.store

    def reopened(self):
        return AuthorityStore(self.workspace)

    def admit(self, now, grant_id="one-task", *, connected=True, store=None):
        return (store or self.store).admit(PEER, grant_id, CAPABILITY, now=now,
                                          connected=connected)

    def invoke(self, *arguments):
        """Start the authority in a new process so only durable state survives."""
        return subprocess.check_output(
            [sys.executable, "-B", str(ADAPTER), str(self.workspace), *arguments],
            text=True, timeout=30).strip()

    def ask(self, operation, payload):
        return json.loads(self.invoke(operation, json.dumps(payload)))

    def test_grant_expiry_rejects_while_member_lease_is_valid(self):
        self.reset(lease=(100, 200), grants=[("one-task", (100, 150))])
        self.assertTrue(self.admit(149).allowed)
        self.reset(lease=(100, 200), grants=[("one-task", (100, 150))])
        decision = self.admit(150)
        self.assertFalse(decision.allowed)
        self.assertEqual(decision.reason, "grant_expired")
        self.assertIsNone(decision.attempt)
        state = self.store.state(PEER, "one-task")
        self.assertEqual(state["admissions"], 0)
        self.assertEqual(state["grant"]["expired_observed"], 1)
        self.assertEqual(state["member"]["expired_observed"], 0)

    def test_member_lease_expiry_rejects_while_grant_is_valid(self):
        self.reset(lease=(100, 150), grants=[("one-task", (100, 200))])
        self.assertTrue(self.admit(149).allowed)
        self.reset(lease=(100, 150), grants=[("one-task", (100, 200))])
        decision = self.admit(150)
        self.assertFalse(decision.allowed)
        self.assertEqual(decision.reason, "lease_expired")
        state = self.store.state(PEER, "one-task")
        self.assertEqual(state["admissions"], 0)
        self.assertEqual(state["grant"]["consumed"], 0)
        self.assertEqual(state["grant"]["expired_observed"], 0)
        self.assertEqual(state["member"]["expired_observed"], 1)

    def test_coincident_expiry_reports_the_lease(self):
        # The documented precedence decides the reason when both deadlines pass.
        self.reset(lease=(100, 150), grants=[("one-task", (100, 150))])
        self.assertTrue(self.admit(149).allowed)
        self.reset(lease=(100, 150), grants=[("one-task", (100, 150))])
        self.assertEqual(self.admit(150).reason, "lease_expired")
        self.assertEqual(self.store.state(PEER)["admissions"], 0)

    def test_boundary_tick_precedes_each_expiry(self):
        cases = {
            "grant": {"lease": (100, 400), "grant": (100, 150)},
            "lease": {"lease": (100, 150), "grant": (100, 400)},
        }
        for name, case in cases.items():
            with self.subTest(deadline=name, at="one tick before"):
                self.reset(lease=case["lease"], grants=[("one-task", case["grant"])])
                self.assertTrue(self.admit(149).allowed)
            with self.subTest(deadline=name, at="exact expiry"):
                self.reset(lease=case["lease"], grants=[("one-task", case["grant"])])
                decision = self.admit(150)
                self.assertFalse(decision.allowed)
                self.assertEqual(decision.reason, f"{name}_expired")
                self.assertEqual(self.store.state(PEER)["admissions"], 0)

    def test_observed_expiry_survives_clock_rollback(self):
        for name, lease, grant in (("grant", (100, 400), (100, 150)),
                                   ("lease", (100, 150), (100, 400))):
            with self.subTest(deadline=name):
                self.reset(lease=lease, grants=[("one-task", grant)])
                self.assertFalse(self.admit(150).allowed)
                self.assertEqual(self.admit(140).reason, f"{name}_expired")
                self.assertEqual(self.store.state(PEER)["admissions"], 0)

    def test_expired_grant_does_not_disturb_the_lease_or_other_grants(self):
        self.reset(lease=(100, 300), grants=[("expired-task", (100, 150)),
                                             ("later-task", (100, 400))])
        self.assertEqual(self.admit(150, "expired-task").reason, "grant_expired")
        state = self.store.state(PEER, "expired-task")
        self.assertEqual(state["member"]["expired_observed"], 0)
        self.assertTrue(self.admit(150, "later-task").allowed)
        self.assertEqual(self.store.state(PEER)["admissions"], 1)

    def test_rollback_between_decisions_cannot_resurrect_an_unobserved_grant(self):
        # Expiry is only recorded when a decision observes it, but the clock floor
        # advances on every heartbeat and decision. A grant that lapsed while no
        # admission ran is therefore clamped to the floor, not re-admitted.
        self.reset(lease=(100, 400), grants=[("first-task", (100, 400)),
                                            ("second-task", (100, 300))])
        self.assertTrue(self.admit(150, "first-task").allowed)
        worker_restarted = self.reopened()
        self.assertEqual(worker_restarted.heartbeat(now=350), 350)
        decision = self.admit(120, "second-task", store=worker_restarted)
        self.assertEqual((decision.allowed, decision.reason), (False, "grant_expired"))
        self.assertIsNone(decision.attempt)
        state = worker_restarted.state(PEER, "second-task")
        self.assertEqual(state["admissions"], 1)
        self.assertEqual(state["grant"]["consumed"], 0)
        self.assertEqual(state["clock"], {"observed": 350, "rollbacks": 1})
        self.assertFalse((self.workspace / "starts").exists())

    def test_rollback_between_decisions_cannot_resurrect_an_unobserved_lease(self):
        # The floor is durable, so a restart cannot lose the rollback bound.
        self.reset(lease=(100, 300), grants=[("one-task", (100, 400))])
        self.assertEqual(self.ask("heartbeat", {"now": 350})["observed"], 350)
        decision = self.ask("admit", {"peer": PEER, "grant_id": "one-task",
                                      "capability": CAPABILITY, "now": 120})
        self.assertEqual((decision["allowed"], decision["reason"]), (False, "lease_expired"))
        persisted = self.ask("state", {"peer": PEER, "grant_id": "one-task"})
        self.assertEqual(persisted["admissions"], 0)
        self.assertEqual(persisted["member"]["expired_observed"], 1)
        self.assertEqual(persisted["grant"]["consumed"], 0)
        self.assertEqual(persisted["clock"], {"observed": 350, "rollbacks": 1})

    def test_observed_grant_expiry_survives_worker_restart(self):
        self.reset(lease=(100, 400), grants=[("one-task", (100, 150))])
        refused = self.ask("admit", {"peer": PEER, "grant_id": "one-task",
                                     "capability": CAPABILITY, "now": 150})
        self.assertEqual(refused["reason"], "grant_expired")
        persisted = self.ask("state", {"peer": PEER, "grant_id": "one-task"})
        self.assertEqual(persisted["grant"]["expired_observed"], 1)
        self.assertEqual(persisted["admissions"], 0)
        replayed = self.ask("admit", {"peer": PEER, "grant_id": "one-task",
                                      "capability": CAPABILITY, "now": 120})
        self.assertEqual(replayed["reason"], "grant_expired")
        self.assertEqual(self.ask("state", {"peer": PEER, "grant_id": "one-task"})["admissions"], 0)

    def test_observed_lease_expiry_survives_worker_restart(self):
        self.reset(lease=(100, 150), grants=[("one-task", (100, 400))])
        refused = self.ask("admit", {"peer": PEER, "grant_id": "one-task",
                                     "capability": CAPABILITY, "now": 150})
        self.assertEqual(refused["reason"], "lease_expired")
        replayed = self.ask("admit", {"peer": PEER, "grant_id": "one-task",
                                      "capability": CAPABILITY, "now": 120})
        self.assertEqual(replayed["reason"], "lease_expired")
        persisted = self.ask("state", {"peer": PEER, "grant_id": "one-task"})
        self.assertEqual(persisted["member"]["expired_observed"], 1)
        self.assertEqual(persisted["grant"]["consumed"], 0)


if __name__ == "__main__":
    unittest.main()
