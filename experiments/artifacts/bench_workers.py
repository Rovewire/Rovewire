"""Subprocess workers that serve or stage one artifact over TCP.

The sender streams deterministic content and accepts further connections until a
writer confirms that its staged prefix covers the manifest. The writer keeps the
staged prefix across connections, retries transient network faults with bounded
backoff, and publishes only after length and SHA-256 verification.
"""

import argparse
import json
import os
import random
import socket
import struct
import sys
import time

from content import stream
from receiver import ArtifactDigestMismatch, Manifest, StagingReceiver


OFFSET = struct.Struct("!Q")
READ_BLOCK = 64 * 1024
DEFAULT_BATCH = 256 * 1024
STALL_POLL = 0.05
BACKOFF_EXPONENT_LIMIT = 24
COMPLETE = b"\x01"
PARTIAL = b"\x00"
EXIT_INCOMPLETE = 3
EXIT_REJECTED = 4


def emit(event):
    """Write one JSON event for the orchestrator."""
    sys.stdout.write(json.dumps(event, sort_keys=True) + "\n")
    sys.stdout.flush()


def retry_delay_ms(streak, retry_ms, retry_max_ms, jitter=0.0, rng=None):
    """Return a bounded exponential retry delay with downward jitter.

    `streak` counts consecutive attempts without staged progress, so a transfer
    that keeps making progress never waits. Jitter only ever shortens a delay,
    which keeps the configured cap a hard upper bound.
    """
    if type(streak) is not int or streak < 0:
        raise ValueError("stalled streak must be a non-negative integer")
    if retry_ms <= 0 or retry_max_ms <= 0:
        raise ValueError("retry delays must be positive")
    if not 0.0 <= jitter <= 1.0:
        raise ValueError("retry jitter must stay between 0 and 1")
    ceiling = min(retry_max_ms, retry_ms * (2 ** min(streak, BACKOFF_EXPONENT_LIMIT)))
    if jitter <= 0.0 or rng is None:
        return float(ceiling)
    return ceiling * (1.0 - jitter * rng.random())


def backoff_rng(seed):
    """Return a jitter source that decorrelates writers sharing a seed.

    The per-process offset keeps two writers started together from drawing the
    same jitter sequence, which is what a thundering-herd retry avoids.
    """
    return random.Random((int(seed) & 0xFFFFFFFF) ^ (os.getpid() << 8))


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


def finish_connection(connection, seconds):
    """Signal end of stream, then read the writer's staged-prefix status."""
    try:
        connection.shutdown(socket.SHUT_WR)
    except OSError:
        return "gone"
    connection.settimeout(seconds)
    try:
        status = connection.recv(1)
    except OSError:
        return "gone"
    if status == COMPLETE:
        return "complete"
    if status == PARTIAL:
        return "resume"
    return "gone"


def serve(options):
    """Stream from the seed until a writer reports a complete staged prefix."""
    plan = json.loads(options.plan)
    limits = list(plan.get("limits") or [])
    stalls = list(plan.get("stalls") or [])
    accepted = 0
    complete = False
    sent_total = 0
    errors = {}
    with socket.create_server((options.host, options.port)) as listener:
        listener.settimeout(options.accept_timeout)
        emit({"role": "sender", "port": listener.getsockname()[1],
              "connections": max(1, len(limits) + 1)})
        while accepted < options.max_connections:
            try:
                connection, _ = listener.accept()
            except socket.timeout:
                emit({"role": "sender", "done": True, "accepted": accepted,
                      "error": "accept timeout", "peak_rss_kib": peak_rss_kib()})
                return 2
            response = None
            with connection:
                connection.settimeout(options.timeout)
                offset = 0
                sent = 0
                try:
                    offset = OFFSET.unpack(receive_exactly(connection, OFFSET.size))[0]
                    limit = limits[accepted] if accepted < len(limits) else options.size - offset
                    limit = max(0, min(int(limit), options.size - offset))
                    for block in stream(options.seed, options.size, offset, options.read_bytes):
                        block = block[:limit - sent]
                        if block:
                            connection.sendall(block)
                            sent += len(block)
                        if sent >= limit:
                            break
                except (BrokenPipeError, ConnectionResetError, socket.timeout, ConnectionError) as failure:
                    # One aggregate counter per fault keeps the event pipe bounded
                    # however many connections a fault gateway forces.
                    name = type(failure).__name__
                    errors[name] = errors.get(name, 0) + 1
                else:
                    stall = stalls[accepted] if accepted < len(stalls) else 0.0
                    if stall:
                        wait_for_peer_close(connection, float(stall))
                    response = finish_connection(connection, options.status_timeout)
                sent_total += sent
            accepted += 1
            if response == "complete":
                complete = True
                break
        emit({"role": "sender", "done": True, "accepted": accepted,
              "complete": complete, "sent_bytes": sent_total, "errors": errors,
              "peak_rss_kib": peak_rss_kib()})
        return 0


def exchange(options, receiver, offset):
    """Receive one connection's worth of bytes and acknowledge the outcome."""
    received = 0
    connection = socket.create_connection((options.host, options.port),
                                          timeout=options.connect_timeout)
    try:
        connection.settimeout(options.read_timeout)
        connection.sendall(OFFSET.pack(offset))
        while True:
            block = connection.recv(options.read_bytes)
            if not block:
                break
            receiver.append_batched(offset + received, block)
            received += len(block)
        # Make the staged prefix durable before telling the sender how far it got.
        receiver.flush()
        try:
            connection.sendall(COMPLETE if receiver.offset >= options.size else PARTIAL)
        except OSError:
            pass
        return received
    finally:
        connection.close()


def stage(options):
    """Resume at the staged offset, receive the remainder and publish it."""
    receiver = StagingReceiver(options.staging, options.published,
                               Manifest(options.size, options.digest),
                               batch_bytes=options.batch_bytes)
    attempts = max(1, int(options.attempts))
    deadline = (time.monotonic() + options.deadline) if options.deadline > 0 else None
    budget = max(0.0, float(options.max_outage))
    jitter = float(options.retry_jitter)
    if not 0.0 <= jitter <= 1.0:
        raise ValueError("retry jitter must stay between 0 and 1")
    rng = backoff_rng(options.retry_seed)
    first_offset = receiver.offset
    resume_events = 1 if first_offset else 0
    progress_offset = first_offset
    progress_at = time.monotonic()
    no_progress_max_ms = 0.0
    stalled_streak = 0
    transfer_ms = 0.0
    retries = 0
    attempt = 0
    staged_end = first_offset
    complete = False
    rejected = None
    budget_exhausted = False
    sha256_ms = 0.0
    publish_ms = 0.0
    published_digest = None
    for attempt in range(1, attempts + 1):
        offset = first_offset if attempt == 1 else receiver.offset
        if attempt > 1 and offset:
            resume_events += 1
        emit({"role": "writer", "event": "attempt", "attempt": attempt,
              "offset": offset, "pid": os.getpid()})
        attempt_started = time.perf_counter()
        failure = None
        try:
            exchange(options, receiver, offset)
        except OSError as error:
            failure = error
        finally:
            transfer_ms += (time.perf_counter() - attempt_started) * 1000
            receiver.close()
        staged_end = receiver.offset
        if staged_end >= options.size:
            complete = True
            break
        now = time.monotonic()
        made_progress = staged_end > progress_offset
        if made_progress:
            progress_offset = staged_end
            progress_at = now
            stalled_streak = 0
        else:
            stalled_streak += 1
        no_progress_ms = (now - progress_at) * 1000
        no_progress_max_ms = max(no_progress_max_ms, no_progress_ms)
        if budget > 0 and now - progress_at >= budget:
            budget_exhausted = True
        if (attempt == attempts or budget_exhausted
                or (deadline is not None and now >= deadline)):
            break
        retries += 1
        # Bounded exponential backoff that resets on staged progress; the cap
        # keeps a long outage from tripping a tight reconnect loop.
        delay_ms = retry_delay_ms(max(0, stalled_streak - 1), options.retry_ms,
                                  options.retry_max_ms, jitter, rng)
        if made_progress and failure is None:
            # A shortened but progressing stream needs no backoff at all.
            delay_ms = 0.0
        if deadline is not None:
            delay_ms = min(delay_ms, max(0.0, deadline - now) * 1000)
        emit({"role": "writer", "event": "retry", "attempt": attempt,
              "offset": staged_end,
              "reason": type(failure).__name__ if failure is not None else "incomplete stream",
              "delay_ms": round(delay_ms, 3),
              "no_progress_ms": round(no_progress_ms, 3)})
        if delay_ms > 0.0:
            time.sleep(delay_ms / 1000.0)
    if complete:
        try:
            publication = receiver.verify_and_publish()
        except ArtifactDigestMismatch as failure:
            rejected = str(failure)
        else:
            published_digest = publication.digest
            sha256_ms = publication.sha256_ms
            publish_ms = publication.publish_ms
    emit({
        "role": "writer",
        "event": "final",
        "final": True,
        "pid": os.getpid(),
        "offset_start": first_offset,
        "offset_end": staged_end,
        "received_bytes": max(0, staged_end - first_offset),
        "transfer_ms": round(transfer_ms, 3),
        "peak_rss_kib": peak_rss_kib(),
        "attempts": attempt,
        "resume_events": resume_events,
        "retry_count": retries,
        "complete": bool(complete and not rejected),
        "rejected": rejected,
        "retry_budget_exhausted": budget_exhausted,
        "no_progress_max_ms": round(no_progress_max_ms, 3),
        "sha256_ms": sha256_ms,
        "publish_ms": publish_ms,
        "published_sha256": published_digest,
    })
    if rejected:
        return EXIT_REJECTED
    return 0 if complete else EXIT_INCOMPLETE


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="role", required=True)
    sender = commands.add_parser("sender")
    sender.add_argument("--host", default="127.0.0.1")
    sender.add_argument("--port", type=int, default=0)
    sender.add_argument("--size", type=int, required=True)
    sender.add_argument("--seed", type=int, required=True)
    sender.add_argument("--plan", required=True, help="JSON limits and stalls per connection")
    sender.add_argument("--timeout", type=float, default=120.0, help="per-connection deadline")
    sender.add_argument("--accept-timeout", type=float, default=None,
                        help="idle accept deadline; defaults to --timeout")
    sender.add_argument("--status-timeout", type=float, default=10.0,
                        help="how long to wait for the writer's status byte")
    sender.add_argument("--read-bytes", type=int, default=READ_BLOCK)
    sender.add_argument("--max-connections", type=int, default=20000,
                        help="upper bound on accepted connections per sender")
    writer = commands.add_parser("writer")
    writer.add_argument("--host", required=True)
    writer.add_argument("--port", type=int, required=True)
    writer.add_argument("--size", type=int, required=True)
    writer.add_argument("--digest", required=True)
    writer.add_argument("--staging", required=True)
    writer.add_argument("--published", required=True)
    writer.add_argument("--timeout", type=float, default=120.0, help="default socket deadline")
    writer.add_argument("--connect-timeout", type=float, default=None)
    writer.add_argument("--read-timeout", type=float, default=None,
                        help="per-read deadline that turns a stall into a resume")
    writer.add_argument("--attempts", type=int, default=1,
                        help="connections this process may open, including the first")
    writer.add_argument("--retry-ms", type=float, default=25.0)
    writer.add_argument("--retry-max-ms", type=float, default=1000.0)
    writer.add_argument("--retry-jitter", type=float, default=0.0,
                        help="fraction of each backoff delay randomized away (0..1)")
    writer.add_argument("--retry-seed", type=int, default=0,
                        help="seed for the jitter source; decorrelated per process")
    writer.add_argument("--max-outage", type=float, default=0.0, metavar="SECONDS",
                        help="give up after this long without staged progress; 0 disables")
    writer.add_argument("--deadline", type=float, default=0.0,
                        help="total seconds budget for all attempts; 0 disables")
    writer.add_argument("--batch-bytes", type=int, default=DEFAULT_BATCH)
    writer.add_argument("--read-bytes", type=int, default=READ_BLOCK)
    options = parser.parse_args(argv)
    if options.role == "sender":
        if options.accept_timeout is None:
            options.accept_timeout = min(options.timeout, 30.0)
    else:
        if options.connect_timeout is None:
            options.connect_timeout = options.timeout
        if options.read_timeout is None:
            options.read_timeout = options.timeout
    try:
        return serve(options) if options.role == "sender" else stage(options)
    except Exception as failure:
        emit({"role": options.role, "error": f"{type(failure).__name__}: {failure}"})
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
