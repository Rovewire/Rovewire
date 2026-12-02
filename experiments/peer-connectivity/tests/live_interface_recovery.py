"""Switch a requester's interface while its paired worker holds a running attempt."""

import argparse
import asyncio
import json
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
                rows = db.execute("SELECT attempt, kind, cursor FROM events ORDER BY cursor").fetchall()
            if len(rows) == 2 and [kind for _, kind, _ in rows] == ["accepted", "started"]:
                assert rows[0][0] == rows[1][0]
                return rows[1][0], rows[1][2]
        time.sleep(0.02)
    raise TimeoutError("worker did not reach its running barrier")


async def timed_lookup(command, key):
    process = await asyncio.create_subprocess_exec(
        *command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        env={**os.environ, "ROVEWIRE_TRACE_LOOKUP_CONNECT": "1"})
    try:
        process.stdin.write(key)
        await process.stdin.drain()
        process.stdin.close()
        output = bytearray()
        connected = arrived = None
        async for line in process.stdout:
            if line.rstrip() == b"lookup_connected":
                if connected is None:
                    connected = time.monotonic()
                continue
            if line.startswith(b"events="):
                arrived = time.monotonic()
            output.extend(line)
        if await process.wait() or connected is None or arrived is None or connected > arrived:
            raise RuntimeError("lookup exited without a successful event replay")
        return bytes(output), connected, arrived
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


def switch_interface():
    run("ip", "-n", "client", "link", "set", "peer0", "down")
    run("ip", "-n", "client", "route", "replace", "10.77.1.1/32", "via", "10.77.3.1")
    active_route = subprocess.check_output(["ip", "-n", "client", "route", "get", "10.77.1.1"], text=True)
    assert "dev peer1 src 10.77.3.2" in active_route


def wait_for_marker(path, client):
    deadline = time.monotonic() + 35
    while not path.exists():
        if client.poll() is not None:
            raise RuntimeError(f"requester exited before {path.name}")
        if time.monotonic() >= deadline:
            raise TimeoutError(f"requester did not reach {path.name}")
        time.sleep(0.025)


def check_stream(start, worker_command, client_command, route, workspace):
    worker = start([*worker_command, "serve-stream", route, workspace],
                   stdout=subprocess.PIPE, text=True,
                   env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1", "ROVEWIRE_STREAM_FIXTURE": "1"})
    peer = endpoint_id(worker.stdout.readline())
    label, _, encoded = worker.stdout.readline().strip().partition("=")
    if label != "requester_key" or len(encoded) != 64:
        raise ValueError("invalid fixture requester key")
    marker = workspace.parent / "reconnected"
    client = start([*client_command, "stream-events", route, peer, uuid.uuid4().hex, marker],
                   stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    client.stdin.write(bytes.fromhex(encoded))
    client.stdin.flush()
    wait_for_marker(marker.with_suffix(".gate"), client)
    attempt, cursor = live_attempt(workspace)
    assert cursor == 2
    switch_interface()
    marker.with_suffix(".go").touch()
    wait_for_marker(marker, client)
    assert live_attempt(workspace) == (attempt, cursor)
    (workspace / f"{attempt}.release").touch()
    lines = client.communicate(timeout=70)[0].decode().splitlines()
    assert client.returncode == 0
    assert {"final_cursor=3", "replayed_events=1", "gaps=0 duplicates=0 order=accepted,started,exited"} <= set(lines)
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
        events = db.execute("SELECT attempt, cursor, kind FROM events ORDER BY cursor").fetchall()
    assert events == [(attempt, 1, "accepted"), (attempt, 2, "started"), (attempt, 3, "exited")]
    assert len((workspace / "starts").read_text().splitlines()) == 1
    (workspace / "stop").touch()
    worker.communicate(timeout=15)
    assert worker.returncode == 0
    print("Requester resumed cursor 2 on the replacement interface; one exit event and one start.")


def check(relay, probe, stream):
    configure_handover_network()
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        workspace = Path(tmp) / "worker"
        workspace.mkdir()

        def start(args, **kwargs):
            proc = stack.enter_context(subprocess.Popen(args, **kwargs))
            stack.callback(proc.kill)
            return proc

        route = "10.77.1.1:19091"
        worker_prefix = []
        if relay:
            config = Path(tmp) / "relay.toml"
            config.write_text(f'http_bind_addr="{route}"\n')
            start([relay, "--dev", "-c", config])
            worker_prefix = ["ip", "netns", "exec", "worker"]
            route = f"http://{route}"
        client = ["ip", "netns", "exec", "client", probe]
        if stream:
            check_stream(start, [*worker_prefix, probe], client, route, workspace)
            return
        worker = start([*worker_prefix, probe, "serve-events", route, workspace],
                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                       env={**os.environ, "ROVEWIRE_WAIT_FOR_RELEASE": "1"})
        peer = endpoint_id(worker.stdout.readline())
        request = uuid.uuid4().hex
        key = os.urandom(32)
        submit = start([*client, "submit-peer", route, peer, request], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        submit.stdin.write(key)
        submit.stdin.flush()
        identity = endpoint_id(submit.stdout.readline().decode())
        worker.stdin.write(identity + "\n")
        worker.stdin.flush()
        attempt, cursor = live_attempt(workspace)
        switched = time.monotonic()
        switch_interface()
        submit.kill()
        submit.wait(timeout=5)
        assert live_attempt(workspace) == (attempt, cursor)
        (workspace / f"{attempt}.release").touch()
        command = [*client, "lookup-attempt-events", route, peer, request, str(cursor)]
        reply, connected, arrived = asyncio.run(asyncio.wait_for(timed_lookup(command, key), timeout=65))
        replay_seconds = arrived - switched
        summary = worker.communicate(timeout=65)[0].strip()
        assert worker.returncode == 0 and summary == "receipt_matched=true starts=1"
        task, = (workspace / "starts").read_text().splitlines()
        identity_line, receipt_line, attempt_line, events_line = reply.decode().splitlines()
        assert [identity_line, receipt_line] == [f"id={identity}", f"receipt={task} 0"]
        assert attempt_line == f"attempt={attempt}"
        assert events_line.startswith("events=")
        assert json.loads(events_line[7:]) == [{"attempt": attempt, "cursor": cursor + 1, "kind": "exited"}]
        decoder = Path(__file__).resolve().parents[2] / "dsh-host-probe" / "lookup-receipt.js"
        checkpoint = {"requesterId": identity, "taskId": task, "attemptId": attempt, "cursor": cursor}
        decoded = subprocess.check_output(
            ["node", "--input-type=module", "-e", """
                import { readFileSync } from 'node:fs'
                const { decodeRecoveredEvents } = await import(process.argv[1])
                const checkpoint = JSON.parse(process.argv[2])
                console.log(JSON.stringify(decodeRecoveredEvents(readFileSync(0, 'utf8'), checkpoint)))
            """, decoder.as_uri(), json.dumps(checkpoint)],
            input=reply, timeout=10,
        )
        assert json.loads(decoded) == {
            "receipt": {"taskId": task, "state": "exited", "exitCode": 0},
            "events": [{"attempt": attempt, "cursor": cursor + 1, "kind": "exited"}],
        }
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
            assert db.execute("SELECT kind FROM events WHERE attempt=? ORDER BY cursor", (attempt,)).fetchall() == [
                ("accepted",), ("started",), ("exited",)]
        print(f"Interface replaced during execution; cursor {cursor} resumed at {cursor + 1}; "
              f"first lookup connection after {connected - switched:.3f}s; "
              f"validated event line observed after {replay_seconds:.3f}s; one start.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("relay", type=Path, nargs="?", help="relay executable for relayed runs")
    parser.add_argument("--direct", action="store_true", help="use direct UDP without a relay")
    parser.add_argument("--stream", action="store_true", help="keep the requester process alive across handover")
    parser.add_argument("probe", type=Path)
    parser.add_argument("--isolated", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.direct == bool(args.relay):
        parser.error("provide either a relay executable or --direct")
    relay = args.relay.resolve() if args.relay else None
    if args.isolated:
        check(relay, args.probe.resolve(), args.stream)
    else:
        run("unshare", "--mount", "--net", "--propagation", "private", sys.executable,
            __file__, *([relay] if relay else ["--direct"]), args.probe.resolve(), "--isolated",
            *(["--stream"] if args.stream else []))
