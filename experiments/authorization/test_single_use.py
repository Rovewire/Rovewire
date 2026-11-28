"""Local protocol fixture for a worker-owned, single-use project.test grant."""

import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path


class SubmissionConflict(Exception):
    pass


def submit(workspace, authenticated_peer, request_id, payload):
    """Exercise one fixed capability within this fixture's temporary workspace."""
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    digest = hashlib.sha256(encoded).hexdigest()
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            prior = db.execute(
                "SELECT digest, task, exit_code FROM tasks WHERE peer = ? AND request = ?",
                (authenticated_peer, request_id),
            ).fetchone()
            if prior:
                if prior[0] != digest:
                    raise SubmissionConflict(request_id)
                return prior[1:]
            granted = db.execute(
                "DELETE FROM grants WHERE id = ? AND peer = ? AND capability = ?",
                (payload["grant"], authenticated_peer, payload["capability"]),
            )
            if granted.rowcount != 1:
                raise PermissionError(request_id)
            task = str(uuid.uuid4())
            db.execute("INSERT INTO tasks VALUES (?, ?, ?, ?, NULL)",
                       (authenticated_peer, request_id, digest, task))

        # The child records its own start independently of the acceptance transaction.
        child = subprocess.run(
            [sys.executable, "-c",
             "import sys; from pathlib import Path; "
             "Path(sys.argv[1]).open('a').write(sys.argv[2] + '\\n')",
             str(workspace / "starts"), task],
            cwd=workspace, timeout=10, check=False,
        )
        with db:
            db.execute("UPDATE tasks SET exit_code = ? WHERE task = ?", (child.returncode, task))
        return task, child.returncode


class SingleUseGrantTest(unittest.TestCase):
    def test_competing_requests_recover_one_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            payload = {"grant": "one-test", "capability": "project.test"}
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
                db.executescript("""
                    CREATE TABLE grants(id TEXT PRIMARY KEY, peer TEXT, capability TEXT);
                    CREATE TABLE tasks(peer TEXT, request TEXT, digest TEXT, task TEXT UNIQUE,
                                       exit_code INTEGER, PRIMARY KEY(peer, request));
                    INSERT INTO grants VALUES ('one-test', 'paired-peer', 'project.test');
                """)
            with self.assertRaises(PermissionError):
                submit(workspace, "other-member", "first", payload)
            self.assertFalse((workspace / "starts").exists())
            race = threading.Barrier(2, timeout=10)

            def compete(request):
                race.wait()
                try:
                    return submit(workspace, "paired-peer", request, payload)
                except PermissionError:
                    return None

            with ThreadPoolExecutor(max_workers=2) as pool:
                outcomes = dict(zip(("a", "b"), pool.map(compete, ("a", "b"))))
            winners = [request for request, result in outcomes.items() if result is not None]
            self.assertEqual(len(winners), 1)
            winner = winners[0]
            task, status = outcomes[winner]
            self.assertEqual(status, 0)
            self.assertEqual(submit(workspace, "paired-peer", winner, payload), (task, status))
            with self.assertRaises(SubmissionConflict):
                submit(workspace, "paired-peer", winner, {**payload, "grant": "another"})
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])


if __name__ == "__main__":
    unittest.main()
