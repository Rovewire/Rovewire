"""Compare direct and private-relay topologies between the WSL worker and MuMu.

Records the emulator NAT facts, then measures connection setup, the first query
and warm queries on four paths: loopback direct, loopback private TLS relay,
emulator to WSL private TLS relay, and emulator to WSL direct UDP. The receipt
recovery baseline for the same relay is measured locally for comparison.

Usage:

    python3 experiments/peer-connectivity/tests/mumu_topology.py \
        --worker target/debug/examples/relayed_grants \
        --benchmark target/debug/examples/peer-connectivity \
        --android target/x86_64-linux-android/debug/examples/relayed_grants \
        --relay /path/to/iroh-relay
"""

import argparse
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time

from mumu_harness import (RELAY_PORT, PrivateTlsRelay, device_process, install_binary,
                          install_probe, push_bytes, remove_probe, remove_reverse, reverse,
                          shell)
from restarted_requester import endpoint_id, verify as verify_recovery


DIRECT_PORT = 19105


def read_line(process):
    line = process.stdout.readline()
    if not line:
        errors = process.stderr.read()
        raise RuntimeError(
            f"no output from {process.args}: "
            f"{errors.decode(errors='replace') if isinstance(errors, bytes) else errors}")
    if isinstance(line, bytes):
        line = line.decode(errors="replace")
    return line.rstrip("\r\n")


def parse(lines):
    result = {"connect_us": None, "first_query_us": None, "samples": []}
    for line in lines:
        if line.startswith("connect_us="):
            result["connect_us"] = int(line.split("=", 1)[1])
        elif line.startswith("first_query_us="):
            result["first_query_us"] = int(line.split("=", 1)[1])
        elif line.startswith("sample="):
            result["samples"].append(int(line.split("elapsed_us=", 1)[1]))
        elif line == "route=relay":
            result["route"] = "relay"
    return result


def local_benchmark(probe, relay_url=None, timeout=90):
    command = [str(probe), "benchmark"]
    if relay_url:
        command += ["--relay", relay_url]
    completed = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    if completed.returncode:
        raise RuntimeError(f"benchmark failed: {completed.stderr}")
    return parse(completed.stdout.splitlines())


def split_benchmark(server_command, client_arguments, launch, prepare, *, timeout=120):
    """Pair a split benchmark; the device side receives its peer through a file."""
    server = subprocess.Popen(server_command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True)
    client = None
    try:
        server_line = read_line(server)
        identity = server_line.partition(" port=")[0]
        client = launch(client_arguments, prepare(endpoint_id(identity)))
        client_line = read_line(client)
        server.stdin.write(endpoint_id(client_line.split()[0]) + "\n")
        server.stdin.flush()
        output, errors = client.communicate(timeout=timeout)
        summary = server.communicate(timeout=timeout)
    finally:
        if client is not None and client.poll() is None:
            client.kill()
            client.wait(timeout=10)
        if server.poll() is None:
            server.kill()
            server.wait(timeout=10)
    if server.returncode:
        errors = summary[1]
        raise RuntimeError(f"split server failed: {errors.decode(errors='replace')}")
    return parse(output.decode(errors="replace").replace("\r\n", "\n").splitlines())


def launch(paths, program):
    return lambda arguments, stdin_file: device_process(paths, arguments, stdin_file, program)


def prepare(paths):
    return lambda peer: push_bytes(paths, (peer + "\n").encode(), "peer-argument")


def wsl_address():
    output = subprocess.check_output(["ip", "-4", "-o", "addr", "show", "eth0"], text=True)
    return output.split()[3].split("/")[0]


def emulator_facts():
    facts = {}
    for name, command in {
        "abi": "getprop ro.product.cpu.abi",
        "model": "getprop ro.product.model",
        "sdk": "getprop ro.build.version.sdk",
        "wlan0": "ip -4 addr show wlan0",
        "routes": "ip route",
    }.items():
        result = shell(command, check=False)
        facts[name] = result.stdout.decode(errors="replace").replace("\r\n", "\n").strip()
    return facts


def summarise(runs):
    if not runs:
        return {}
    return {
        "runs": len(runs),
        "connect_ms": [round(run["connect_us"] / 1000, 3) for run in runs],
        "first_query_ms": [round(run["first_query_us"] / 1000, 3) for run in runs],
        "warm_median_ms": round(statistics.median(
            [statistics.median(run["samples"]) for run in runs]) / 1000, 3),
        "warm_samples_ms": [round(sample / 1000, 3) for run in runs for sample in run["samples"]],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", type=Path, required=True,
                        help="Linux peer-connectivity probe used for benchmark modes")
    parser.add_argument("--worker", type=Path, required=True,
                        help="Linux relayed_grants fixture used for recovery")
    parser.add_argument("--android", type=Path, required=True,
                        help="Android peer-connectivity binary used for benchmarks")
    parser.add_argument("--relay", type=Path, required=True)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--report", type=Path, default=None)
    arguments = parser.parse_args()

    root = Path(tempfile.mkdtemp(prefix="rovewire-mumu-topology-"))
    relay = PrivateTlsRelay(arguments.relay, root / "relay", port=RELAY_PORT).start()
    # Local fixtures read the same private root as the device.
    os.environ["ROVEWIRE_RELAY_CA_DER"] = str(relay.root_der)
    document = {"emulator": emulator_facts(), "relay_url": relay.url,
                "wsl_address": wsl_address()}
    try:
        paths = install_probe(arguments.android, relay.root_der)
        reverse(RELAY_PORT, RELAY_PORT)
        document["topology"] = {
            "emulator_wlan": document["emulator"]["wlan0"].splitlines()[0] if
            document["emulator"]["wlan0"] else "",
            "device_relay_url": f"https://127.0.0.1:{RELAY_PORT}",
            "reverse": f"tcp:{RELAY_PORT} tcp:{RELAY_PORT}",
        }
        document["loopback_direct"] = summarise(
            [local_benchmark(arguments.benchmark) for _ in range(arguments.runs)])
        document["loopback_relay"] = summarise(
            [local_benchmark(arguments.benchmark, relay.url) for _ in range(arguments.runs)])
        install_binary(paths, arguments.android, "peer-benchmark")
        start, feed = launch(paths, "peer-benchmark"), prepare(paths)
        document["device_relay"] = summarise([
            split_benchmark(
                [str(arguments.benchmark), "benchmark", "listen", "--relay", relay.url],
                ["benchmark", "connect", "--relay", relay.url], start, feed)
            for _ in range(arguments.runs)])
        try:
            address = wsl_address()
            document["device_direct"] = summarise([split_benchmark(
                [str(arguments.benchmark), "benchmark", "listen", "--bind",
                 f"0.0.0.0:{DIRECT_PORT}"],
                ["benchmark", "connect", f"{address}:{DIRECT_PORT}"], start, feed, timeout=45)])
        except Exception as error:
            document["device_direct"] = {"runs": 0, "unreachable": str(error).splitlines()[-1]}
        recovery = []
        for _ in range(arguments.runs):
            started = time.monotonic()
            verify_recovery(str(arguments.worker), relay.url)
            recovery.append(round((time.monotonic() - started) * 1000, 3))
        document["loopback_recovery_ms"] = recovery
    finally:
        remove_reverse(RELAY_PORT)
        remove_probe()
        relay.stop()

    rendered = json.dumps(document, indent=2, sort_keys=True)
    if arguments.report:
        arguments.report.write_text(rendered + "\n")
    print(rendered)
    return 0


if __name__ == "__main__":
    sys.exit(main())
