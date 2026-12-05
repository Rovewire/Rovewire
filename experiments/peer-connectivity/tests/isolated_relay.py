"""Run inside a fresh Linux network namespace with its loopback interface up.

Usage: python3 isolated_relay.py /path/to/iroh-relay /path/to/peer-connectivity
"""

import argparse
import json
import os
import re
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


def counters():
    http = build_opener(ProxyHandler({}))
    with http.open("http://127.0.0.1:19092/metrics", timeout=2) as response:
        lines = response.read().decode().splitlines()
    values = {}
    for line in lines:
        fields = line.split()
        if fields and fields[0] in ("relayserver_bytes_sent_total", "relayserver_bytes_recv_total"):
            values[fields[0]] = int(fields[1])
    if len(values) != 2:
        raise RuntimeError("relay byte counters missing")
    return values


def verified_exchange(lines):
    if len(lines) != 3 or lines[2] != "route=relay":
        return False
    report = re.fullmatch(r"peer=([0-9a-f]{64}) query=1 capability=fixture\.report", lines[0])
    test = re.fullmatch(r"peer=([0-9a-f]{64}) query=2 capability=fixture\.test", lines[1])
    return report is not None and test is not None and report[1] != test[1]


def run(relay, probe, receipt_probe=None):
    if [name for _, name in socket.if_nameindex()] != ["lo"]:
        raise RuntimeError("expected an isolated loopback-only network namespace")
    url = "http://127.0.0.1:19091"
    command = [probe, "relay", url]
    recovered = []
    with tempfile.TemporaryDirectory() as tmp:
        config = Path(tmp) / "relay.toml"
        config.write_text('http_bind_addr="127.0.0.1:19091"\n'
                          'enable_metrics=true\nmetrics_bind_addr="127.0.0.1:19092"\n')
        with subprocess.Popen([relay, "--dev", "-c", config]) as server:
            try:
                deadline = time.monotonic() + 10
                while True:
                    try:
                        before = counters()
                        break
                    except URLError:
                        if server.poll() is not None or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.1)
                replies = subprocess.check_output(command, text=True, timeout=40).splitlines()
                after = counters()
                delta = {key: after[key] - before[key] for key in before}
                if not verified_exchange(replies) or min(delta.values()) <= 0:
                    raise RuntimeError(f"unexpected exchange evidence: {replies}, {delta}")
                if receipt_probe:
                    workspace = Path(tmp) / "grants"
                    workspace.mkdir()
                    subprocess.run([receipt_probe, url, workspace], check=True, timeout=190)
                    current = counters()
                    if any(current[key] <= after[key] for key in after):
                        raise RuntimeError("no bidirectional relay traffic during grant recovery")
                    after = current

                    failed_workspace = Path(tmp) / "failed-report"
                    failed_workspace.mkdir()
                    subprocess.run([receipt_probe, "verify-failed-report", url, failed_workspace],
                                   env={**os.environ, "ROVEWIRE_FAIL_PROJECT_TEST": "1"},
                                   check=True, timeout=70)
                    after = counters()

                    from restarted_requester import verify
                    for fail_task in (False, True):
                        verify(receipt_probe, url, fail_task=fail_task, task_record=True, check_unpaired=True)
                        current = counters()
                        traffic = {key: current[key] - after[key] for key in after}
                        if min(traffic.values()) <= 0:
                            raise RuntimeError("no relay traffic during receipt recovery")
                        recovered.append({"exit_code": 17 if fail_task else 0,
                                          "starts": 1, "relay_bytes": traffic})
                        after = current

                    from restarted_report import verify as verify_report_restart
                    verify_report_restart(receipt_probe, url)
                    verify_report_restart(receipt_probe, url, kill_requester=True)
                    verify_report_restart(receipt_probe, url, corrupt=True)
                    current = counters()
                    if any(current[key] <= after[key] for key in after):
                        raise RuntimeError("no bidirectional relay traffic during report restart")
            finally:
                server.terminate()
                server.wait(timeout=10)
    offline = subprocess.run(command, text=True, capture_output=True, timeout=40)
    if offline.returncode == 0 or offline.stdout or "relay exchange timed out" not in offline.stderr:
        raise RuntimeError(f"unexpected offline result: {offline}")
    print(json.dumps({"interfaces": ["lo"], "exchange": replies, "relay_bytes": delta,
                      "recovered_receipts": recovered, "offline_exit": offline.returncode, "offline_replies": 0}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("relay")
    parser.add_argument("probe")
    parser.add_argument("--receipt-probe", help="path to the relayed_grants example")
    args = parser.parse_args()
    run(args.relay, args.probe, args.receipt_probe)
