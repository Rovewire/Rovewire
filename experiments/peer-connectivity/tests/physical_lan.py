"""R0 cross-device LAN qualification: physical ARM64 phone and a WSL worker.

The worker and the private relay run on the workstation's WSL instance. The
requester is a physical Android phone attached over ADB and reachable on the
same LAN. Direct runs dial the phone's WLAN address without any tunnel. Relay
runs carry the phone leg through an ADB reverse tunnel and a loopback TCP
forwarder to the NAT-mode WSL relay; the worker always dials the relay directly.

No real private address is committed: the phone address and ADB serial come from
the environment, and evidence records only loopback addresses and redacted
topology labels.

Usage from the repository root on the Windows host:

    set ROVEWIRE_ADB_SERIAL=<phone serial>
    set ROVEWIRE_PHONE_LAN_IP=<phone WLAN address>
    python experiments/peer-connectivity/tests/physical_lan.py         --worker-wsl target/debug/examples/relayed_grants         --android target/aarch64-linux-android/debug/examples/relayed_grants         --relay-wsl /path/to/iroh-relay         --report evidence.json

--worker-wsl and --relay-wsl are WSL paths; --android is a Windows path.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid

from mumu_harness import (device_paths, install_binary, install_probe, push_bytes, remove_probe,
                          remove_reverse, reverse, shell)
from restarted_requester import endpoint_id
from mumu_receipt_ladder import lines_of, field

WSL = ["wsl", "-d", "Ubuntu", "--", "bash", "-c"]
RELAY_PORT = 19101
GATEWAY_PORT = 19102
METRICS_PORT = 19103
PLAIN_PORT = 19104
DIRECT_PORT = 19110
PROBE = "relayed_grants"
SERIAL = os.environ.get("ROVEWIRE_ADB_SERIAL", "")
PHONE_IP = os.environ.get("ROVEWIRE_PHONE_LAN_IP", "")
FAULT_GATEWAY = os.environ.get(
    "ROVEWIRE_FAULT_GATEWAY",
    str(Path(__file__).resolve().parents[2] / "fault-gateway" / "fault_gateway.py"))


def wsl(command, timeout=120):
    return subprocess.run(WSL + [command], capture_output=True, timeout=timeout)


def wsl_path(path):
    result = wsl(f"wslpath -a {shlex.quote(str(path))}")
    if result.returncode:
        raise RuntimeError(f"wslpath failed for {path}: {result.stderr.decode()}")
    return result.stdout.decode().strip().splitlines()[-1]


def wsl_popen(command):
    return subprocess.Popen(WSL + [command], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def wsl_worker(binary, directory, mode, route, root, extra_env=""):
    """Start one worker process in WSL; the workspace itself is a DrvFS directory."""
    workspace = wsl_path(directory)
    env = ""
    if not extra_env.startswith("PLAIN_RELAY "):
        env = f"ROVEWIRE_RELAY_CA_DER={shlex.quote(wsl_path(root / 'root.der'))} "
    extra_env = extra_env.removeprefix("PLAIN_RELAY ")
    command = (f"cd {shlex.quote(workspace)} && {env}{extra_env}"
               f"exec {shlex.quote(binary)} {mode} {shlex.quote(route)} {shlex.quote(workspace)}")
    return wsl_popen(command)


def device_command(paths, arguments, key_file=None, ca=True, env=""):
    prefix = f"ROVEWIRE_RELAY_CA_DER={shlex.quote(paths['ca'])} " if ca else ""
    command = (f"cd {shlex.quote(paths['dir'])} && {env}{prefix}"
               f"./{PROBE} {shlex.join(map(str, arguments))}")
    if key_file is not None:
        command += f" < {shlex.quote(key_file)}"
    return command


def device_popen(paths, arguments, key_file=None, ca=True, env="", interactive=False):
    return subprocess.Popen(
        ["adb", "-s", SERIAL, "shell", device_command(paths, arguments, key_file, ca, env)],
        stdin=subprocess.PIPE if interactive else subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def device_run(paths, arguments, key_file=None, ca=True, env="", timeout=180):
    return subprocess.run(
        ["adb", "-s", SERIAL, "shell", device_command(paths, arguments, key_file, ca, env)],
        capture_output=True, timeout=timeout)


def stop_process(process):
    if process.poll() is None:
        process.kill()
        process.wait(timeout=10)


class Forwarder:
    """Loopback TCP forwarder so ADB reverse reaches the NAT-mode WSL relay."""

    def __init__(self, listen_port, target_host, target_port):
        self.target = (target_host, target_port)
        self.server = socket.socket()
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind(("127.0.0.1", listen_port))
        self.server.listen()
        self.running = True
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while self.running:
            try:
                client, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self._pipe, args=(client,), daemon=True).start()

    def _pipe(self, client):
        try:
            upstream = socket.create_connection(self.target, timeout=10)
        except OSError:
            client.close()
            return

        def relay(source, destination):
            try:
                while True:
                    data = source.recv(65536)
                    if not data:
                        break
                    destination.sendall(data)
            except OSError:
                pass
            finally:
                for sock in (source, destination):
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass

        threading.Thread(target=relay, args=(upstream, client), daemon=True).start()
        relay(client, upstream)

    def stop(self):
        self.running = False
        self.server.close()


class WslRelay:
    """Private iroh relay inside WSL; certificates come from WSL openssl."""

    def __init__(self, binary, directory, port=RELAY_PORT):
        self.binary = binary
        self.directory = Path(directory)
        self.port = port
        self.process = None
        self.wsl_address = None

    @property
    def root_der(self):
        return self.directory / "root.der"

    def url(self, port=None):
        return f"https://127.0.0.1:{port or self.port}"

    def plain_url(self):
        return f"http://127.0.0.1:{PLAIN_PORT}"

    def counters(self):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://{self.wsl_address}:{METRICS_PORT}/metrics", timeout=3) as response:
            lines = response.read().decode().splitlines()
        values = {}
        for line in lines:
            fields = line.split()
            if fields and fields[0] in ("relayserver_bytes_sent_total", "relayserver_bytes_recv_total"):
                values[fields[0]] = int(fields[1])
        return values

    def start(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        self.wsl_address = wsl("hostname -I").stdout.decode().split()[0]
        directory = wsl_path(self.directory)
        certs = (
            "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Relay-test-root "
            "-keyout ca.key -out ca.pem && "
            "openssl req -new -newkey rsa:2048 -nodes -subj /CN=Relay -keyout default.key "
            "-out leaf.csr && "
            "printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > extensions && "
            "openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 "
            "-extfile extensions -out default.crt && "
            "openssl x509 -in ca.pem -outform DER -out root.der")
        result = wsl(f"cd {shlex.quote(directory)} && {certs}")
        if result.returncode:
            raise RuntimeError(f"certificate generation failed: {result.stderr.decode()}")
        (self.directory / "relay.toml").write_text(
            f'http_bind_addr="0.0.0.0:{PLAIN_PORT}"\n'
            "enable_quic_addr_discovery=false\n"
            f'enable_metrics=true\nmetrics_bind_addr="0.0.0.0:{METRICS_PORT}"\n'
            '[tls]\ncert_mode="Manual"\n'
            f'https_bind_addr="0.0.0.0:{self.port}"\n')
        self.log = (self.directory / "relay.log").open("w")
        self.process = subprocess.Popen(
            WSL + [f"cd {shlex.quote(directory)} && exec {shlex.quote(self.binary)} -c relay.toml"],
            stdout=self.log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            try:
                with socket.create_connection((self.wsl_address, self.port), timeout=1):
                    return self
            except OSError:
                if self.process.poll() is not None:
                    raise RuntimeError("relay exited early")
                time.sleep(0.1)
        raise TimeoutError("relay did not start")

    def stop(self):
        if self.process is None:
            return
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.process = None
        self.log.close()


def read_db(directory):
    with sqlite3.connect(Path(directory) / "worker.sqlite") as database:
        tasks = database.execute("SELECT request, task, exit_code FROM tasks").fetchall()
        events = database.execute("SELECT cursor, kind FROM events ORDER BY cursor").fetchall()
        tables = {row[0] for row in database.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        attempts = (database.execute("SELECT attempt, task FROM attempts").fetchall()
                    if "attempts" in tables else [])
    starts_file = Path(directory) / "starts"
    starts = starts_file.read_text().splitlines() if starts_file.exists() else []
    return {"tasks": tasks, "events": events, "attempts": attempts, "starts": starts}


def direct_run(binary, paths, root, exit_code):
    """Phone listens on WLAN; the WSL worker dials it without any tunnel."""
    directory = root / f"direct-{exit_code}"
    directory.mkdir()
    env = ("ROVEWIRE_FAIL_PROJECT_TEST=1 " if exit_code else "") + f"ROVEWIRE_EXPECT_EXIT={exit_code} "
    worker = wsl_popen(
        f"cd {shlex.quote(wsl_path(directory))} && {env}"
        f"exec {shlex.quote(binary)} direct-contention {PHONE_IP}:{DIRECT_PORT} "
        f"{shlex.quote(wsl_path(directory))}")
    requester = device_popen(paths, ["direct-contention", f"0.0.0.0:{DIRECT_PORT}"],
                             env=f"ROVEWIRE_EXPECT_EXIT={exit_code} ", interactive=True)
    try:
        worker_id = endpoint_id(worker.stdout.readline())
        requester_id = endpoint_id(requester.stdout.readline().decode().strip())
        requester.stdin.write((worker_id + "\n").encode())
        requester.stdin.flush()
        worker.stdin.write(requester_id + "\n")
        worker.stdin.flush()
        out, err = requester.communicate(timeout=120)
        worker_out, worker_err = worker.communicate(timeout=120)
        lines = lines_of(out)
        summary = next((line for line in lines if line.startswith("route=direct")), None)
        worker_summary = next((line for line in lines_of(worker_out.encode())
                               if line.startswith("starts=")), None)
        db = read_db(directory)
        passed = (summary is not None and worker_summary == f"starts=1 exit={exit_code}"
                  and len(db["starts"]) == 1 and len(db["tasks"]) == 1
                  and db["tasks"][0][2] == exit_code
                  and [kind for _, kind in db["events"]] == ["accepted", "started", "exited"])
        return {"scenario": f"direct-exit-{exit_code}", "route": "direct", "passed": passed,
                "requester_summary": summary, "worker_summary": worker_summary,
                "request_id": db["tasks"][0][0] if db["tasks"] else None,
                "task_id": db["tasks"][0][1] if db["tasks"] else None,
                "attempt_ids": [a for a, _ in db["attempts"]],
                "exit_code": exit_code, "worker_starts": len(db["starts"]),
                "event_cursors": db["events"],
                "requester_stderr": err.decode(errors="replace").strip(),
                "worker_stderr": worker_err.strip()}
    finally:
        stop_process(worker)
        stop_process(requester)


def relay_cycle(binary, paths, relay_url, directory, root, timeout, fail=False):
    """Lost acceptance reply, requester process exit, then lookup by the same key."""
    directory.mkdir(parents=True)
    extra = "ROVEWIRE_FAIL_PROJECT_TEST=1 " if fail else ""
    worker = wsl_worker(binary, directory, "serve-events", relay_url, root, extra)
    key = os.urandom(32)
    request = uuid.uuid4().hex
    try:
        worker_id = endpoint_id(worker.stdout.readline())
        key_file = push_bytes(paths, key, f"key-{request}")
        submitted = time.monotonic()
        submit = device_popen(paths, ["submit-peer", relay_url, worker_id, request], key_file)
        try:
            identity_line = submit.stdout.readline().decode(errors="replace").strip()
            if not identity_line.startswith("id="):
                rest = submit.stdout.read()
                raise RuntimeError(f"submit-peer produced no identity: {identity_line!r} "
                                   f"{rest!r} {submit.stderr.read()!r}")
            worker.stdin.write(endpoint_id(identity_line) + "\n")
            worker.stdin.flush()
            output, errors = submit.communicate(timeout=timeout)
        finally:
            stop_process(submit)
        submit_ms = (time.monotonic() - submitted) * 1000
        submit_lines = lines_of(output)
        if field(submit_lines, "submission_reply_lost=") != "true":
            raise RuntimeError(f"unexpected submission result: {submit_lines} "
                               f"{errors.decode(errors='replace')}")
        identity = identity_line.split("=", 1)[1]

        looked_up = time.monotonic()
        receipt = None
        record = None
        for _ in range(3):
            lookup = device_run(paths, ["lookup-task-record", relay_url, worker_id, request],
                                key_file, timeout=timeout)
            lookup_lines = lines_of(lookup.stdout)
            receipt = field(lookup_lines, "receipt=")
            record = field(lookup_lines, "record=")
            if receipt is not None and receipt != "not_found":
                break
            time.sleep(0.2)
        recovery_ms = (time.monotonic() - looked_up) * 1000
        summary, worker_errors = worker.communicate(timeout=timeout)
        db = read_db(directory)
        expected = 17 if fail else 0
        task, code = receipt.split()
        passed = (summary.strip() == "receipt_matched=true starts=1"
                  and len(db["tasks"]) == 1 and db["tasks"][0][0] == request
                  and db["tasks"][0][2] == expected and db["starts"] == [task]
                  and [kind for _, kind in db["events"]] == ["accepted", "started", "exited"]
                  and int(code) == expected
                  and field(lookup_lines, "id=") == identity)
        record_value = json.loads(record) if record else None
        return {"scenario": "relay-lost-reply-exit-17" if fail else "relay-lost-reply-exit-0",
                "passed": passed, "request_id": request, "requester_identity": identity,
                "worker_id": worker_id, "task_id": task, "receipt": receipt,
                "exit_code": int(code), "task_record": record_value,
                "submission_digest": record_value.get("submission_digest") if record_value else None,
                "attempt_id": record_value.get("attempt") if record_value else None,
                "worker_starts": len(db["starts"]), "event_cursors": db["events"],
                "submit_ms": submit_ms, "recovery_ms": recovery_ms,
                "worker_stderr": worker_errors.strip()}, {"key": key, "request": request}
    finally:
        stop_process(worker)


def restarted_checks(binary, paths, relay_url, directory, root, original, context, timeout):
    """A fresh worker process reopens the persisted store. The original requester
    identity then runs a record lookup, a same-input retry, a conflicting retry and
    an unauthorized submission against the consumed single-use grant."""
    stop = Path(directory) / "stop"
    if stop.exists():
        stop.unlink()
    worker = wsl_worker(binary, directory, "serve-restart", relay_url, root)
    request = context["request"]
    key_file = push_bytes(paths, context["key"], f"key-{request}")
    try:
        restarted_worker_id = endpoint_id(worker.stdout.readline())
        worker.stdin.write(original["requester_identity"] + "\n")
        worker.stdin.flush()
        lookup = device_run(paths, ["lookup-task-record", relay_url, restarted_worker_id, request],
                            key_file, timeout=timeout)
        lookup_lines = lines_of(lookup.stdout)
        lookup_err = lookup.stderr.decode(errors="replace").strip()
        receipt = field(lookup_lines, "receipt=")
        record = field(lookup_lines, "record=")

        control = None
        if receipt is None:
            # Isolate the phone leg: run the same lookup from the WSL host itself.
            key_path = Path(directory) / "control-key"
            key_path.write_bytes(context["key"])
            control = wsl(f"cd {shlex.quote(wsl_path(directory))} && "
                          f"ROVEWIRE_RELAY_CA_DER={shlex.quote(wsl_path(root / 'root.der'))} "
                          f"{shlex.quote(binary)} lookup-task-record {shlex.quote(relay_url)} "
                          f"{restarted_worker_id} {request} < control-key", timeout=timeout)
            print("CONTROL LOOKUP", control.returncode, control.stdout.decode(),
                  control.stderr.decode(), flush=True)
            try:
                with socket.create_connection(("127.0.0.1", RELAY_PORT), timeout=3):
                    print("forwarder accepts", flush=True)
            except OSError as error:
                print("forwarder dead", error, flush=True)
            reverse_list = subprocess.run(["adb", "-s", SERIAL, "reverse", "--list"],
                                          capture_output=True, timeout=30)
            print("adb reverse", reverse_list.stdout.decode(), flush=True)

        retry = device_run(paths, ["submit-retry", relay_url, restarted_worker_id, request],
                           key_file, timeout=timeout)
        retry_lines = lines_of(retry.stdout)

        conflict = device_run(paths, ["submit-conflict", relay_url, restarted_worker_id, request],
                              key_file, timeout=timeout)
        conflict_lines = lines_of(conflict.stdout)

        foreign_request = uuid.uuid4().hex
        foreign_key = push_bytes(paths, context["key"], f"key-{foreign_request}")
        denied = device_run(paths, ["submit-retry", relay_url, restarted_worker_id, foreign_request],
                            foreign_key, timeout=timeout)
        denied_lines = lines_of(denied.stdout)

        stop.touch()
        # One final lookup releases the restarted worker's accept loop.
        final = device_run(paths, ["lookup-peer", relay_url, restarted_worker_id, request],
                           key_file, timeout=timeout)
        summary, worker_errors = worker.communicate(timeout=timeout)
        db = read_db(directory)
        same_receipt = (field(retry_lines, "receipt=") == original["receipt"]
                        and field(retry_lines, "submit_receipt=") == original["receipt"]
                        and field(retry_lines, "duplicate_receipt=") == original["receipt"]
                        and field(retry_lines, "same_task=") == "true")
        denied_ok = (field(denied_lines, "submit_receipt=") == "denied"
                     and field(denied_lines, "duplicate_receipt=") == "denied")
        passed = (receipt == original["receipt"] and json.loads(record) == original["task_record"]
                  and same_receipt
                  and field(conflict_lines, "submission_reply=") == "conflict"
                  and denied_ok and len(db["starts"]) == 1 and len(db["tasks"]) == 1)
        return {"scenario": "relay-worker-restart-retry-conflict-denied",
                "passed": passed, "receipt_after_restart": receipt,
                "retry_same_receipt": same_receipt,
                "conflict_reply": field(conflict_lines, "submission_reply="),
                "unauthorized_replies": [field(denied_lines, "submit_receipt="),
                                         field(denied_lines, "duplicate_receipt=")],
                "worker_starts": len(db["starts"]),
                "worker_summary": summary.strip(),
                "lookup_stderr": lookup_err,
                "retry_stderr": retry.stderr.decode(errors="replace").strip(),
                "conflict_stderr": conflict.stderr.decode(errors="replace").strip(),
                "denied_stderr": denied.stderr.decode(errors="replace").strip(),
                "restart_lookup_lines": lookup_lines, "retry_lines": retry_lines,
                "denied_lines": denied_lines,
                "worker_stderr": worker_errors.strip()}
    finally:
        stop_process(worker)


def stream_events(binary, paths, relay_url, directory, root, timeout=120):
    """Live cursor streaming: accepted/started, drop, resume, replayed exit."""
    directory.mkdir(parents=True)
    request = uuid.uuid4().hex
    worker = wsl_worker(binary, directory, "serve-stream", relay_url, root,
                        "ROVEWIRE_WAIT_FOR_RELEASE=1 ")
    try:
        worker_id = endpoint_id(worker.stdout.readline())
        key = bytes.fromhex(worker.stdout.readline().strip().split("=", 1)[1])
        shell(f"rm -f {paths['marker']}", check=False)
        started = time.monotonic()
        key_file = push_bytes(paths, key, f"key-{request}")
        device = device_popen(paths, ["stream-events", relay_url, worker_id, request,
                                      paths["marker"]], key_file)
        released = False
        try:
            deadline = time.monotonic() + timeout
            gated = False
            while time.monotonic() < deadline:
                probe = shell(f"test -f {paths['marker']} && echo ready", check=False)
                if b"ready" in probe.stdout:
                    break
                if not gated:
                    gate = shell(f"test -f {paths['gate']} && echo gated", check=False)
                    if b"gated" in gate.stdout:
                        # Cursor committed: allow the requester to reconnect.
                        shell(f"touch {paths['go']}")
                        gated = True
                time.sleep(0.05)
            else:
                detail = "still running"
                if device.poll() is not None:
                    detail = repr(device.stderr.read())
                stop_process(worker)
                detail += " worker: " + repr(worker.stderr.read())
                raise RuntimeError("requester never committed its cursor: " + detail)
            with sqlite3.connect(directory / "worker.sqlite") as database:
                attempt = database.execute(
                    "SELECT attempts.attempt FROM attempts JOIN tasks USING (task) "
                    "WHERE request = ?", (request,)).fetchone()[0]
            (directory / f"{attempt}.release").touch()
            released = True
            output, errors = device.communicate(timeout=timeout)
        finally:
            stop_process(device)
        elapsed = (time.monotonic() - started) * 1000
        lines = lines_of(output)
        (directory / "stop").touch()
        summary, worker_errors = worker.communicate(timeout=60)
        db = read_db(directory)
        receipt = field(lines, "receipt=")
        passed = (field(lines, "initial_events=") == "2"
                  and field(lines, "initial_cursor=") == "2"
                  and field(lines, "replayed_events=") == "1"
                  and field(lines, "final_cursor=") == "3"
                  and "gaps=0 duplicates=0 order=accepted,started,exited" in lines
                  and len(db["starts"]) == 1 and receipt is not None
                  and db["starts"] == [receipt.split()[0]]
                  and [kind for _, kind in db["events"]] == ["accepted", "started", "exited"])
        return {"scenario": "relay-event-cursor-replay", "passed": passed,
                "request_id": request, "attempt_id": attempt,
                "initial_events": field(lines, "initial_events="),
                "initial_cursor": field(lines, "initial_cursor="),
                "final_cursor": field(lines, "final_cursor="),
                "replayed_events": field(lines, "replayed_events="),
                "receipt": receipt, "worker_starts": len(db["starts"]),
                "connections": field(summary.splitlines(), "stream_connections="),
                "device_lines": lines, "elapsed_ms": elapsed, "released": released,
                "worker_stderr": worker_errors.strip()}
    finally:
        stop_process(worker)


def checkpoint_resume(lines):
    """Require exactly one range summary for the 4 MiB reconnect fixture."""
    expected = "resumed_offset=70001 resumed_bytes=4124303"
    summaries = [line for line in lines if line.startswith("resumed_offset=")]
    return summaries == [expected]


def integrity_rejection(exit_code, errors, lines, entries):
    """Accept only a completed transfer rejected by the artifact verifier."""
    return (exit_code != 0 and checkpoint_resume(lines)
            and "Error: report integrity mismatch" in errors.splitlines()
            and entries == [".report-receiver.lock"])


def report_transfer(binary, paths, relay_url, directory, root, timeout=300, plain=False,
                    worker_route=None):
    """4 MiB report: interrupt at the checkpoint, resume, verify and publish."""
    directory.mkdir(parents=True)
    extra = ("PLAIN_RELAY " if plain else "") + "ROVEWIRE_LARGE_REPORT=1 "
    worker = wsl_worker(binary, directory, "serve-report", worker_route or relay_url, root, extra)
    request = uuid.uuid4().hex
    key = os.urandom(32)
    report_dir = f"{paths['dir']}/report-{request}"
    try:
        worker_id = endpoint_id(worker.stdout.readline())
        key_file = push_bytes(paths, key, f"key-{request}")
        shell(f"mkdir -p {report_dir}")
        # serve-report expects the submission whose acceptance reply is lost first.
        submit = device_popen(paths, ["submit-peer", relay_url, worker_id, request],
                              key_file, ca=not plain)
        try:
            identity_line = submit.stdout.readline().decode(errors="replace").strip()
            worker.stdin.write(endpoint_id(identity_line) + "\n")
            worker.stdin.flush()
            submit_output, submit_errors = submit.communicate(timeout=timeout)
        finally:
            stop_process(submit)
        if field(lines_of(submit_output), "submission_reply_lost=") != "true":
            raise RuntimeError(f"report submission failed: {submit_output!r} {submit_errors!r}")
        if not plain:
            staged = device_run(paths, ["checkpoint-report", relay_url, worker_id, request, report_dir],
                                key_file, ca=True, timeout=timeout)
            if staged.returncode or lines_of(staged.stdout).count("checkpoint_bytes=70001") != 1:
                raise RuntimeError("first requester did not commit the report checkpoint")
        mode = "fetch-report" if plain else "resume-report"
        fetch = device_run(paths, [mode, relay_url, worker_id, request, report_dir],
                           key_file, ca=not plain, timeout=timeout)
        lines = lines_of(fetch.stdout)
        errors = fetch.stderr.decode(errors="replace")
        verified_line = next((line for line in lines if line.startswith("verified_bytes=")), None)
        digest = verified_line.split("sha256=")[1] if verified_line and "sha256=" in verified_line else None
        listing = shell(f"ls -A {report_dir}").stdout.decode().split()
        published = [name for name in listing if len(name) == 64]
        result = {"scenario": "relay-report-resume" if not plain else "relay-report-corrupt",
                  "request_id": request, "device_lines": lines,
                  "device_stderr": errors.strip(), "device_exit": fetch.returncode,
                  "resumed_offset": field(lines, "resumed_offset="),
                  "resumed_bytes": None, "verified_line": verified_line,
                  "published_files": published}
        resume_line = next((line for line in lines if line.startswith("resumed_offset=")), None)
        if resume_line and " resumed_bytes=" in resume_line:
            result["resumed_bytes"] = resume_line.split("resumed_bytes=")[1]
            result["resumed_offset"] = resume_line.split()[0].split("=")[1]
        if plain:
            # Corrupted payload: the requester must fail verification and publish nothing.
            result["passed"] = integrity_rejection(fetch.returncode, errors, lines, listing)
            stop_process(worker)
            return result, None
        summary, worker_errors = worker.communicate(timeout=timeout)
        db = read_db(directory)
        passed = (fetch.returncode == 0 and checkpoint_resume(lines) and digest and published == [digest]
                  and worker.returncode == 0 and checkpoint_resume(summary.splitlines())
                  and len(db["starts"]) == 1 and summary.splitlines().count("receipt_matched=true starts=1") == 1)
        # Independent digest comparison against the worker's original report.
        worker_report = next(directory.glob("*.json"), None)
        local = directory / "published.json"
        pull = subprocess.run(["adb", "-s", SERIAL, "pull", f"{report_dir}/{digest}", str(local)],
                              capture_output=True, timeout=120)
        phone_digest = hashlib.sha256(local.read_bytes()).hexdigest() if local.exists() else None
        worker_digest = (hashlib.sha256(worker_report.read_bytes()).hexdigest()
                         if worker_report else None)
        passed = passed and phone_digest == digest == worker_digest
        result.update({"passed": bool(passed), "report_sha256": digest,
                       "phone_file_sha256": phone_digest, "worker_file_sha256": worker_digest,
                       "worker_starts": len(db["starts"]), "task_id": db["tasks"][0][1],
                       "receipt": field(lines, "receipt="),
                       "worker_summary": summary.strip(),
                       "worker_stderr": worker_errors.strip()})
        return result, None
    finally:
        stop_process(worker)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker-wsl", required=True, help="WSL path of relayed_grants")
    parser.add_argument("--android", type=Path, required=True, help="Windows path of the ARM64 probe")
    parser.add_argument("--relay-wsl", required=True, help="WSL path of iroh-relay")
    parser.add_argument("--report", type=Path, default=None)
    parser.add_argument("--timeout", type=float, default=180)
    scenarios = ("direct", "relay", "stream", "report", "corrupt")
    parser.add_argument("--scenarios", nargs="+", choices=scenarios, default=scenarios)
    arguments = parser.parse_args()
    if not SERIAL or not PHONE_IP:
        raise SystemExit("set ROVEWIRE_ADB_SERIAL and ROVEWIRE_PHONE_LAN_IP")

    root = Path(tempfile.mkdtemp(prefix="rovewire-physical-lan-"))
    relay = WslRelay(arguments.relay_wsl, root / "relay").start()
    (root / "root.der").write_bytes(relay.root_der.read_bytes())
    records = []
    forwarder = None
    try:
        paths = install_probe(arguments.android, root / "root.der")
        install_binary(paths, arguments.android, PROBE)
        installed = shell(f"ls -l {paths['dir']}").stdout.decode().strip()
        print(f"device probe: {installed}", flush=True)
        if "direct" in arguments.scenarios:
            for code in (0, 17):
                records.append(direct_run(arguments.worker_wsl, paths, root, code))
                print(json.dumps({k: records[-1].get(k) for k in ("scenario", "passed")}), flush=True)
        relay_scenarios = [s for s in arguments.scenarios if s != "direct"]
        if relay_scenarios:
            forwarder = Forwarder(RELAY_PORT, relay.wsl_address, RELAY_PORT)
            reverse(RELAY_PORT, RELAY_PORT)
        if "relay" in arguments.scenarios:
            for fail in (False, True):
                before = relay.counters()
                directory = root / ("relay-failed" if fail else "relay-passed")
                record, context = relay_cycle(arguments.worker_wsl, paths, relay.url(),
                                              directory, root, arguments.timeout, fail)
                restart = restarted_checks(arguments.worker_wsl, paths, relay.url(), directory,
                                           root, record, context, arguments.timeout)
                after = relay.counters()
                delta = {key: after.get(key, 0) - before.get(key, 0) for key in before}
                record["relay_bytes_with_restart"] = delta
                records.append(record)
                records.append(restart)
                print(json.dumps({"scenario": record["scenario"], "passed": record["passed"],
                                  "restart_passed": restart["passed"]}), flush=True)
                print("RESTART DETAIL " + json.dumps(restart), flush=True)
        if "stream" in arguments.scenarios:
            before = relay.counters()
            record = stream_events(arguments.worker_wsl, paths, relay.url(),
                                   root / "stream", root, arguments.timeout)
            after = relay.counters()
            record["relay_bytes"] = {key: after.get(key, 0) - before.get(key, 0) for key in before}
            records.append(record)
            print(json.dumps({"scenario": record["scenario"], "passed": record["passed"]}), flush=True)
        if "report" in arguments.scenarios:
            before = relay.counters()
            record, _ = report_transfer(arguments.worker_wsl, paths, relay.url(),
                                        root / "report", root, arguments.timeout)
            after = relay.counters()
            record["relay_bytes"] = {key: after.get(key, 0) - before.get(key, 0) for key in before}
            records.append(record)
            print(json.dumps({"scenario": record["scenario"], "passed": record["passed"]}), flush=True)
        if "corrupt" in arguments.scenarios:
            remove_reverse(RELAY_PORT)
            if forwarder:
                forwarder.stop()
            gateway_dir = root / "gateway"
            gateway_dir.mkdir()
            telemetry = gateway_dir / "telemetry.json"
            gateway = subprocess.Popen(
                [sys.executable, "-B", FAULT_GATEWAY,
                 "--listen", f"0.0.0.0:{GATEWAY_PORT}",
                 "--upstream", f"{relay.wsl_address}:{PLAIN_PORT}",
                 "--profile", "L0-Baseline", "--seed", "20251130",
                 "--corrupt-mode", "flip", "--corrupt-prob", "0.0005",
                 "--corrupt-direction", "down",
                 "--telemetry-file", str(telemetry), "--log-level", "warning"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(1.0)
            reverse(RELAY_PORT, GATEWAY_PORT)
            try:
                record, _ = report_transfer(arguments.worker_wsl, paths,
                                            f"http://127.0.0.1:{RELAY_PORT}",
                                            root / "corrupt", root, arguments.timeout, plain=True,
                                            worker_route=relay.plain_url())
                record["gateway_telemetry"] = (json.loads(telemetry.read_text())
                                               if telemetry.is_file() else None)
                records.append(record)
                print(json.dumps({"scenario": record["scenario"], "passed": record["passed"]}), flush=True)
            finally:
                remove_reverse(RELAY_PORT)
                gateway.terminate()
                try:
                    gateway.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    gateway.kill()
    finally:
        remove_reverse(RELAY_PORT)
        if forwarder:
            forwarder.stop()
        # Scope cleanup to this run's workspace and device directory only.
        wsl(f"pkill -f {shlex.quote(wsl_path(root))} || true", timeout=30)
        shell(f"pkill -f {device_paths()['dir']} || true", check=False)
        remove_probe()
        relay.stop()

    document = {"topology": {"worker": "WSL2 on the Windows workstation (x86_64 Linux)",
                             "requester": "physical ARM64 Android phone over WLAN and ADB",
                             "direct": "worker dials the phone WLAN address, no tunnel",
                             "relay": "phone leg via ADB reverse plus loopback forwarder; "
                                      "worker dials the WSL relay directly",
                             "relay_url": relay.url()},
                "records": records}
    text = json.dumps(document, indent=2, sort_keys=True)
    if arguments.report:
        arguments.report.write_text(text + "\n")
    passed = all(record.get("passed") for record in records)
    print(json.dumps({"scenarios": len(records), "passed": passed}))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
