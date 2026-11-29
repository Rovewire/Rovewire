"""Run the receipt-recovery ladder across the P1 fault profiles against MuMu.

The Android requester reaches a WSL private TLS relay through an ADB reverse
tunnel. A fault gateway fronts the relay, so the whole requester leg crosses the
injected impairments while the worker keeps a direct relay connection.

Usage:

    ROVEWIRE_FAULT_GATEWAY=/path/to/fault_gateway.py \
        python3 experiments/peer-connectivity/tests/mumu_receipt_ladder.py \
        --worker target/debug/examples/relayed_grants \
        --android target/x86_64-linux-android/debug/examples/relayed_grants \
        --relay /path/to/iroh-relay

Requires a reachable ADB device serial (see mumu_harness) and the P1 fault gateway
script; neither is vendored into this repository.
"""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

from mumu_harness import (FaultGateway, PrivateTlsRelay, RELAY_PORT, GATEWAY_PORT,
                          device_process, install_probe, push_bytes, remove_probe,
                          remove_reverse, reverse, require_free_port, run_probe, shell)
from restarted_requester import endpoint_id


PROFILES = ("L0-Baseline", "L1-Throttle", "L2-Flaky", "L3-Chaos")
CYCLE_ATTEMPTS = 3


def lines_of(output):
    text = output.decode(errors="replace").replace("\r\n", "\n")
    return [line for line in text.splitlines() if line.strip()]


def field(lines, prefix):
    for line in lines:
        if line.startswith(prefix):
            return line[len(prefix):]
    return None


def worker_record(directory, request):
    with sqlite3.connect(Path(directory) / "worker.sqlite") as database:
        rows = database.execute(
            "SELECT request, task, exit_code FROM tasks").fetchall()
        attempts = database.execute(
            "SELECT cursor, kind FROM events ORDER BY cursor").fetchall()
    return rows, attempts


def run_cycle(probe, paths, relay_url, directory, timeout):
    """Submit from the device, drop the requester and look the receipt up again."""
    directory.mkdir(parents=True)
    worker = subprocess.Popen(
        [probe, "serve-peer", relay_url, directory],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True)
    key = os.urandom(32)
    request = uuid.uuid4().hex
    try:
        worker_id = endpoint_id(worker.stdout.readline())
        key_file = push_bytes(paths, key, f"key-{request}")
        submit = device_process(paths, ["submit-peer", relay_url, worker_id, request],
                                stdin_file=key_file)
        submitted = time.monotonic()
        try:
            # The worker pairs on the requester identity supplied out of band.
            identity_line = submit.stdout.readline().decode(errors="replace").strip()
            worker.stdin.write(endpoint_id(identity_line) + "\n")
            worker.stdin.flush()
            output, errors = submit.communicate(timeout=timeout)
        finally:
            if submit.poll() is None:
                submit.kill()
                submit.wait(timeout=10)
        submit_ms = (time.monotonic() - submitted) * 1000
        submit_lines = lines_of(output)
        timings = lines_of(errors)
        if field(submit_lines, "submission_reply_lost=") != "true":
            raise RuntimeError(
                f"unexpected submission result: {submit_lines} {errors.decode(errors='replace')}")
        negotiated = field(timings, "negotiated_us=")
        submit_us = field(timings, "submit_us=")
        identity = identity_line.split("=", 1)[1]

        # The lost reply closed the connection; the requester process exits with it.
        remaining = shell("pidof peer-connectivity", check=False)
        survived = remaining.stdout.decode(errors="replace").strip()

        looked_up = time.monotonic()
        lookup_lines = []
        receipt = None
        for _ in range(CYCLE_ATTEMPTS):
            lookup = run_probe(paths, ["lookup-peer", relay_url, worker_id, request],
                               stdin_file=key_file, timeout=timeout)
            lookup_lines = lines_of(lookup.stdout)
            timings = lines_of(lookup.stderr)
            receipt = field(lookup_lines, "receipt=")
            if receipt is not None and receipt != "not_found":
                break
            time.sleep(0.2)
        recovery_ms = (time.monotonic() - looked_up) * 1000
        if field(lookup_lines, "id=") != identity:
            raise RuntimeError("lookup used a different requester identity")

        summary, worker_errors = worker.communicate(timeout=timeout)
        summary = summary.strip()
        tasks, attempts = worker_record(directory, request)
        starts = (directory / "starts").read_text().splitlines()
        if worker.returncode or summary.strip() != "receipt_matched=true starts=1":
            raise RuntimeError(
                f"worker summary {summary!r} exit {worker.returncode}: {worker_errors.strip()}")
        if receipt == "not_found":
            raise RuntimeError("submission never reached the worker")
        task, code = receipt.split()
        if (len(tasks) != 1 or tasks[0][0] != request or tasks[0][2] != 0
                or starts != [task] or len(attempts) != 3
                or [kind for _, kind in attempts] != ["accepted", "started", "exited"]):
            raise RuntimeError(f"unexpected persisted outcome: {tasks} {attempts} {starts}")
        return {
            "worker_id": worker_id, "identity": identity, "receipt": receipt,
            "task": task, "starts": len(starts), "submit_ms": submit_ms,
            "recovery_ms": recovery_ms, "lookup_us": field(timings, "lookup_us="),
            "negotiated_us": negotiated, "submit_us": submit_us,
            "surviving_requester": survived, "events": len(attempts),
        }
    finally:
        worker.kill()
        worker.wait(timeout=10)


def run_profile(profile, seed, probe, paths, relay_url, relay, root, timeout):
    require_free_port(GATEWAY_PORT)
    before = relay_counters_safely(relay)
    directory = Path(tempfile.mkdtemp(dir=root, prefix=f"{profile}-"))
    gateway = FaultGateway(RELAY_PORT, directory, profile=profile, seed=seed).start()
    # Publish the tunnel only once the gateway is listening behind the host port.
    reverse(RELAY_PORT, GATEWAY_PORT)
    record = {"profile": profile, "seed": seed}
    try:
        outcome = None
        for attempt in range(1, CYCLE_ATTEMPTS + 1):
            try:
                outcome = run_cycle(probe, paths, relay_url,
                                    directory / f"worker-{attempt}", timeout)
            except RuntimeError as error:
                record[f"attempt_{attempt}_error"] = str(error)
                continue
            record["attempts"] = attempt
            break
        if outcome is None:
            record["passed"] = False
        else:
            record.update(outcome)
            record["passed"] = True
    finally:
        remove_reverse(RELAY_PORT)
        record["gateway"] = gateway.stop()
        after = relay_counters_safely(relay)
        record["relay_bytes"] = {
            key: after.get(key, 0) - before.get(key, 0) for key in before} if after else {}
    return record


def relay_counters_safely(relay):
    try:
        return relay.counters()
    except Exception:
        return {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", type=Path, required=True, help="Linux probe binary")
    parser.add_argument("--android", type=Path, required=True, help="Android probe binary")
    parser.add_argument("--relay", type=Path, required=True, help="iroh-relay executable")
    parser.add_argument("--seed", type=int, default=20251129)
    parser.add_argument("--profiles", nargs="+", default=list(PROFILES))
    parser.add_argument("--timeout", type=float, default=180)
    parser.add_argument("--report", type=Path, default=None)
    arguments = parser.parse_args()

    root = Path(tempfile.mkdtemp(prefix="rovewire-mumu-ladder-"))
    relay = PrivateTlsRelay(arguments.relay, root / "relay", port=RELAY_PORT).start()
    # Local fixtures read the same private root as the device.
    os.environ["ROVEWIRE_RELAY_CA_DER"] = str(relay.root_der)
    records = []
    try:
        paths = install_probe(arguments.android, relay.root_der)
        for profile in arguments.profiles:
            record = run_profile(profile, arguments.seed, arguments.worker.resolve(),
                                 paths, relay.url, relay, root, arguments.timeout)
            records.append(record)
            print(json.dumps({key: record.get(key) for key in
                              ("profile", "passed", "attempts", "submit_ms", "recovery_ms")}),
                  flush=True)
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
