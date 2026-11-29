"""Self-tests for the fault-gateway command line surface and telemetry output."""

from __future__ import annotations

import asyncio
import json
import signal
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import fault_gateway as fg
import fixtures as fx

SCRIPT = Path(__file__).resolve().parent / "fault_gateway.py"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class CliParsingTest(unittest.TestCase):
    def test_byte_rate_units(self):
        self.assertEqual(fg.parse_byte_rate("64KiB"), 64 * 1024)
        self.assertEqual(fg.parse_byte_rate("512KiB/s"), 512 * 1024)
        self.assertEqual(fg.parse_byte_rate("4MiB"), 4 * 1024 * 1024)
        self.assertEqual(fg.parse_byte_rate("1048576"), 1048576)
        self.assertIsNone(fg.parse_byte_rate("off"))
        self.assertIsNone(fg.parse_byte_rate("0"))
        with self.assertRaises(ValueError):
            fg.parse_byte_rate("fast")
        with self.assertRaises(ValueError):
            fg.parse_byte_rate("12 parsecs")

    def test_endpoint_parsing(self):
        self.assertEqual(fg.parse_endpoint("127.0.0.1:19000"), ("127.0.0.1", 19000))
        self.assertEqual(fg.parse_endpoint("relay.internal:443"), ("relay.internal", 443))
        with self.assertRaises(ValueError):
            fg.parse_endpoint("127.0.0.1")
        with self.assertRaises(ValueError):
            fg.parse_endpoint("127.0.0.1:notaport")

    def test_cli_overrides_profile_defaults(self):
        parser = fg.build_parser()
        args = parser.parse_args([
            "--upstream", "127.0.0.1:19001",
            "--profile", "L3-Chaos",
            "--seed", "99",
            "--rate", "64KiB",
            "--latency-ms", "250",
            "--jitter-ms", "0",
            "--rst-prob", "0",
            "--corrupt-mode", "flip",
        ])
        config = fg.build_config(args)
        self.assertEqual(config.profile, "L3-Chaos")
        self.assertEqual(config.seed, 99)
        self.assertEqual(config.rate_bytes_per_second, 64 * 1024)
        self.assertEqual(config.latency_rtt_ms, 250.0)
        self.assertEqual(config.jitter_ms, 0.0)
        self.assertEqual(config.rst_prob, 0.0)
        self.assertEqual(config.corrupt_mode, "flip")
        # Untouched profile values survive the merge.
        self.assertGreater(config.blackhole_ms, 0.0)
        self.assertGreater(config.outage_window_ms, 0.0)

    def test_cli_disables_rate_cap_explicitly(self):
        args = fg.build_parser().parse_args([
            "--upstream", "127.0.0.1:19001", "--profile", "L1-Throttle", "--rate", "off"])
        self.assertIsNone(fg.build_config(args).rate_bytes_per_second)

    def test_invalid_combination_exits_with_status_two(self):
        completed = subprocess.run(
            [sys.executable, str(SCRIPT), "--upstream", "127.0.0.1:19001",
             "--blackhole-after-bytes", "4096"],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(completed.returncode, 2)
        self.assertIn("blackhole_ms", completed.stderr)


class CliRuntimeTest(fx.AsyncGatewayTest):
    async def _spawn(self, *arguments: str) -> asyncio.subprocess.Process:
        process = await asyncio.create_subprocess_exec(
            sys.executable, str(SCRIPT), *arguments,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.addAsyncCleanup(self._reap, process)
        return process

    @staticmethod
    async def _reap(process: asyncio.subprocess.Process) -> None:
        if process.returncode is None:
            process.kill()
            await process.wait()

    @staticmethod
    async def _await_listening(port: int, timeout: float = 10.0) -> None:
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            try:
                reader, writer = await asyncio.open_connection("127.0.0.1", port)
            except OSError:
                await asyncio.sleep(0.02)
                continue
            writer.close()
            return
        raise AssertionError(f"gateway never started listening on port {port}")

    async def test_cli_writes_telemetry_document_on_shutdown(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "telemetry.json"
            port = free_port()
            async with fx.download_server(fx.SMALL_PAYLOAD) as upstream:
                process = await self._spawn(
                    "--listen", f"127.0.0.1:{port}",
                    "--upstream", f"127.0.0.1:{upstream.port}",
                    "--profile", "L1-Throttle", "--seed", "1234",
                    "--duration-ms", "1200",
                    "--telemetry-file", str(target),
                    "--no-telemetry-stdout", "--log-level", "warning")
                await self._await_listening(port)
                data, _, _ = await fx.fetch(port, timeout=10)
                self.assertEqual(data, fx.SMALL_PAYLOAD)
                await asyncio.wait_for(process.communicate(), 20)
            self.assertEqual(process.returncode, 0)
            document = json.loads(target.read_text(encoding="utf-8"))

        self.assertEqual(tuple(document.keys()), fg.TELEMETRY_FIELDS)
        self.assertEqual(document["profile"], "L1-Throttle")
        self.assertEqual(document["seed"], 1234)
        self.assertGreaterEqual(document["connections_total"], 1)
        self.assertGreaterEqual(document["bytes_down"], len(fx.SMALL_PAYLOAD))
        self.assertEqual(document["injected_fin"], 0)
        self.assertEqual(document["injected_rst"], 0)
        self.assertGreaterEqual(document["elapsed_ms"], 1000.0)
        self.assertGreater(document["effective_throughput_bps"], 0.0)

    async def test_cli_dumps_telemetry_on_sigusr1_request(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "telemetry.json"
            port = free_port()
            async with fx.download_server(fx.SMALL_PAYLOAD) as upstream:
                process = await self._spawn(
                    "--listen", f"127.0.0.1:{port}",
                    "--upstream", f"127.0.0.1:{upstream.port}",
                    "--profile", "L0-Baseline", "--seed", "5",
                    "--duration-ms", "8000",
                    "--telemetry-file", str(target),
                    "--no-telemetry-stdout", "--log-level", "warning")
                await self._await_listening(port)
                data, _, _ = await fx.fetch(port, timeout=10)
                self.assertEqual(data, fx.SMALL_PAYLOAD)

                process.send_signal(signal.SIGUSR1)
                deadline = asyncio.get_running_loop().time() + 5.0
                while not target.exists():
                    if asyncio.get_running_loop().time() > deadline:
                        raise AssertionError("telemetry was never written on SIGUSR1")
                    await asyncio.sleep(0.02)
                document = json.loads(target.read_text(encoding="utf-8"))
                self.assertEqual(document["profile"], "L0-Baseline")
                self.assertGreaterEqual(document["connections_total"], 1)

                process.terminate()
                await asyncio.wait_for(process.communicate(), 20)
            self.assertEqual(process.returncode, 0)


if __name__ == "__main__":
    unittest.main()
