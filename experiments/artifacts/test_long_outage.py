"""Long-outage coverage for the writer's backoff, budget and resume contract.

A scripted loopback relay cuts its live connection at an exact downstream byte
count, then refuses every connection for a sustained window. The writer must keep
retrying inside its bounded jittered backoff, resume from the exact flushed
offset afterwards, and give up cleanly inside its outage budget while preserving
a reusable staged prefix.
"""

from pathlib import Path
import random
import socket
import struct
import tempfile
import threading
import time
import unittest

from bench_runner import Worker
from bench_workers import EXIT_INCOMPLETE, retry_delay_ms
from content import stream, stream_digest
from stress_support import EventPump, process_cpu_s, reserve_ports, staged_size, staging_files
from tiers import TIER_BY_IDENTIFIER


SEED = 411
TIER = TIER_BY_IDENTIFIER["T13"]
DIGEST = stream_digest(SEED, TIER.size)
EMPTY_PLAN = '{"limits": [], "stalls": []}'
RETRY_MS = 2.0
RETRY_MAX_MS = 40.0
JITTER = 0.6
CUT_FRACTION = 0.45


def abort_socket(sock):
    """Close a socket so the peer observes a TCP RST."""
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


def drop_socket(sock):
    """Wake every blocked reader on a live socket, then abort it."""
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    abort_socket(sock)


class OutageGateway:
    """Loopback relay that cuts once, then refuses every connection while down."""

    def __init__(self, upstream, listen_port, cut_after, on_cut):
        self.upstream = upstream
        self.listener = socket.create_server(("127.0.0.1", listen_port))
        self.listener.settimeout(0.05)
        self.address = self.listener.getsockname()
        self.cut_after = cut_after
        self.on_cut = on_cut
        self.forwarded = 0
        self._cut_done = False
        self.connections = 0
        self.refused = 0
        self.down = threading.Event()
        self._live = set()
        self._lock = threading.Lock()
        self._stopped = threading.Event()
        self._thread = threading.Thread(target=self._accept, daemon=True)
        self._thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.close()

    def close(self):
        self._stopped.set()
        try:
            self.listener.close()
        except OSError:
            pass
        self.cut()
        self._thread.join(5)

    def cut(self):
        """Drop every live relay and refuse new connections."""
        self.down.set()
        with self._lock:
            live = tuple(self._live)
        for sock in live:
            drop_socket(sock)

    def restore(self):
        self.down.clear()

    def _accept(self):
        while not self._stopped.is_set():
            try:
                client, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            self.connections += 1
            if self.down.is_set():
                self.refused += 1
                abort_socket(client)
                continue
            threading.Thread(target=self._relay, args=(client,), daemon=True).start()

    def _relay(self, client):
        try:
            upstream = socket.create_connection(self.upstream, timeout=5)
        except OSError:
            abort_socket(client)
            return
        with self._lock:
            self._live.add(client)
            self._live.add(upstream)
        towards_client = threading.Thread(target=self._pump, args=(upstream, client, True),
                                          daemon=True)
        towards_upstream = threading.Thread(target=self._pump, args=(client, upstream, False),
                                            daemon=True)
        for pump in (towards_client, towards_upstream):
            pump.start()
        for pump in (towards_client, towards_upstream):
            pump.join(30)
        with self._lock:
            self._live.discard(client)
            self._live.discard(upstream)
        for sock in (client, upstream):
            try:
                sock.close()
            except OSError:
                pass

    def _pump(self, source, target, downstream):
        try:
            while True:
                block = source.recv(65536)
                if not block:
                    try:
                        target.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    return
                target.sendall(block)
                if downstream:
                    self.forwarded += len(block)
                    if not self._cut_done and self.forwarded >= self.cut_after:
                        # One cut only: the resumed connection must reach the sender.
                        self._cut_done = True
                        self.on_cut(self.forwarded)
                        self.cut()
                        return
        except OSError:
            return


class WriterHarness:
    """Sender, outage gateway and writer for one scripted outage."""

    def __init__(self, staging, published, outage_s, max_outage, cut_fraction=CUT_FRACTION):
        self.staging = Path(staging)
        self.staging.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.published = Path(published)
        self.published.mkdir(mode=0o755, parents=True, exist_ok=True)
        self.outage_s = outage_s
        self.max_outage = max_outage
        self.upstream_port, self.gateway_port = reserve_ports(2)
        self.prefix = self.staging / f"{DIGEST}.{TIER.size}.partial"
        self.state = {"cut": False, "staged_at_cut": 0, "outage_start": None, "outage_end": None,
                      "prefix_after_flush": 0, "cpu_at_cut": 0.0, "cpu_after": 0.0,
                      "cut_offset": 0}
        self.events = []
        self.gateway = None
        self.sender = None
        self.writer = None
        self._timer = None
        self.cut_after = int(cut_fraction * TIER.size)
        self._lock = threading.Lock()

    def start(self):
        self.sender = Worker.spawn([
            "sender", "--host", "127.0.0.1", "--port", str(self.upstream_port),
            "--size", str(TIER.size), "--seed", str(SEED), "--plan", EMPTY_PLAN,
            "--timeout", "60",
        ])
        ready = self.sender.event(30)
        assert ready["port"] == self.upstream_port, ready
        self.gateway = OutageGateway(("127.0.0.1", self.upstream_port), self.gateway_port,
                                     self.cut_after, self._on_cut)
        self.writer = Worker.spawn(self.writer_arguments())
        return self

    def _on_cut(self, forwarded):
        with self._lock:
            if self.state["cut"]:
                return
            self.state["cut"] = True
            self.state["cut_offset"] = forwarded
            self.state["staged_at_cut"] = staged_size(self.prefix)
            self.state["cpu_at_cut"] = process_cpu_s(self.writer.process.pid)
            self.state["outage_start"] = time.monotonic()
        self._timer = threading.Timer(self.outage_s, self._restore)
        self._timer.daemon = True
        self._timer.start()

    def _restore(self):
        self.state["prefix_after_flush"] = staged_size(self.prefix)
        self.state["cpu_after"] = process_cpu_s(self.writer.process.pid)
        self.gateway.restore()
        self.state["outage_end"] = time.monotonic()

    def writer_arguments(self, max_outage=None):
        return [
            "writer", "--host", "127.0.0.1", "--port", str(self.gateway_port),
            "--size", str(TIER.size), "--digest", DIGEST,
            "--staging", str(self.staging), "--published", str(self.published),
            "--timeout", "60", "--attempts", "512",
            "--retry-ms", str(RETRY_MS), "--retry-max-ms", str(RETRY_MAX_MS),
            "--retry-jitter", str(JITTER), "--retry-seed", str(SEED),
            "--read-timeout", "5", "--deadline", "60",
            "--max-outage", str(self.max_outage if max_outage is None else max_outage),
        ]

    def collect(self, timeout=60.0):
        """Read writer events until the terminal record arrives."""
        pump = EventPump(self.writer)
        deadline = time.monotonic() + timeout
        while True:
            for event in pump.read(0.02):
                self.events.append(event)
                if event.get("final"):
                    return event
            if pump.eof:
                raise AssertionError("writer exited without a final record")
            if time.monotonic() > deadline:
                raise AssertionError("writer did not report within its deadline")

    def restart_writer(self, timeout=60.0):
        writer = Worker.spawn(self.writer_arguments(max_outage=0.0))
        try:
            pump = EventPump(writer)
            events = pump.drain_until_final(timeout)
            code = writer.finish(timeout)
        finally:
            writer.kill()
            writer.close()
        offsets = [int(event.get("offset") or 0) for event in events
                   if event.get("event") == "attempt"]
        return code, events[-1], offsets

    def close(self):
        if self._timer is not None:
            self._timer.cancel()
        for worker in (self.writer, self.sender):
            if worker is not None:
                worker.kill()
                worker.close()
        if self.gateway is not None:
            self.gateway.close()


class OutageRecoveryTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)

    def harness(self, outage_s, max_outage=0.0):
        harness = WriterHarness(self.root / "staging", self.root / "published",
                                outage_s, max_outage)
        self.addCleanup(harness.close)
        return harness

    def retries(self, harness):
        return [float(event.get("delay_ms") or 0.0) for event in harness.events
                if event.get("event") == "retry"]

    def test_bounded_jittered_delay_contract(self):
        rng = random.Random(11)
        for streak in range(0, 12):
            ceiling = min(RETRY_MAX_MS, RETRY_MS * (2 ** min(streak, 24)))
            for _ in range(8):
                delay = retry_delay_ms(streak, RETRY_MS, RETRY_MAX_MS, JITTER, rng)
                self.assertLessEqual(delay, ceiling + 1e-9)
                self.assertGreaterEqual(delay, ceiling * (1.0 - JITTER) - 1e-9)
            self.assertAlmostEqual(retry_delay_ms(streak, RETRY_MS, RETRY_MAX_MS, 0.0, rng),
                                   ceiling)
        with self.assertRaises(ValueError):
            retry_delay_ms(-1, RETRY_MS, RETRY_MAX_MS)
        with self.assertRaises(ValueError):
            retry_delay_ms(1, RETRY_MS, RETRY_MAX_MS, 1.5)

    def test_writer_survives_a_sustained_outage_and_resumes_exactly(self):
        outage_s = 1.5
        harness = self.harness(outage_s)
        harness.start()
        final = harness.collect()
        code = harness.writer.finish(60)
        state = harness.state

        self.assertTrue(state["cut"], "the outage never started")
        self.assertEqual(code, 0, final)
        self.assertTrue(final["complete"], final)
        self.assertFalse(final["retry_budget_exhausted"], final)
        self.assertGreaterEqual(state["outage_end"] - state["outage_start"], outage_s - 0.05)
        self.assertGreaterEqual(final["no_progress_max_ms"], outage_s * 1000 - 250)
        self.assertGreater(harness.gateway.refused, 0,
                           "no connection was refused during the outage")

        attempts = [int(event.get("offset") or 0) for event in harness.events
                    if event.get("event") == "attempt"]
        during = sorted({offset for offset in attempts if 0 < offset < TIER.size})
        self.assertEqual(during, [state["prefix_after_flush"]],
                         "the staged prefix moved while the network was down")
        self.assertGreater(state["prefix_after_flush"], 0)
        self.assertLess(state["prefix_after_flush"], TIER.size)
        self.assertGreaterEqual(state["prefix_after_flush"], state["staged_at_cut"])
        # A TCP RST can discard unread kernel buffer bytes under load, so allow a wider lower bound.
        self.assertGreaterEqual(state["prefix_after_flush"], 0.1 * TIER.size)
        self.assertLessEqual(state["prefix_after_flush"], 0.7 * TIER.size)
        self.assertEqual(final["offset_start"], 0)
        self.assertEqual(final["offset_end"], TIER.size)
        self.assertGreaterEqual(final["resume_events"], 1)

        delays = self.retries(harness)
        self.assertGreaterEqual(len(delays), 3)
        self.assertLessEqual(max(delays), RETRY_MAX_MS + 1e-6)
        self.assertGreater(max(delays), 0.8 * RETRY_MAX_MS)
        self.assertLessEqual(state["cpu_after"] - state["cpu_at_cut"], 1.0,
                             "the writer burned CPU while the network was down")
        self.assertEqual(final["published_sha256"], DIGEST)
        self.assertEqual(staging_files(harness.staging), [])
        published = harness.published / DIGEST
        self.assertEqual(published.read_bytes(), b"".join(stream(SEED, TIER.size)))
        self.assertEqual(sorted(path.name for path in harness.published.iterdir()), [DIGEST])

    def test_writer_gives_up_inside_its_outage_budget_and_preserves_the_prefix(self):
        harness = self.harness(outage_s=6.0, max_outage=0.8)
        harness.start()
        final = harness.collect()
        code = harness.writer.finish(60)

        self.assertTrue(harness.state["cut"], "the outage never started")
        self.assertEqual(code, EXIT_INCOMPLETE, final)
        self.assertTrue(final["retry_budget_exhausted"], final)
        self.assertFalse(final["complete"])
        self.assertLessEqual(final["no_progress_max_ms"], 2000)
        preserved = staged_size(harness.prefix)
        self.assertGreater(preserved, 0)
        self.assertEqual(preserved, final["offset_end"])
        self.assertLess(preserved, TIER.size)
        self.assertEqual(list(harness.published.iterdir()), [],
                         "a failed run must not publish anything")
        delays = self.retries(harness)
        self.assertGreaterEqual(len(delays), 2)
        self.assertLessEqual(max(delays), RETRY_MAX_MS + 1e-6)

        harness.gateway.restore()
        restart_code, restart_final, offsets = harness.restart_writer()
        self.assertEqual(restart_code, 0, restart_final)
        self.assertTrue(restart_final["complete"], restart_final)
        self.assertEqual(offsets[0], preserved,
                         "the restart run did not resume from the preserved prefix")
        self.assertEqual(restart_final["offset_end"], TIER.size)
        self.assertEqual(restart_final["published_sha256"], DIGEST)
        self.assertEqual(staging_files(harness.staging), [])
        self.assertEqual(sorted(path.name for path in harness.published.iterdir()), [DIGEST])


if __name__ == "__main__":
    unittest.main()
