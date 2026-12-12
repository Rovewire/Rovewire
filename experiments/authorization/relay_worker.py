"""Local adapter for the relayed project.test fixture.

A lookup separates an attempt its worker still owns from one whose owner is
gone, and the record a requesting peer reads back reports the same state. ADR
004 records the single-host limit of the liveness proof.
"""

from hashlib import sha256
import ctypes
import json
import os
import sqlite3
import sys
import time
from contextlib import closing
from pathlib import Path

from test_single_use import (CancelledBeforeAcceptance, ConfirmationExpired, InvalidAcceptanceDeadline,
                             SubmissionConflict, cancel_before_acceptance, initialize,
                             prune_expired_cancellations, prune_replay_window, receipt_source, submit)


STILL_ACTIVE = 259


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


def worker_process_alive(pid):
    """Report whether the process recorded as the owner of an epoch still exists.

    A fixture-local stand-in for a worker lease, bounded to one host. Opening the
    process on Windows keeps the probe read-only, because os.kill(pid, 0)
    terminates the target there.
    """
    if type(pid) is not int or pid <= 0:
        return False
    if os.name == "nt":
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def attempt_owner_pid(db, task):
    """PID of the worker that owns this task's attempt, when the record names one."""
    tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    if not {"attempts", "workers"} <= tables:
        return None
    if not any(column[1] == "epoch" for column in db.execute("PRAGMA table_info(attempts)")):
        return None
    row = db.execute(
        """SELECT workers.pid FROM tasks
           JOIN attempts ON attempts.task = tasks.task
           LEFT JOIN workers ON workers.epoch = attempts.epoch
           WHERE tasks.task = ?""", (task,)).fetchone()
    return None if row is None else row[0]


def attempt_state(db, task, outcome):
    """State a record carries: its own outcome, or the one its owner proves.

    The wire vocabulary has no queued token, so an accepted attempt that its live
    worker still owns borrows running; the same record is outcome_unknown once
    that worker is gone without recording an exit code.
    """
    if outcome is not None:
        return outcome
    return "running" if worker_process_alive(attempt_owner_pid(db, task)) else "outcome_unknown"


def receipt(db, peer, request_id):
    """Render one receipt, resolving a live attempt against its recorded owner."""
    tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    if "tasks" not in tables:
        return None
    row = db.execute(f"SELECT task, outcome FROM {receipt_source(db)} WHERE peer = ? AND request = ?",
                     (peer, request_id)).fetchone()
    if row is None:
        return None
    task, outcome = row
    return f"{task} {attempt_state(db, task, outcome)}"


def recover_local_attempts(workspace, *, now):
    """One executor boot: adopt the attempts a departed worker left behind.

    Recovery only touches attempts that carry no terminal evidence. The
    transition is journalled, so replaying the event stream reproduces the same
    indeterminate receipt, and no second boot can transition the attempt again.
    The same sweep drops cancellation records that outlived the replay window.
    """
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
        db.execute("BEGIN IMMEDIATE")
        pruned = prune_replay_window(db, now=now)
        tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        if not {"tasks", "attempts", "events"} <= tables:
            return {"orphaned": [], "live": [], "pruned": pruned}
        rows = db.execute(
            """SELECT attempts.attempt, tasks.task FROM tasks JOIN attempts USING (task)
               WHERE tasks.exit_code IS NULL AND NOT EXISTS (
                   SELECT 1 FROM events WHERE events.attempt = attempts.attempt
                   AND events.kind IN ('dispatch_denied', 'outcome_unknown'))
               ORDER BY tasks.task""").fetchall()
        orphaned, live = [], []
        for attempt, task in rows:
            if worker_process_alive(attempt_owner_pid(db, task)):
                live.append(attempt)
                continue
            cursor = db.execute("SELECT COALESCE(MAX(cursor), 0) + 1 FROM events WHERE attempt = ?",
                                (attempt,)).fetchone()[0]
            db.execute("INSERT INTO events VALUES (?, ?, 'outcome_unknown')", (attempt, cursor))
            orphaned.append(attempt)
    return {"orphaned": orphaned, "live": live, "pruned": pruned}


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
                """SELECT tasks.task, reports.name, reports.size, reports.sha256, tasks.exit_code
                   FROM tasks JOIN reports USING (task)
                   WHERE tasks.peer = ? AND tasks.request = ? AND tasks.exit_code IN (0, 17)""",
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
            task, _, size, digest, _ = report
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
            task, name, size, digest, exit_code = report
            manifest = {"task": task, "exit_code": exit_code,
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
            observed = db.execute(
                "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'observed_stops'"
            ).fetchone()
            observation = ("EXISTS (SELECT 1 FROM observed_stops s WHERE s.attempt = events.attempt)"
                           if observed else "0")
            rows = db.execute(
                f"""SELECT events.attempt, cursor, kind, kind = 'exited' AND exit_code = 125 AND {observation}
                   FROM tasks
                   JOIN attempts USING (task) JOIN events USING (attempt)
                   WHERE peer = ? AND request = ? AND cursor > ? ORDER BY cursor""",
                (peer, request_id, after),
            )
            events = []
            for attempt, cursor, kind, stopped in rows:
                event = {"attempt": attempt, "cursor": cursor, "kind": kind}
                if stopped:
                    event["reason"] = "cooperative_stop"
                events.append(event)
            print(json.dumps(events))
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
            # The record states what the receipt states, so a live attempt is
            # running rather than an unresolved outcome.
            state = "exited" if isinstance(outcome, int) else attempt_state(db, task, outcome)
        record = {"version": 1, "request": request_id, "task": task,
                  "attempt": attempt[0] if attempt else None, "submission_digest": digest,
                  "state": state}
        if isinstance(outcome, int):
            record["exit_code"] = outcome
        print(json.dumps(record))
    elif operation in ("lookup", "lookup-for-confirmation"):
        request_id, = arguments
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            rendered = receipt(db, peer, request_id)
        if operation == "lookup-for-confirmation":
            # Local only. Decimal text preserves nanoseconds across the JS handoff.
            print(json.dumps({"receipt": rendered, "sampledNs": str(time.monotonic_ns())}))
        else:
            print(rendered if rendered is not None else "not_found")
    elif operation == "recover":
        # One executor boot: adopt departed workers' attempts and prune the window.
        print(json.dumps(recover_local_attempts(workspace, now=int(time.time()))))
    elif operation in ("cancel-attempt", "cancel-attempt-leased"):
        membership_deadline = None
        if operation == "cancel-attempt-leased":
            lease_end, *arguments = arguments
            membership_deadline = int(lease_end)
        request_id, attempt = arguments
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if membership_deadline is not None and int(time.time()) >= membership_deadline:
                print("denied")
                return
            row = None
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").fetchone():
                row = db.execute(
                    f"""SELECT task, outcome FROM {receipt_source(db)} AS receipts JOIN attempts USING (task)
                        WHERE peer = ? AND request = ? AND attempt = ?""", (peer, request_id, attempt)
                ).fetchone()
            if row is None:
                result = "not_found"
            elif row[1] is not None:
                result = f"{row[0]} {row[1]}"
            else:
                db.execute("CREATE TABLE IF NOT EXISTS attempt_stops(attempt TEXT PRIMARY KEY)")
                db.execute("INSERT OR IGNORE INTO attempt_stops VALUES (?)", (attempt,))
                result = "stop_requested"
        print(result)
    elif operation in ("cancel", "cancel-leased"):
        membership_deadline = None
        if operation == "cancel-leased":
            lease_end, *arguments = arguments
            membership_deadline = int(lease_end)
        request_id, deadline_text = arguments
        try:
            prior = cancel_before_acceptance(workspace, peer, request_id, deadline=int(deadline_text),
                                             membership_deadline=membership_deadline)
        except PermissionError:
            print("denied")
        except InvalidAcceptanceDeadline:
            print("invalid_deadline")
        except SubmissionConflict:
            print("conflict")
        else:
            if prior is None:
                print("cancelled_before_acceptance")
            else:
                with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                    print(receipt(db, peer, request_id) or f"{prior[0]} {prior[1]}")
    elif operation == "prune":
        print(json.dumps({"pruned": prune_expired_cancellations(workspace, now=int(time.time()))}))
    elif operation in ("submit", "submit-leased", "submit-confirmed"):
        membership_deadline = None
        confirmation_deadline_ns = None
        if operation in ("submit-leased", "submit-confirmed"):
            lease_end, *arguments = arguments
            membership_deadline = int(lease_end)
        if operation == "submit-confirmed":
            confirmation_end, *arguments = arguments
            confirmation_deadline_ns = int(confirmation_end)
        request_id, *deadline = arguments
        payload = {"grant": "one-test", "capability": "project.test"}
        if deadline:
            accept_by, = deadline
            payload["accept_by"] = int(accept_by)
        try:
            task, code = submit(workspace, peer, request_id, payload, membership_deadline=membership_deadline,
                                confirmation_deadline_ns=confirmation_deadline_ns)
        except ConfirmationExpired:
            print("awaiting_authority")
        except InvalidAcceptanceDeadline:
            print("invalid_deadline")
        except CancelledBeforeAcceptance:
            print("cancelled_before_acceptance")
        except SubmissionConflict:
            print("conflict")
        except PermissionError:
            print("denied")
        else:
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                rendered = receipt(db, peer, request_id)
            print(rendered if rendered is not None else f"{task} {code}")
    else:
        raise ValueError(operation)


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
