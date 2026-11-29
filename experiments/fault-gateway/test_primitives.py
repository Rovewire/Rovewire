"""Self-tests for each fault primitive injected by the loopback gateway."""

from __future__ import annotations

import asyncio
import tempfile
import time
import unittest
from pathlib import Path

import fault_gateway as fg
import fixtures as fx


class PrimitivesTest(fx.AsyncGatewayTest):
    """Every test drives a real TCP connection through the proxy on 127.0.0.1."""

    async def start_gateway(self, config: fg.FaultConfig, upstream_port: int,
                            **kwargs) -> fg.FaultGateway:
        gateway = fg.FaultGateway(config, "127.0.0.1", 0, "127.0.0.1", upstream_port, **kwargs)
        await gateway.start()
        self.addAsyncCleanup(gateway.stop)
        return gateway

    # -- bandwidth ---------------------------------------------------------

    async def test_rate_limit_caps_throughput(self):
        payload = fx.MEDIUM_PAYLOAD
        async with fx.download_server(payload) as upstream:
            baseline = await self.start_gateway(fg.FaultConfig(seed=1), upstream.port)
            plain, plain_elapsed, _ = await fx.fetch(baseline.bound_port)
            self.assertEqual(plain, payload)
            self.assertLess(plain_elapsed, 0.5)

            throttled = await self.start_gateway(
                fg.FaultConfig(rate_bytes_per_second=64 * 1024, seed=1), upstream.port)
            data, elapsed, _ = await fx.fetch(throttled.bound_port)
        self.assertEqual(data, payload)
        # (128 KiB - 16 KiB burst) / 64 KiB/s leaves at least 1.5 s of metering.
        self.assertGreaterEqual(elapsed, 1.5)
        self.assertLessEqual(len(data) / elapsed, 64 * 1024 * 1.35)

    async def test_token_bucket_blocks_and_rejects_oversized_acquisition(self):
        bucket = fg.TokenBucket(1024, 2048)
        with self.assertRaises(ValueError):
            await bucket.acquire(4096)
        started = time.monotonic()
        await bucket.acquire(2048)
        await bucket.acquire(2048)
        self.assertGreaterEqual(time.monotonic() - started, 1.7)

    # -- latency -----------------------------------------------------------

    async def test_latency_adds_round_trip_delay(self):
        async with fx.echo_server() as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(latency_rtt_ms=200.0, seed=4), upstream.port)
            data, elapsed, _ = await fx.fetch(gateway.bound_port, b"ping")
        self.assertEqual(data, b"ping")
        self.assertGreaterEqual(elapsed, 0.18)
        self.assertLess(elapsed, 0.6)

    async def test_jitter_is_bounded_and_bounded_samples_are_seeded(self):
        delays = fg.DelayModel(100.0, 40.0, 99).sample_sequence(32)
        again = fg.DelayModel(100.0, 40.0, 99).sample_sequence(32)
        other = fg.DelayModel(100.0, 40.0, 100).sample_sequence(32)
        self.assertEqual(delays, again)
        self.assertNotEqual(delays, other)
        for sample in delays:
            self.assertGreaterEqual(sample, 0.05)
            self.assertLessEqual(sample, 0.09)

    async def test_jittered_round_trip_stays_within_bounds(self):
        async with fx.echo_server() as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(latency_rtt_ms=100.0, jitter_ms=40.0, seed=11), upstream.port)
            data, elapsed, _ = await fx.fetch(gateway.bound_port, b"ping")
        self.assertEqual(data, b"ping")
        self.assertGreaterEqual(elapsed, 0.10)
        self.assertLessEqual(elapsed, 0.10 + 0.08 + 0.20)

    # -- connection faults -------------------------------------------------

    async def test_fin_after_bytes_closes_cleanly(self):
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(fin_after_bytes=4096, seed=2), upstream.port)
            data, _, _ = await fx.fetch(gateway.bound_port)
            self.assertEqual(len(data), 4096)
            self.assertEqual(data, fx.PAYLOAD[:4096])
        self.assertEqual(gateway.telemetry.injected_fin, 1)
        self.assertEqual(gateway.telemetry.injected_rst, 0)

    async def test_rst_after_bytes_resets_the_connection(self):
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(rst_after_bytes=4096, seed=2), upstream.port)
            with self.assertRaises(ConnectionResetError):
                await fx.fetch(gateway.bound_port)
        self.assertEqual(gateway.telemetry.injected_rst, 1)
        self.assertEqual(gateway.telemetry.injected_fin, 0)

    async def test_blackhole_stalls_without_closing_then_recovers(self):
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(blackhole_after_bytes=4096, blackhole_ms=400.0, seed=6),
                upstream.port)
            reader, writer = await asyncio.open_connection("127.0.0.1", gateway.bound_port)
            try:
                prefix = await asyncio.wait_for(reader.readexactly(4096), 10)
                with self.assertRaises(asyncio.TimeoutError):
                    await asyncio.wait_for(reader.read(1), 0.15)
                rest, _ = await fx.read_to_eof(reader, 30)
            finally:
                writer.close()
        self.assertEqual(prefix, fx.PAYLOAD[:4096])
        self.assertEqual(prefix + rest, fx.PAYLOAD)
        self.assertEqual(gateway.telemetry.injected_blackholes, 1)

    async def test_outage_rejects_new_connections_then_recovers(self):
        async with fx.download_server(fx.SMALL_PAYLOAD) as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(outage_period_ms=800.0, outage_window_ms=400.0, seed=8),
                upstream.port)
            before, _, _ = await fx.fetch(gateway.bound_port, timeout=5)
            self.assertEqual(before, fx.SMALL_PAYLOAD)

            await gateway.wait_for_outage(3)
            with self.assertRaises(ConnectionRefusedError):
                await asyncio.open_connection("127.0.0.1", gateway.bound_port)

            await gateway.wait_for_service(3)
            after, _, _ = await fx.fetch(gateway.bound_port, timeout=5)
            self.assertEqual(after, fx.SMALL_PAYLOAD)
        self.assertGreaterEqual(gateway.telemetry.injected_outages, 1)

    # -- integrity ---------------------------------------------------------

    async def test_corruption_flip_changes_exactly_one_byte(self):
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(corrupt_mode="flip", corrupt_at_bytes=100, seed=3),
                upstream.port)
            data, _, _ = await fx.fetch(gateway.bound_port)
        self.assertEqual(len(data), len(fx.PAYLOAD))
        differences = [index for index, (got, want) in enumerate(zip(data, fx.PAYLOAD))
                       if got != want]
        self.assertEqual(differences, [100])

    async def test_corruption_truncate_drops_exactly_one_byte(self):
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway(
                fg.FaultConfig(corrupt_mode="truncate", corrupt_at_bytes=100, seed=3),
                upstream.port)
            data, _, _ = await fx.fetch(gateway.bound_port)
        self.assertEqual(len(data), len(fx.PAYLOAD) - 1)
        self.assertEqual(data[:100], fx.PAYLOAD[:100])
        self.assertEqual(data[100:], fx.PAYLOAD[101:])

    async def test_corruption_stays_disabled_without_an_explicit_mode(self):
        config = fg.FaultConfig(corrupt_prob=1.0, corrupt_at_bytes=0, seed=3)
        self.assertEqual(config.corrupt_mode, "none")
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway(config, upstream.port)
            data, _, _ = await fx.fetch(gateway.bound_port)
        self.assertEqual(data, fx.PAYLOAD)

    # -- TLS transparency --------------------------------------------------

    @unittest.skipUnless(fx.have_openssl(), "openssl is required to mint a test certificate")
    async def test_tls_session_passes_through_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            server_context, client_context = fx.tls_contexts(Path(directory))
            async with fx.echo_server(server_context) as upstream:
                gateway = await self.start_gateway(fg.FaultConfig(seed=1), upstream.port)
                received = await fx.fetch_tls(gateway.bound_port, fx.SMALL_PAYLOAD, client_context)
        self.assertEqual(received, fx.SMALL_PAYLOAD)
        self.assertEqual(gateway.telemetry.injected_fin, 0)
        self.assertGreaterEqual(gateway.telemetry.bytes_down, len(fx.SMALL_PAYLOAD))

    # -- determinism -------------------------------------------------------

    async def test_seeded_fault_decisions_are_reproducible(self):
        config = fg.FaultConfig(fin_prob=0.2, rst_prob=0.2, corrupt_mode="flip",
                                corrupt_prob=0.3, seed=4242)
        first = self._decision_trace(config, 64)
        second = self._decision_trace(config, 64)
        other = self._decision_trace(fg.FaultConfig(fin_prob=0.2, rst_prob=0.2,
                                                    corrupt_mode="flip", corrupt_prob=0.3,
                                                    seed=4243), 64)
        self.assertEqual(first, second)
        self.assertNotEqual(first, other)
        self.assertGreater(sum(1 for decision in first if "fin" in decision), 0)

    @staticmethod
    def _decision_trace(config: fg.FaultConfig, count: int) -> list[str]:
        decider = fg.FaultDecider(config)
        trace = []
        for _ in range(count):
            decisions = []
            if decider.should_fin():
                decisions.append("fin")
            if decider.should_rst():
                decisions.append("rst")
            if decider.should_corrupt():
                decisions.append(f"corrupt:{decider.corruption_offset(1024)}")
            trace.append(",".join(decisions))
        return trace


if __name__ == "__main__":
    unittest.main()
