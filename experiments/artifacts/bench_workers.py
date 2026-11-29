"""Subprocess workers that serve or stage one artifact over TCP.

The sender listens for range requests and streams deterministic content. The
writer connects, reports its own staged offset, appends received bytes to a
private staging file and publishes only after full verification.
"""

from pathlib import Path
import argparse
import json
import os
import socket
import struct
import sys
import time

from content import stream
from receiver import Manifest, StagingReceiver


OFFSET = struct.Struct("!Q")
READ_BLOCK = 64 * 1024
STALL_POLL = 0.05


def emit(event):
    """Write one JSON event for the orchestrator."""
    sys.stdout.write(json.dumps(event, sort_keys=True) + "\n")
    sys.stdout.flush()


def peak_rss_kib():
    """Return this process's peak resident set size where the kernel exposes it."""
    try:
        with open("/proc/self/status", "r", encoding="ascii") as status:
            for line in status:
                if line.startswith("VmHWM:"):
                    return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return 0


def receive_exactly(connection, length):
    data = b""
    while len(data) < length:
        block = connection.recv(length - len(data))
        if not block:
            raise ConnectionError("peer closed before the offset frame")
        data += block
    return data


def wait_for_peer_close(connection, seconds):
    """Hold a connection open after the planned budget so the peer can be killed."""
    connection.settimeout(STALL_POLL)
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if connection.recv(1) == b"":
                return
        except socket.timeout:
            continue
        except OSError:
            return


def serve(options):
    """Accept the planned number of range requests and stream from the seed."""
    plan = json.loads(options.plan)
    limits = list(plan.get("limits") or [])
    stalls = list(plan.get("stalls") or [])
    connections = len(limits) + 1
    with socket.create_server((options.host, options.port)) as listener:
        listener.settimeout(options.timeout)
        emit({"role": "sender", "port": listener.getsockname()[1], "connections": connections})
        for index in range(connections):
            try:
                connection, _ = listener.accept()
            except socket.timeout:
                emit({"role": "sender", "done": True, "error": "accept timeout",
                      "peak_rss_kib": peak_rss_kib()})
                return 2
            with connection:
                connection.settimeout(options.timeout)
                offset = 0
                sent = 0
                try:
                    offset = OFFSET.unpack(receive_exactly(connection, OFFSET.size))[0]
                    limit = limits[index] if index < len(limits) else options.size - offset
                    limit = max(0, min(int(limit), options.size - offset))
                    for block in stream(options.seed, options.size, offset, READ_BLOCK):
                        block = block[:limit - sent]
                        if block:
                            connection.sendall(block)
                            sent += len(block)
                        if sent >= limit:
                            break
                except (BrokenPipeError, ConnectionResetError, socket.timeout, ConnectionError) as failure:
                    emit({"role": "sender", "connection": index, "offset": offset, "bytes": sent,
                          "error": type(failure).__name__})
                    continue
                emit({"role": "sender", "connection": index, "offset": offset, "bytes": sent})
                stall = stalls[index] if index < len(stalls) else 0
                if stall:
                    wait_for_peer_close(connection, float(stall))
        emit({"role": "sender", "done": True, "peak_rss_kib": peak_rss_kib()})
        return 0


def stage(options):
    """Resume at the staged offset, receive the remainder and publish it."""
    receiver = StagingReceiver(options.staging, options.published,
                               Manifest(options.size, options.digest))
    start_offset = receiver.offset
    emit({"role": "writer", "pid": os.getpid(), "offset": start_offset})
    offset = start_offset
    received = 0
    started = time.perf_counter()
    connection = socket.create_connection((options.host, options.port), timeout=options.timeout)
    try:
        connection.settimeout(options.timeout)
        connection.sendall(OFFSET.pack(offset))
        while True:
            block = connection.recv(READ_BLOCK)
            if not block:
                break
            receiver.append(offset, block)
            offset += len(block)
            received += len(block)
    finally:
        connection.close()
    event = {
        "role": "writer",
        "offset_start": start_offset,
        "offset_end": offset,
        "received_bytes": received,
        "transfer_ms": round((time.perf_counter() - started) * 1000, 3),
        "peak_rss_kib": peak_rss_kib(),
    }
    if offset < options.size:
        event.update({"complete": False, "sha256_ms": 0.0, "publish_ms": 0.0})
        emit(event)
        return 3
    publication = receiver.verify_and_publish()
    event.update({
        "complete": True,
        "published_sha256": publication.digest,
        "sha256_ms": publication.sha256_ms,
        "publish_ms": publication.publish_ms,
    })
    emit(event)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="role", required=True)
    sender = commands.add_parser("sender")
    sender.add_argument("--host", default="127.0.0.1")
    sender.add_argument("--port", type=int, default=0)
    sender.add_argument("--size", type=int, required=True)
    sender.add_argument("--seed", type=int, required=True)
    sender.add_argument("--plan", required=True, help="JSON limits and stalls per connection")
    sender.add_argument("--timeout", type=float, default=120.0)
    writer = commands.add_parser("writer")
    writer.add_argument("--host", required=True)
    writer.add_argument("--port", type=int, required=True)
    writer.add_argument("--size", type=int, required=True)
    writer.add_argument("--digest", required=True)
    writer.add_argument("--staging", required=True)
    writer.add_argument("--published", required=True)
    writer.add_argument("--timeout", type=float, default=120.0)
    options = parser.parse_args(argv)
    try:
        return serve(options) if options.role == "sender" else stage(options)
    except Exception as failure:
        emit({"role": options.role, "error": f"{type(failure).__name__}: {failure}"})
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
