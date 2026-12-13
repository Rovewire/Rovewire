"""Race two independent requester processes against one live project.test attempt."""

import json
import os
from contextlib import ExitStack, closing
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import uuid

from live_interface_recovery import live_attempt
from restarted_requester import read_identity


def verify_journal(workspace, request, attempt, code, observations):
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
        [(peer, stored_request, task, digest, outcome)] = db.execute(
            "SELECT peer, request, task, digest, exit_code FROM tasks"
        )
        if (peer, stored_request, outcome) != ((workspace / "node-id").read_text().strip(), request, code):
            raise RuntimeError("journal changed the requester, submission or outcome")
        if db.execute("SELECT task, attempt FROM attempts").fetchall() != [(task, attempt)]:
            raise RuntimeError("unexpected execution attempt")
        if db.execute("SELECT attempt FROM attempt_stops").fetchall() != ([(attempt,)] if code == 125 else []):
            raise RuntimeError("stop was lost or written after completion")
        expected = [(attempt, 1, "accepted"), (attempt, 2, "started"), (attempt, 3, "exited")]
        if db.execute("SELECT attempt, cursor, kind FROM events ORDER BY cursor").fetchall() != expected:
            raise RuntimeError("unexpected event sequence")
    if (workspace / "starts").read_text().splitlines() != [task]:
        raise RuntimeError("expected exactly one child start")
    if (workspace / f"{task}.json").exists() != (code == 0):
        raise RuntimeError("published output disagrees with the child exit")

    receipt = f"{task} {code}"
    record = {"version": 1, "request": request, "task": task, "attempt": attempt,
              "submission_digest": digest, "state": "exited", "exit_code": code}
    events = [{"attempt": target, "cursor": cursor, "kind": kind} for target, cursor, kind in expected]
    if code == 125:
        events[-1]["reason"] = "cooperative_stop"
    for observation in observations:
        if (observation["receipt"], observation["record"], observation["events"]) != (receipt, record, events):
            raise RuntimeError("client observation differs from the worker journal")
    acks = {observation["ack"] for observation in observations}
    if ("stop_requested" in acks) != (code == 125) or not acks <= {"stop_requested", receipt}:
        raise RuntimeError("stop acknowledgements disagree with the dispatch order")
    return receipt


def verify(binary, order, code):
    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        workspace = Path(directory)

        def start(*args, env=None):
            process = stack.enter_context(subprocess.Popen(
                [binary, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env,
            ))
            stack.callback(process.kill)
            return process

        worker = start("serve-stop-race", directory, order, env={
            **os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1", "ROVEWIRE_STREAM_FIXTURE": "1",
        })
        peer = read_identity(worker, "worker")
        port = int(worker.stdout.readline(12).removeprefix(b"port="))
        request = uuid.uuid4().hex
        # Stops are scoped to the submitting peer. Share its disposable key only through stdin.
        key = os.urandom(32)

        def client(mode):
            process = start(mode, f"127.0.0.1:{port}", peer, request)
            process.stdin.write(key)
            process.stdin.flush()
            return process, read_identity(process, mode)

        submitter, owner = client("submit-peer")
        worker.stdin.write(f"{owner}\n".encode("ascii"))
        worker.stdin.flush()
        attempt, cursor = live_attempt(workspace)
        clients = [client("race-stop") for _ in range(2)]
        if cursor != 2 or any(identity != owner for _, identity in clients):
            raise RuntimeError("clients did not observe the same live submission")

        observations = []
        for process, _ in clients:
            output, _ = process.communicate(timeout=65)
            if process.returncode:
                raise RuntimeError("stop client failed")
            observations.append(json.loads(output))
        if submitter.communicate(timeout=10)[0].strip() != b"submission_reply_lost=true" or submitter.returncode:
            raise RuntimeError("expected a withheld submission receipt")
        output, _ = worker.communicate(timeout=10)
        if worker.returncode:
            raise RuntimeError("worker failed")
        receipt = verify_journal(workspace, request, attempt, code, observations)
        if output.decode().strip() != f"receipt={receipt}":
            raise RuntimeError("submission outcome differs from the journal")
        print(f"{order}: two clients, one start, one exit ({code}), matching receipt and replay.")


if __name__ == "__main__":
    verify(sys.argv[1], "stop-first", 125)
    verify(sys.argv[1], "exit-first", 0)
