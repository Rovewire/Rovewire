"""Verify artifact identity survives worker restart and later file changes."""

from contextlib import closing
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


from relay_worker import receipt, verified_range
from test_single_use import initialize, submit


class ReportReceiptTest(unittest.TestCase):
    def test_worker_lookup_emits_shared_receipts(self):
        vectors = json.loads(Path(__file__).with_name("lookup-receipts-v1.json").read_text())
        outcomes = {
            "success": 0, "failure": 17, "signal": -9, "cooperativeStopExit": 125,
            "running": None, "uncertain": "outcome_unknown", "denied": "dispatch_denied",
        }
        self.assertEqual(outcomes.keys(), vectors["receipts"].keys())
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace, "owner")
            task, code = submit(workspace, "owner", "request",
                                {"grant": "one-test", "capability": "project.test"})
            self.assertEqual(code, 0)
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                for name, outcome in outcomes.items():
                    with self.subTest(name=name):
                        try:
                            db.execute("DELETE FROM events WHERE kind = 'exited'")
                            db.execute("UPDATE tasks SET exit_code = ? WHERE task = ?",
                                       (outcome if isinstance(outcome, int) else None, task))
                            if isinstance(outcome, str):
                                db.execute("INSERT INTO events SELECT attempt, 3, ? FROM attempts WHERE task = ?",
                                           (outcome, task))
                            expected = vectors["receipts"][name].replace(vectors["task"], task)
                            self.assertEqual(receipt(db, "owner", "request"), expected)
                        finally:
                            db.rollback()

    def test_large_report_cross_block_range(self):
        data = bytes(range(256)) * 16384
        digest = sha256(data).hexdigest()
        offset, length = 65535, 65536
        self.assertEqual(verified_range(BytesIO(data), len(data), digest, offset, length),
                         data[offset:offset + length])
        for invalid in (data[:-1], data + b"x", data[:-1] + b"x"):
            with self.subTest(length=len(invalid)):
                self.assertIsNone(verified_range(BytesIO(invalid), len(data), digest, offset, length))

    def test_failed_fixture_report_matches_terminal_receipt(self):
        adapter = Path(__file__).with_name("relay_worker.py")
        with tempfile.TemporaryDirectory() as directory:
            def worker(operation, *args):
                return subprocess.check_output(
                    [sys.executable, "-B", adapter, directory, operation, "owner", *args],
                    env={**os.environ, "ROVEWIRE_FAIL_PROJECT_TEST": "1"}, text=True, timeout=10,
                ).strip()

            worker("init")
            worker("grant")
            receipt = worker("submit", "request")
            task, code = receipt.split()
            self.assertEqual(code, "17")
            manifest = json.loads(worker("manifest", "request"))
            record = json.loads(worker("task-record", "request"))
            self.assertEqual(record["task"], task)
            for field in ("task", "attempt", "exit_code"):
                self.assertEqual(manifest[field], record[field])
            artifact = manifest["artifact"]
            data = bytes.fromhex(worker("range", "request", "0", str(artifact["size"])))
            self.assertEqual(sha256(data).hexdigest(), artifact["sha256"])
            self.assertEqual(json.loads(data)["exit_code"], 17)
            self.assertEqual(worker("submit", "request"), receipt)
            self.assertEqual((Path(directory) / "starts").read_text().splitlines(), [task])

    def test_scoped_manifest_survives_file_changes(self):
        adapter = Path(__file__).with_name("relay_worker.py")
        with tempfile.TemporaryDirectory() as directory:
            def worker(operation, peer, *arguments):
                return subprocess.check_output(
                    [sys.executable, "-B", adapter, directory, operation, peer, *arguments],
                    text=True, timeout=30,
                ).strip()

            worker("init", "owner")
            worker("grant", "owner")
            task, code = worker("submit", "owner", "request").split()
            self.assertEqual(code, "0")
            output = Path(directory) / f"{task}.json"
            data = output.read_bytes()
            self.assertEqual(json.loads(data)["task"], task)
            attempt = json.loads(data)["attempt"]
            self.assertTrue(attempt)
            self.assertNotEqual(task, attempt)
            self.assertEqual(worker("submit", "owner", "request"), f"{task} 0")
            expected = {"task": task, "attempt": attempt, "exit_code": 0, "artifact": {
                "name": "report.json", "size": len(data), "sha256": sha256(data).hexdigest()}}
            self.assertEqual(json.loads(worker("manifest", "owner", "request")), expected)
            def read_range(peer, offset, length):
                return worker("range", peer, "request", str(offset), str(length))

            cut = len(data) // 2
            prefix = bytes.fromhex(read_range("owner", 0, cut))
            suffix = bytes.fromhex(read_range("owner", cut, len(data) - cut))
            self.assertEqual(sha256(prefix + suffix).hexdigest(), expected["artifact"]["sha256"])
            self.assertEqual(read_range("other", 0, 1), "not_found")
            for offset, length in [(-1, 1), (0, 0), (len(data), 1), (0, len(data) + 1)]:
                self.assertEqual(read_range("owner", offset, length), "invalid_range")
            events = json.loads(worker("events", "owner", "request", "0"))
            self.assertEqual(events, [{"attempt": attempt, "cursor": i, "kind": kind}
                                      for i, kind in enumerate(("accepted", "started", "exited"), 1)])
            for cursor in (1, 2, 3):
                self.assertEqual(json.loads(worker("events", "owner", "request", str(cursor))),
                                 events[cursor:])
            self.assertEqual(json.loads(worker("events", "other", "request", "0")), [])
            output.write_bytes(bytes([data[0] ^ 1]) + data[1:])
            self.assertEqual(read_range("owner", 0, 1), "artifact_unavailable")
            self.assertEqual(json.loads(worker("manifest", "owner", "request")), expected)
            self.assertEqual(worker("manifest", "other", "request"), "not_found")
            self.assertEqual(worker("manifest", "owner", "missing"), "not_found")
            self.assertEqual((Path(directory) / "starts").read_text().splitlines(), [task])
