"""Local protocol fixture for a worker-owned, single-use project.test grant."""

import hashlib
import json
import multiprocessing
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import threading
import unittest
import uuid
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, suppress
from pathlib import Path


class InvalidAcceptanceDeadline(ValueError):
    pass


class ConfirmationExpired(Exception):
    """A fresh authority exchange can still admit this unspent request."""


class SubmissionConflict(Exception):
    pass


class CancelledBeforeAcceptance(Exception):
    pass


# A refused launch or a recovery transition ends an attempt without a child
# exit code. Derive the terminal receipt from the durable event that records why.
RECEIPTS = """(SELECT tasks.*, CASE
    WHEN EXISTS (SELECT 1 FROM attempts JOIN events USING (attempt)
                 WHERE attempts.task = tasks.task AND events.kind = 'dispatch_denied')
        THEN 'dispatch_denied'
    WHEN EXISTS (SELECT 1 FROM attempts JOIN events USING (attempt)
                 WHERE attempts.task = tasks.task AND events.kind = 'outcome_unknown')
        THEN 'outcome_unknown'
    ELSE exit_code END AS outcome FROM tasks)"""

# Acceptance window and the retention a cancellation record is kept beyond the
# deadline it binds. Both are published in the v1 record draft.
ACCEPTANCE_WINDOW = 300
REPLAY_RETENTION = ACCEPTANCE_WINDOW
WORKER_BOOT = {}


def receipt_source(db):
    """Older stores record child exit codes without a dispatch event journal."""
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").fetchone():
        return RECEIPTS
    return "(SELECT tasks.*, exit_code AS outcome FROM tasks)"


def worker_epoch():
    """One boot identity per worker process; a fork mints a new one on first use."""
    if WORKER_BOOT.get("pid") != os.getpid():
        WORKER_BOOT.update(pid=os.getpid(), epoch=str(uuid.uuid4()))
    return WORKER_BOOT["epoch"]


def register_worker(db, epoch, now):
    """Record the process that owns every attempt accepted by this worker."""
    db.execute("INSERT INTO workers(epoch, pid, booted_at) VALUES (?, ?, ?) "
               "ON CONFLICT(epoch) DO NOTHING", (epoch, os.getpid(), now))


def ensure_attempt_epoch_column(db):
    # Both callers hold the writer lock, including when reopening an older fixture.
    if not any(column[1] == "epoch" for column in db.execute("PRAGMA table_info(attempts)")):
        db.execute("ALTER TABLE attempts ADD COLUMN epoch TEXT")


def launch_if_authorized(db, workspace, peer, payload, task, attempt, membership_deadline=None,
                         confirmation_deadline_ns=None):
    trace_launch = os.environ.get("ROVEWIRE_MEASURE_LAUNCH") == "1"
    with db:
        db.execute("BEGIN IMMEDIATE")
        sampled_ns = time.monotonic_ns()
        wall_time = time.time()
        now = int(wall_time)
        valid = db.execute(
            """SELECT expires_at FROM grants WHERE peer = ? AND id = ? AND capability = ?
               AND consumed = 1 AND issued_at <= ? AND expires_at > ?
               AND NOT EXISTS (SELECT 1 FROM revoked_grants r
                               WHERE r.peer = grants.peer AND r.id = grants.id)""",
            (peer, payload["grant"], payload["capability"], now, now),
        ).fetchone()
        if (not valid or (membership_deadline is not None and now >= membership_deadline)
                or (confirmation_deadline_ns is not None and sampled_ns >= confirmation_deadline_ns)):
            db.execute("INSERT INTO events VALUES (?, 2, 'dispatch_denied')", (attempt,))
            return None
        # Serialize local revocation with process creation, then unlock before waiting.
        expiry = valid[0] if membership_deadline is None else min(valid[0], membership_deadline)
        deadline_ns = sampled_ns + int((expiry - wall_time) * 1_000_000_000)
        if confirmation_deadline_ns is not None:
            deadline_ns = min(deadline_ns, confirmation_deadline_ns)
        if trace_launch:
            authorized_ns = time.monotonic_ns()
        command = [sys.executable, str(Path(__file__).with_name("project_test_child.py").resolve()),
                   task, attempt, str(deadline_ns)]
        try:
            if os.environ.get("ROVEWIRE_PID_NAMESPACE") == "1":
                unshare = shutil.which("unshare")
                if unshare is None:
                    raise FileNotFoundError("unshare")
                launcher = Path(__file__).with_name("isolated_attempt.py").resolve()
                command = [sys.executable, str(launcher), str(os.getpid()), unshare, *command[1:]]
            child = subprocess.Popen(command, cwd=workspace)
        except OSError:
            # exec failed before the workload could start.
            db.execute("INSERT INTO events VALUES (?, 2, 'dispatch_denied')", (attempt,))
            return None
        if trace_launch:
            returned_ns = time.monotonic_ns()
    if trace_launch:
        with suppress(OSError):
            (workspace / f"{attempt}.launch").write_text(f"{sampled_ns} {authorized_ns} {returned_ns}")
    return child


def ensure_cancellation_deadline_column(db):
    # Both callers hold the writer lock, including when reopening an older fixture.
    if not any(column[1] == "deadline" for column in db.execute("PRAGMA table_info(cancellations)")):
        db.execute("ALTER TABLE cancellations ADD COLUMN deadline INTEGER")


def validate_acceptance_deadline(deadline, now):
    if type(deadline) is not int or not now < deadline <= now + ACCEPTANCE_WINDOW:
        raise InvalidAcceptanceDeadline("acceptance deadline outside the five-minute fixture window")


def delivered_after_deadline(deadline, now):
    """True when the request arrives at or after the deadline it carries."""
    return type(deadline) is int and now >= deadline


def prune_replay_window(db, *, now, retention=REPLAY_RETENTION, limit=64):
    """Delete deadline-bound cancellation records outside the retention window.

    A record only ever refuses a request that carries the same bound deadline.
    Once that deadline is more than one retention window in the past, the record
    cannot answer a timelier request either, because the acceptance-window check
    refuses a late delivery first. Accepted receipts are never pruned, so a
    requester can still recover its original task.
    """
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cancellations'"
                      ).fetchone():
        return 0
    ensure_cancellation_deadline_column(db)
    stale = db.execute(
        """SELECT peer, request FROM cancellations
           WHERE deadline IS NOT NULL AND deadline + ? < ?
           ORDER BY deadline LIMIT ?""", (retention, now, limit)).fetchall()
    db.executemany("DELETE FROM cancellations WHERE peer = ? AND request = ?", stale)
    return len(stale)


def prune_expired_cancellations(workspace, *, now, retention=REPLAY_RETENTION, limit=64):
    """Apply the retention policy in its own transaction."""
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
        db.execute("BEGIN IMMEDIATE")
        return prune_replay_window(db, now=now, retention=retention, limit=limit)


def cancel_before_acceptance(workspace, authenticated_peer, request_id, *, deadline=None, membership_deadline=None):
    """Record a cancellation for an unseen request. An accepted task keeps its receipt."""
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
        db.execute("BEGIN IMMEDIATE")
        now = int(time.time())
        if membership_deadline is not None and now >= membership_deadline:
            raise PermissionError(request_id)
        ensure_cancellation_deadline_column(db)
        key = authenticated_peer, request_id
        accepted = db.execute(
            f"SELECT task, outcome FROM {receipt_source(db)} WHERE peer = ? AND request = ?", key
        ).fetchone()
        if accepted is not None:
            if accepted[1] is not None:
                return accepted
            raise SubmissionConflict("task already accepted")
        # A cancellation delivered at or after the deadline it binds cannot
        # refuse anything: the request it would answer is already too late.
        if deadline is not None and delivered_after_deadline(deadline, now):
            raise InvalidAcceptanceDeadline("cancellation delivered after its acceptance deadline")
        previous = db.execute("SELECT deadline FROM cancellations WHERE peer = ? AND request = ?", key).fetchone()
        if previous is not None:
            if previous[0] != deadline:
                raise SubmissionConflict(request_id)
            return
        if deadline is not None:
            validate_acceptance_deadline(deadline, now)
        db.execute("INSERT INTO cancellations VALUES (?, ?, ?)", (*key, deadline))


REPORT_SCHEMA = """CREATE TABLE IF NOT EXISTS reports(task TEXT PRIMARY KEY, name TEXT NOT NULL,
                                 size INTEGER NOT NULL, sha256 TEXT NOT NULL);"""


def submit(workspace, authenticated_peer, request_id, payload, *, membership_deadline=None,
           confirmation_deadline_ns=None):
    """Exercise one fixed capability within this fixture's temporary workspace."""
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    digest = hashlib.sha256(encoded).hexdigest()
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute(REPORT_SCHEMA)
            db.execute("""CREATE TABLE IF NOT EXISTS attempts(
                task TEXT PRIMARY KEY, attempt TEXT NOT NULL UNIQUE, epoch TEXT)""")
            db.execute("""CREATE TABLE IF NOT EXISTS events(
                attempt TEXT NOT NULL, cursor INTEGER NOT NULL, kind TEXT NOT NULL,
                PRIMARY KEY(attempt, cursor))""")
            db.execute("""CREATE TABLE IF NOT EXISTS workers(
                epoch TEXT PRIMARY KEY, pid INTEGER NOT NULL, booted_at INTEGER NOT NULL)""")
            ensure_cancellation_deadline_column(db)
            db.execute("""CREATE TABLE IF NOT EXISTS observed_grant_expiries(
                peer TEXT NOT NULL, id TEXT NOT NULL, expires_at INTEGER NOT NULL,
                PRIMARY KEY(peer, id, expires_at))""")
            ensure_attempt_epoch_column(db)
            if membership_deadline is not None and int(time.time()) >= membership_deadline:
                raise PermissionError(request_id)
            prior = db.execute(
                f"SELECT digest, task, outcome FROM {RECEIPTS} WHERE peer = ? AND request = ?",
                (authenticated_peer, request_id),
            ).fetchone()
            if prior:
                if prior[0] != digest:
                    raise SubmissionConflict(request_id)
                return prior[1:]
            now = int(time.time())
            # Refusal precedence: acceptance, then lateness, then the bound
            # cancellation, then the forward window (ADR 004).
            if "accept_by" in payload and delivered_after_deadline(payload["accept_by"], now):
                raise InvalidAcceptanceDeadline("request delivered after its acceptance deadline")
            cancellation = db.execute(
                "SELECT deadline FROM cancellations WHERE peer = ? AND request = ?",
                (authenticated_peer, request_id),
            ).fetchone()
            if cancellation is not None:
                if cancellation[0] is not None and cancellation[0] != payload.get("accept_by"):
                    raise SubmissionConflict(request_id)
                raise CancelledBeforeAcceptance(request_id)
            if "accept_by" in payload:
                validate_acceptance_deadline(payload["accept_by"], now)
            if confirmation_deadline_ns is not None and time.monotonic_ns() >= confirmation_deadline_ns:
                raise ConfirmationExpired(request_id)
            granted = db.execute(
                """UPDATE grants SET consumed = 1
                   WHERE consumed = 0 AND id = ? AND peer = ? AND capability = ? AND ? >= issued_at AND expires_at > ?
                     AND NOT EXISTS (SELECT 1 FROM observed_grant_expiries AS e
                                     WHERE e.peer = grants.peer AND e.id = grants.id AND e.expires_at = grants.expires_at)
                     AND NOT EXISTS (SELECT 1 FROM revoked_grants AS r
                                     WHERE r.peer = grants.peer AND r.id = grants.id)""",
                (payload["grant"], authenticated_peer, payload["capability"], now, now),
            )
            if granted.rowcount == 1:
                task = str(uuid.uuid4())
                attempt = str(uuid.uuid4())
                epoch = worker_epoch()
                register_worker(db, epoch, now)
                db.execute("INSERT INTO events VALUES (?, 1, 'accepted')", (attempt,))
                db.execute("INSERT INTO attempts(task, attempt, epoch) VALUES (?, ?, ?)",
                           (task, attempt, epoch))
                db.execute("INSERT INTO tasks VALUES (?, ?, ?, ?, NULL)",
                           (authenticated_peer, request_id, digest, task))
            else:
                db.execute("""INSERT OR IGNORE INTO observed_grant_expiries(peer, id, expires_at)
                              SELECT peer, id, expires_at FROM grants
                              WHERE peer = ? AND id = ? AND expires_at <= ?""",
                           (authenticated_peer, payload["grant"], now))

        if granted.rowcount != 1:
            raise PermissionError(request_id)

        child = launch_if_authorized(db, workspace, authenticated_peer, payload, task, attempt,
                                     membership_deadline, confirmation_deadline_ns)
        if child is None:
            return task, "dispatch_denied"
        with child:
            try:
                # The suite spawns many interpreters at once, so a loaded host can
                # starve one long enough to exceed a short budget without a hang.
                child.wait(timeout=65 if os.environ.get("ROVEWIRE_STREAM_FIXTURE") == "1" else 30)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise
        with db:
            if db.execute("SELECT 1 FROM events WHERE attempt = ? AND kind = 'dispatch_denied'",
                          (attempt,)).fetchone():
                return task, "dispatch_denied"
            if not db.execute("SELECT 1 FROM events WHERE attempt = ? AND kind = 'started'",
                              (attempt,)).fetchone():
                # A launcher exit code cannot identify a workload outcome.
                db.execute("INSERT INTO events VALUES (?, 2, 'outcome_unknown')", (attempt,))
                return task, "outcome_unknown"
            if child.returncode in (0, 17):
                checksum = hashlib.sha256()
                size = 0
                with (workspace / f"{task}.json").open("rb") as report:
                    while block := report.read(65536):
                        checksum.update(block)
                        size += len(block)
                db.execute("INSERT INTO reports VALUES (?, ?, ?, ?)",
                           (task, "report.json", size, checksum.hexdigest()))
            db.execute("INSERT INTO events VALUES (?, 3, 'exited')", (attempt,))
            db.execute("UPDATE tasks SET exit_code = ? WHERE task = ?", (child.returncode, task))
        return task, child.returncode


def initialize(workspace, granted_peer="paired-peer"):
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
        db.executescript("""
            CREATE TABLE revoked_grants(peer TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(peer, id));
            CREATE TABLE grants(id TEXT NOT NULL, peer TEXT NOT NULL, capability TEXT,
                                issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at > issued_at),
                                consumed INTEGER NOT NULL DEFAULT 0,
                                PRIMARY KEY(peer, id));
            CREATE TABLE cancellations(peer TEXT, request TEXT, deadline INTEGER, PRIMARY KEY(peer, request));
            CREATE TABLE tasks(peer TEXT, request TEXT, digest TEXT, task TEXT UNIQUE,
                               exit_code INTEGER, PRIMARY KEY(peer, request));
        """)
        if granted_peer is not None:
            db.execute("INSERT INTO grants(id, peer, capability, issued_at, expires_at) VALUES ('one-test', ?, 'project.test', strftime('%s', 'now'), strftime('%s', 'now') + 300)", (granted_peer,))


def crash_after_child_exit(workspace, payload, expected_exit):
    wait = subprocess.Popen.wait

    def wait_then_crash(child, *args, **kwargs):
        if wait(child, *args, **kwargs) != expected_exit:
            raise RuntimeError("unexpected child exit code before simulated worker crash")
        os._exit(73)

    os.environ["ROVEWIRE_FAIL_PROJECT_TEST"] = "1" if expected_exit else "0"
    with patch.object(subprocess.Popen, "wait", wait_then_crash):
        submit(workspace, "paired-peer", "interrupted", payload)


class SingleUseGrantTest(unittest.TestCase):
    def test_unavailable_launcher_preserves_dispatch_denial_on_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            payload = {"grant": "one-test", "capability": "project.test"}
            with patch.object(subprocess, "Popen", side_effect=FileNotFoundError):
                task, state = submit(workspace, "paired-peer", "job", payload)
            self.assertEqual(state, "dispatch_denied")
            self.assertEqual(submit(workspace, "paired-peer", "job", payload), (task, state))
            self.assertFalse((workspace / "starts").exists())

    def test_launcher_exit_without_a_start_has_no_numeric_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            payload = {"grant": "one-test", "capability": "project.test"}
            spawn = subprocess.Popen

            def exit_before_workload(command, **kwargs):
                self.assertEqual(Path(command[1]).name, "isolated_attempt.py")
                self.assertEqual(command[2], str(os.getpid()))
                return spawn([sys.executable, "-c", "raise SystemExit(1)"], **kwargs)

            with patch.dict(os.environ, {"ROVEWIRE_PID_NAMESPACE": "1"}), patch.object(
                    subprocess, "Popen", side_effect=exit_before_workload), patch.object(
                    shutil, "which", return_value="unshare"):
                task, outcome = submit(workspace, "paired-peer", "job", payload)
            self.assertEqual(outcome, "outcome_unknown")
            self.assertEqual(submit(workspace, "paired-peer", "job", payload), (task, outcome))
            self.assertFalse((workspace / "starts").exists())

    def test_unwritable_timing_samples_preserve_receipt_and_single_start(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            worker_epoch()
            task, attempt = uuid.uuid4(), uuid.uuid4()
            for suffix in ("entry", "launch"):
                (workspace / f"{attempt}.{suffix}").mkdir()
            payload = {"grant": "one-test", "capability": "project.test"}
            with patch.dict(os.environ, {"ROVEWIRE_MEASURE_LAUNCH": "1"}), patch.object(
                    uuid, "uuid4", side_effect=[task, attempt]):
                receipt = submit(workspace, "paired-peer", "measured", payload)
            self.assertEqual(receipt, (str(task), 0))
            self.assertEqual(submit(workspace, "paired-peer", "measured", payload), receipt)
            self.assertEqual((workspace / "starts").read_text().splitlines(), [str(task)])

    def test_expired_membership_cannot_cancel_or_recover_a_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            with patch.object(time, "time", return_value=100):
                with self.assertRaises(PermissionError):
                    cancel_before_acceptance(workspace, "paired-peer", "job", deadline=150,
                                             membership_deadline=100)
            payload = {"grant": "one-test", "capability": "project.test"}
            receipt = submit(workspace, "paired-peer", "job", payload)
            with patch.object(time, "time", return_value=100):
                with self.assertRaises(PermissionError):
                    cancel_before_acceptance(workspace, "paired-peer", "job", deadline=150,
                                             membership_deadline=100)
                self.assertEqual(cancel_before_acceptance(workspace, "paired-peer", "job", deadline=150,
                                                        membership_deadline=101), receipt)

    def test_child_entry_after_membership_expiry_preserves_denial(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            expiry = int(time.time()) + 3
            create_process = subprocess.Popen

            def delay_creation(*args, **kwargs):
                time.sleep(max(0, expiry + 0.05 - time.time()))
                return create_process(*args, **kwargs)

            payload = {"grant": "one-test", "capability": "project.test"}
            with patch.object(subprocess, "Popen", side_effect=delay_creation) as create:
                task, outcome = submit(workspace, "paired-peer", "delayed", payload,
                                       membership_deadline=expiry)
            create.assert_called_once()
            self.assertEqual(outcome, "dispatch_denied")
            self.assertEqual(submit(workspace, "paired-peer", "delayed", payload), (task, outcome))
            self.assertFalse((workspace / "starts").exists())
            self.assertFalse((workspace / f"{task}.json").exists())

    def test_legacy_cancellation_survives_deadline_migration(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            peer, request = "paired-peer", "legacy"
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
                db.execute("DROP TABLE cancellations")
                db.execute("CREATE TABLE cancellations(peer TEXT, request TEXT, PRIMARY KEY(peer, request))")
                db.execute("INSERT INTO cancellations VALUES (?, ?)", (peer, request))

            payload = {"capability": "project.test", "grant": "one-test"}
            for delayed in (payload, {**payload, "accept_by": int(time.time()) + 60}):
                with self.assertRaises(CancelledBeforeAcceptance):
                    submit(workspace, peer, request, delayed)
            cancel_before_acceptance(workspace, peer, request)
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                self.assertEqual(db.execute("SELECT peer, request, deadline FROM cancellations").fetchall(),
                                 [(peer, request, None)])
                self.assertEqual(db.execute("SELECT consumed FROM grants").fetchone(), (0,))
            self.assertFalse((workspace / "starts").exists())

    def test_bound_cancellation_rejects_reordered_and_extended_requests(self):
        with tempfile.TemporaryDirectory() as directory, patch("time.time", return_value=100):
            workspace = Path(directory)
            initialize(workspace)
            args = workspace, "paired-peer", "reordered"
            payload = {"capability": "project.test", "grant": "one-test", "accept_by": 110}
            cancel_before_acceptance(*args, deadline=110)
            cancel_before_acceptance(*args, deadline=110)
            with self.assertRaises(SubmissionConflict):
                cancel_before_acceptance(*args, deadline=111)
            with self.assertRaises(SubmissionConflict):
                submit(*args, {**payload, "accept_by": 111})
            with self.assertRaises(CancelledBeforeAcceptance):
                submit(*args, payload)
            self.assertFalse((workspace / "starts").exists())

    def test_expiry_gates_new_acceptance_and_preserves_existing_receipts(self):
        with tempfile.TemporaryDirectory() as directory, patch("time.time", return_value=100) as clock:
            workspace = Path(directory)
            initialize(workspace)
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
                db.execute("UPDATE grants SET issued_at = 99, expires_at = 200")
            args = workspace, "paired-peer", "deadline"
            payload = {"capability": "project.test", "grant": "one-test"}
            for invalid in (100, 401, True, None):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    submit(*args, {**payload, "accept_by": invalid})
            bound = {**payload, "accept_by": 101}
            task, code = submit(*args, bound)
            clock.return_value = 101
            self.assertEqual(submit(*args, bound), (task, code))
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])

    def test_worker_crash_after_effect_preserves_uncertain_receipt(self):
        for expected_exit in (0, 17):
            with self.subTest(expected_exit=expected_exit):
                self.check_interrupted_receipt(expected_exit)

    def check_interrupted_receipt(self, expected_exit):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            payload = {"grant": "one-test", "capability": "project.test"}
            initialize(workspace)
            worker = multiprocessing.get_context("spawn").Process(
                target=crash_after_child_exit, args=(workspace, payload, expected_exit))
            worker.start()
            try:
                worker.join(timeout=30)
                self.assertEqual(worker.exitcode, 73)
            finally:
                if worker.is_alive():
                    worker.terminate()
                    worker.join()
                worker.close()

            starts = workspace / "starts"
            task, = starts.read_text().splitlines()
            self.assertEqual(submit(workspace, "paired-peer", "interrupted", payload),
                             (task, None))
            adapter = Path(__file__).with_name("relay_worker.py")
            def query(operation, *arguments):
                return subprocess.check_output(
                    [sys.executable, str(adapter), str(workspace), operation,
                     "paired-peer", "interrupted", *arguments], text=True, timeout=10).strip()

            history = json.loads(query("events", "0"))
            self.assertEqual([event["kind"] for event in history], ["accepted", "started"])
            attempt = history[1]["attempt"]
            self.assertEqual([(event["cursor"], event["attempt"]) for event in history],
                             [(1, attempt), (2, attempt)])
            self.assertEqual(json.loads(query("task-record")), {
                "version": 1, "request": "interrupted", "task": task, "attempt": attempt,
                "submission_digest": hashlib.sha256(
                    b'{"capability":"project.test","grant":"one-test"}'
                ).hexdigest(),
                "state": "outcome_unknown",
            })
            self.assertTrue((workspace / f"{task}.json").is_file())
            self.assertEqual(json.loads(query("events", "2")), [])
            self.assertEqual(query("cancel-attempt", attempt), "stop_requested")
            self.assertEqual(query("lookup"), f"{task} outcome_unknown")
            self.assertEqual(query("submit"), f"{task} outcome_unknown")
            self.assertEqual(json.loads(query("events", "0")), history)
            self.assertEqual(json.loads(query("events", "1")), history[1:])
            self.assertEqual(query("manifest"), "not_found")
            self.assertEqual(query("range", "0", "1"), "not_found")
            self.assertEqual(starts.read_text().splitlines(), [task])

    def test_dispatch_denial_is_durable_after_acceptance(self):
        payload = {"grant": "one-test", "capability": "project.test"}
        adapter = Path(__file__).with_name("relay_worker.py")
        for reason in ("expired", "revoked", "membership_expired"):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory:
                workspace = Path(directory)
                initialize(workspace)
                launch = launch_if_authorized

                def lose_authority(db, *args):
                    with closing(sqlite3.connect(workspace / "worker.sqlite")) as authority, authority:
                        self.assertEqual(authority.execute("SELECT COUNT(*) FROM tasks").fetchone(), (1,))
                        if reason == "revoked":
                            authority.execute("INSERT INTO revoked_grants VALUES ('paired-peer', 'one-test')")
                        elif reason == "expired":
                            authority.execute("UPDATE grants SET issued_at = 90, expires_at = 100")
                    if reason == "membership_expired":
                        with patch.object(time, "time", return_value=deadline):
                            return launch(db, *args)
                    return launch(db, *args)

                deadline = int(time.time()) + 30
                with patch(__name__ + ".launch_if_authorized", lose_authority):
                    task, outcome = submit(workspace, "paired-peer", "race", payload,
                                           membership_deadline=deadline)
                self.assertEqual(outcome, "dispatch_denied")
                for operation in ("lookup", "submit"):
                    receipt = subprocess.check_output(
                        [sys.executable, "-B", str(adapter), directory, operation, "paired-peer", "race"],
                        text=True, timeout=30)
                    self.assertEqual(receipt.strip(), f"{task} dispatch_denied")
                self.assertFalse((workspace / "starts").exists())
                self.assertFalse((workspace / f"{task}.json").exists())

    def test_revocation_after_process_creation_preserves_accepted_result(self):
        payload = {"grant": "one-test", "capability": "project.test"}
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            launched = threading.Event()
            revoked = threading.Event()
            launch = launch_if_authorized

            def await_revocation(*args):
                child = launch(*args)
                self.assertIsNotNone(child)
                launched.set()
                self.assertTrue(revoked.wait(timeout=5))
                return child

            with ThreadPoolExecutor(max_workers=1) as pool:
                with patch(__name__ + ".launch_if_authorized", await_revocation):
                    accepted = pool.submit(submit, workspace, "paired-peer", "first", payload)
                    try:
                        self.assertTrue(launched.wait(timeout=5))
                        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
                            db.execute("INSERT INTO revoked_grants VALUES ('paired-peer', 'one-test')")
                    finally:
                        revoked.set()
                    task, outcome = accepted.result(timeout=10)

            self.assertEqual(outcome, 0)
            self.assertEqual(submit(workspace, "paired-peer", "first", payload), (task, 0))
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])
            self.assertTrue((workspace / f"{task}.json").is_file())

    def test_grant_expiry_at_acceptance(self):
        payload = {"grant": "one-test", "capability": "project.test"}
        for now in (99, 100, 101):
            with self.subTest(now=now), tempfile.TemporaryDirectory() as directory:
                workspace = Path(directory)
                initialize(workspace)
                with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
                    db.execute("UPDATE grants SET issued_at = 90, expires_at = 100")
                with patch.object(time, "time", return_value=now):
                    if now >= 100:
                        with self.assertRaises(PermissionError):
                            submit(workspace, "paired-peer", "deadline", payload)
                        self.assertFalse((workspace / "starts").exists())
                        continue
                    receipt = submit(workspace, "paired-peer", "deadline", payload)
                with patch.object(time, "time", return_value=101):
                    self.assertEqual(submit(workspace, "paired-peer", "deadline", payload), receipt)
                self.assertEqual((workspace / "starts").read_text().splitlines(), [receipt[0]])

    def test_queued_request_checks_expiry_after_acquiring_the_writer_lock(self):
        workspace_payload = {"grant": "one-test", "capability": "project.test"}
        for release_time, grant_end, member_end in ((99, 100, 110), (100, 100, 110), (100, 110, 100)):
            with self.subTest(release_time=release_time, grant_end=grant_end, member_end=member_end), tempfile.TemporaryDirectory() as directory:
                workspace = Path(directory)
                initialize(workspace)
                connect = sqlite3.connect
                queued = threading.Event()

                def observe_connection(*args, **kwargs):
                    connection = connect(*args, **kwargs)
                    connection.set_trace_callback(
                        lambda statement: queued.set() if statement == "BEGIN IMMEDIATE" else None)
                    return connection

                with closing(connect(workspace / "worker.sqlite")) as holder:
                    with holder:
                        holder.execute("UPDATE grants SET issued_at = 90, expires_at = ?", (grant_end,))
                    holder.execute("BEGIN IMMEDIATE")
                    with ThreadPoolExecutor(max_workers=1) as pool, patch.object(
                            sqlite3, "connect", observe_connection), patch.object(time, "time", return_value=98) as clock:
                        future = pool.submit(submit, workspace, "paired-peer", "queued", workspace_payload,
                                             membership_deadline=member_end)
                        try:
                            self.assertTrue(queued.wait(timeout=30))
                            self.assertFalse(future.done())
                            clock.return_value = release_time
                        finally:
                            holder.rollback()
                        if release_time >= min(grant_end, member_end):
                            with self.assertRaises(PermissionError):
                                future.result(timeout=30)
                            self.assertFalse((workspace / "starts").exists())
                            self.assertEqual(holder.execute("SELECT consumed FROM grants").fetchone(), (0,))
                            self.assertEqual(holder.execute("SELECT COUNT(*) FROM tasks").fetchone(), (0,))
                        else:
                            task, code = future.result(timeout=30)
                            self.assertEqual(code, 0)
                            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])

    def test_revocation_survives_restart_and_reordered_delivery(self):
        adapter = Path(__file__).with_name("relay_worker.py")
        for ordering in (("grant", "revoke"), ("revoke", "grant")):
            with self.subTest(ordering=ordering), tempfile.TemporaryDirectory() as directory:
                workspace = Path(directory)
                initialize(workspace, granted_peer=None)
                for action in (*ordering, "revoke", "grant"):
                    subprocess.run([sys.executable, "-B", str(adapter), directory, action, "peer"],
                                   check=True, timeout=30)
                payload = {"grant": "one-test", "capability": "project.test"}
                with self.assertRaises(PermissionError):
                    submit(workspace, "peer", "queued", payload)
                self.assertFalse((workspace / "starts").exists())
                subprocess.run([sys.executable, "-B", str(adapter), directory, "grant", "other"],
                               check=True, timeout=30)
                task, code = submit(workspace, "other", "queued", payload)
                self.assertEqual(code, 0)
                self.assertEqual((workspace / "starts").read_text().splitlines(), [task])

    def test_pre_issue_clock_denial_preserves_unused_grant(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                issued, = db.execute("SELECT issued_at FROM grants").fetchone()
            payload = {"grant": "one-test", "capability": "project.test"}
            with patch.object(time, "time", return_value=issued - 1):
                with self.assertRaises(PermissionError):
                    submit(workspace, "paired-peer", "queued", payload)
            self.assertFalse((workspace / "starts").exists())
            with patch.object(time, "time", return_value=issued):
                task, code = submit(workspace, "paired-peer", "queued", payload)
            self.assertEqual(code, 0)
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])

    def test_observed_expiry_survives_clock_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
                db.execute("UPDATE grants SET issued_at = 90, expires_at = 100")
            payload = {"grant": "one-test", "capability": "project.test"}
            for now in (100, 99):
                with patch.object(time, "time", return_value=now):
                    with self.assertRaises(PermissionError):
                        submit(workspace, "paired-peer", "queued", payload)
            self.assertFalse((workspace / "starts").exists())

            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                self.assertEqual(db.execute("SELECT peer, id FROM revoked_grants").fetchall(), [])
                self.assertEqual(db.execute("SELECT peer, id, expires_at FROM observed_grant_expiries").fetchall(),
                                 [("paired-peer", "one-test", 100)])

    def test_redelivery_cannot_rearm_consumed_grant(self):
        from relay_worker import main as deliver

        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            payload = {"grant": "one-test", "capability": "project.test"}
            receipt = submit(workspace, "paired-peer", "first", payload)
            deliver(workspace, "grant", "paired-peer")
            with self.assertRaises(PermissionError):
                submit(workspace, "paired-peer", "second", payload)
            self.assertEqual(submit(workspace, "paired-peer", "first", payload), receipt)
            self.assertEqual((workspace / "starts").read_text().splitlines(), [receipt[0]])

    def test_lookup_recovers_receipt_without_resubmission(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            adapter = Path(__file__).with_name("relay_worker.py")

            def lookup(peer):
                return subprocess.check_output(
                    [sys.executable, "-B", str(adapter), directory, "lookup", peer, "lost"],
                    timeout=30, text=True).strip()

            self.assertEqual(lookup("paired-peer"), "not_found")
            self.assertFalse((workspace / "starts").exists())
            task, code = submit(workspace, "paired-peer", "lost",
                                {"grant": "one-test", "capability": "project.test"})
            self.assertEqual(lookup("other"), "not_found")
            self.assertEqual(lookup("paired-peer"), f"{task} {code}")
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])

    def test_identical_concurrent_requests_share_one_task(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            payload = {"grant": "one-test", "capability": "project.test"}
            ready = threading.Barrier(2, timeout=10)

            def retry():
                ready.wait()
                return submit(workspace, "paired-peer", "same", payload)

            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(retry) for _ in range(2)]
                replies = [future.result(timeout=30) for future in futures]
            terminal = submit(workspace, "paired-peer", "same", payload)
            task, code = terminal
            self.assertEqual(code, 0)
            self.assertIn(terminal, replies)
            for identifier, status in replies:
                self.assertEqual(identifier, task)
                self.assertIn(status, (None, 0))
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])

    def test_competing_requests_recover_one_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            payload = {"grant": "one-test", "capability": "project.test"}
            initialize(workspace)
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

    def test_early_cancellation_survives_worker_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            initialize(workspace)
            payload = {"grant": "one-test", "capability": "project.test"}
            worker = multiprocessing.get_context("spawn").Process(
                target=cancel_before_acceptance, args=(workspace, "paired-peer", "early")
            )
            worker.start()
            worker.join(timeout=30)
            try:
                self.assertEqual(worker.exitcode, 0)
            finally:
                if worker.is_alive():
                    worker.terminate()
                    worker.join()
                worker.close()
            cancel_before_acceptance(workspace, "paired-peer", "early")
            with self.assertRaises(CancelledBeforeAcceptance):
                submit(workspace, "paired-peer", "early", payload)
            self.assertFalse((workspace / "starts").exists())
            cancel_before_acceptance(workspace, "other-member", "fresh")
            task, code = submit(workspace, "paired-peer", "fresh", payload)
            self.assertEqual(code, 0)
            self.assertEqual(cancel_before_acceptance(workspace, "paired-peer", "fresh"),
                             (task, code))
            self.assertEqual(submit(workspace, "paired-peer", "fresh", payload), (task, code))
            self.assertEqual((workspace / "starts").read_text().splitlines(), [task])


if __name__ == "__main__":
    unittest.main()
