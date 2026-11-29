"""Survive a continuous 15-20 s outage between the MuMu requester and the WSL worker.

The private TLS relay stays up in WSL; the ADB-reversed P1 gateway in front of it is
stopped for the whole outage, so the emulator leg is unreachable while the worker keeps
its direct relay connection. Two cases are measured:

* receipt recovery: the submission loses its reply, the outage covers the window before
  the lookup process starts, and the requester backs off until the relay is reachable
  again, then returns the original receipt with one worker start;
* cursor streaming: the requester commits a cursor, the outage covers the window before
  it reconnects, and it resumes from that cursor with no duplicates and no gaps.

Usage:

    ROVEWIRE_FAULT_GATEWAY=/path/to/fault_gateway.py \
        python3 experiments/peer-connectivity/tests/mumu_long_outage.py \
        --worker target/debug/examples/relayed_grants \
        --android target/x86_64-linux-android/debug/examples/relayed_grants \
        --relay /path/to/iroh-relay --outage-seconds 18

Requires a reachable ADB device serial (see mumu_harness) and the P1 fault gateway
script; neither is vendored into this repository.
"""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from mumu_event_stream import attempt_for
from mumu_harness import (FaultGateway, GATEWAY_PORT, PrivateTlsRelay, RELAY_PORT,
                          device_process, install_probe, push_bytes, remove_probe,
                          remove_reverse, reverse, require_free_port, shell)
from restarted_requester import endpoint_id


class LineFeed:
    """Drain one process stream on a thread so the fixture can watch for a signal."""

    def __init__(self, stream):
        self.lines = []
        self.condition = threading.Condition()
        self.closed = False
        threading.Thread(target=self._drain, args=(stream,), daemon=True).start()

    def _drain(self, stream):
        while True:
            raw = stream.readline()
            if not raw:
                break
            text = raw.decode(errors="replace") if isinstance(raw, bytes) else raw
            with self.condition:
                self.lines.append(text.rstrip("\r\n"))
                self.condition.notify_all()
        with self.condition:
            self.closed = True
            self.condition.notify_all()

    def wait_for(self, prefix, timeout):
        deadline = time.monotonic() + timeout
        with self.condition:
            while True:
                for line in self.lines:
                    if line.startswith(prefix):
                        return line
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"no {prefix} line within {timeout}s: {self.lines}")
                self.condition.wait(min(remaining, 0.2))


def field(lines, prefix):
    for line in lines:
        if line.startswith(prefix):
            return line[len(prefix):]
    return None


def count(lines, prefix):
    return sum(1 for line in lines if line.startswith(prefix))


def finish(process, timeout):
    """Wait for a device process whose streams a LineFeed already drains."""
    try:
        return process.wait(timeout=timeout)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)


def wait_device_file(path, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if b"yes" in shell(f"test -f {path} && echo yes", check=False).stdout:
            return
        time.sleep(0.05)
    raise TimeoutError(f"{path} never appeared on the device")


def remove_device_file(path):
    shell(f"rm -f {path}", check=False)


def wait_for_exit_event(workspace, attempt, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with sqlite3.connect(workspace / "worker.sqlite") as database:
            row = database.execute(
                "SELECT 1 FROM events WHERE attempt = ? AND kind = 'exited'", (attempt,)).fetchone()
        if row:
            return
        time.sleep(0.02)
    raise TimeoutError("worker never recorded the exit event")


def recorded(workspace, request):
    with sqlite3.connect(workspace / "worker.sqlite") as database:
        tasks = database.execute(
            "SELECT request, task, exit_code FROM tasks WHERE request = ?", (request,)).fetchall()
        events = database.execute(
            "SELECT events.cursor, events.kind FROM events JOIN attempts USING (attempt)"
            " JOIN tasks USING (task) WHERE tasks.request = ? ORDER BY events.cursor",
            (request,)).fetchall()
    starts = (workspace / "starts").read_text().splitlines()
    return tasks, [kind for _, kind in events], starts


def gateway(name, root, profile, seed):
    """Start one gateway instance and keep its listener start cost."""
    directory = Path(tempfile.mkdtemp(dir=root, prefix=f"gateway-{name}-"))
    began = time.monotonic()
    instance = FaultGateway(RELAY_PORT, directory, profile=profile, seed=seed).start()
    instance.start_cost = time.monotonic() - began
    return instance


def receipt_case(probe, paths, relay_url, root, profile, seed, outage, timeout):
    """Lose the submission reply, then recover it across a continuous outage."""
    workspace = Path(tempfile.mkdtemp(dir=root, prefix=f"outage-receipt-{profile}-")) / "worker"
    workspace.mkdir()
    first = gateway(f"before-{profile}", root, profile, seed)
    started_gateways = [first]
    reverse(RELAY_PORT, GATEWAY_PORT)
    key = os.urandom(32)
    request = uuid.uuid4().hex
    worker = subprocess.Popen([probe, "serve-peer", relay_url, workspace],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True)
    feed = LineFeed(worker.stdout)
    errors = LineFeed(worker.stderr)
    record = {"case": "receipt", "profile": profile, "seed": seed}
    try:
        worker_id = feed.wait_for("id=", 30).split("=", 1)[1]
        key_file = push_bytes(paths, key, f"key-{request}")
        submitted = time.monotonic()
        submit = device_process(paths, ["submit-peer", relay_url, worker_id, request],
                                stdin_file=key_file)
        submit_out, submit_err = LineFeed(submit.stdout), LineFeed(submit.stderr)
        identity = submit_out.wait_for("id=", timeout)
        worker.stdin.write(endpoint_id(identity) + "\n")
        worker.stdin.flush()
        finish(submit, timeout)
        if submit.returncode:
            raise RuntimeError(f"submission failed: {submit_err.lines}")
        if field(submit_out.lines, "submission_reply_lost=") != "true":
            raise RuntimeError(f"unexpected submission output: {submit_out.lines}")
        if worker.poll() is not None:
            raise RuntimeError(f"worker exited before the outage: {errors.lines}")
        record["submit_ms"] = round((time.monotonic() - submitted) * 1000, 3)

        # The outage starts between the submission and the receipt recovery. The
        # measured window is the time the reversed port accepts nothing at all.
        outage_began = time.monotonic()
        record["gateway_before"] = first.stop()
        record["stop_s"] = round(time.monotonic() - outage_began, 3)
        lookup = device_process(paths, ["lookup-peer", relay_url, worker_id, request],
                                stdin_file=key_file)
        lookup_out, lookup_err = LineFeed(lookup.stdout), LineFeed(lookup.stderr)
        spent = time.monotonic() - outage_began
        time.sleep(max(0.2, outage - spent - first.start_cost))
        second = gateway(f"after-{profile}", root, profile, seed)
        started_gateways.append(second)
        reopened = time.monotonic()
        record["outage_s"] = round(reopened - outage_began, 3)
        finish(lookup, timeout)
        recovered = time.monotonic()
        record["backoff_ms"] = round((recovered - outage_began) * 1000, 3)
        record["post_outage_ms"] = round((recovered - reopened) * 1000, 3)
        record["lookup_exit"] = lookup.returncode
        record["retry_attempts"] = count(lookup_err.lines, "requester negotiation retry")
        record["online_timeouts"] = count(lookup_err.lines, "relay online timeout")
        record["lookup_stderr"] = lookup_err.lines[-6:]
        receipt = field(lookup_out.lines, "receipt=")
        record["receipt"] = receipt
        finish(worker, 90)
        record["worker_exit"] = worker.returncode
        record["worker_summary"] = feed.lines[-1] if feed.lines else None
        record["worker_stderr"] = errors.lines[-6:]
        tasks, events, starts = recorded(workspace, request)
        record["tasks"] = tasks
        record["events"] = events
        record["starts"] = len(starts)
        record["gateway_after"] = second.stop()
        record["passed"] = (
            lookup.returncode == 0
            and worker.returncode == 0
            and receipt is not None and receipt.endswith(" 0")
            and len(tasks) == 1 and tasks[0][0] == request and tasks[0][2] == 0
            and events == ["accepted", "started", "exited"]
            and starts == [tasks[0][1]]
            and len(receipt.split()) == 2 and receipt.split()[0] == tasks[0][1]
            and 15.0 <= record["outage_s"] <= 20.0
        )
    finally:
        remove_reverse(RELAY_PORT)
        for started in started_gateways:
            if started.process is not None:
                started.stop()
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=10)
    return record


def stream_case(probe, paths, relay_url, root, profile, seed, outage, timeout):
    """Commit a cursor, hold the requester offline across the outage, then resume."""
    workspace = Path(tempfile.mkdtemp(dir=root, prefix=f"outage-stream-{profile}-")) / "worker"
    workspace.mkdir()
    first = gateway(f"before-stream-{profile}", root, profile, seed)
    started_gateways = [first]
    reverse(RELAY_PORT, GATEWAY_PORT)
    marker, gate, go = paths["marker"], paths["gate"], paths["go"]
    for path in (marker, gate, go):
        remove_device_file(path)
    request = uuid.uuid4().hex
    worker = subprocess.Popen([probe, "serve-stream", relay_url, workspace],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True,
                              env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"})
    feed = LineFeed(worker.stdout)
    errors = LineFeed(worker.stderr)
    record = {"case": "stream", "profile": profile, "seed": seed}
    try:
        worker_id = feed.wait_for("id=", 30).split("=", 1)[1]
        key = bytes.fromhex(feed.wait_for("requester_key=", 30).split("=", 1)[1])
        key_file = push_bytes(paths, key, f"key-{request}")
        device = device_process(paths, ["stream-events", relay_url, worker_id, request, marker],
                                stdin_file=key_file)
        out, err = LineFeed(device.stdout), LineFeed(device.stderr)
        out.wait_for("initial_cursor=", timeout)
        record["initial_events"] = field(out.lines, "initial_events=")
        record["initial_cursor"] = field(out.lines, "initial_cursor=")
        # The cursor is committed; the exit lands in history while the requester is out.
        attempt = attempt_for(workspace, request)
        (workspace / f"{attempt}.release").touch()
        wait_for_exit_event(workspace, attempt)
        wait_device_file(gate, 20)

        outage_began = time.monotonic()
        record["gateway_before"] = first.stop()
        record["stop_s"] = round(time.monotonic() - outage_began, 3)
        # Release the requester only once the relay is already unreachable.
        shell(f"touch {shlex.quote(go)}", check=False)
        spent = time.monotonic() - outage_began
        time.sleep(max(0.2, outage - spent - first.start_cost))
        second = gateway(f"after-stream-{profile}", root, profile, seed)
        started_gateways.append(second)
        reopened = time.monotonic()
        record["outage_s"] = round(reopened - outage_began, 3)
        finish(device, timeout)
        record["device_exit"] = device.returncode
        record["replayed_events"] = field(out.lines, "replayed_events=")
        record["final_cursor"] = field(out.lines, "final_cursor=")
        record["reconnect_us"] = field(out.lines, "reconnect_us=")
        record["submit_reply_us"] = (field(out.lines, "submit_reply_us=")
                                     or field(out.lines, "submit_recovered_us="))
        record["gaps"] = "0" if any("gaps=0 duplicates=0" in line for line in out.lines) else None
        record["retry_attempts"] = (count(err.lines, "event stream re-admission")
                                    + count(err.lines, "stream negotiation retry")
                                    + count(err.lines, "receipt lookup retry"))
        record["device_stderr"] = err.lines[-8:]
        record["receipt"] = field(out.lines, "receipt=")
        (workspace / "stop").touch()
        finish(worker, 90)
        record["worker_exit"] = worker.returncode
        record["stream_connections"] = field(feed.lines, "stream_connections=")
        record["worker_stderr"] = errors.lines[-6:]
        tasks, events, starts = recorded(workspace, request)
        record["tasks"] = tasks
        record["events"] = events
        record["starts"] = len(starts)
        record["gateway_after"] = second.stop()
        receipt = record["receipt"]
        record["passed"] = (
            device.returncode == 0
            and worker.returncode == 0
            and record["initial_events"] == "2" and record["initial_cursor"] == "2"
            and record["replayed_events"] == "1" and record["final_cursor"] == "3"
            and record["gaps"] == "0"
            and receipt is not None and receipt.endswith(" 0")
            and len(tasks) == 1 and tasks[0][0] == request
            and events == ["accepted", "started", "exited"]
            and starts == [tasks[0][1]]
            and int(record["stream_connections"] or 0) >= 3
            and 15.0 <= record["outage_s"] <= 20.0
        )
    finally:
        remove_reverse(RELAY_PORT)
        for started in started_gateways:
            if started.process is not None:
                started.stop()
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=10)
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", type=Path, required=True, help="Linux probe binary")
    parser.add_argument("--android", type=Path, required=True, help="Android probe binary")
    parser.add_argument("--relay", type=Path, required=True, help="iroh-relay executable")
    parser.add_argument("--profiles", nargs="+", default=["L0-Baseline", "L2-Flaky"])
    parser.add_argument("--cases", nargs="+", default=["receipt", "stream"],
                        choices=("receipt", "stream"))
    parser.add_argument("--outage-seconds", type=float, default=18.0)
    parser.add_argument("--seed", type=int, default=20251129)
    parser.add_argument("--timeout", type=float, default=180)
    parser.add_argument("--report", type=Path, default=None)
    arguments = parser.parse_args()

    root = Path(tempfile.mkdtemp(prefix="rovewire-mumu-outage-"))
    require_free_port(GATEWAY_PORT)
    cases = {"receipt": receipt_case, "stream": stream_case}
    relay = PrivateTlsRelay(arguments.relay, root / "relay", port=RELAY_PORT).start()
    # Local fixtures read the same private root as the device.
    os.environ["ROVEWIRE_RELAY_CA_DER"] = str(relay.root_der)
    records = []
    try:
        paths = install_probe(arguments.android, relay.root_der)
        for case in (cases[name] for name in arguments.cases):
            for profile in arguments.profiles:
                record = case(arguments.worker.resolve(), paths, relay.url, root, profile,
                              arguments.seed, arguments.outage_seconds, arguments.timeout)
                records.append(record)
                print(json.dumps({key: record.get(key) for key in (
                    "case", "profile", "passed", "outage_s", "retry_attempts",
                    "backoff_ms", "post_outage_ms", "starts")}), flush=True)
    finally:
        remove_reverse(RELAY_PORT)
        remove_probe()
        relay.stop()

    document = json.dumps({"seed": arguments.seed, "relay": relay.url,
                           "outage_seconds": arguments.outage_seconds, "records": records},
                          indent=2, sort_keys=True)
    if arguments.report:
        arguments.report.write_text(document + "\n")
    print(document)
    return 0 if all(record["passed"] for record in records) else 1


if __name__ == "__main__":
    sys.exit(main())
