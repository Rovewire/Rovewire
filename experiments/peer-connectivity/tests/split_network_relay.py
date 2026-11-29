"""Exercise two disconnected Linux peer networks through one private relay."""

import argparse
from contextlib import ExitStack
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError

from isolated_relay import counters
from private_relay_tls import make_certificates


def run(*args):
    subprocess.run(args, check=True)


def configure_peer(name, subnet):
    link = f"relay{subnet}"
    run("ip", "netns", "add", name)
    run("ip", "link", "add", link, "type", "veth", "peer", "name", "peer0", "netns", name)
    run("ip", "addr", "add", f"10.77.{subnet}.1/30", "dev", link)
    run("ip", "link", "set", link, "up")
    run("ip", "-n", name, "addr", "add", f"10.77.{subnet}.2/30", "dev", "peer0")
    run("ip", "-n", name, "link", "set", "peer0", "up")
    run("ip", "-n", name, "link", "set", "lo", "up")


def exercise(relay, probe, https):
    if os.path.samefile("/proc/self/ns/mnt", "/proc/1/ns/mnt"):
        raise RuntimeError("expected a private mount namespace")
    if socket.if_nameindex() != [(1, "lo")]:
        raise RuntimeError("expected a fresh network namespace")
    # Keep named namespace handles and their mounts private to this invocation.
    run("mount", "-t", "tmpfs", "tmpfs", "/run")
    Path("/run/netns").mkdir()
    run("ip", "link", "set", "lo", "up")
    configure_peer("peer-a", 1)
    configure_peer("peer-b", 2)
    run("ip", "-n", "peer-b", "route", "add", "10.77.1.1/32", "via", "10.77.2.1")
    for peer, other in [("peer-a", "10.77.2.2"), ("peer-b", "10.77.1.2")]:
        # Local relay access must work without a route to the other peer or the Internet.
        for destination in (other, "192.0.2.1", "2001:db8::1"):
            route = subprocess.run(["ip", "-n", peer, "route", "get", destination], capture_output=True)
            if route.returncode == 0 or b"Network is unreachable" not in route.stderr:
                raise RuntimeError(f"unexpected route from {peer} to {destination}: {route}")

    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        config = Path(tmp) / "relay.toml"
        address = "10.77.1.1"
        env = os.environ.copy()
        if https:
            make_certificates(Path(tmp), address)
            env["ROVEWIRE_RELAY_CA_DER"] = str(Path(tmp) / "root.der")
            url = f"https://{address}:19091"
            settings = ('http_bind_addr="127.0.0.1:19090"\nenable_quic_addr_discovery=false\n'
                        f'[tls]\ncert_mode="Manual"\nhttps_bind_addr="{address}:19091"\n')
            server_args = [relay, "-c", config]
        else:
            env.pop("ROVEWIRE_RELAY_CA_DER", None)
            url = f"http://{address}:19091"
            settings = f'http_bind_addr="{address}:19091"\n'
            server_args = [relay, "--dev", "-c", config]
        config.write_text('enable_metrics=true\nmetrics_bind_addr="127.0.0.1:19092"\n' + settings)

        def start(args, **kwargs):
            process = stack.enter_context(subprocess.Popen(args, **kwargs))
            stack.callback(process.kill)
            return process

        server = start(server_args, cwd=tmp)
        deadline = time.monotonic() + 10
        while True:
            try:
                before = counters()
                break
            except URLError:
                if server.poll() is not None or time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)

        def peer(name, mode):
            args = ["ip", "netns", "exec", name, probe, mode, "--relay", url]
            process = start(args, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            header = process.stdout.readline().strip()
            if not header.startswith("id="):
                raise RuntimeError(f"missing peer identity on {name}")
            return process, header[3:]

        listener, listener_id = peer("peer-a", "listen")
        dialer, dialer_id = peer("peer-b", "connect")
        if listener_id == dialer_id:
            raise RuntimeError("expected distinct peer identities")
        listener.stdin.write(dialer_id + "\n")
        listener.stdin.flush()
        replies = dialer.communicate(listener_id + "\n", timeout=35)[0].splitlines()
        first = listener.communicate(timeout=35)[0].splitlines()
        if listener.returncode or dialer.returncode:
            raise RuntimeError("peer exchange failed")
        if first != [f"peer={dialer_id} query=1 capability=fixture.report"]:
            raise RuntimeError(f"unexpected listener transcript: {first}")
        if replies != [f"peer={listener_id} query=2 capability=fixture.test", "route=relay"]:
            raise RuntimeError(f"unexpected dialer transcript: {replies}")
        after = counters()
        traffic = {key: after[key] - before[key] for key in before}
        if min(traffic.values()) <= 0:
            raise RuntimeError(f"expected relay traffic in both directions: {traffic}")
        print(f"Two isolated peer networks, two correlated replies, relay bytes: {traffic}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("relay", type=Path)
    parser.add_argument("probe", type=Path)
    parser.add_argument("--https", action="store_true", help="use a private CA and a TLS relay")
    parser.add_argument("--isolated", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.isolated:
        exercise(args.relay.resolve(), args.probe.resolve(), args.https)
    else:
        os.environ["LC_ALL"] = "C"
        run("unshare", "--mount", "--net", "--propagation", "private",
            sys.executable, __file__, args.relay.resolve(), args.probe.resolve(), "--isolated",
            *(["--https"] if args.https else []))
