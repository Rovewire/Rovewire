"""Stream live task events across WSL and MuMu, resuming from the last cursor.

The Android requester starts a task, reads the accepted and started events,
drops the connection mid-stream, reconnects and resumes from the last cursor.
The WSL worker releases the held child only after the cursor is committed, so the
replayed exit is genuinely incremental.

Usage:

    ROVEWIRE_FAULT_GATEWAY=/path/to/fault_gateway.py \
        python3 experiments/peer-connectivity/tests/mumu_event_stream.py \
        --worker target/debug/examples/relayed_grants \
        --android target/x86_64-linux-android/debug/examples/relayed_grants \
        --relay /path/to/iroh-relay
"""

import argparse
import json
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

from mumu_harness import (shell, FaultGateway, PrivateTlsRelay, RELAY_PORT, GATEWAY_PORT,
                          device_process, install_probe, push_bytes, remove_probe,
                          remove_reverse, reverse, require_free_port)
from restarted_requester import endpoint_id


def lines_of(text):
    return [line.rstrip("\r") for line in text.splitlines() if line.strip()]


def field(lines, prefix):
    for line in lines:
        if line.startswith(prefix):
            return line[len(prefix):]
    return None


def wait_for_marker(path, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if shell(f"test -f {shlex.quote(path)}", check=False).returncode == 0:
            return True
        time.sleep(0.05)
    return False


def reset_replay_markers(paths):
    files = [shlex.quote(paths[name]) for name in ("marker", "gate", "go")]
    shell("rm -f " + " ".join(files))


def resume_stream(paths, timeout):
    if not wait_for_marker(paths["gate"], timeout):
        raise RuntimeError("requester never committed its cursor")
    shell(f"touch {shlex.quote(paths['go'])}")
    if not wait_for_marker(paths["marker"], timeout):
        raise RuntimeError("requester never resumed from its committed cursor")


def attempt_for(workspace, request):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        with sqlite3.connect(workspace / "worker.sqlite") as database:
            row = database.execute(
                "SELECT attempts.attempt FROM attempts JOIN tasks USING (task) WHERE request = ?",
                (request,)).fetchone()
        if row:
            return row[0]
        time.sleep(0.02)
    raise TimeoutError("worker did not record a running attempt")


def stream(probe, paths, relay_url, workspace, request, release_timeout=120):
    """Start the held worker, stream from the device and release on the cursor."""
    worker = subprocess.Popen(
        [probe, "serve-stream", relay_url, workspace],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1",
             "ROVEWIRE_STREAM_FIXTURE": "1"})
    key = None
    try:
        worker_id = endpoint_id(worker.stdout.readline())
        key = bytes.fromhex(worker.stdout.readline().strip().split("=", 1)[1])
        reset_replay_markers(paths)
        started = time.monotonic()
        key_file = push_bytes(paths, key, f"key-{request}")
        device = device_process(
            paths, ["stream-events", relay_url, worker_id, request, paths["marker"]],
            stdin_file=key_file)
        released = False
        try:
            resume_stream(paths, release_timeout)
            attempt = attempt_for(workspace, request)
            (workspace / f"{attempt}.release").touch()
            released = True
            output, errors = device.communicate(timeout=release_timeout)
        finally:
            if device.poll() is None:
                device.kill()
                device.wait(timeout=10)
        elapsed = (time.monotonic() - started) * 1000
        lines = lines_of(output.decode(errors="replace"))
        (workspace / "stop").touch()
        awaited = time.monotonic()
        summary, worker_errors = worker.communicate(timeout=60)
        worker_ms = (time.monotonic() - awaited) * 1000
        with sqlite3.connect(workspace / "worker.sqlite") as database:
            events = database.execute(
                "SELECT cursor, kind FROM events ORDER BY cursor").fetchall()
            tasks = database.execute("SELECT request, task, exit_code FROM tasks").fetchall()
        starts = (workspace / "starts").read_text().splitlines()
        return {
            "device_lines": lines, "device_stderr": errors.decode(errors="replace").strip(),
            "device_exit": device.returncode, "worker_exit": worker.returncode,
            "worker_summary": summary.strip(),
            "worker_stderr": worker_errors.strip(),
            "worker_ms": worker_ms, "elapsed_ms": elapsed, "released": released,
            "events": events, "tasks": tasks, "starts": starts,
            "attempt": attempt,
        }
    finally:
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=10)


def matches_execution(result, request):
    if len(result["starts"]) != 1:
        return False
    task, = result["starts"]
    lines = result["device_lines"]
    return (result["device_exit"] == result["worker_exit"] == 0
            and result["tasks"] == [(request, task, 0)]
            and field(lines, "receipt=") == f"{task} 0"
            and field(lines, "attempt=") == f"{result['attempt']} task={task}")


def run(profile, seed, probe, paths, relay_url, root, timeout):
    require_free_port(GATEWAY_PORT)
    # The worker requires an empty workspace, so the gateway keeps its own files.
    workspace = Path(tempfile.mkdtemp(dir=root, prefix=f"stream-{profile}-")) / "worker"
    workspace.mkdir()
    gateway = FaultGateway(RELAY_PORT, Path(tempfile.mkdtemp(dir=root,
                                                            prefix=f"gateway-{profile}-")),
                           profile=profile, seed=seed).start()
    # Publish the tunnel only once the gateway is listening behind the host port.
    reverse(RELAY_PORT, GATEWAY_PORT)
    request = uuid.uuid4().hex
    try:
        result = stream(probe, paths, relay_url, workspace, request, timeout)
    finally:
        remove_reverse(RELAY_PORT)
        telemetry = gateway.stop()
    lines = result["device_lines"]
    receipt = field(lines, "receipt=")
    checks = {
        "initial_events": field(lines, "initial_events="),
        "initial_cursor": field(lines, "initial_cursor="),
        "final_cursor": field(lines, "final_cursor="),
        "replayed_events": field(lines, "replayed_events="),
        "gaps": "0" if "gaps=0 duplicates=0 order=accepted,started,exited" in lines else None,
        "connections": field(result["worker_summary"].splitlines(), "stream_connections="),
        "starts": len(result["starts"]),
        "events": [kind for _, kind in result["events"]],
        "receipt": receipt,
        "task_matches": matches_execution(result, request),
        "attempt": result["attempt"],
    }
    passed = (checks["initial_events"] == "2" and checks["initial_cursor"] == "2"
              and checks["replayed_events"] == "1" and checks["final_cursor"] == "3"
              and checks["gaps"] == "0" and checks["connections"] == "3"
              and checks["starts"] == 1
              and checks["events"] == ["accepted", "started", "exited"]
              and checks["task_matches"])
    return {
        "profile": profile, "seed": seed, "passed": passed, "checks": checks,
        "device_lines": lines, "device_stderr": result["device_stderr"],
        "worker_stderr": result["worker_stderr"],
        "reconnect_us": field(lines, "reconnect_us="),
        "exit_replay_us": field(lines, "exit_replay_us="),
        "submit_reply_us": field(lines, "submit_reply_us="),
        "elapsed_ms": result["elapsed_ms"], "gateway": telemetry,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", type=Path, required=True)
    parser.add_argument("--android", type=Path, required=True)
    parser.add_argument("--relay", type=Path, required=True)
    parser.add_argument("--profiles", nargs="+", default=["L0-Baseline"])
    parser.add_argument("--seed", type=int, default=20251129)
    parser.add_argument("--timeout", type=float, default=120)
    parser.add_argument("--report", type=Path, default=None)
    arguments = parser.parse_args()

    root = Path(tempfile.mkdtemp(prefix="rovewire-mumu-stream-"))
    relay = PrivateTlsRelay(arguments.relay, root / "relay", port=RELAY_PORT).start()
    # Local fixtures read the same private root as the device.
    os.environ["ROVEWIRE_RELAY_CA_DER"] = str(relay.root_der)
    records = []
    try:
        paths = install_probe(arguments.android, relay.root_der)
        for profile in arguments.profiles:
            record = run(profile, arguments.seed, arguments.worker.resolve(), paths,
                         relay.url, root, arguments.timeout)
            records.append(record)
            print(json.dumps({"profile": profile, "passed": record["passed"],
                              "checks": record["checks"]}), flush=True)
    finally:
        remove_reverse(RELAY_PORT)
        remove_probe()
        relay.stop()

    document = json.dumps({"seed": arguments.seed, "relay": relay.url, "records": records},
                          indent=2, sort_keys=True)
    if arguments.report:
        arguments.report.write_text(document + "\n")
    print(document)
    return 0 if all(record["passed"] for record in records) else 1


if __name__ == "__main__":
    sys.exit(main())
