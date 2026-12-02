"""Authority freshness, offline leases and revision ordering across restart.

An unreachable authority blocks online-only admission without spending the
grant, an offline lease holds until its own expiry, and revision order rather
than arrival order decides what a restart treats as current (ADR 003).
"""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from authority_store import AuthorityStore, OFFLINE, ONLINE


ADAPTER = Path(__file__).with_name("authority_store.py")
PEER = "paired-peer"
CAPABILITY = "project.test"


class AuthorityChannelTest(unittest.TestCase):
    def setUp(self):
        self.directories = []
        self.addCleanup(self._release)
        self.reset()

    def _release(self):
        for directory in self.directories:
            directory.cleanup()

    def reset(self, *, mode=ONLINE, lease=(100, 400), grants=None, member_revision=1,
              member_revoked=False):
        directory = tempfile.TemporaryDirectory()
        self.directories.append(directory)
        self.workspace = Path(directory.name)
        self.store = AuthorityStore(self.workspace)
        self.assertTrue(self.store.apply_member(
            PEER, revision=member_revision, lease_issued=lease[0], lease_expires=lease[1],
            mode=mode, revoked=member_revoked))
        for grant_id, window in grants or [("one-task", (100, 400))]:
            self.assertTrue(self.store.apply_grant(
                PEER, grant_id, revision=1, capability=CAPABILITY, issued=window[0],
                expires=window[1]))
        return self.store

    def admit(self, now, grant_id="one-task", *, connected=True):
        return self.store.admit(PEER, grant_id, CAPABILITY, now=now, connected=connected)

    def invoke(self, operation, payload):
        """Restart the authority in a new process so only durable state survives."""
        return json.loads(subprocess.check_output(
            [sys.executable, "-B", str(ADAPTER), str(self.workspace), operation,
             json.dumps(payload)], text=True, timeout=30).strip())

    def member_snapshot(self, **overrides):
        snapshot = {"peer": PEER, "revision": 2, "lease_issued": 100, "lease_expires": 400,
                    "mode": OFFLINE, "revoked": False}
        snapshot.update(overrides)
        return snapshot

    def test_replacement_identity_needs_fresh_grants_for_each_capability(self):
        replacement = "newly-paired-peer"
        inspect = "project.inspect"
        self.assertTrue(self.store.apply_grant(
            PEER, "inspect", revision=1, capability=inspect, issued=100, expires=400))
        self.assertTrue(self.store.apply_member(
            PEER, revision=2, lease_issued=100, lease_expires=400, revoked=True))
        self.assertTrue(self.store.apply_member(
            replacement, revision=1, lease_issued=100, lease_expires=400))

        def admitted(peer, grant_id, capability):
            decision = self.invoke("admit", {"peer": peer, "grant_id": grant_id,
                                             "capability": capability, "now": 150,
                                             "connected": True})
            return decision["allowed"]

        for peer in (PEER, replacement):
            self.assertFalse(admitted(peer, "one-task", CAPABILITY))
            self.assertFalse(admitted(peer, "inspect", inspect))
        self.assertTrue(self.store.apply_grant(
            replacement, "one-task", revision=1, capability=CAPABILITY, issued=100, expires=400))
        self.assertFalse(admitted(replacement, "one-task", inspect))
        self.assertTrue(admitted(replacement, "one-task", CAPABILITY))
        self.assertFalse(admitted(replacement, "inspect", inspect))
        self.assertFalse(admitted(PEER, "one-task", CAPABILITY))
        self.assertEqual(self.store.state(replacement)["admissions"], 1)

    def test_online_admission_requires_explicit_connectivity(self):
        request = {"peer": PEER, "grant_id": "one-task", "capability": CAPABILITY, "now": 150}
        for field in ({}, {"connected": None}, {"connected": "false"}, {"connected": 1}):
            with self.subTest(field=field):
                decision = self.invoke("admit", {**request, **field})
                self.assertEqual(decision, {"allowed": False, "reason": "authority_disconnected",
                                            "attempt": None})
        self.assertEqual(self.store.state(PEER, "one-task")["grant"]["consumed"], 0)
        self.assertTrue(self.invoke("admit", {**request, "connected": True})["allowed"])

    def test_online_grant_denies_while_the_authority_is_disconnected(self):
        self.reset(mode=ONLINE)
        for attempt in range(3):
            with self.subTest(attempt=attempt):
                decision = self.admit(150, connected=False)
                self.assertFalse(decision.allowed)
                self.assertEqual(decision.reason, "authority_disconnected")
                self.assertIsNone(decision.attempt)
        state = self.store.state(PEER, "one-task")
        self.assertEqual(state["admissions"], 0)
        self.assertEqual(state["grant"]["consumed"], 0)
        # The same request still starts once fresh confirmation is available.
        self.assertTrue(self.admit(150, connected=True).allowed)
        self.assertEqual(self.store.state(PEER)["admissions"], 1)

    def test_offline_lease_admits_until_its_own_expiry(self):
        self.reset(mode=OFFLINE, lease=(100, 150))
        self.assertTrue(self.admit(149, connected=False).allowed)
        self.reset(mode=OFFLINE, lease=(100, 150))
        decision = self.admit(150, connected=False)
        self.assertFalse(decision.allowed)
        self.assertEqual(decision.reason, "lease_expired")
        self.assertEqual(self.store.state(PEER)["admissions"], 0)

    def test_offline_lease_expiring_during_disconnect_reconciles_revoked(self):
        self.reset(mode=OFFLINE, lease=(100, 150))
        self.assertEqual(self.admit(200, connected=False).reason, "lease_expired")
        applied = self.invoke("reconcile", {"peer": PEER, "grants": [],
                                           **self.member_snapshot(revision=2, revoked=True)})
        self.assertTrue(applied["member"])
        # The authoritative revocation outranks the locally expired lease.
        decision = self.invoke("admit", {"peer": PEER, "grant_id": "one-task",
                                         "capability": CAPABILITY, "now": 120})
        self.assertFalse(decision["allowed"])
        self.assertEqual(decision["reason"], "member_revoked")
        self.assertEqual(self.invoke("state", {"peer": PEER})["admissions"], 0)

    def test_invalid_grant_rolls_back_the_entire_reconnect_snapshot(self):
        before = self.store.state(PEER)
        member = self.member_snapshot()
        grants = [{"grant_id": grant_id, "revision": 2, "capability": CAPABILITY,
                   "issued": 100, "expires": expiry}
                  for grant_id, expiry in [("one-task", 500), ("invalid", 100)]]
        with self.assertRaises(ValueError):
            self.store.reconcile(grants=grants, **member)
        self.assertEqual(self.invoke("state", {"peer": PEER}), before)

    def test_stale_reconcile_cannot_resurrect_an_expired_lease(self):
        self.reset(mode=OFFLINE, lease=(100, 150))
        self.assertEqual(self.admit(200, connected=False).reason, "lease_expired")
        resurrect = self.member_snapshot(revision=1, lease_expires=400, revoked=False)
        applied = self.invoke("reconcile", {"peer": PEER, "grants": [], **resurrect})
        self.assertFalse(applied["member"])
        for restart in range(2):
            with self.subTest(restart=restart):
                decision = self.invoke("admit", {"peer": PEER, "grant_id": "one-task",
                                                 "capability": CAPABILITY, "now": 120})
                self.assertEqual(decision["reason"], "lease_expired")
        self.assertEqual(self.invoke("state", {"peer": PEER})["admissions"], 0)

    def test_newer_reconcile_renews_an_expired_offline_lease(self):
        self.reset(mode=OFFLINE, lease=(100, 150))
        self.assertEqual(self.admit(200, connected=False).reason, "lease_expired")
        renewed = self.member_snapshot(revision=2, lease_issued=200, lease_expires=300)
        self.assertTrue(self.invoke("reconcile", {"peer": PEER, "grants": [], **renewed})["member"])
        decision = self.invoke("admit", {"peer": PEER, "grant_id": "one-task",
                                         "capability": CAPABILITY, "now": 210})
        self.assertTrue(decision["allowed"])

    def test_revocation_then_stale_grant_update_survives_restart(self):
        self.reset(grants=[("one-task", (100, 400))])
        self.store.revoke_grant(PEER, "one-task", revision=3)
        self.assertEqual(self.admit(150).reason, "grant_revoked")
        stale = {"kind": "grant", "peer": PEER, "grant_id": "one-task", "revision": 2,
                 "capability": CAPABILITY, "issued": 100, "expires": 400, "revoked": False}
        self.assertEqual(self.invoke("apply", [stale]), [False])
        for restart in range(2):
            with self.subTest(restart=restart):
                decision = self.invoke("admit", {"peer": PEER, "grant_id": "one-task",
                                                 "capability": CAPABILITY, "now": 150, "connected": True})
                self.assertEqual(decision["reason"], "grant_revoked")
        state = self.invoke("state", {"peer": PEER, "grant_id": "one-task"})
        self.assertEqual(state["grant"]["revision"], 3)
        self.assertEqual(state["admissions"], 0)

    def test_grant_update_then_stale_revocation_is_ignored(self):
        self.reset(grants=[("one-task", (100, 400))])
        self.assertTrue(self.store.apply_grant(PEER, "one-task", revision=3, capability=CAPABILITY,
                                              issued=100, expires=400))
        stale = {"kind": "revoke", "peer": PEER, "grant_id": "one-task", "revision": 2}
        self.assertEqual(self.invoke("apply", [stale]), [False])
        decision = self.invoke("admit", {"peer": PEER, "grant_id": "one-task",
                                         "capability": CAPABILITY, "now": 150, "connected": True})
        self.assertTrue(decision["allowed"])
        self.assertEqual(self.invoke("state", {"peer": PEER, "grant_id": "one-task"})
                         ["grant"]["revision"], 3)

    def test_membership_revocation_survives_stale_reorder_and_restart(self):
        self.reset(member_revision=3, member_revoked=True)
        self.assertEqual(self.admit(150).reason, "member_revoked")
        stale = self.member_snapshot(revision=2, lease_expires=400, revoked=False)
        self.assertFalse(self.invoke("reconcile", {"peer": PEER, "grants": [], **stale})["member"])
        for restart in range(2):
            with self.subTest(restart=restart):
                decision = self.invoke("admit", {"peer": PEER, "grant_id": "one-task",
                                                 "capability": CAPABILITY, "now": 150, "connected": True})
                self.assertEqual(decision["reason"], "member_revoked")
        self.assertEqual(self.invoke("state", {"peer": PEER})["member"]["revision"], 3)


if __name__ == "__main__":
    unittest.main()
