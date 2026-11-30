"""Cross-check the peer-scoped task record against the receipt it describes.

Both surfaces report one attempt: running while its worker owns it,
outcome_unknown once that owner is gone, and the code when the child finished.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


ADAPTER = Path(__file__).with_name("relay_worker.py")


class TaskRecordRecoveryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.workspace = Path(directory.name)
        self.command = [sys.executable, "-B", str(ADAPTER), str(self.workspace)]

    def invoke(self, operation, *arguments, peer="owner"):
        # The whole suite spawns many interpreters on one workspace, so a cold
        # start can exceed a few seconds without being a hang.
        return subprocess.check_output(self.command + [operation, peer, *arguments],
                                       text=True, timeout=20).strip()

    def record(self, request_id, peer="owner"):
        return json.loads(self.invoke("task-record", request_id, peer=peer))

    def recover(self):
        return json.loads(self.invoke("recover"))

    def test_exited_record_keeps_the_state_and_code_the_receipt_shows(self):
        self.invoke("init")
        self.invoke("grant")
        task, code = self.invoke("submit", "request").split()
        self.assertEqual(code, "0")
        record = self.record("request")
        self.assertEqual((record["task"], record["state"], record["exit_code"]),
                         (task, "exited", int(code)))
        attempt = json.loads(self.invoke("events", "request", "0"))[0]["attempt"]
        self.assertEqual(record["attempt"], attempt)
        self.assertEqual(self.invoke("lookup", "request"), f"{task} {code}")

    def test_live_record_reports_running_until_its_owner_is_lost(self):
        self.invoke("init")
        self.invoke("grant")
        with subprocess.Popen(self.command + ["submit", "owner", "request"],
                              stdout=subprocess.PIPE, text=True,
                              env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"}) as worker:
            deadline = time.monotonic() + 30
            events = []
            while time.monotonic() < deadline:
                events = json.loads(self.invoke("events", "request", "0"))
                if len(events) >= 2:
                    break
                time.sleep(0.02)
            self.assertEqual([event["kind"] for event in events], ["accepted", "started"])
            attempt = events[1]["attempt"]
            self.assertIsNone(worker.poll())
            task, state = self.invoke("lookup", "request").split()
            self.assertEqual(state, "running")
            live = self.record("request")
            self.assertEqual((live["task"], live["attempt"], live["state"]),
                             (task, attempt, "running"))
            self.assertNotIn("exit_code", live)
            # Recovery must not adopt an attempt its live worker still owns.
            self.assertEqual(self.recover()["live"], [attempt])
            self.assertEqual(self.record("request")["state"], "running")
            worker.kill()
            worker.wait(timeout=30)
            try:
                self.assertEqual(self.invoke("submit", "request"), f"{task} outcome_unknown")
                self.assertEqual(self.record("request")["attempt"], attempt)
                self.assertEqual((self.workspace / "starts").read_text().splitlines(), [task])
            finally:
                # Let the original child exit after the retry has been checked.
                Path(self.workspace, f"{attempt}.release").touch()

        # The worker is gone, so the record and the receipt agree on the
        # indeterminate state that recovery then journals once.
        self.assertEqual(self.invoke("lookup", "request"), f"{task} outcome_unknown")
        gone = self.record("request")
        self.assertEqual((gone["task"], gone["state"], "exit_code" in gone),
                         (task, "outcome_unknown", False))
        self.assertEqual(self.recover()["orphaned"], [attempt])
        self.assertEqual(self.record("request")["state"], "outcome_unknown")
        self.assertEqual([event["kind"] for event in json.loads(self.invoke("events", "request", "0"))],
                         ["accepted", "started", "outcome_unknown"])
        # The record is peer-scoped, and a second boot cannot move a settled attempt.
        self.assertEqual(self.invoke("task-record", "request", peer="other"), "not_found")
        self.assertEqual(self.recover()["orphaned"], [])
        self.assertEqual(self.record("request")["state"], "outcome_unknown")


if __name__ == "__main__":
    unittest.main()
