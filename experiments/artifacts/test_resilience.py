"""Resilience of the artifact writer against real gateway-style faults.

A scripted loopback gateway refuses, resets, cleanly closes, stalls and corrupts
the downstream byte stream. The writer must resume from its own staged prefix,
converge without spinning, and never publish tampered content.
"""

from pathlib import Path
import socket
import struct
import tempfile
import threading
import time
import unittest

from bench_runner import file_digest, run_suite
from content import stream_digest
from gateway_stress import transfer_once
from receiver import ArtifactStore
from tiers import TIER_BY_IDENTIFIER


SIZE = TIER_BY_IDENTIFIER["T09"].size
SEED = 91
DIGEST = stream_digest(SEED, SIZE)


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class HostileGateway:
    """Scripted TCP gateway that injects one fault action per connection."""

    def __init__(self, upstream, actions=(), corrupt_at=None, corrupt_mode="flip"):
        self.upstream = upstream
        self.actions = list(actions)
        self.corrupt_at = corrupt_at
        self.corrupt_mode = corrupt_mode
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.listener.settimeout(0.05)
        self.address = self.listener.getsockname()
        self.connections = 0
        self.offsets = []
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self._accept, daemon=True)
        self.thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.close()

    def close(self):
        self.stopped.set()
        try:
            self.listener.close()
        except OSError:
            pass
        self.thread.join(5)

    def _accept(self):
        while not self.stopped.is_set():
            try:
                client, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            action = self.actions.pop(0) if self.actions else ("ok",)
            self.connections += 1
            threading.Thread(target=self._serve, args=(client, action), daemon=True).start()

    def _serve(self, client, action):
        kind = action[0]
        if kind == "refuse":
            client.close()
            return
        try:
            upstream = socket.create_connection(self.upstream, timeout=5)
        except OSError:
            client.close()
            return
        state = {"offset": 0, "forwarded": 0, "stalled": False, "corrupted": False}
        try:
            client.settimeout(5)
            frame = self._read_frame(client)
            if frame is None:
                return
            state["offset"] = struct.unpack("!Q", frame)[0]
            self.offsets.append(state["offset"])
            upstream.sendall(frame)
            pump = threading.Thread(target=self._pump_up, args=(client, upstream), daemon=True)
            pump.start()
            self._pump_down(upstream, client, kind, action, state)
            pump.join(5)
        except OSError:
            pass
        finally:
            for sock in (client, upstream):
                try:
                    sock.close()
                except OSError:
                    pass

    @staticmethod
    def _read_frame(client):
        data = b""
        while len(data) < 8:
            block = client.recv(8 - len(data))
            if not block:
                return None
            data += block
        return data

    @staticmethod
    def _pump_up(client, upstream):
        try:
            while block := client.recv(65536):
                upstream.sendall(block)
        except OSError:
            pass
        try:
            upstream.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    def _pump_down(self, upstream, client, kind, action, state):
        limit = action[1] if kind in ("rst", "fin") and len(action) > 1 else None
        stall_at = action[1] if kind == "stall" and len(action) > 1 else None
        stall_ms = action[2] if kind == "stall" and len(action) > 2 else 0.0
        try:
            while True:
                block = upstream.recv(65536)
                if not block:
                    break
                if limit is not None:
                    block = block[:max(0, limit - state["forwarded"])]
                block = self._maybe_corrupt(block, state)
                if block and stall_at is not None and not state["stalled"]:
                    if state["forwarded"] + len(block) > stall_at:
                        keep = max(0, stall_at - state["forwarded"])
                        head, block = block[:keep], block[keep:]
                        if head:
                            client.sendall(head)
                            state["forwarded"] += len(head)
                        state["stalled"] = True
                        time.sleep(stall_ms / 1000.0)
                if block:
                    client.sendall(block)
                    state["forwarded"] += len(block)
                if limit is not None and state["forwarded"] >= limit:
                    break
        except OSError:
            return
        if kind == "rst":
            self._abort(client)
            self._abort(upstream)
            return
        # Cleanly close downstream so the writer can answer with its status byte.
        try:
            client.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    def _maybe_corrupt(self, block, state):
        if not block or state["corrupted"] or self.corrupt_at is None:
            return block
        index = self.corrupt_at - (state["offset"] + state["forwarded"])
        if not 0 <= index < len(block):
            return block
        state["corrupted"] = True
        if self.corrupt_mode == "truncate":
            return block[:index] + block[index + 1:]
        patched = bytearray(block)
        patched[index] ^= 0xFF
        return bytes(patched)

    @staticmethod
    def _abort(sock):
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass


class ResilienceTest(unittest.TestCase):
    def tier(self):
        return TIER_BY_IDENTIFIER["T09"]

    def test_writer_converges_through_refusals_resets_fins_and_stalls(self):
        actions = [("refuse",), ("rst", 32768), ("fin", 65536),
                   ("stall", 8192, 400), ("ok",)]
        port = free_port()
        with tempfile.TemporaryDirectory() as temporary:
            with HostileGateway(("127.0.0.1", port), actions=actions) as gateway:
                records = run_suite([self.tier()], interrupts="clean", seed=SEED, timeout=60,
                                    proxy=gateway.address, listen_port=port, workdir=temporary,
                                    writer_attempts=64, writer_retry_ms=1.0,
                                    writer_read_timeout=0.2)
                self.assertEqual(gateway.connections, 5)
            record = records[0]
            self.assertTrue(record["passed"], record["error"])
            self.assertEqual(record["resume_count"], 3)
            self.assertEqual(record["resume_offsets"], [32768, 98304, 106496])
            self.assertGreaterEqual(record["retry_count"], 3)
            self.assertEqual(record["staging_residue"], [])
            self.assertEqual(record["published_sha256"], DIGEST)
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_writer_gives_up_without_residue_and_without_spinning(self):
        port = free_port()
        with tempfile.TemporaryDirectory() as temporary:
            with HostileGateway(("127.0.0.1", port), actions=[("refuse",)] * 4) as gateway:
                records = run_suite([self.tier()], interrupts="clean", seed=SEED, timeout=20,
                                    proxy=gateway.address, listen_port=port,
                                    workdir=temporary, writer_attempts=3, writer_retry_ms=1.0)
            record = records[0]
            self.assertFalse(record["passed"])
            self.assertEqual(record["attempt_count"], 3)
            self.assertEqual(record["staging_residue"], [])
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_corrupted_stream_is_rejected_and_published_artifact_survives(self):
        with tempfile.TemporaryDirectory() as temporary:
            store = ArtifactStore(Path(temporary) / "store")
            published = store.published / DIGEST

            def transfer(corrupt_at):
                port = free_port()
                with HostileGateway(("127.0.0.1", port), actions=[("ok",)],
                                    corrupt_at=corrupt_at) as gateway:
                    return transfer_once(port, gateway.address[1], SIZE, SEED, DIGEST,
                                         store.staging, store.published, attempts=1,
                                         timeout=60)

            clean = transfer(None)
            self.assertEqual(clean["writer_exit"], 0, clean)
            self.assertTrue(clean["complete"])
            before = published.stat()
            tampered = transfer(SIZE // 2)
            self.assertEqual(tampered["writer_exit"], 4, tampered)
            self.assertFalse(tampered["complete"])
            self.assertIn("digest mismatch", tampered["rejected"])
            self.assertEqual(store.staged(), [])
            after = published.stat()
            self.assertEqual((before.st_ino, before.st_size, before.st_mtime_ns),
                             (after.st_ino, after.st_size, after.st_mtime_ns))
            self.assertEqual(file_digest(published), DIGEST)
            retry = transfer(None)
            self.assertEqual(retry["writer_exit"], 0, retry)
            self.assertTrue(retry["complete"])
            self.assertEqual(store.staged(), [])


if __name__ == "__main__":
    unittest.main()
