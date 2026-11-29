"""Read events from a live worker and resume the cursor after completion."""

from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from uuid import UUID


class LiveEventTest(unittest.TestCase):
    def test_running_attempt_replays_only_exit_after_release(self):
        adapter = Path(__file__).with_name("relay_worker.py")
        with tempfile.TemporaryDirectory() as directory:
            command = [sys.executable, "-B", adapter, directory]

            def invoke(operation, *arguments):
                # The whole suite spawns many interpreters on one workspace, so a
                # cold start can exceed a few seconds without being a hang.
                return subprocess.check_output(command + [operation, "owner", *arguments],
                                               text=True, timeout=20).strip()

            invoke("init")
            invoke("grant")
            with subprocess.Popen(command + ["submit", "owner", "request"], stdout=subprocess.PIPE,
                                  text=True, env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"}) as worker:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    events = json.loads(invoke("events", "request", "0"))
                    if len(events) >= 2:
                        break
                    time.sleep(0.02)
                self.assertEqual([e["kind"] for e in events], ["accepted", "started"])
                attempt = str(UUID(events[1]["attempt"]))
                cursor = str(events[1]["cursor"])
                self.assertIsNone(worker.poll())
                self.assertEqual(invoke("manifest", "request"), "not_found")
                self.assertEqual(json.loads(invoke("events", "request", cursor)), [])
                cancel_deadline = str(int(time.time()) + 60)
                try:
                    self.assertEqual(invoke("cancel", "request", cancel_deadline), "conflict")
                    self.assertIsNone(worker.poll())
                    invoke("revoke")
                    self.assertIsNone(worker.poll())
                    self.assertEqual(invoke("submit", "another-request"), "denied")
                    self.assertEqual(invoke("lookup", "another-request"), "not_found")
                finally:
                    Path(directory, f"{attempt}.release").touch()
                receipt, _ = worker.communicate(timeout=20)
                self.assertEqual(worker.returncode, 0)

            self.assertEqual(json.loads(invoke("events", "request", cursor)),
                             [{"attempt": attempt, "cursor": 3, "kind": "exited"}])
            self.assertEqual(invoke("lookup", "request"), receipt.strip())
            self.assertEqual(invoke("submit", "request"), receipt.strip())
            task, code = receipt.split()
            self.assertEqual(code, "0")
            self.assertEqual(Path(directory, "starts").read_text().splitlines(), [task])
            manifest = json.loads(invoke("manifest", "request"))
            self.assertEqual(manifest["attempt"], attempt)
            report = Path(directory, f"{task}.json")
            digest = manifest["artifact"]["sha256"]
            self.assertEqual(sha256(report.read_bytes()).hexdigest(), digest)
            self.assertEqual(invoke("cancel", "request", cancel_deadline), receipt.strip())
            self.assertEqual(json.loads(invoke("manifest", "request")), manifest)
            self.assertEqual(sha256(report.read_bytes()).hexdigest(), digest)
            self.assertEqual(Path(directory, "starts").read_text().splitlines(), [task])

    def test_only_request_owner_can_stop_the_matching_attempt(self):
        adapter = Path(__file__).with_name("relay_worker.py")
        with tempfile.TemporaryDirectory() as directory:
            command = [sys.executable, "-B", adapter, directory]

            def invoke(operation, peer, *arguments):
                return subprocess.check_output(command + [operation, peer, *arguments],
                                               text=True, timeout=5).strip()

            invoke("init", "owner")
            invoke("grant", "owner")
            with subprocess.Popen(command + ["submit", "owner", "job"], stdout=subprocess.PIPE,
                                  text=True, env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"}) as worker:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    events = json.loads(invoke("events", "owner", "job", "0"))
                    if len(events) == 2:
                        break
                    time.sleep(0.02)
                self.assertEqual([event["kind"] for event in events], ["accepted", "started"])
                attempt = events[1]["attempt"]
                self.assertEqual(invoke("cancel-attempt-leased", "owner", "1", "job", attempt), "denied")
                self.assertEqual(invoke("cancel-attempt", "other", "job", attempt), "not_found")
                self.assertEqual(invoke("cancel-attempt", "owner", "other-job", attempt), "not_found")
                self.assertEqual(invoke("cancel-attempt", "owner", "job", "other-attempt"), "not_found")
                self.assertIsNone(worker.poll())
                self.assertEqual(invoke("cancel-attempt-leased", "owner", str(int(time.time()) + 60),
                                        "job", attempt), "stop_requested")
                receipt = worker.communicate(timeout=5)[0].strip()
            task, code = receipt.split()
            self.assertEqual(code, "125")
            self.assertEqual(invoke("submit", "owner", "job"), receipt)
            self.assertEqual(invoke("cancel-attempt", "owner", "job", attempt), receipt)
            self.assertEqual(invoke("manifest", "owner", "job"), "not_found")
            self.assertEqual(Path(directory, "starts").read_text().splitlines(), [task])

            terminal = {"attempt": attempt, "cursor": 3, "kind": "exited"}
            self.assertEqual(json.loads(invoke("events", "owner", "job", "2")),
                             [{**terminal, "reason": "cooperative_stop"}])
            self.assertEqual(json.loads(invoke("events", "other", "job", "2")), [])
            with closing(sqlite3.connect(Path(directory, "worker.sqlite"))) as db, db:
                db.execute("DROP TABLE observed_stops")
            self.assertEqual(json.loads(invoke("events", "owner", "job", "2")), [terminal])
