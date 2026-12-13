"""Exercise the online deadline on both sides of durable acceptance."""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from test_single_use import initialize, submit


class DispatchWindowTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.workspace = Path(directory.name)
        initialize(self.workspace)
        self.peer = "paired-peer"
        self.request = "dispatch-window"
        self.payload = {"grant": "one-test", "capability": "project.test"}

    def worker(self, action, *arguments):
        adapter = Path(__file__).with_name("relay_worker.py")
        return subprocess.check_output(
            [sys.executable, "-B", str(adapter), str(self.workspace), action, self.peer, *arguments],
            text=True, timeout=30,
        ).strip()

    def assert_denial_survives_replay(self, task):
        for operation in ("lookup", "submit"):
            self.assertEqual(self.worker(operation, self.request), f"{task} dispatch_denied")
        with closing(sqlite3.connect(self.workspace / "worker.sqlite")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM attempts").fetchone(), (1,))
            self.assertEqual(db.execute("SELECT kind FROM events ORDER BY cursor").fetchall(),
                             [("accepted",), ("dispatch_denied",)])
        starts = self.workspace / "starts"
        self.assertFalse(starts.exists() and starts.stat().st_size)
        self.assertFalse((self.workspace / f"{task}.json").exists())

    def test_expiry_during_start_log_open_prevents_the_first_write(self):
        # Move just the child's clock to the exact deadline inside the real open.
        # Process startup speed and host contention do not affect the boundary.
        intercept = """
import runpy, sys, time
sys.argv = sys.argv[1:]
deadline_ns = int(sys.argv[3])
def expire_on_open(event, args):
    if event == "open" and args[0] == "starts":
        time.monotonic_ns = lambda: deadline_ns
sys.addaudithook(expire_on_open)
runpy.run_path(sys.argv[0], run_name="__main__")
"""
        spawn = subprocess.Popen

        def intercept_child(command, **kwargs):
            return spawn([command[0], "-B", "-c", intercept, *command[1:]], **kwargs)

        with patch.dict(os.environ, {"ROVEWIRE_PID_NAMESPACE": "0"}), \
                patch.object(subprocess, "Popen", side_effect=intercept_child):
            task, outcome = submit(self.workspace, self.peer, self.request, self.payload)
        self.assertEqual(outcome, "dispatch_denied")
        self.assert_denial_survives_replay(task)

    def test_stale_confirmation_does_not_spend_the_grant(self):
        lease = str(int(time.time()) + 60)
        probe = json.loads(self.worker("lookup-for-confirmation", self.request))
        self.assertIsNone(probe["receipt"])
        self.assertEqual(self.worker("submit-confirmed", lease, probe["sampledNs"], self.request),
                         "awaiting_authority")
        self.assertEqual(self.worker("lookup", self.request), "not_found")
        self.assertFalse((self.workspace / "starts").exists())
        task, outcome = submit(self.workspace, self.peer, self.request, self.payload,
                               confirmation_deadline_ns=time.monotonic_ns() + 5_000_000_000)
        self.assertEqual(outcome, 0)
        self.assertEqual((self.workspace / "starts").read_text().splitlines(), [task])

    def test_child_inherits_the_remaining_confirmation_window(self):
        deadline = time.monotonic_ns() + 5_000_000_000
        spawn = subprocess.Popen

        def check_command(command, **kwargs):
            self.assertEqual(int(command[-1]), deadline)
            return spawn(command, **kwargs)

        with patch.object(subprocess, "Popen", side_effect=check_command) as create:
            _, outcome = submit(self.workspace, self.peer, self.request, self.payload,
                                confirmation_deadline_ns=deadline)
        create.assert_called_once()
        self.assertEqual(outcome, 0)

    def test_confirmation_expiring_after_acceptance_prevents_spawn(self):
        with patch.object(time, "monotonic_ns", side_effect=[99, 100]), \
                patch.object(subprocess, "Popen") as spawn:
            task, outcome = submit(self.workspace, self.peer, self.request, self.payload,
                                   confirmation_deadline_ns=100)
        spawn.assert_not_called()
        self.assertEqual(outcome, "dispatch_denied")
        self.assert_denial_survives_replay(task)
