"""Verify receipt recovery across requester processes against a supplied private relay."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import uuid


def verify_conflict_after_restart(probe, route, directory, key, request_id, original):
    """Retry with a changed deadline, then recover the original record from the reopened store."""
    identity, receipt, record = original
    with subprocess.Popen(
        [probe, "serve-restart", route, directory],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as worker:
        try:
            command = [route, read_identity(worker, "restarted worker"), request_id]
            worker.stdin.write(endpoint_id(identity) + "\n")
            worker.stdin.flush()
            conflict = subprocess.check_output([probe, "submit-conflict", *command], input=key, timeout=65)
            if conflict.decode().splitlines() != [identity, "submission_reply=conflict"]:
                raise RuntimeError("changed deadline did not produce an explicit conflict")
            lookup = subprocess.check_output([probe, "lookup-task-record", *command], input=key, timeout=65)
            owner, recovered, current = lookup.decode().splitlines()
            if (owner, recovered) != (identity, receipt) or not current.startswith("record="):
                raise RuntimeError("conflicting retry changed the original receipt")
            if json.loads(current.removeprefix("record=")) != json.loads(record.removeprefix("record=")):
                raise RuntimeError("conflicting retry changed the original task record")
        finally:
            worker.kill()


def verify(probe, relay, fail_task=False, task_record=False, check_unpaired=False):
    key = os.urandom(32)
    request_id = uuid.uuid4().hex
    with tempfile.TemporaryDirectory() as directory:
        worker = subprocess.Popen(
            [probe, "serve-record" if task_record else "serve-peer", relay, directory],
            env={**os.environ, "ROVEWIRE_FAIL_PROJECT_TEST": "1" if fail_task else "0"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        try:
            worker_id = read_identity(worker, "worker")
            command = [relay, worker_id, request_id]
            submit = subprocess.Popen(
                [probe, "submit-peer", *command], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            )
            try:
                submit.stdin.write(key)
                submit.stdin.flush()
                requester_id = read_identity(submit, "requester")
                worker.stdin.write(requester_id + "\n")
                worker.stdin.flush()
                output, _ = submit.communicate(timeout=65)
                if submit.returncode or output.splitlines() != [b"submission_reply_lost=true"]:
                    raise RuntimeError("submission did not end at the lost receipt")
            finally:
                submit.kill()
                submit.wait()

            if check_unpaired:
                stranger = subprocess.run([probe, "lookup-peer", *command], input=os.urandom(32),
                                          capture_output=True, timeout=30)
                if (stranger.returncode == 0 or b"peer not paired" not in stranger.stderr
                        or len(stranger.stdout.splitlines()) != 1
                        or endpoint_id(stranger.stdout.decode()) == requester_id):
                    raise RuntimeError("unpaired requester did not receive an admission rejection")

            output = subprocess.check_output([probe, "lookup-task-record" if task_record else "lookup-peer", *command], input=key, timeout=65)
            lines = output.decode().splitlines()
            if len(lines) != (3 if task_record else 2):
                raise RuntimeError("unexpected lookup response length")
            identity, receipt = lines[:2]
            if endpoint_id(identity) != requester_id:
                raise RuntimeError("new requester process has a different identity")
            summary, _ = worker.communicate(timeout=65)
            if worker.returncode or summary.strip() != "receipt_matched=true starts=1":
                raise RuntimeError("worker did not confirm exactly one start and the same receipt")
            if task_record:
                verify_conflict_after_restart(probe, relay, directory, key, request_id, lines)
            with closing(sqlite3.connect(Path(directory) / "worker.sqlite")) as db:
                tasks = db.execute("SELECT request, task, exit_code FROM tasks").fetchall()
                if task_record:
                    node_id = (Path(directory) / "node-id").read_text().strip()
                    [(task, digest, attempt, code)] = db.execute(
                        "SELECT task, digest, attempt, exit_code FROM tasks JOIN attempts USING (task) "
                        "WHERE peer = ? AND request = ?", (node_id, request_id),
                    )
                    decoder = Path(__file__).with_name("decode-relayed-record.mjs")
                    decoded = json.loads(subprocess.check_output(
                        ["node", decoder, requester_id, request_id], input=output, timeout=10,
                    ))
                    expected = {"version": 1, "task": task, "request": request_id,
                                "attempt": attempt, "submission_digest": digest,
                                "state": "exited", "exit_code": code}
                    if decoded != expected:
                        raise RuntimeError("adapter record differs from the persisted execution")
                    if (Path(directory) / "starts").read_text().splitlines() != [task]:
                        raise RuntimeError("conflicting retry changed the workload start count")
            expected_code = 17 if fail_task else 0
            if len(tasks) != 1 or tasks[0][0] != request_id or tasks[0][2] != expected_code:
                raise RuntimeError("unexpected persisted task outcome")
            if receipt != f"receipt={tasks[0][1]} {expected_code}":
                raise RuntimeError("recovered receipt differs from the persisted task")
        finally:
            worker.kill()
            worker.wait()


def read_identity(process, role, timeout=65):
    with ThreadPoolExecutor(max_workers=1) as reader:
        line = reader.submit(process.stdout.readline, 69)
        completed, _ = wait([line], timeout=timeout)
        if not completed:
            process.kill()
            process.wait()
            raise TimeoutError(f"{role} identity handshake timed out")
        value = line.result()
    if isinstance(value, bytes):
        value = value.decode("ascii")
    if not value.endswith("\n"):
        raise ValueError(f"incomplete {role} identity line")
    return endpoint_id(value)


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
    parser.add_argument("--task-record", action="store_true")
    arguments = parser.parse_args()
    verify(arguments.probe, arguments.relay, arguments.fail_task, arguments.task_record)
    print("requester restarted; original identity, receipt and single worker start verified")
