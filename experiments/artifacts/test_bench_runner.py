"""Exercise the 24-tier runner on small tiers, including gateway routing."""

from pathlib import Path
import json
import socket
import subprocess
import sys
import tempfile
import threading
import unittest

from bench_runner import run_suite
from content import stream_digest
from tiers import TIERS


RUNNER = Path(__file__).with_name("bench_runner.py")
REQUIRED_FIELDS = {
    "tier": str,
    "size_bytes": int,
    "elapsed_ms": float,
    "throughput_mib_s": float,
    "resume_count": int,
    "writer_peak_rss_kib": int,
    "reader_peak_rss_kib": int,
    "sha256_ms": float,
    "passed": bool,
}


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Forwarder:
    """Minimal TCP gateway that accepts each resumed connection."""

    def __init__(self, upstream):
        self.upstream = upstream
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.listener.settimeout(0.1)
        self.address = self.listener.getsockname()
        self.connections = 0
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self._accept, daemon=True)
        self.thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.close()

    def close(self):
        self.stopped.set()
        self.listener.close()
        self.thread.join(5)

    def _accept(self):
        while not self.stopped.is_set():
            try:
                client, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            self.connections += 1
            threading.Thread(target=self._relay, args=(client,), daemon=True).start()

    def _relay(self, client):
        try:
            upstream = socket.create_connection(self.upstream, timeout=5)
        except OSError:
            client.close()
            return

        def pump(source, target):
            try:
                while block := source.recv(65536):
                    target.sendall(block)
            except OSError:
                pass
            finally:
                try:
                    target.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        with client, upstream:
            forward = threading.Thread(target=pump, args=(client, upstream), daemon=True)
            forward.start()
            pump(upstream, client)
            forward.join(5)


class BenchRunnerTest(unittest.TestCase):
    def tier(self, identifier):
        return next(tier for tier in TIERS if tier.identifier == identifier)

    def test_records_have_integrity_and_no_staging_residue(self):
        with tempfile.TemporaryDirectory() as temporary:
            records = run_suite([self.tier("T01"), self.tier("T04")], interrupts="both",
                                seed=17, timeout=60, workdir=temporary)
            self.assertEqual([record["tier"] for record in records], ["T01", "T04"])
            for record in records:
                self.assertTrue(record["passed"], record["error"])
                self.assertEqual(record["resume_count"], 2)
                self.assertEqual(record["writer_kills"], 1)
                self.assertEqual(record["published_sha256"], stream_digest(17, record["size_bytes"]))
                self.assertEqual(record["staging_residue"], [])
                self.assertGreater(record["elapsed_ms"], 0)
                self.assertGreaterEqual(record["sha256_ms"], 0)
                self.assertGreater(record["writer_peak_rss_kib"], 0)
                self.assertGreater(record["reader_peak_rss_kib"], 0)
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_batched_staging_does_not_delay_the_planned_kill(self):
        with tempfile.TemporaryDirectory() as temporary:
            records = run_suite([self.tier("T14")], interrupts="both", seed=53, timeout=60,
                                workdir=temporary)
            record = records[0]
            self.assertTrue(record["passed"], record["error"])
            self.assertEqual(record["writer_kills"], 1)
            self.assertEqual(record["resume_count"], 2)
            self.assertLess(record["kill_wait_ms"], 1000)
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_interrupt_modes_and_jsonl_schema(self):
        with tempfile.TemporaryDirectory() as temporary:
            metrics = Path(temporary) / "metrics.jsonl"
            expectations = {"clean": (0, 0), "disconnect": (1, 0), "kill": (1, 1), "both": (2, 1)}
            for mode, (resumes, kills) in expectations.items():
                with self.subTest(interrupts=mode):
                    records = run_suite([self.tier("T02")], interrupts=mode, seed=31, timeout=60,
                                        workdir=temporary, jsonl=metrics)
                    record = records[0]
                    self.assertTrue(record["passed"], record["error"])
                    self.assertEqual(record["resume_count"], resumes)
                    self.assertEqual(record["writer_kills"], kills)
            lines = metrics.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 4)
            for line in lines:
                record = json.loads(line)
                for field, kind in REQUIRED_FIELDS.items():
                    self.assertIn(field, record)
                    self.assertIsInstance(record[field], kind)
                self.assertTrue(record["passed"])
            self.assertEqual(sorted(path.name for path in Path(temporary).iterdir()),
                             ["metrics.jsonl"])

    def test_proxy_gateway_routes_every_resumed_connection(self):
        port = free_port()
        with tempfile.TemporaryDirectory() as temporary, Forwarder(("127.0.0.1", port)) as gateway:
            records = run_suite([self.tier("T01")], interrupts="disconnect", seed=43, timeout=60,
                                proxy=gateway.address, listen_port=port, workdir=temporary)
            self.assertTrue(records[0]["passed"], records[0]["error"])
            self.assertEqual(records[0]["resume_count"], 1)
            self.assertEqual(gateway.connections, 2)
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_cli_writes_summary_and_cleans_temporary_roots(self):
        with tempfile.TemporaryDirectory() as temporary, tempfile.TemporaryDirectory() as output:
            metrics = Path(output) / "metrics.jsonl"
            completed = subprocess.run(
                [sys.executable, "-B", str(RUNNER), "--tiers", "T01,T02", "--interrupts", "clean",
                 "--jsonl", str(metrics), "--workdir", temporary],
                cwd=output, capture_output=True, text=True, timeout=120,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("T01", completed.stdout)
            self.assertIn("T02", completed.stdout)
            self.assertIn("pass", completed.stdout)
            self.assertEqual(len(metrics.read_text(encoding="utf-8").splitlines()), 2)
            self.assertEqual(sorted(path.name for path in Path(output).iterdir()), ["metrics.jsonl"])
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_cli_rejects_unknown_tier_without_creating_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            completed = subprocess.run(
                [sys.executable, "-B", str(RUNNER), "--tiers", "T25"],
                cwd=temporary, capture_output=True, text=True, timeout=60,
            )
            self.assertEqual(completed.returncode, 2)
            self.assertIn("unknown tier identifier", completed.stderr)
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_unreachable_proxy_fails_without_residue(self):
        with tempfile.TemporaryDirectory() as temporary:
            records = run_suite([self.tier("T01")], interrupts="clean", seed=5, timeout=30,
                                proxy=("127.0.0.1", free_port()), listen_port=free_port(),
                                workdir=temporary)
            self.assertFalse(records[0]["passed"])
            self.assertEqual(records[0]["staging_residue"], [])
            self.assertEqual(list(Path(temporary).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
