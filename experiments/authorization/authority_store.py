"""Qualification fixture for execution authority decisions.

The worker fixture in test_single_use.py covers single-use consumption. This
fixture adds the authorities ADR 003 leaves open: an independently expiring
member lease, an online-only confirmation mode, an offline cached lease and a
revision-ordered revocation record that survives a worker restart.

Two independent deadlines gate one admission. A member lease answers "is this
identity still a member" and a task grant answers "may this capability run
once". Either deadline rejects the request on its own, and neither repairs the
other. Expiry is recorded when a decision observes it, so a clock that steps
backwards cannot re-admit a record the worker already refused.

A decision only ever runs at or after the greatest wall-clock value any earlier
decision or heartbeat has seen. That floor is stored with the authority state,
so a rollback between decisions cannot re-admit a window that lapsed while the
worker performed no admission.
"""

from contextlib import closing
from dataclasses import dataclass
import json
import sqlite3
import sys
import uuid
from pathlib import Path


ONLINE = "online"
OFFLINE = "offline"

SCHEMA = """
CREATE TABLE IF NOT EXISTS members(
    peer TEXT PRIMARY KEY,
    lease_issued INTEGER NOT NULL,
    lease_expires INTEGER NOT NULL CHECK(lease_expires > lease_issued),
    mode TEXT NOT NULL CHECK(mode IN ('online', 'offline')),
    revision INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    expired_observed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS grants(
    peer TEXT NOT NULL,
    id TEXT NOT NULL,
    capability TEXT NOT NULL,
    issued INTEGER NOT NULL,
    expires INTEGER NOT NULL CHECK(expires > issued),
    revision INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0,
    expired_observed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(peer, id)
);
CREATE TABLE IF NOT EXISTS admissions(
    attempt TEXT PRIMARY KEY,
    task TEXT NOT NULL,
    peer TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    admitted_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS clock(
    id INTEGER PRIMARY KEY CHECK(id = 1),
    observed INTEGER NOT NULL,
    rollbacks INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO clock(id, observed, rollbacks) VALUES (1, 0, 0);
"""

MEMBER_COLUMNS = "lease_issued, lease_expires, mode, revision, revoked, expired_observed"
GRANT_COLUMNS = "id, capability, issued, expires, revision, consumed, revoked, expired_observed"


@dataclass(frozen=True)
class Decision:
    """One dispatch decision. An attempt exists only when the grant was spent."""

    allowed: bool
    reason: str
    attempt: str | None = None


class AuthorityStore:
    """Durable authority state in one SQLite file so a restart re-reads it."""

    def __init__(self, workspace):
        self.workspace = Path(workspace)
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.database = self.workspace / "authority.sqlite"
        with closing(sqlite3.connect(self.database)) as db, db:
            db.executescript(SCHEMA)

    def _member(self, db, peer):
        return db.execute(f"SELECT {MEMBER_COLUMNS} FROM members WHERE peer = ?", (peer,)).fetchone()

    def _grant(self, db, peer, grant_id):
        return db.execute(f"SELECT {GRANT_COLUMNS} FROM grants WHERE peer = ? AND id = ?",
                          (peer, grant_id)).fetchone()

    @staticmethod
    def _observe(db, now):
        """Advance the durable clock floor and report the effective decision time.

        The floor is the greatest wall-clock value a decision or heartbeat has
        already seen. A clock that steps backwards is clamped to it, and the
        clamp is counted so a rollback can be told from ordinary time passing.
        """
        observed, = db.execute("SELECT observed FROM clock WHERE id = 1").fetchone()
        if now < observed:
            db.execute("UPDATE clock SET rollbacks = rollbacks + 1 WHERE id = 1")
            return observed
        if now > observed:
            db.execute("UPDATE clock SET observed = ? WHERE id = 1", (now,))
        return now

    def heartbeat(self, *, now):
        """Persist the wall-clock floor without deciding anything."""
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            return self._observe(db, now)

    def apply_member(self, peer, *, revision, lease_issued, lease_expires, mode=ONLINE, revoked=False):
        """Install authority membership state, ignoring a stale revision.

        A strictly newer revision is the only way to supersede a lease, revoke a
        member or clear an observed expiry. Deliveries at or below the stored
        revision are refused so that a reordered older update cannot restore
        membership.
        """
        if mode not in (ONLINE, OFFLINE):
            raise ValueError("unsupported membership mode")
        if lease_expires <= lease_issued:
            raise ValueError("lease must expire after it was issued")
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT revision FROM members WHERE peer = ?", (peer,)).fetchone()
            if current is not None and revision <= current[0]:
                return False
            db.execute(
                """INSERT INTO members(peer, lease_issued, lease_expires, mode, revision, revoked,
                                       expired_observed)
                   VALUES (?, ?, ?, ?, ?, ?, 0)
                   ON CONFLICT(peer) DO UPDATE SET lease_issued = excluded.lease_issued,
                       lease_expires = excluded.lease_expires, mode = excluded.mode,
                       revision = excluded.revision, revoked = excluded.revoked,
                       expired_observed = 0""",
                (peer, lease_issued, lease_expires, mode, revision, int(revoked)))
            return True

    def apply_grant(self, peer, grant_id, *, revision, capability, issued, expires, revoked=False):
        """Install a task grant, ignoring a stale revision.

        Consumption is a worker fact and survives authority updates: only a new
        grant identifier may be spent again. An observed expiry is cleared by a
        strictly newer revision, which is how an authority deliberately re-issues
        the same identifier with a later window.
        """
        if expires <= issued:
            raise ValueError("grant must expire after it was issued")
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = self._grant(db, peer, grant_id)
            if current is not None and revision <= current[4]:
                return False
            db.execute(
                """INSERT INTO grants(peer, id, capability, issued, expires, revision, consumed,
                                      revoked, expired_observed)
                   VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0)
                   ON CONFLICT(peer, id) DO UPDATE SET capability = excluded.capability,
                       issued = excluded.issued, expires = excluded.expires,
                       revision = excluded.revision, revoked = excluded.revoked,
                       expired_observed = 0""",
                (peer, grant_id, capability, issued, expires, revision, int(revoked)))
            return True

    def revoke_grant(self, peer, grant_id, *, revision):
        """Record a revocation at a newer revision without renewing the window."""
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = self._grant(db, peer, grant_id)
            if current is None:
                raise LookupError(grant_id)
            if revision <= current[4]:
                return False
            db.execute("UPDATE grants SET revoked = 1, revision = ? WHERE peer = ? AND id = ?",
                       (revision, peer, grant_id))
            return True

    def admit(self, peer, grant_id, capability, *, now, connected=True):
        """Decide one dispatch and spend the grant when both deadlines hold.

        Precedence is fixed so a reason is reproducible: unknown member, then
        freshness for an online-only member, then lease validity, then grant
        validity. Only the last check spends the grant. The decision runs at the
        durable clock floor, so a rollback cannot outrun an earlier observation.
        """
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            now = self._observe(db, now)
            member = self._member(db, peer)
            if member is None:
                return Decision(False, "member_unknown")
            _, lease_expires, mode, _, member_revoked, lease_observed = member
            if mode == ONLINE and not connected:
                return Decision(False, "authority_disconnected")
            if member_revoked:
                return Decision(False, "member_revoked")
            if lease_observed or now >= lease_expires:
                db.execute("UPDATE members SET expired_observed = 1 WHERE peer = ?", (peer,))
                return Decision(False, "lease_expired")
            grant = self._grant(db, peer, grant_id)
            if grant is None:
                return Decision(False, "grant_unknown")
            _, granted, issued, expires, _, consumed, revoked, grant_observed = grant
            if granted != capability:
                return Decision(False, "capability_mismatch")
            if revoked:
                return Decision(False, "grant_revoked")
            if consumed:
                return Decision(False, "grant_consumed")
            if now < issued:
                return Decision(False, "grant_not_yet_valid")
            if grant_observed or now >= expires:
                db.execute("UPDATE grants SET expired_observed = 1 WHERE peer = ? AND id = ?",
                           (peer, grant_id))
                return Decision(False, "grant_expired")
            db.execute("UPDATE grants SET consumed = 1 WHERE peer = ? AND id = ?", (peer, grant_id))
            attempt, task = str(uuid.uuid4()), str(uuid.uuid4())
            db.execute("INSERT INTO admissions VALUES (?, ?, ?, ?, ?, ?)",
                       (attempt, task, peer, grant_id, capability, now))
            return Decision(True, "allowed", attempt)

    def reconcile(self, peer, *, grants=(), **member):
        """Apply a reconnect snapshot in revision order and report what changed."""
        applied = {"member": self.apply_member(peer, **member), "grants": []}
        for grant in grants:
            applied["grants"].append(self.apply_grant(peer, **grant))
        return applied

    def state(self, peer, grant_id=None):
        """Read back the durable record for assertions in another process."""
        with closing(sqlite3.connect(self.database)) as db:
            member = self._member(db, peer)
            grants = db.execute(f"SELECT {GRANT_COLUMNS} FROM grants WHERE peer = ? ORDER BY id",
                                (peer,)).fetchall()
            admissions = db.execute("SELECT COUNT(*) FROM admissions").fetchone()[0]
            observed, rollbacks = db.execute("SELECT observed, rollbacks FROM clock WHERE id = 1"
                                             ).fetchone()
        return {
            "member": None if member is None else dict(zip(
                ("lease_issued", "lease_expires", "mode", "revision", "revoked", "expired_observed"),
                member)),
            "grants": [dict(zip(GRANT_COLUMNS.split(", "), grant)) for grant in grants],
            "admissions": admissions,
            "clock": {"observed": observed, "rollbacks": rollbacks},
            "grant": None if grant_id is None else next(
                (dict(zip(GRANT_COLUMNS.split(", "), grant)) for grant in grants
                 if grant[0] == grant_id), None),
        }


def main(workspace, command, payload=None):
    """Small command line so a test can restart the authority in a new process."""
    store = AuthorityStore(workspace)
    request = json.loads(payload) if payload is not None else None
    if command == "apply":
        results = []
        for operation in request:
            arguments = dict(operation)
            kind = arguments.pop("kind")
            if kind == "member":
                results.append(store.apply_member(**arguments))
            elif kind == "grant":
                results.append(store.apply_grant(**arguments))
            elif kind == "revoke":
                results.append(store.revoke_grant(**arguments))
            else:
                raise ValueError(kind)
        print(json.dumps(results))
    elif command == "heartbeat":
        print(json.dumps({"observed": store.heartbeat(**request)}))
    elif command == "admit":
        decision = store.admit(**request)
        print(json.dumps({"allowed": decision.allowed, "reason": decision.reason,
                          "attempt": decision.attempt}))
    elif command == "reconcile":
        print(json.dumps(store.reconcile(**request)))
    elif command == "state":
        print(json.dumps(store.state(**request)))
    else:
        raise ValueError(command)


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
