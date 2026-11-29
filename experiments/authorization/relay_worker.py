"""Local adapter for the relayed project.test fixture."""

from hashlib import sha256
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from test_single_use import (CancelledBeforeAcceptance, InvalidAcceptanceDeadline, SubmissionConflict,
                             cancel_before_acceptance, initialize, receipt_source, submit)


def verified_range(source, size, digest, offset, length):
    """Hash the snapshot being read and retain only the requested bytes."""
    checksum = sha256()
    selected = bytearray()
    position = 0
    while position < size:
        block = source.read(min(65536, size - position))
        if not block:
            return None
        checksum.update(block)
        start = max(position, offset)
        end = min(position + len(block), offset + length)
        if start < end:
            selected.extend(block[start - position:end - position])
        position += len(block)
    if source.read(1) or checksum.hexdigest() != digest:
        return None
    return bytes(selected)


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
            attempt = None
            if report and operation == "manifest" and db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'"
            ).fetchone():
                attempt = db.execute("SELECT attempt FROM attempts WHERE task = ?", (report[0],)).fetchone()
        if report is None:
            print("not_found")
        elif operation == "range":
            _, offset_text, length_text = arguments
            offset, length = int(offset_text), int(length_text)
            task, _, size, digest = report
            if not (0 <= offset < size and 1 <= length <= min(65536, size - offset)):
                print("invalid_range")
                return
            try:
                with (workspace / f"{task}.json").open("rb") as source:
                    data = verified_range(source, size, digest, offset, length)
            except FileNotFoundError:
                print("artifact_unavailable")
                return
            if data is None:
                print("artifact_unavailable")
                return
            print(data.hex())
        else:
            task, name, size, digest = report
            manifest = {"task": task, "exit_code": 0,
                        "artifact": {"name": name, "size": size, "sha256": digest}}
            if attempt:
                manifest["attempt"] = attempt[0]
            print(json.dumps(manifest))
    elif operation == "events":
        request_id, after_text = arguments
        after = int(after_text)
        if not 0 <= after <= 2**63 - 1:
            raise ValueError("invalid event cursor")
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").fetchone():
                print("[]")
                return
            rows = db.execute(
                """SELECT events.attempt, cursor, kind FROM tasks
                   JOIN attempts USING (task) JOIN events USING (attempt)
                   WHERE peer = ? AND request = ? AND cursor > ? ORDER BY cursor""",
                (peer, request_id, after),
            )
            print(json.dumps([{"attempt": attempt, "cursor": cursor, "kind": kind}
                              for attempt, cursor, kind in rows]))
    elif operation == "task-record":
        request_id, = arguments
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            db.execute("BEGIN")
            row = db.execute(
                f"SELECT task, digest, outcome FROM {receipt_source(db)} WHERE peer = ? AND request = ?",
                (peer, request_id),
            ).fetchone()
            if row is None:
                print("not_found")
                return
            task, digest, outcome = row
            # Stores created before attempt tracking have no attempt identity.
            has_attempts = db.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attempts'"
            ).fetchone()
            attempt = db.execute("SELECT attempt FROM attempts WHERE task = ?", (task,)).fetchone() if has_attempts else None
        record = {"version": 1, "request": request_id, "task": task,
                  "attempt": attempt[0] if attempt else None, "submission_digest": digest}
        if isinstance(outcome, int):
            record.update(state="exited", exit_code=outcome)
        else:
            record["state"] = outcome or "outcome_unknown"
        print(json.dumps(record))
    elif operation == "lookup":
        request_id, = arguments
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            receipt = db.execute(f"SELECT task, outcome FROM {receipt_source(db)} WHERE peer = ? AND request = ?",
                                 (peer, request_id)).fetchone()
        if receipt is None:
            print("not_found")
        else:
            task, code = receipt
            print(f"{task} {code}" if code is not None else f"{task} outcome_unknown")
    elif operation == "cancel":
        request_id, deadline_text = arguments
        try:
            prior = cancel_before_acceptance(workspace, peer, request_id, deadline=int(deadline_text))
        except InvalidAcceptanceDeadline:
            print("invalid_deadline")
        except SubmissionConflict:
            print("conflict")
        else:
            print("cancelled_before_acceptance" if prior is None else f"{prior[0]} {prior[1]}")
    elif operation in ("submit", "submit-leased"):
        membership_deadline = None
        if operation == "submit-leased":
            lease_end, *arguments = arguments
            membership_deadline = int(lease_end)
        request_id, *deadline = arguments
        payload = {"grant": "one-test", "capability": "project.test"}
        if deadline:
            accept_by, = deadline
            payload["accept_by"] = int(accept_by)
        try:
            task, code = submit(workspace, peer, request_id, payload, membership_deadline=membership_deadline)
        except InvalidAcceptanceDeadline:
            print("invalid_deadline")
        except CancelledBeforeAcceptance:
            print("cancelled_before_acceptance")
        except SubmissionConflict:
            print("conflict")
        except PermissionError:
            print("denied")
        else:
            print(f"{task} {code}")
    else:
        raise ValueError(operation)


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
