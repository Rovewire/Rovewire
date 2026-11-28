"""Local adapter for the relayed project.test fixture."""

from hashlib import sha256
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from test_single_use import initialize, submit


def main(workspace, operation, peer, *arguments):
    if operation == "init":
        initialize(workspace, granted_peer=None)
    elif operation == "grant":
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
            db.execute("INSERT INTO grants(id, peer, capability, issued_at, expires_at) VALUES ('one-test', ?, 'project.test', strftime('%s', 'now'), strftime('%s', 'now') + 300) ON CONFLICT(peer, id) DO NOTHING", (peer,))
    elif operation == "revoke":
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
            db.execute("INSERT INTO revoked_grants VALUES (?, 'one-test') ON CONFLICT DO NOTHING",
                       (peer,))
    elif operation in ("manifest", "range"):
        request_id = arguments[0]
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reports'").fetchone():
                print("not_found")
                return
            report = db.execute(
                """SELECT tasks.task, reports.name, reports.size, reports.sha256
                   FROM tasks JOIN reports USING (task)
                   WHERE tasks.peer = ? AND tasks.request = ? AND tasks.exit_code = 0""",
                (peer, request_id),
            ).fetchone()
        if report is None:
            print("not_found")
        elif operation == "range":
            _, offset_text, length_text = arguments
            offset, length = int(offset_text), int(length_text)
            task, _, size, digest = report
            if not (0 <= offset < size and 1 <= length <= min(65536, size - offset)):
                print("invalid_range")
                return
            # Fixture reports are small. Verify the exact bytes used for the reply.
            if size > 65536:
                print("report_too_large")
                return
            try:
                with (workspace / f"{task}.json").open("rb") as source:
                    data = source.read(size + 1)
            except FileNotFoundError:
                print("artifact_unavailable")
                return
            if len(data) != size or sha256(data).hexdigest() != digest:
                print("artifact_unavailable")
                return
            print(data[offset:offset + length].hex())
        else:
            task, name, size, digest = report
            print(json.dumps({"task": task, "exit_code": 0, "artifact":
                              {"name": name, "size": size, "sha256": digest}}))
    elif operation == "lookup":
        request_id, = arguments
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            receipt = db.execute("SELECT task, exit_code FROM tasks WHERE peer = ? AND request = ?",
                                 (peer, request_id)).fetchone()
        if receipt is None:
            print("not_found")
        else:
            task, code = receipt
            print(f"{task} {code}" if code is not None else f"{task} outcome_unknown")
    elif operation == "submit":
        request_id, = arguments
        try:
            task, code = submit(workspace, peer, request_id,
                                {"grant": "one-test", "capability": "project.test"})
        except PermissionError:
            print("denied")
        else:
            print(f"{task} {code}")
    else:
        raise ValueError(operation)


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
