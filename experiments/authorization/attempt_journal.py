"""Qualification fixture for attempt identity, recovery and receipts.

The worker fixture in test_single_use.py ends one attempt with a child exit
code or a refused dispatch. This fixture adds the records ADR 004 still needs:
a boot epoch per worker, a heartbeat per running attempt, and a durable
transition into outcome_unknown when the worker that owned an attempt is gone.
A live attempt and an orphaned attempt therefore stay distinguishable after a
restart instead of collapsing into one unknown exit code.

The transition is journalled as an event of its own, so replaying the event
stream reaches the same indeterminate state as the stored attempt record.
"""

from contextlib import closing
from dataclasses import dataclass
import json
import sqlite3
import sys
import uuid
from pathlib import Path


INT32_MIN = -2147483648
INT32_MAX = 2147483647
STATES = ("accepted", "running", "exited", "dispatch_denied", "outcome_unknown")
TERMINAL = ("exited", "dispatch_denied")
WIRE_STATES = ("running", "outcome_unknown", "dispatch_denied")
DEFAULT_HEARTBEAT_TTL = 30

# One journal kind per durable transition; the kind of a transition into an
# indeterminate outcome is the state it records.
EVENT_STATES = {
    "accepted": "accepted",
    "started": "running",
    "exited": "exited",
    "dispatch_denied": "dispatch_denied",
    "outcome_unknown": "outcome_unknown",
}
def state_from_events(events):
    """Fold a journal projection into the durable attempt state it records."""
    state = None
    for event in events:
        if event["kind"] not in EVENT_STATES:
            raise ValueError(f"unknown journal kind {event['kind']!r}")
        state = EVENT_STATES[event["kind"]]
    return state


SCHEMA = """
CREATE TABLE IF NOT EXISTS workers(
    epoch TEXT PRIMARY KEY,
    booted_at INTEGER NOT NULL,
    heartbeat INTEGER NOT NULL,
    alive INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks(
    task TEXT PRIMARY KEY,
    peer TEXT NOT NULL,
    request TEXT NOT NULL,
    deadline INTEGER,
    accepted_at INTEGER NOT NULL,
    UNIQUE(peer, request)
);
CREATE TABLE IF NOT EXISTS attempts(
    attempt TEXT PRIMARY KEY,
    task TEXT NOT NULL,
    epoch TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('accepted', 'running', 'exited', 'dispatch_denied',
                                        'outcome_unknown')),
    exit_code INTEGER,
    deadline INTEGER,
    heartbeat INTEGER,
    admitted_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events(
    attempt TEXT NOT NULL,
    cursor INTEGER NOT NULL,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY(attempt, cursor)
);
"""


class InvalidTransition(Exception):
    """An attempt may only move forward along the recorded state machine."""


@dataclass(frozen=True)
class Attempt:
    attempt: str
    task: str
    epoch: str
    state: str
    exit_code: int | None
    deadline: int | None
    heartbeat: int | None


class AttemptJournal:
    """Durable attempt records plus the boot epoch that currently owns them."""

    def __init__(self, workspace):
        self.workspace = Path(workspace)
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.database = self.workspace / "journal.sqlite"
        with closing(sqlite3.connect(self.database)) as db, db:
            db.executescript(SCHEMA)

    def _attempt(self, db, attempt):
        row = db.execute(
            "SELECT attempt, task, epoch, state, exit_code, deadline, heartbeat FROM attempts "
            "WHERE attempt = ?", (attempt,)).fetchone()
        if row is None:
            raise LookupError(attempt)
        return Attempt(*row)

    @staticmethod
    def _append(db, attempt, kind, now):
        cursor = db.execute("SELECT COALESCE(MAX(cursor), 0) + 1 FROM events WHERE attempt = ?",
                            (attempt,)).fetchone()[0]
        db.execute("INSERT INTO events VALUES (?, ?, ?, ?)", (attempt, cursor, kind, now))
        return cursor

    def accept(self, peer, request, *, epoch, now, deadline=None):
        """Record acceptance before dispatch and assign one attempt identity."""
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT task, deadline FROM tasks WHERE peer = ? AND request = ?",
                                  (peer, request)).fetchone()
            if existing is not None:
                if existing[1] != deadline:
                    raise ValueError("conflicting submission for an accepted request")
                attempt, = db.execute("SELECT attempt FROM attempts WHERE task = ?",
                                      (existing[0],)).fetchone()
                return existing[0], attempt
            task, attempt = str(uuid.uuid4()), str(uuid.uuid4())
            db.execute("INSERT INTO tasks VALUES (?, ?, ?, ?, ?)",
                       (task, peer, request, deadline, now))
            db.execute("INSERT INTO attempts VALUES (?, ?, ?, 'accepted', NULL, ?, NULL, ?, ?)",
                       (attempt, task, epoch, deadline, now, now))
            self._append(db, attempt, "accepted", now)
            return task, attempt

    def start(self, attempt, *, epoch, now):
        """Move an accepted attempt to running under the epoch that owns it."""
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            record = self._attempt(db, attempt)
            if record.state != "accepted" or record.epoch != epoch:
                raise InvalidTransition(f"{record.state} attempt cannot start")
            live = db.execute("SELECT 1 FROM workers WHERE epoch = ? AND alive = 1",
                              (epoch,)).fetchone()
            if not live:
                raise InvalidTransition("epoch does not own this worker")
            db.execute("UPDATE attempts SET state = 'running', heartbeat = ?, updated_at = ? "
                       "WHERE attempt = ?", (now, now, attempt))
            self._append(db, attempt, "started", now)

    def exit(self, attempt, code, *, now):
        """Record the terminal exit code of a running attempt."""
        if type(code) is not int or not INT32_MIN <= code <= INT32_MAX:
            raise ValueError("exit code outside the signed 32-bit range")
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            record = self._attempt(db, attempt)
            if record.state != "running":
                raise InvalidTransition(f"{record.state} attempt cannot exit")
            db.execute("UPDATE attempts SET state = 'exited', exit_code = ?, updated_at = ? "
                       "WHERE attempt = ?", (code, now, attempt))
            self._append(db, attempt, "exited", now)

    def deny(self, attempt, *, now):
        """Record a refused dispatch once acceptance found no live authority."""
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            record = self._attempt(db, attempt)
            if record.state != "accepted":
                raise InvalidTransition(f"{record.state} attempt cannot be denied")
            db.execute("UPDATE attempts SET state = 'dispatch_denied', updated_at = ? "
                       "WHERE attempt = ?", (now, attempt))
            self._append(db, attempt, "dispatch_denied", now)

    def recover(self, epoch, *, now, heartbeat_ttl=DEFAULT_HEARTBEAT_TTL):
        """Boot one epoch and mark attempts it cannot own as indeterminate.

        Newer epochs supersede older ones. An attempt is orphaned when a
        different epoch owns it, or when its heartbeat is older than the lease
        interval while it claims to be running. The transition is durable and
        deliberately final: the stored state, not a later event, decides.
        """
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("UPDATE workers SET alive = 0 WHERE epoch <> ?", (epoch,))
            db.execute("""INSERT INTO workers(epoch, booted_at, heartbeat, alive)
                          VALUES (?, ?, ?, 1)
                          ON CONFLICT(epoch) DO UPDATE SET alive = 1, heartbeat = excluded.heartbeat""",
                       (epoch, now, now))
            rows = db.execute("SELECT attempt, epoch, state, heartbeat FROM attempts "
                              "WHERE state IN ('accepted', 'running')").fetchall()
            orphaned, live = [], []
            for attempt, owner, state, heartbeat in rows:
                stale = owner != epoch or (state == "running" and (
                    heartbeat is None or now - heartbeat > heartbeat_ttl))
                if stale:
                    db.execute("UPDATE attempts SET state = 'outcome_unknown', updated_at = ? "
                               "WHERE attempt = ?", (now, attempt))
                    # The transition is journalled exactly once because the stored
                    # state no longer matches the recovery predicate afterwards.
                    self._append(db, attempt, "outcome_unknown", now)
                    orphaned.append(attempt)
                else:
                    live.append(attempt)
            states = dict(db.execute("SELECT attempt, state FROM attempts").fetchall())
        return {"epoch": epoch, "live": live, "orphaned": orphaned, "states": states}

    def receipt(self, task):
        """Render the wire receipt the lookup grammar admits for this task."""
        with closing(sqlite3.connect(self.database)) as db:
            row = db.execute("SELECT state, exit_code FROM attempts WHERE task = ?",
                             (task,)).fetchone()
        if row is None:
            raise LookupError(task)
        state, code = row
        if state in ("running", "accepted"):
            return f"{task} running"
        if state == "outcome_unknown":
            return f"{task} outcome_unknown"
        if state == "dispatch_denied":
            return f"{task} dispatch_denied"
        if code is None:
            raise ValueError("exited attempt without a recorded exit code")
        return f"{task} {code}"

    def events(self, attempt):
        """Project the event journal the same way the live worker does."""
        with closing(sqlite3.connect(self.database)) as db:
            rows = db.execute("SELECT attempt, cursor, kind FROM events WHERE attempt = ? "
                              "ORDER BY cursor", (attempt,)).fetchall()
        return [{"attempt": owner, "cursor": cursor, "kind": kind} for owner, cursor, kind in rows]

    def state(self, *, task=None, attempt=None, epoch=None):
        """Read durable records back for assertions in another process."""
        with closing(sqlite3.connect(self.database)) as db:
            rows = db.execute("SELECT attempt, task, epoch, state, exit_code, deadline, heartbeat "
                              "FROM attempts ORDER BY admitted_at").fetchall()
            selected = [Attempt(*row) for row in rows]
            if attempt is not None:
                selected = [record for record in selected if record.attempt == attempt]
            if task is not None:
                selected = [record for record in selected if record.task == task]
            worker = db.execute("SELECT epoch, alive, heartbeat FROM workers WHERE epoch = ?",
                                (epoch,)).fetchone() if epoch is not None else None
        return {
            "attempts": [{"attempt": record.attempt, "task": record.task, "epoch": record.epoch,
                          "state": record.state, "exit_code": record.exit_code,
                          "deadline": record.deadline, "heartbeat": record.heartbeat}
                         for record in selected],
            "worker": None if worker is None else {"epoch": worker[0], "alive": worker[1],
                                                   "heartbeat": worker[2]},
        }


def main(workspace, command, payload=None):
    """Small command line so a test can restart the journal in a new process."""
    journal = AttemptJournal(workspace)
    request = json.loads(payload) if payload is not None else None
    if command == "recover":
        print(json.dumps(journal.recover(**request)))
    elif command == "accept":
        print(json.dumps(journal.accept(**request)))
    elif command == "start":
        print(json.dumps(journal.start(**request)))
    elif command == "exit":
        print(json.dumps(journal.exit(**request)))
    elif command == "deny":
        print(json.dumps(journal.deny(**request)))
    elif command == "receipt":
        print(journal.receipt(**request))
    elif command == "events":
        print(json.dumps(journal.events(**request)))
    elif command == "state":
        print(json.dumps(journal.state(**request)))
    else:
        raise ValueError(command)


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
