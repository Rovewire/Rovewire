"""Early cancellation at the acceptance-deadline replay window boundary.

A cancellation binds the exact acceptance deadline of the request it refuses.
The last valid deadline is five minutes after the cancellation record; one tick
later the same request is a conflict, and at the deadline itself the request is
too late to submit. These edges are exercised in process and through a
restarted worker inside the window.
"""

import json
import multiprocessing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from test_single_use import (CancelledBeforeAcceptance, InvalidAcceptanceDeadline, SubmissionConflict,
                            cancel_before_acceptance, initialize, submit)


PEER = "paired-peer"
PAYLOAD = {"grant": "one-test", "capability": "project.test"}
WINDOW = 300


def submit_after_restart(workspace, request, accept_by, now, outcome):
    """Run one submission in a fresh process as a restarted worker would."""
    with patch("time.time", return_value=now):
        try:
            task, code = submit(Path(workspace), PEER, request, {**PAYLOAD, "accept_by": accept_by})
        except CancelledBeforeAcceptance:
            record = ["cancelled_before_acceptance"]
        except SubmissionConflict:
            record = ["conflict"]
        except InvalidAcceptanceDeadline:
            record = ["invalid_deadline"]
        except PermissionError:
            record = ["denied"]
        else:
            record = ["accepted", task, code]
    Path(outcome).write_text(json.dumps(record), encoding="utf-8")


class ReplayWindowTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.workspace = Path(self.directory.name)
        initialize(self.workspace)
        with sqlite3.connect(self.workspace / "worker.sqlite") as db, db:
            db.execute("UPDATE grants SET issued_at = 1000, expires_at = 1400")

    def cancelled_rows(self):
        with sqlite3.connect(self.workspace / "worker.sqlite") as db:
            return db.execute("SELECT peer, request, deadline FROM cancellations").fetchall()

    def restart_and_submit(self, request, accept_by, now):
        """Submit through a new process so only the durable record is available."""
        outcome = self.workspace / f"{uuid4().hex}.outcome"
        worker = multiprocessing.get_context("spawn").Process(
            target=submit_after_restart,
            args=(str(self.workspace), request, accept_by, now, str(outcome)))
        worker.start()
        worker.join(timeout=20)
        try:
            self.assertEqual(worker.exitcode, 0)
        finally:
            if worker.is_alive():
                worker.terminate()
                worker.join()
            worker.close()
        return json.loads(outcome.read_text(encoding="utf-8"))

    def test_acceptance_deadline_window_boundaries(self):
        with patch("time.time", return_value=1000):
            for deadline in (1000, 1001 + WINDOW):
                with self.subTest(deadline=deadline, at="outside the window"), \
                        self.assertRaises(InvalidAcceptanceDeadline):
                    cancel_before_acceptance(self.workspace, PEER, f"reject-{deadline}",
                                             deadline=deadline)
            for deadline in (1001, 1000 + WINDOW):
                with self.subTest(deadline=deadline, at="last valid tick"):
                    cancel_before_acceptance(self.workspace, PEER, f"accept-{deadline}",
                                             deadline=deadline)
            for request, deadline in (("late-request", 1001 + WINDOW),
                                      ("early-request", 1000)):
                with self.subTest(request=request), self.assertRaises(InvalidAcceptanceDeadline):
                    submit(self.workspace, PEER, request, {**PAYLOAD, "accept_by": deadline})
        self.assertEqual(sorted(row[1] for row in self.cancelled_rows()),
                         ["accept-1001", "accept-1300"])
        self.assertFalse((self.workspace / "starts").exists())

    def test_cancellation_binds_the_exact_deadline(self):
        with patch("time.time", return_value=1000):
            cancel_before_acceptance(self.workspace, PEER, "bound", deadline=1000 + WINDOW)
            with self.subTest(accept_by="exact deadline"), \
                    self.assertRaises(CancelledBeforeAcceptance):
                submit(self.workspace, PEER, "bound", {**PAYLOAD, "accept_by": 1000 + WINDOW})
            with self.subTest(accept_by="one tick after"), self.assertRaises(SubmissionConflict):
                submit(self.workspace, PEER, "bound", {**PAYLOAD, "accept_by": 1001 + WINDOW})
        self.assertEqual(self.cancelled_rows(), [(PEER, "bound", 1000 + WINDOW)])
        self.assertFalse((self.workspace / "starts").exists())

    def test_deadline_at_its_own_boundary_is_too_late_to_submit(self):
        with patch("time.time", return_value=1000):
            cancel_before_acceptance(self.workspace, PEER, "boundary", deadline=1300)
        with patch("time.time", return_value=1299):
            with self.assertRaises(CancelledBeforeAcceptance):
                submit(self.workspace, PEER, "boundary", {**PAYLOAD, "accept_by": 1300})
        for now in (1300, 1301):
            # The recorded cancellation is answered before deadline validity, so
            # a request past its own deadline is still reported as cancelled.
            with self.subTest(now=now, request="recorded"), patch("time.time", return_value=now), \
                    self.assertRaises(CancelledBeforeAcceptance):
                submit(self.workspace, PEER, "boundary", {**PAYLOAD, "accept_by": 1300})
            with self.subTest(now=now, request="unrecorded"), patch("time.time", return_value=now), \
                    self.assertRaises(InvalidAcceptanceDeadline):
                submit(self.workspace, PEER, f"unrecorded-{now}", {**PAYLOAD, "accept_by": 1300})
        self.assertFalse((self.workspace / "starts").exists())

    def test_cancellation_survives_restart_inside_the_replay_window(self):
        with patch("time.time", return_value=1000):
            cancel_before_acceptance(self.workspace, PEER, "durable", deadline=1300)
        self.assertEqual(self.restart_and_submit("durable", 1300, 1299),
                         ["cancelled_before_acceptance"])
        self.assertEqual(self.restart_and_submit("durable", 1301, 1299), ["conflict"])
        self.assertEqual(self.restart_and_submit("durable", 1300, 1299),
                         ["cancelled_before_acceptance"])
        self.assertEqual(self.cancelled_rows(), [(PEER, "durable", 1300)])
        self.assertFalse((self.workspace / "starts").exists())

    def test_late_delivery_after_the_window_still_refuses_the_request(self):
        # Characterization of an open gap: nothing prunes the cancellation
        # record, so the request identifier stays refused long after its
        # deadline and a requester cannot reuse it for a new task.
        with patch("time.time", return_value=1000):
            cancel_before_acceptance(self.workspace, PEER, "replayed", deadline=1300)
        self.assertEqual(self.restart_and_submit("replayed", 1300, 1700),
                         ["cancelled_before_acceptance"])
        with patch("time.time", return_value=1700):
            with self.assertRaises(SubmissionConflict):
                cancel_before_acceptance(self.workspace, PEER, "replayed", deadline=2000)
            with self.assertRaises(SubmissionConflict):
                submit(self.workspace, PEER, "replayed", {**PAYLOAD, "accept_by": 2000})
        self.assertEqual(self.cancelled_rows(), [(PEER, "replayed", 1300)])
        self.assertFalse((self.workspace / "starts").exists())


if __name__ == "__main__":
    unittest.main()
