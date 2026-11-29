"""Verify receipt recovery across requester processes against a supplied private relay."""

import argparse
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import uuid


def verify(probe, relay, fail_task=False):
    key = os.urandom(32)
    request_id = uuid.uuid4().hex
    with tempfile.TemporaryDirectory() as directory:
        worker = subprocess.Popen(
            [probe, "serve-peer", relay, directory],
            env={**os.environ, "ROVEWIRE_FAIL_PROJECT_TEST": "1" if fail_task else "0"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        try:
            worker_id = endpoint_id(worker.stdout.readline())
            command = [relay, worker_id, request_id]
            submit = subprocess.Popen(
                [probe, "submit-peer", *command], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            )
            try:
                submit.stdin.write(key)
                submit.stdin.flush()
                requester_id = endpoint_id(submit.stdout.readline().decode())
                worker.stdin.write(requester_id + "\n")
                worker.stdin.flush()
                output, _ = submit.communicate(timeout=65)
                if submit.returncode or output.splitlines() != [b"submission_reply_lost=true"]:
                    raise RuntimeError("submission did not end at the lost receipt")
            finally:
                submit.kill()
                submit.wait()

            output = subprocess.check_output([probe, "lookup-peer", *command], input=key, timeout=65)
            identity, receipt = output.decode().splitlines()
            if endpoint_id(identity) != requester_id:
                raise RuntimeError("new requester process has a different identity")
            summary, _ = worker.communicate(timeout=65)
            if worker.returncode or summary.strip() != "receipt_matched=true starts=1":
                raise RuntimeError("worker did not confirm exactly one start and the same receipt")
            with closing(sqlite3.connect(Path(directory) / "worker.sqlite")) as db:
                tasks = db.execute("SELECT request, task, exit_code FROM tasks").fetchall()
            expected_code = 17 if fail_task else 0
            if len(tasks) != 1 or tasks[0][0] != request_id or tasks[0][2] != expected_code:
                raise RuntimeError("unexpected persisted task outcome")
            if receipt != f"receipt={tasks[0][1]} {expected_code}":
                raise RuntimeError("recovered receipt differs from the persisted task")
        finally:
            worker.kill()
            worker.wait()


def endpoint_id(line):
    prefix, separator, identity = line.strip().partition("=")
    if prefix != "id" or not separator or len(identity) != 64:
        raise ValueError("missing peer identity")
    bytes.fromhex(identity)
    return identity


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("probe")
    parser.add_argument("relay")
    parser.add_argument("--fail-task", action="store_true")
    arguments = parser.parse_args()
    verify(arguments.probe, arguments.relay, arguments.fail_task)
    print("requester restarted; original identity, receipt and single worker start verified")
