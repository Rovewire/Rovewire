"""Measure an established QUIC connection after replacing the requester's network interface."""

import argparse
from contextlib import ExitStack
import os
from pathlib import Path
import socket
import subprocess
import sys
from time import monotonic_ns
import tempfile
from threading import Timer

from restarted_requester import endpoint_id
from split_network_relay import configure_peer, run


def configure_handover_network():
    if socket.if_nameindex() != [(1, "lo")] or os.path.samefile("/proc/self/ns/mnt", "/proc/1/ns/mnt"):
        raise RuntimeError("requires private mount and network namespaces")
    run("mount", "-t", "tmpfs", "tmpfs", "/run")
    Path("/run/netns").mkdir()
    run("ip", "link", "set", "lo", "up")
    configure_peer("worker", 1)
    configure_peer("client", 2)
    run("ip", "link", "add", "backup", "type", "veth", "peer", "name", "peer1", "netns", "client")
    run("ip", "addr", "add", "10.77.3.1/30", "dev", "backup")
    run("ip", "link", "set", "backup", "up")
    run("ip", "-n", "client", "addr", "add", "10.77.3.2/30", "dev", "peer1")
    run("ip", "-n", "client", "link", "set", "peer1", "up")
    run("ip", "-n", "client", "route", "add", "10.77.1.1/32", "via", "10.77.2.1")


def collect_samples(client, switch_started, timeout=35):
    # A stalled peer can hold stdout open even after its first verified reply.
    deadline = Timer(timeout, client.kill)
    deadline.start()
    try:
        first_reply = client.stdout.readline().rstrip("\n")
        switch_to_reply_us = (monotonic_ns() - switch_started) // 1000
        samples = [first_reply, *client.stdout.read().splitlines()]
        client.wait()
        if client.returncode:
            raise RuntimeError(f"handover client exited with status {client.returncode}")
        return samples, switch_to_reply_us
    finally:
        deadline.cancel()
        deadline.join()


def measure(relay, probe, direct):
    configure_handover_network()
    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        def launch(command, **kwargs):
            process = stack.enter_context(subprocess.Popen(command, **kwargs))
            stack.callback(process.kill)
            return process

        def peer(prefix, arguments, **kwargs):
            return launch([*prefix, probe, "benchmark", *arguments], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, **kwargs)

        if direct:
            worker = peer([], ["listen", "--bind", "10.77.1.1:0"])
            identity, port = worker.stdout.readline().strip().split()
            worker_id = endpoint_id(identity)
            client_args = ["connect", f"10.77.1.1:{int(port.removeprefix('port='))}"]
        else:
            config = Path(directory) / "relay.toml"
            config.write_text('http_bind_addr="10.77.1.1:19091"\n')
            launch([relay, "--dev", "-c", config])
            address = ["--relay", "http://10.77.1.1:19091"]
            worker = peer(["ip", "netns", "exec", "worker"], ["listen", *address])
            worker_id = endpoint_id(worker.stdout.readline())
            client_args = ["connect", *address]

        client = peer(["ip", "netns", "exec", "client"], client_args,
                      env={**os.environ, "ROVEWIRE_HANDOVER_BARRIER": "1"})
        client_id = endpoint_id(client.stdout.readline().split()[0])
        worker.stdin.write(client_id + "\n")
        worker.stdin.flush()
        client.stdin.write(worker_id + "\n")
        client.stdin.flush()
        assert client.stdout.readline().startswith("connect_us=")
        assert client.stdout.readline().strip() == f"peer={worker_id} query=0 capability=fixture.report"
        assert client.stdout.readline().startswith("first_query_us=")
        switch_started = monotonic_ns()
        run("ip", "-n", "client", "link", "set", "peer0", "down")
        run("ip", "-n", "client", "route", "replace", "10.77.1.1/32", "via", "10.77.3.1")
        route = subprocess.check_output(["ip", "-n", "client", "route", "get", "10.77.1.1"], text=True)
        assert "dev peer1 src 10.77.3.2" in route
        client.stdin.write("route-replaced\n")
        client.stdin.flush()
        samples, switch_to_reply_us = collect_samples(client, switch_started)
        worker.communicate(timeout=35)
        if client.returncode or worker.returncode or len(samples) != 20:
            raise RuntimeError(f"post-handover samples={len(samples)} client={client.returncode} worker={worker.returncode}")
        for index, (reply, line) in enumerate(zip(samples[::2], samples[1::2]), 1):
            assert reply == f"peer={worker_id} query={index} capability=fixture.report"
            assert line.startswith(f"sample={index} elapsed_us=")
        print(f"switch_to_first_verified_reply_us={switch_to_reply_us}")
        print(*samples[1::2], sep="\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("relay", type=Path, nargs="?", help="relay executable for relayed runs")
    parser.add_argument("probe", type=Path)
    parser.add_argument("--isolated", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--direct", action="store_true", help="disable the relay and use UDP")
    args = parser.parse_args()
    if not args.direct and args.relay is None:
        parser.error("relayed runs require a relay executable")
    relay = args.relay.resolve() if args.relay else None
    if args.isolated:
        measure(relay, args.probe.resolve(), args.direct)
    else:
        run("unshare", "--mount", "--net", "--propagation", "private", sys.executable,
            __file__, *([relay] if relay else []), args.probe.resolve(), "--isolated",
            *(["--direct"] if args.direct else []))
