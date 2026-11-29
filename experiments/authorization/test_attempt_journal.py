"""Durable recovery: a live attempt never looks like an orphaned one.

A restart must separate an attempt that a current worker still owns from one
whose owner is gone. The orphaned attempt becomes outcome_unknown exactly once
and stays there, while the live attempt keeps its running state. The same
receipt grammar as lookup-receipts-v1.json carries both outcomes.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from uuid import UUID

from attempt_journal import INT32_MAX, INT32_MIN, AttemptJournal, InvalidTransition


ADAPTER = Path(__file__).with_name("attempt_journal.py")
RELAY = Path(__file__).with_name("relay_worker.py")
PEER = "paired-peer"


class AttemptRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.workspace = Path(self.directory.name)
        self.journal = AttemptJournal(self.workspace)
        self.journal.recover("epoch-1", now=100)

    def invoke(self, operation, payload):
        """Restart the journal in a new process so only durable state survives."""
        return json.loads(subprocess.check_output(
            [sys.executable, "-B", str(ADAPTER), str(self.workspace), operation,
             json.dumps(payload)], text=True, timeout=10).strip())

    def receipt(self, task):
        return subprocess.check_output(
            [sys.executable, "-B", str(ADAPTER), str(self.workspace), "receipt",
             json.dumps({"task": task})], text=True, timeout=10).strip()

    def orphan(self, request="first", *, deadline=400):
        """Accept and start one attempt, then let a new epoch take ownership."""
        task, attempt = self.journal.accept(PEER, request, epoch="epoch-1", now=100,
                                           deadline=deadline)
        self.journal.start(attempt, epoch="epoch-1", now=101)
        recovered = self.invoke("recover", {"epoch": "epoch-2", "now": 200})
        self.assertIn(attempt, recovered["orphaned"])
        return task, attempt

    def test_live_and_orphaned_attempts_are_distinguished_after_restart(self):
        task_orphan, attempt_orphan = self.orphan()
        task_live, attempt_live = self.journal.accept(PEER, "second", epoch="epoch-2",
                                                     now=201, deadline=500)
        self.journal.start(attempt_live, epoch="epoch-2", now=202)
        recovered = self.journal.recover("epoch-2", now=205)
        self.assertEqual(recovered["states"][attempt_orphan], "outcome_unknown")
        self.assertEqual(recovered["states"][attempt_live], "running")
        self.assertIn(attempt_live, recovered["live"])
        self.assertNotIn(attempt_orphan, recovered["live"])
        self.assertEqual(self.receipt(task_orphan), f"{task_orphan} outcome_unknown")
        self.assertEqual(self.receipt(task_live), f"{task_live} running")
        self.assertEqual([event["kind"] for event in self.journal.events(attempt_orphan)],
                         ["accepted", "started"])
        self.assertEqual([event["kind"] for event in self.journal.events(attempt_live)],
                         ["accepted", "started"])
        self.assertNotEqual(task_orphan, attempt_orphan)
        self.assertEqual(str(UUID(attempt_orphan)), attempt_orphan)

    def test_orphaned_attempt_stays_indeterminate_across_two_restarts(self):
        task, attempt = self.orphan()
        for restart, epoch in enumerate(("epoch-3", "epoch-4"), 1):
            with self.subTest(restart=restart):
                recovered = self.invoke("recover", {"epoch": epoch, "now": 300 + restart})
                self.assertEqual(recovered["states"][attempt], "outcome_unknown")
                self.assertEqual(self.receipt(task), f"{task} outcome_unknown")
                persisted = self.invoke("state", {"attempt": attempt})
                self.assertEqual(persisted["attempts"][0]["state"], "outcome_unknown")
                self.assertIsNone(persisted["attempts"][0]["exit_code"])
                self.assertEqual(len(self.journal.events(attempt)), 2)

    def test_late_start_cannot_revive_an_orphaned_attempt(self):
        task, attempt = self.orphan()
        for epoch in ("epoch-2", "epoch-3"):
            with self.subTest(epoch=epoch):
                with self.assertRaises(InvalidTransition):
                    self.journal.start(attempt, epoch=epoch, now=400)
                self.assertEqual(self.journal.state(attempt=attempt)["attempts"][0]["state"],
                                 "outcome_unknown")
        self.assertEqual([event["kind"] for event in self.journal.events(attempt)],
                         ["accepted", "started"])
        self.assertEqual(self.receipt(task), f"{task} outcome_unknown")

    def test_exited_attempt_stays_terminal_across_restart(self):
        task, attempt = self.journal.accept(PEER, "done", epoch="epoch-1", now=100)
        self.journal.start(attempt, epoch="epoch-1", now=101)
        self.journal.exit(attempt, 0, now=110)
        recovered = self.invoke("recover", {"epoch": "epoch-2", "now": 200})
        self.assertNotIn(attempt, recovered["orphaned"])
        self.assertEqual(recovered["states"][attempt], "exited")
        self.assertEqual(self.receipt(task), f"{task} 0")
        self.assertEqual([event["kind"] for event in self.journal.events(attempt)],
                         ["accepted", "started", "exited"])
        with self.assertRaises(InvalidTransition):
            self.journal.start(attempt, epoch="epoch-2", now=300)

    def test_dispatch_denied_attempt_stays_terminal_across_restart(self):
        task, attempt = self.journal.accept(PEER, "denied", epoch="epoch-1", now=100)
        self.journal.deny(attempt, now=101)
        recovered = self.invoke("recover", {"epoch": "epoch-2", "now": 200})
        self.assertNotIn(attempt, recovered["orphaned"])
        self.assertEqual(self.receipt(task), f"{task} dispatch_denied")
        self.assertEqual([event["kind"] for event in self.journal.events(attempt)],
                         ["accepted", "dispatch_denied"])

    def test_accepted_attempt_reads_running_until_its_owner_is_lost(self):
        # The wire vocabulary has no queued token, so an accepted attempt that
        # has not started yet borrows running. Losing its owner makes the
        # uncertainty explicit instead of claiming it never had an effect.
        task, attempt = self.journal.accept(PEER, "queued", epoch="epoch-1", now=100)
        self.assertEqual(self.receipt(task), f"{task} running")
        recovered = self.invoke("recover", {"epoch": "epoch-2", "now": 200})
        self.assertIn(attempt, recovered["orphaned"])
        self.assertEqual(self.receipt(task), f"{task} outcome_unknown")
        self.assertIsNone(self.invoke("state", {"attempt": attempt})["attempts"][0]["exit_code"])
        self.assertFalse((self.workspace / "starts").exists())

    def test_recovery_keeps_a_fresh_heartbeat_and_orphans_a_stale_one(self):
        task, attempt = self.journal.accept(PEER, "heartbeat", epoch="epoch-1", now=100)
        self.journal.start(attempt, epoch="epoch-1", now=100)
        fresh = self.journal.recover("epoch-1", now=120, heartbeat_ttl=30)
        self.assertIn(attempt, fresh["live"])
        self.assertEqual(fresh["states"][attempt], "running")
        stale = self.journal.recover("epoch-1", now=140, heartbeat_ttl=30)
        self.assertIn(attempt, stale["orphaned"])
        self.assertEqual(stale["states"][attempt], "outcome_unknown")
        self.assertEqual(self.receipt(task), f"{task} outcome_unknown")

    def test_exit_code_bounds_and_receipt_grammar(self):
        for code in (INT32_MIN, INT32_MAX):
            with self.subTest(code=code):
                task, attempt = self.journal.accept(
                    PEER, f"request-{code}", epoch="epoch-1", now=100)
                self.journal.start(attempt, epoch="epoch-1", now=101)
                self.journal.exit(attempt, code, now=102)
                self.assertEqual(self.receipt(task), f"{task} {code}")
        task, attempt = self.journal.accept(PEER, "overflow", epoch="epoch-1", now=100)
        self.journal.start(attempt, epoch="epoch-1", now=101)
        for invalid in (INT32_MAX + 1, INT32_MIN - 1, True, None):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.journal.exit(attempt, invalid, now=102)
        self.assertEqual(self.journal.state(attempt=attempt)["attempts"][0]["state"], "running")
        self.assertEqual(self.receipt(task), f"{task} running")

    def test_live_worker_reports_unknown_while_the_attempt_runs(self):
        # Gap in the existing fixture: lookup-receipts-v1.json defines running,
        # but relay_worker.lookup collapses every attempt without an exit code
        # into outcome_unknown, including one that is demonstrably still running.
        command = [sys.executable, "-B", str(RELAY), str(self.workspace)]

        def invoke(operation, *arguments):
            return subprocess.check_output(command + [operation, "owner", *arguments],
                                           text=True, timeout=5).strip()

        invoke("init")
        invoke("grant")
        with subprocess.Popen(command + ["submit", "owner", "request"], stdout=subprocess.PIPE,
                             text=True, env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"}) as worker:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                events = json.loads(invoke("events", "request", "0"))
                if len(events) >= 2:
                    break
                time.sleep(0.02)
            self.assertEqual([event["kind"] for event in events], ["accepted", "started"])
            attempt = events[1]["attempt"]
            self.assertIsNone(worker.poll())
            receipt = invoke("lookup", "request")
            task, state = receipt.split()
            # A started event exists and the child process is alive, yet the
            # canonical running token is unreachable in this fixture.
            self.assertEqual(state, "outcome_unknown")
            Path(self.workspace, f"{attempt}.release").touch()
            completed, _ = worker.communicate(timeout=10)
            self.assertEqual(worker.returncode, 0)
        self.assertEqual(invoke("lookup", "request"), completed.strip())
        self.assertEqual(completed.strip(), f"{task} 0")


if __name__ == "__main__":
    unittest.main()
