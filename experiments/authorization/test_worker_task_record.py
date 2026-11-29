"""Verify peer-scoped task records against current and historical worker stores."""

from contextlib import closing, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from relay_worker import main


class WorkerTaskRecordTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.workspace = Path(directory.name)
        self.invoke("init")

    def invoke(self, operation, *args, peer="owner"):
        output = StringIO()
        with redirect_stdout(output):
            main(self.workspace, operation, peer, *args)
        return output.getvalue().strip()

    def test_recovers_persisted_binding_for_original_peer(self):
        self.invoke("grant")
        self.invoke("submit", "request")
        with closing(sqlite3.connect(self.workspace / "worker.sqlite")) as db:
            task, digest, attempt, code = db.execute(
                "SELECT task, digest, attempt, exit_code FROM tasks JOIN attempts USING (task)"
            ).fetchone()
        self.assertEqual(json.loads(self.invoke("task-record", "request")), {
            "version": 1, "request": "request", "task": task, "submission_digest": digest,
            "attempt": attempt, "state": "exited", "exit_code": code,
        })
        self.assertEqual(self.invoke("task-record", "request", peer="other"), "not_found")
        self.assertEqual(self.invoke("task-record", "missing"), "not_found")

    def test_legacy_record_preserves_unknown_outcome(self):
        with closing(sqlite3.connect(self.workspace / "worker.sqlite")) as db, db:
            db.execute("INSERT INTO tasks VALUES (?, ?, ?, ?, NULL)", ("owner", "old", "digest", "task"))
        record = json.loads(self.invoke("task-record", "old"))
        self.assertIsNone(record["attempt"])
        self.assertEqual(record["state"], "outcome_unknown")
        self.assertNotIn("exit_code", record)
