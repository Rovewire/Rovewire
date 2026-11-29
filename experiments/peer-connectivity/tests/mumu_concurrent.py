"""Submit concurrent distinct requests from MuMu and verify one start per request.

Each requester is a separate emulator process with its own identity and single-use
grant. Every process races two submissions of the same request ID over two
connections, then looks the receipt up on a third. The WSL worker serves every
connection concurrently through the private TLS relay and the P1 gateway.

Usage:

    ROVEWIRE_FAULT_GATEWAY=/path/to/fault_gateway.py \
        python3 experiments/peer-connectivity/tests/mumu_concurrent.py \
        --worker target/debug/examples/relayed_grants \
        --android target/x86_64-linux-android/debug/examples/relayed_grants \
        --relay /path/to/iroh-relay --count 6 --profiles L0-Baseline L2-Flaky
"""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from mumu_harness import (FaultGateway, GATEWAY_PORT, PrivateTlsRelay, RELAY_PORT,
                          device_process, install_probe, push_bytes, remove_probe,
                          remove_reverse, reverse, require_free_port)


class LineFeed:
    """Drain one process stream on a thread so the fixture can watch for a signal."""

    def __init__(self, stream):
        self.lines = []
        self.condition = threading.Condition()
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


def task_of(receipt):
    return receipt.split(" ")[0] if receipt else None


def run_profile(profile, seed, probe, paths, relay_url, root, count, timeout):
    workspace = Path(tempfile.mkdtemp(dir=root, prefix=f"concurrent-{profile}-")) / "worker"
    workspace.mkdir()
    require_free_port(GATEWAY_PORT)
    gateway = FaultGateway(RELAY_PORT, Path(tempfile.mkdtemp(dir=root, prefix=f"gateway-{profile}-")),
                           profile=profile, seed=seed).start()
    reverse(RELAY_PORT, GATEWAY_PORT)
    record = {"profile": profile, "seed": seed, "concurrency": count}
    worker = subprocess.Popen([probe, "serve-concurrent", relay_url, workspace, str(count)],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True)
    feed = LineFeed(worker.stdout)
    errors = LineFeed(worker.stderr)
    try:
        worker_id = feed.wait_for("id=", 60).split("=", 1)[1]
        keys = [line.split("=", 1)[1] for line in list(feed.lines)
                if line.startswith("requester_key=")]
        if len(keys) != count:
            raise RuntimeError(f"worker published {len(keys)} requester keys, expected {count}")
        requests = [uuid.uuid4().hex for _ in range(count)]
        processes = []
        started = time.monotonic()
        for key_hex, request in zip(keys, requests):
            key_file = push_bytes(paths, bytes.fromhex(key_hex), f"key-{request}")
            process = device_process(paths, ["submit-retry", relay_url, worker_id, request],
                                     stdin_file=key_file)
            processes.append((request, process, LineFeed(process.stdout),
                              LineFeed(process.stderr)))
        outcomes = []
        for request, process, out, err in processes:
            remaining = max(1.0, timeout - (time.monotonic() - started))
            try:
                exit_code = process.wait(timeout=remaining)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)
            outcomes.append({
                "request": request, "exit_code": exit_code,
                "receipt": field(out.lines, "receipt="),
                "submit_receipt": field(out.lines, "submit_receipt="),
                "duplicate_receipt": field(out.lines, "duplicate_receipt="),
                "same_task": field(out.lines, "same_task="),
                "stderr": err.lines[-4:],
            })
        elapsed = time.monotonic() - started

        (workspace / "stop").touch()
        try:
            worker_exit = worker.wait(timeout=60)
        finally:
            if worker.poll() is None:
                worker.kill()
                worker.wait(timeout=10)
        connections = field(feed.lines, "concurrent_connections=")
        served = field(feed.lines, "concurrent_requests=")

        with sqlite3.connect(workspace / "worker.sqlite") as database:
            tasks = database.execute("SELECT peer, request, task, exit_code FROM tasks").fetchall()
            events = database.execute(
                "SELECT tasks.request, events.cursor, events.kind FROM events"
                " JOIN attempts USING (attempt) JOIN tasks USING (task)"
                " ORDER BY tasks.request, events.cursor").fetchall()
            grants = database.execute("SELECT peer, consumed FROM grants").fetchall()
        starts = (workspace / "starts").read_text().splitlines()
        history = {}
        for request, cursor, kind in events:
            history.setdefault(request, []).append((cursor, kind))

        checks = {
            "worker_exit": worker_exit,
            "worker_summary": feed.lines[-2:],
            "connections": int(connections or 0),
            "served_requests": int(served or 0),
            "tasks": len(tasks),
            "distinct_requests": len({row[1] for row in tasks}),
            "distinct_tasks": len({row[2] for row in tasks}),
            "starts": len(starts),
            "consumed_grants": sum(1 for _, consumed in grants if consumed),
            "each_outcome_ok": all(
                item["exit_code"] == 0 and item["same_task"] == "true"
                and (item["receipt"] or "").endswith(" 0") for item in outcomes),
            "receipt_unique": len({task_of(item["receipt"]) for item in outcomes}) == count,
            "receipts_match_tasks": {
                row[1]: row[2] for row in tasks
            } == {item["request"]: task_of(item["receipt"]) for item in outcomes},
            "history_complete": all(
                [kind for _, kind in history.get(request, [])] == ["accepted", "started", "exited"]
                for request in requests),
            "one_start_per_request": starts == [row[2] for row in tasks],
        }
        passed = (
            worker_exit == 0
            and checks["tasks"] == count
            and checks["distinct_requests"] == count
            and checks["distinct_tasks"] == count
            and checks["starts"] == count
            and checks["consumed_grants"] == count
            and checks["each_outcome_ok"]
            and checks["receipt_unique"]
            and checks["receipts_match_tasks"]
            and checks["history_complete"]
            and checks["one_start_per_request"]
            and checks["connections"] >= 2 * count
            and checks["served_requests"] >= 2 * count
        )
        record.update({"passed": passed, "checks": checks, "elapsed_ms": round(elapsed * 1000, 3),
                       "outcomes": outcomes, "worker_stderr": errors.lines[-40:]})
    finally:
        remove_reverse(RELAY_PORT)
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=10)
        record["gateway"] = gateway.stop()
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", type=Path, required=True, help="Linux probe binary")
    parser.add_argument("--android", type=Path, required=True, help="Android probe binary")
    parser.add_argument("--relay", type=Path, required=True, help="iroh-relay executable")
    parser.add_argument("--count", type=int, default=6)
    parser.add_argument("--profiles", nargs="+", default=["L0-Baseline", "L2-Flaky"])
    parser.add_argument("--seed", type=int, default=20251129)
    parser.add_argument("--timeout", type=float, default=240)
    parser.add_argument("--report", type=Path, default=None)
    arguments = parser.parse_args()

    root = Path(tempfile.mkdtemp(prefix="rovewire-mumu-concurrent-"))
    relay = PrivateTlsRelay(arguments.relay, root / "relay", port=RELAY_PORT).start()
    # Local fixtures read the same private root as the device.
    os.environ["ROVEWIRE_RELAY_CA_DER"] = str(relay.root_der)
    records = []
    try:
        paths = install_probe(arguments.android, relay.root_der)
        for profile in arguments.profiles:
            record = run_profile(profile, arguments.seed, arguments.worker.resolve(), paths,
                                 relay.url, root, arguments.count, arguments.timeout)
            records.append(record)
            print(json.dumps({"profile": profile, "passed": record["passed"],
                              "checks": {key: value for key, value in record["checks"].items()
                                         if key not in ("history_complete",)}}), flush=True)
    finally:
        remove_reverse(RELAY_PORT)
        remove_probe()
        relay.stop()

    document = json.dumps({"seed": arguments.seed, "relay": relay.url,
                           "concurrency": arguments.count, "records": records},
                          indent=2, sort_keys=True)
    if arguments.report:
        arguments.report.write_text(document + "\n")
    print(document)
    return 0 if all(record["passed"] for record in records) else 1


if __name__ == "__main__":
    sys.exit(main())
