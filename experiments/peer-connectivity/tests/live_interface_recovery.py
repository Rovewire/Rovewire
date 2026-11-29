"""Switch a requester's interface while its paired worker holds a running attempt."""

import argparse
from contextlib import ExitStack, closing
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

from restarted_requester import endpoint_id
from connection_handover import configure_handover_network
from split_network_relay import run


def live_attempt(workspace):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if (workspace / "starts").exists():
            with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
                rows = db.execute("SELECT attempt, kind FROM events ORDER BY cursor").fetchall()
            if len(rows) == 2 and [kind for _, kind in rows] == ["accepted", "started"]:
                assert rows[0][0] == rows[1][0]
                return rows[1][0]
        time.sleep(0.02)
    raise TimeoutError("worker did not reach its running barrier")


def check(relay, probe):
    configure_handover_network()
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        workspace = Path(tmp) / "worker"
        workspace.mkdir()
        config = Path(tmp) / "relay.toml"
        config.write_text('http_bind_addr="10.77.1.1:19091"\n')
        url = "http://10.77.1.1:19091"

        def start(args, **kwargs):
            proc = stack.enter_context(subprocess.Popen(args, **kwargs))
            stack.callback(proc.kill)
            return proc

        start([relay, "--dev", "-c", config])
        worker = start(["ip", "netns", "exec", "worker", probe, "serve-peer", url, workspace],
                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                       env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"})
        peer = endpoint_id(worker.stdout.readline())
        client = ["ip", "netns", "exec", "client", probe]
        request = uuid.uuid4().hex
        key = os.urandom(32)
        submit = start([*client, "submit-peer", url, peer, request], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        submit.stdin.write(key)
        submit.stdin.flush()
        identity = endpoint_id(submit.stdout.readline().decode())
        worker.stdin.write(identity + "\n")
        worker.stdin.flush()
        attempt = live_attempt(workspace)
        run("ip", "-n", "client", "link", "set", "peer0", "down")
        run("ip", "-n", "client", "route", "replace", "10.77.1.1/32", "via", "10.77.3.1")
        route = subprocess.check_output(["ip", "-n", "client", "route", "get", "10.77.1.1"], text=True)
        assert "dev peer1 src 10.77.3.2" in route
        submit.kill()
        submit.wait(timeout=5)
        assert live_attempt(workspace) == attempt
        (workspace / f"{attempt}.release").touch()
        reply = subprocess.check_output([*client, "lookup-peer", url, peer, request], input=key, timeout=65)
        summary = worker.communicate(timeout=65)[0].strip()
        assert worker.returncode == 0 and summary == "receipt_matched=true starts=1"
        task, = (workspace / "starts").read_text().splitlines()
        assert reply.decode().splitlines() == [f"id={identity}", f"receipt={task} 0"]
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            assert db.execute("SELECT kind FROM events WHERE attempt=? ORDER BY cursor", (attempt,)).fetchall() == [
                ("accepted",), ("started",), ("exited",)]
        print("Interface replaced during execution; original attempt exited; matching receipt and one start.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("relay", type=Path)
    parser.add_argument("probe", type=Path)
    parser.add_argument("--isolated", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.isolated:
        check(args.relay.resolve(), args.probe.resolve())
    else:
        run("unshare", "--mount", "--net", "--propagation", "private", sys.executable,
            __file__, args.relay.resolve(), args.probe.resolve(), "--isolated")
