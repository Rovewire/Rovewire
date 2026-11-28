"""Verify artifact identity survives worker restart and later file changes."""

from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class ReportReceiptTest(unittest.TestCase):
    def test_scoped_manifest_survives_file_changes(self):
        adapter = Path(__file__).with_name("relay_worker.py")
        with tempfile.TemporaryDirectory() as directory:
            def worker(operation, peer, *arguments):
                return subprocess.check_output(
                    [sys.executable, "-B", adapter, directory, operation, peer, *arguments],
                    text=True, timeout=10,
                ).strip()

            worker("init", "owner")
            worker("grant", "owner")
            task, code = worker("submit", "owner", "request").split()
            self.assertEqual(code, "0")
            output = Path(directory) / f"{task}.json"
            data = output.read_bytes()
            self.assertEqual(json.loads(data)["task"], task)
            expected = {"task": task, "exit_code": 0, "artifact": {
                "name": "report.json", "size": len(data), "sha256": sha256(data).hexdigest()}}
            self.assertEqual(json.loads(worker("manifest", "owner", "request")), expected)
            output.write_bytes(b"altered")
            self.assertEqual(json.loads(worker("manifest", "owner", "request")), expected)
            self.assertEqual(worker("manifest", "other", "request"), "not_found")
            self.assertEqual(worker("manifest", "owner", "missing"), "not_found")
            self.assertEqual((Path(directory) / "starts").read_text().splitlines(), [task])
