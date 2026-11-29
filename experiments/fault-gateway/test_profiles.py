"""Self-tests for the four shipped stress profiles (L0-L3) over loopback."""

from __future__ import annotations

import asyncio
import time
import unittest

import fault_gateway as fg
import fixtures as fx

L2_CONNECTIONS = 12


class ProfilesTest(fx.AsyncGatewayTest):
    async def start_gateway(self, profile: str, upstream_port: int,
                            seed: int = 7) -> fg.FaultGateway:
        gateway = fg.FaultGateway(fg.profile_preset(profile, seed=seed),
                                  "127.0.0.1", 0, "127.0.0.1", upstream_port)
        await gateway.start()
        self.addAsyncCleanup(gateway.stop)
        return gateway

    def test_profiles_are_distinct_and_valid(self):
        baseline, throttle, flaky, chaos = [
            fg.profile_preset(name, seed=3) for name in fg.PROFILE_CHOICES]
        for config in (baseline, throttle, flaky, chaos):
            config.validate()
            self.assertEqual(config.seed, 3)
        self.assertEqual(baseline.profile, "L0-Baseline")
        self.assertIsNone(baseline.rate_bytes_per_second)
        self.assertEqual(baseline.latency_rtt_ms, 0.0)
        self.assertEqual((baseline.fin_prob, baseline.rst_prob), (0.0, 0.0))
        self.assertIsNone(baseline.blackhole_after_bytes)
        self.assertEqual(baseline.outage_window_ms, 0.0)
        self.assertEqual(baseline.corrupt_mode, "none")

        self.assertEqual(throttle.rate_bytes_per_second, 512 * 1024)
        self.assertGreater(throttle.latency_rtt_ms, 0.0)
        self.assertGreater(throttle.jitter_ms, 0.0)
        self.assertEqual((throttle.fin_prob, throttle.rst_prob), (0.0, 0.0))

        self.assertGreater(flaky.fin_prob, 0.0)
        self.assertGreater(flaky.rst_prob, 0.0)
        self.assertLess(flaky.rate_bytes_per_second, throttle.rate_bytes_per_second)

        self.assertGreater(chaos.rst_prob, flaky.rst_prob)
        self.assertGreater(chaos.blackhole_ms, 0.0)
        self.assertIsNotNone(chaos.blackhole_after_bytes)
        self.assertGreater(chaos.outage_window_ms, 0.0)
        self.assertGreater(chaos.outage_period_ms, chaos.outage_window_ms)

    def test_unknown_profile_is_rejected(self):
        with self.assertRaises(ValueError):
            fg.profile_preset("L9-Imaginary")

    async def test_l0_baseline_is_a_transparent_passthrough(self):
        async with fx.download_server(fx.PAYLOAD) as upstream:
            gateway = await self.start_gateway("L0-Baseline", upstream.port)
            data, elapsed, _ = await fx.fetch(gateway.bound_port)
        self.assertEqual(data, fx.PAYLOAD)
        self.assertLess(elapsed, 0.6)
        self.assertEqual(gateway.telemetry.injected_fin, 0)
        self.assertEqual(gateway.telemetry.injected_rst, 0)
        self.assertEqual(gateway.telemetry.injected_blackholes, 0)
        self.assertEqual(gateway.telemetry.injected_outages, 0)

    async def test_l1_throttle_caps_bandwidth_and_adds_latency(self):
        async with fx.download_server(fx.MEDIUM_PAYLOAD) as upstream:
            gateway = await self.start_gateway("L1-Throttle", upstream.port)
            data, elapsed, _ = await fx.fetch(gateway.bound_port)
        self.assertEqual(data, fx.MEDIUM_PAYLOAD)
        # 128 KiB against a 512 KiB/s cap with a 16 KiB burst takes at least 0.18 s.
        self.assertGreaterEqual(elapsed, 0.18)
        effective = len(data) / elapsed
        self.assertLessEqual(effective, 512 * 1024 * 1.5)
        self.assertGreater(effective, 128 * 1024)
        self.assertEqual(gateway.telemetry.injected_fin, 0)
        self.assertEqual(gateway.telemetry.injected_rst, 0)

    async def test_l2_flaky_injects_mid_stream_closes(self):
        async with fx.download_server(fx.FLAKY_PAYLOAD) as upstream:
            gateway = await self.start_gateway("L2-Flaky", upstream.port, seed=7)
            truncated = 0
            aborted = 0
            for _ in range(L2_CONNECTIONS):
                try:
                    data, _, _ = await fx.fetch(gateway.bound_port, timeout=10)
                except ConnectionResetError:
                    aborted += 1
                    continue
                if len(data) < len(fx.FLAKY_PAYLOAD):
                    truncated += 1
        faults = gateway.telemetry.injected_fin + gateway.telemetry.injected_rst
        self.assertGreaterEqual(faults, 1)
        self.assertGreaterEqual(truncated + aborted, 1)
        self.assertEqual(gateway.telemetry.connections_total, L2_CONNECTIONS)

    async def test_l3_chaos_injects_stalls_and_outage_windows(self):
        async with fx.download_server(fx.CHAOS_PAYLOAD) as upstream:
            gateway = await self.start_gateway("L3-Chaos", upstream.port, seed=7)
            deadline = time.monotonic() + 6.0
            attempts = 0
            while time.monotonic() < deadline:
                if (gateway.telemetry.injected_blackholes
                        and gateway.telemetry.injected_outages
                        and gateway.telemetry.injected_rst):
                    break
                attempts += 1
                try:
                    await fx.fetch(gateway.bound_port, timeout=8)
                except (ConnectionRefusedError, ConnectionResetError, OSError,
                        asyncio.TimeoutError):
                    pass
                await asyncio.sleep(0.01)
        self.assertGreaterEqual(attempts, 1)
        self.assertGreaterEqual(gateway.telemetry.injected_blackholes, 1)
        self.assertGreaterEqual(gateway.telemetry.injected_outages, 1)
        self.assertGreaterEqual(gateway.telemetry.injected_rst, 1)
        self.assertGreater(gateway.telemetry.bytes_down, 0)

    async def test_telemetry_snapshot_document(self):
        async with fx.download_server(fx.SMALL_PAYLOAD) as upstream:
            gateway = await self.start_gateway("L0-Baseline", upstream.port)
            data, _, _ = await fx.fetch(gateway.bound_port)
        self.assertEqual(data, fx.SMALL_PAYLOAD)
        snapshot = gateway.telemetry.snapshot()
        self.assertEqual(tuple(snapshot.keys()), fg.TELEMETRY_FIELDS)
        self.assertEqual(snapshot["profile"], "L0-Baseline")
        self.assertEqual(snapshot["seed"], 7)
        self.assertEqual(snapshot["connections_total"], 1)
        self.assertEqual(snapshot["bytes_down"], len(fx.SMALL_PAYLOAD))
        self.assertGreaterEqual(snapshot["elapsed_ms"], 0.0)
        self.assertGreater(snapshot["effective_throughput_bps"], 0.0)


if __name__ == "__main__":
    unittest.main()
