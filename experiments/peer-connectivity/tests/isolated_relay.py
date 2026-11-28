"""Run inside a fresh Linux network namespace with its loopback interface up.

Usage: python3 isolated_relay.py /path/to/iroh-relay /path/to/peer-connectivity
"""

import json
import socket
import subprocess
import sys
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


def run(relay, probe):
    if [name for _, name in socket.if_nameindex()] != ["lo"]:
        raise RuntimeError("expected an isolated loopback-only network namespace")
    command = [probe, "relay", "http://127.0.0.1:19091"]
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
                if len(replies) != 3 or replies[-1] != "route=relay" or min(delta.values()) <= 0:
                    raise RuntimeError(f"unexpected exchange evidence: {replies}, {delta}")
            finally:
                server.terminate()
                server.wait(timeout=10)
    offline = subprocess.run(command, text=True, capture_output=True, timeout=40)
    if offline.returncode == 0 or offline.stdout or "relay exchange timed out" not in offline.stderr:
        raise RuntimeError(f"unexpected offline result: {offline}")
    print(json.dumps({"interfaces": ["lo"], "exchange": replies, "relay_bytes": delta,
                      "offline_exit": offline.returncode, "offline_replies": 0}))


if __name__ == "__main__":
    run(*sys.argv[1:])
