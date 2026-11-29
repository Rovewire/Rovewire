#!/usr/bin/env python3
"""Deterministic fault-injection TCP proxy harness for Rovewire R0 feasibility work.

The gateway is a byte-level proxy. It forwards both directions of a TCP stream
without parsing or terminating the protocol, so plain TCP and TLS sessions pass
through unchanged while the harness injects rate limits, latency, mid-stream
closes, resets, half-open stalls, outage windows and optional payload
corruption.

Example:

    python3 experiments/fault-gateway/fault_gateway.py \
        --listen 127.0.0.1:19000 --upstream 127.0.0.1:19001 \
        --profile L2-Flaky --seed 1234 --telemetry-file /tmp/telemetry.json

Every stochastic decision is drawn from --seed so a scenario can be replayed.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import dataclasses
import json
import logging
import random
import re
import signal
import socket
import struct
import sys
import time
from typing import Any, Callable

__all__ = [
    "FaultConfig",
    "FaultDecider",
    "DelayModel",
    "TokenBucket",
    "Telemetry",
    "FaultGateway",
    "PROFILE_CHOICES",
    "TELEMETRY_FIELDS",
    "parse_byte_rate",
    "profile_preset",
    "build_config",
    "main",
]

KIB = 1024
MIB = 1024 * 1024

LOG = logging.getLogger("fault_gateway")

PROFILE_CHOICES = ("L0-Baseline", "L1-Throttle", "L2-Flaky", "L3-Chaos")

TELEMETRY_FIELDS = (
    "profile",
    "seed",
    "connections_total",
    "bytes_up",
    "bytes_down",
    "injected_fin",
    "injected_rst",
    "injected_blackholes",
    "injected_outages",
    "elapsed_ms",
    "effective_throughput_bps",
)

FAULT_DIRECTIONS = ("down", "up", "both")
CORRUPT_MODES = ("none", "flip", "truncate")

_RATE_RE = re.compile(r"^(?P<value>\d+(?:\.\d+)?)\s*(?P<unit>[a-z]*)$")
_RATE_UNITS = {
    "": 1.0,
    "b": 1.0,
    "byte": 1.0,
    "bytes": 1.0,
    "k": float(KIB),
    "kb": 1000.0,
    "kib": float(KIB),
    "m": float(MIB),
    "mb": 1_000_000.0,
    "mib": float(MIB),
    "g": float(KIB**3),
    "gb": 1_000_000_000.0,
    "gib": float(KIB**3),
}


def parse_byte_rate(text: str | int | float | None) -> float | None:
    """Parse 64KiB/512KiB/s/4MiB/1048576 into bytes per second.

    "off", "none", "unlimited" and "0" disable the cap and return None.
    """
    if text is None:
        return None
    if isinstance(text, (int, float)):
        return float(text) if float(text) > 0 else None
    token = str(text).strip().lower().replace("/s", "").replace("ps", "")
    if token in ("off", "none", "unlimited", "0", ""):
        return None
    match = _RATE_RE.match(token)
    if not match:
        raise ValueError(f"invalid byte rate: {text!r}")
    unit = match.group("unit")
    if unit not in _RATE_UNITS:
        raise ValueError(f"unknown byte rate unit: {unit!r}")
    return float(match.group("value")) * _RATE_UNITS[unit]


def parse_endpoint(text: str) -> tuple[str, int]:
    """Split HOST:PORT into a host and port pair."""
    host, separator, port = str(text).rpartition(":")
    if not separator or not host:
        raise ValueError(f"invalid endpoint: {text!r}")
    try:
        number = int(port)
    except ValueError as error:
        raise ValueError(f"invalid endpoint port: {port!r}") from error
    if not 0 <= number <= 65535:
        raise ValueError(f"endpoint port out of range: {number}")
    return host, number


@dataclasses.dataclass(frozen=True)
class FaultConfig:
    """Immutable description of every impairment the gateway can inject."""

    profile: str = "custom"
    seed: int = 0
    rate_bytes_per_second: float | None = None
    burst_bytes: float | None = None
    latency_rtt_ms: float = 0.0
    jitter_ms: float = 0.0
    fault_direction: str = "down"
    fin_after_bytes: int | None = None
    fin_prob: float = 0.0
    rst_after_bytes: int | None = None
    rst_prob: float = 0.0
    blackhole_after_bytes: int | None = None
    blackhole_every_bytes: int | None = None
    blackhole_ms: float = 0.0
    outage_window_ms: float = 0.0
    outage_period_ms: float = 0.0
    corrupt_mode: str = "none"
    corrupt_prob: float = 0.0
    corrupt_at_bytes: int | None = None
    corrupt_direction: str = "down"
    chunk_bytes: int = 16384

    def validate(self) -> None:
        """Reject combinations that would make the scenario ambiguous."""
        if self.fault_direction not in FAULT_DIRECTIONS:
            raise ValueError(f"invalid fault direction: {self.fault_direction!r}")
        if self.corrupt_direction not in FAULT_DIRECTIONS:
            raise ValueError(f"invalid corrupt direction: {self.corrupt_direction!r}")
        if self.corrupt_mode not in CORRUPT_MODES:
            raise ValueError(f"invalid corrupt mode: {self.corrupt_mode!r}")
        if self.chunk_bytes < 1:
            raise ValueError("chunk_bytes must be positive")
        for name in ("latency_rtt_ms", "jitter_ms", "blackhole_ms"):
            if getattr(self, name) < 0:
                raise ValueError(f"{name} must not be negative")
        for name in ("fin_prob", "rst_prob", "corrupt_prob"):
            if not 0.0 <= getattr(self, name) <= 1.0:
                raise ValueError(f"{name} must be within [0, 1]")
        for name in ("fin_after_bytes", "rst_after_bytes", "blackhole_after_bytes",
                     "blackhole_every_bytes", "corrupt_at_bytes"):
            value = getattr(self, name)
            if value is not None and value < 0:
                raise ValueError(f"{name} must not be negative")
        if self.blackhole_after_bytes is not None and self.blackhole_ms <= 0:
            raise ValueError("blackhole_after_bytes requires a positive blackhole_ms")
        if self.blackhole_every_bytes is not None and self.blackhole_after_bytes is None:
            raise ValueError("blackhole_every_bytes requires blackhole_after_bytes")
        if (self.outage_window_ms <= 0) != (self.outage_period_ms <= 0):
            raise ValueError("outage_window_ms and outage_period_ms must be set together")
        if self.outage_period_ms and self.outage_window_ms >= self.outage_period_ms:
            raise ValueError("outage_window_ms must be shorter than outage_period_ms")
        if self.rate_bytes_per_second is not None and self.rate_bytes_per_second <= 0:
            raise ValueError("rate_bytes_per_second must be positive when set")


_PROFILE_PRESETS: dict[str, dict[str, Any]] = {
    "L0-Baseline": {},
    "L1-Throttle": {
        "rate_bytes_per_second": 512.0 * KIB,
        "latency_rtt_ms": 40.0,
        "jitter_ms": 15.0,
    },
    "L2-Flaky": {
        "rate_bytes_per_second": 256.0 * KIB,
        "latency_rtt_ms": 60.0,
        "jitter_ms": 30.0,
        "fin_prob": 0.05,
        "rst_prob": 0.05,
    },
    "L3-Chaos": {
        "rate_bytes_per_second": 128.0 * KIB,
        "latency_rtt_ms": 120.0,
        "jitter_ms": 60.0,
        "rst_prob": 0.08,
        "blackhole_after_bytes": 8192,
        "blackhole_every_bytes": 32768,
        "blackhole_ms": 150.0,
        "outage_period_ms": 600.0,
        "outage_window_ms": 250.0,
    },
}


def profile_preset(name: str, seed: int = 0) -> FaultConfig:
    """Return the shipped configuration for a stress profile."""
    try:
        preset = _PROFILE_PRESETS[name]
    except KeyError as error:
        raise ValueError(f"unknown profile: {name!r}") from error
    config = dataclasses.replace(FaultConfig(seed=seed, profile=name), **preset)
    config.validate()
    return config


class TokenBucket:
    """Monotonic token bucket metering forwarded bytes to a sustained rate.

    The bucket starts full, which bounds the initial burst to burst_bytes.
    Callers must never request more than chunk_limit at once.
    """

    __slots__ = ("rate", "burst", "_tokens", "_stamp", "_clock", "_lock")

    def __init__(
        self,
        rate_bytes_per_second: float,
        burst_bytes: float | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if rate_bytes_per_second <= 0:
            raise ValueError("rate_bytes_per_second must be positive")
        self.rate = float(rate_bytes_per_second)
        default_burst = max(1024.0, min(self.rate, 16384.0))
        self.burst = float(burst_bytes) if burst_bytes else default_burst
        if self.burst <= 0:
            raise ValueError("burst_bytes must be positive")
        self._tokens = self.burst
        self._clock = clock
        self._stamp = clock()
        self._lock = asyncio.Lock()

    @property
    def chunk_limit(self) -> int:
        """Largest read size that can be metered in a single acquisition."""
        return max(1, int(self.burst))

    async def acquire(self, count: int) -> None:
        """Block until count bytes may be forwarded."""
        if count < 0:
            raise ValueError("count must not be negative")
        if count == 0:
            return
        if count > self.burst:
            raise ValueError("acquire() exceeds the bucket burst")
        while True:
            async with self._lock:
                now = self._clock()
                elapsed = now - self._stamp
                if elapsed > 0:
                    self._tokens = min(self.burst, self._tokens + elapsed * self.rate)
                    self._stamp = now
                if self._tokens >= count:
                    self._tokens -= count
                    return
                wait = (count - self._tokens) / self.rate
            await asyncio.sleep(wait)


class DelayModel:
    """One-way propagation delay with bounded, seeded jitter.

    latency_rtt_ms is split evenly across both directions, so a request and its
    reply observe roughly latency_rtt_ms of round-trip latency. Jitter is drawn
    uniformly from [0, jitter_ms] per direction and therefore adds up to
    2 * jitter_ms to a round trip.
    """

    __slots__ = ("rtt_ms", "jitter_ms", "_rng")

    def __init__(self, rtt_ms: float = 0.0, jitter_ms: float = 0.0, seed: int = 0) -> None:
        self.rtt_ms = max(0.0, float(rtt_ms))
        self.jitter_ms = max(0.0, float(jitter_ms))
        self._rng = random.Random(seed)

    def one_way_delay(self) -> float:
        """Return the seconds to sleep before forwarding in one direction."""
        base = self.rtt_ms / 2000.0
        jitter = self._rng.uniform(0.0, self.jitter_ms / 1000.0) if self.jitter_ms else 0.0
        return base + jitter

    def sample_sequence(self, count: int) -> list[float]:
        """Return count samples, used by tests to prove seed determinism."""
        return [self.one_way_delay() for _ in range(count)]


class FaultDecider:
    """Seeded coin flips for probabilistic FIN, RST and corruption decisions.

    Fault draws and corruption draws use independent streams so enabling
    corruption never perturbs the fault schedule of a replay.
    """

    __slots__ = ("fin_prob", "rst_prob", "corrupt_prob", "corrupt_mode",
                 "_fault_rng", "_corrupt_rng")

    def __init__(self, config: FaultConfig) -> None:
        self.fin_prob = max(0.0, min(1.0, config.fin_prob))
        self.rst_prob = max(0.0, min(1.0, config.rst_prob))
        self.corrupt_prob = max(0.0, min(1.0, config.corrupt_prob))
        self.corrupt_mode = config.corrupt_mode
        self._fault_rng = random.Random(config.seed)
        self._corrupt_rng = random.Random(config.seed ^ 0xC0FFEE)

    def should_fin(self) -> bool:
        if self.fin_prob <= 0.0:
            return False
        return self._fault_rng.random() < self.fin_prob

    def should_rst(self) -> bool:
        if self.rst_prob <= 0.0:
            return False
        return self._fault_rng.random() < self.rst_prob

    def should_corrupt(self) -> bool:
        if self.corrupt_prob <= 0.0 or self.corrupt_mode == "none":
            return False
        return self._corrupt_rng.random() < self.corrupt_prob

    def corruption_offset(self, length: int) -> int:
        return self._corrupt_rng.randrange(length)


@dataclasses.dataclass
class Telemetry:
    """Counters backing the JSON summary emitted on shutdown or request."""

    profile: str = "custom"
    seed: int = 0
    connections_total: int = 0
    bytes_up: int = 0
    bytes_down: int = 0
    injected_fin: int = 0
    injected_rst: int = 0
    injected_blackholes: int = 0
    injected_outages: int = 0
    started_at: float = dataclasses.field(default_factory=time.monotonic)

    def snapshot(self) -> dict[str, Any]:
        """Return the stable telemetry document described by TELEMETRY_FIELDS."""
        elapsed_ms = max(0.0, (time.monotonic() - self.started_at) * 1000.0)
        total_bytes = self.bytes_up + self.bytes_down
        throughput = (total_bytes * 1000.0 / elapsed_ms) if elapsed_ms > 0 else 0.0
        return {
            "profile": self.profile,
            "seed": self.seed,
            "connections_total": self.connections_total,
            "bytes_up": self.bytes_up,
            "bytes_down": self.bytes_down,
            "injected_fin": self.injected_fin,
            "injected_rst": self.injected_rst,
            "injected_blackholes": self.injected_blackholes,
            "injected_outages": self.injected_outages,
            "elapsed_ms": round(elapsed_ms, 3),
            "effective_throughput_bps": round(throughput, 3),
        }


class _Connection:
    """Shared state for one proxied client/upstream pair."""

    __slots__ = ("client_reader", "client_writer", "up_writer", "closed")

    def __init__(self, client_reader: asyncio.StreamReader,
                 client_writer: asyncio.StreamWriter) -> None:
        self.client_reader = client_reader
        self.client_writer = client_writer
        self.up_writer: asyncio.StreamWriter | None = None
        self.closed = False


def _direction_matches(selector: str, direction: str) -> bool:
    return selector == "both" or selector == direction


def _abort_writer(writer: asyncio.StreamWriter | None) -> None:
    """Close a socket with SO_LINGER=0 so the peer observes a TCP RST."""
    if writer is None:
        return
    sock = writer.get_extra_info("socket")
    if sock is not None:
        with contextlib.suppress(OSError):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    with contextlib.suppress(Exception):
        writer.transport.abort()


async def _close_writer(writer: asyncio.StreamWriter | None, timeout: float = 2.0) -> None:
    if writer is None:
        return
    with contextlib.suppress(Exception):
        writer.close()
    with contextlib.suppress(Exception):
        await asyncio.wait_for(writer.wait_closed(), timeout)


class FaultGateway:
    """Transparent TCP proxy that injects deterministic network faults."""

    def __init__(
        self,
        config: FaultConfig,
        listen_host: str = "127.0.0.1",
        listen_port: int = 0,
        upstream_host: str = "127.0.0.1",
        upstream_port: int = 0,
        *,
        telemetry: Telemetry | None = None,
        connect_timeout_s: float = 5.0,
        connection_timeout_s: float = 0.0,
    ) -> None:
        config.validate()
        self.config = config
        self.listen_host = listen_host
        self._requested_port = int(listen_port)
        self.upstream_host = upstream_host
        self.upstream_port = int(upstream_port)
        self.telemetry = telemetry or Telemetry(profile=config.profile, seed=config.seed)
        self.connect_timeout_s = connect_timeout_s
        self.connection_timeout_s = connection_timeout_s

        self._delay = DelayModel(config.latency_rtt_ms, config.jitter_ms, config.seed)
        self._decider = FaultDecider(config)
        self._server: asyncio.AbstractServer | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._started_at = time.monotonic()
        self._outage_task: asyncio.Task[None] | None = None
        self._outage_active = False
        self.bound_port = self._requested_port

    # -- lifecycle ---------------------------------------------------------

    async def start(self) -> None:
        """Bind the listener and begin serving."""
        self._loop = asyncio.get_running_loop()
        self._started_at = self._loop.time()
        self.telemetry.started_at = time.monotonic()
        self._server = await asyncio.start_server(
            self._handle_client, self.listen_host, self._requested_port)
        self.bound_port = self._server.sockets[0].getsockname()[1]
        if self.config.outage_period_ms > 0 and self.config.outage_window_ms > 0:
            self._outage_task = asyncio.create_task(self._outage_loop(),
                                                    name="fault-gateway-outage")
        LOG.info("fault gateway listening on %s:%s -> %s:%s (%s)", self.listen_host,
                 self.bound_port, self.upstream_host, self.upstream_port, self.config.profile)

    async def stop(self) -> None:
        """Stop accepting, cancel background work and close the listener."""
        if self._outage_task is not None:
            task, self._outage_task = self._outage_task, None
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        await self._close_listener()
        self._outage_active = False

    @property
    def outage_active(self) -> bool:
        """True while the listener is closed inside a configured outage window."""
        return self._outage_active

    # -- listener / outage -------------------------------------------------

    async def _close_listener(self) -> None:
        server, self._server = self._server, None
        if server is None:
            return
        server.close()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(server.wait_closed(), 2.0)

    async def _open_listener(self) -> None:
        last_error: OSError | None = None
        for _ in range(60):
            try:
                self._server = await asyncio.start_server(
                    self._handle_client, self.listen_host, self.bound_port)
                return
            except OSError as error:  # the port may need a moment to be released
                last_error = error
                await asyncio.sleep(0.02)
        raise RuntimeError(f"could not reopen listener on port {self.bound_port}") from last_error

    def _phase(self) -> float:
        assert self._loop is not None
        period = self.config.outage_period_ms / 1000.0
        return (self._loop.time() - self._started_at) % period

    def _seconds_to_boundary(self) -> float:
        period = self.config.outage_period_ms / 1000.0
        window = self.config.outage_window_ms / 1000.0
        phase = self._phase()
        boundary = period - window
        return (boundary - phase) if phase < boundary else (period - phase)

    async def _outage_loop(self) -> None:
        """Close the listener during each outage window, then reopen it."""
        while True:
            await asyncio.sleep(self._seconds_to_boundary() + 0.002)
            await self._close_listener()
            self._outage_active = True
            self.telemetry.injected_outages += 1
            LOG.info("outage window open (%sms)", self.config.outage_window_ms)
            await asyncio.sleep(self._seconds_to_boundary() + 0.002)
            try:
                await self._open_listener()
            except RuntimeError as error:
                LOG.error("could not restore the listener: %s", error)
                continue
            self._outage_active = False
            LOG.info("outage window closed, listener restored")

    async def wait_for_outage(self, timeout: float = 5.0) -> None:
        """Wait until an outage window is active; used by tests and fixtures."""
        await asyncio.wait_for(self._poll(lambda: self._outage_active), timeout)

    async def wait_for_service(self, timeout: float = 5.0) -> None:
        """Wait until the listener is serving again after an outage."""
        await asyncio.wait_for(
            self._poll(lambda: not self._outage_active and self._server is not None), timeout)

    async def _poll(self, predicate: Callable[[], bool], interval: float = 0.005) -> None:
        while not predicate():
            await asyncio.sleep(interval)

    # -- connection handling ----------------------------------------------

    async def _handle_client(
        self,
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
    ) -> None:
        self.telemetry.connections_total += 1
        state = _Connection(client_reader, client_writer)
        try:
            if self._outage_active:
                LOG.info("dropping inbound connection during outage")
                _abort_writer(client_writer)
                return
            try:
                upstream = asyncio.open_connection(self.upstream_host, self.upstream_port)
                up_reader, up_writer = await asyncio.wait_for(upstream, self.connect_timeout_s)
            except (OSError, asyncio.TimeoutError) as error:
                LOG.warning("upstream connect failed: %s", error)
                _abort_writer(client_writer)
                return
            state.up_writer = up_writer
            relays = asyncio.gather(
                self._relay(client_reader, up_writer, "up", state),
                self._relay(up_reader, client_writer, "down", state),
            )
            if self.connection_timeout_s > 0:
                await asyncio.wait_for(relays, self.connection_timeout_s)
            else:
                await relays
        except asyncio.TimeoutError:
            LOG.warning("connection exceeded %ss, aborting", self.connection_timeout_s)
            _abort_writer(state.up_writer)
            _abort_writer(state.client_writer)
        except asyncio.CancelledError:
            _abort_writer(state.up_writer)
            _abort_writer(state.client_writer)
            raise
        finally:
            state.closed = True
            await _close_writer(state.up_writer)
            await _close_writer(state.client_writer)

    async def _relay(
        self,
        source: asyncio.StreamReader,
        sink: asyncio.StreamWriter,
        direction: str,
        state: _Connection,
    ) -> str:
        """Forward one direction, injecting faults at configured byte offsets."""
        config = self.config
        faults_on = _direction_matches(config.fault_direction, direction)
        corrupt_on = (config.corrupt_mode != "none"
                      and _direction_matches(config.corrupt_direction, direction))
        bucket = (TokenBucket(config.rate_bytes_per_second, config.burst_bytes)
                  if config.rate_bytes_per_second else None)
        chunk = config.chunk_bytes if bucket is None else min(config.chunk_bytes,
                                                             bucket.chunk_limit)

        delay = self._delay.one_way_delay()
        delayed = delay <= 0

        total = 0
        next_blackhole = config.blackhole_after_bytes if faults_on else None
        corrupt_at = config.corrupt_at_bytes if corrupt_on else None
        corrupt_done = False

        while not state.closed:
            try:
                data = await source.read(chunk)
            except (ConnectionError, OSError):
                state.closed = True
                _abort_writer(sink)
                return "aborted"
            if not data:
                self._half_close(sink)
                return "eof"

            action: str | None = None
            cut: int | None = None
            # Probabilistic faults are drawn for every chunk, including chunks
            # that also cross a position trigger, so a recurring blackhole can
            # never starve the seeded FIN/RST schedule.
            if faults_on and (config.fin_prob > 0.0 or config.rst_prob > 0.0):
                if self._decider.should_fin():
                    action = "fin"
                elif self._decider.should_rst():
                    action = "rst"
            if action is None and faults_on:
                triggers: list[tuple[int, int, str]] = []
                if config.fin_after_bytes is not None and config.fin_after_bytes >= total:
                    triggers.append((config.fin_after_bytes, 0, "fin"))
                if config.rst_after_bytes is not None and config.rst_after_bytes >= total:
                    triggers.append((config.rst_after_bytes, 1, "rst"))
                if next_blackhole is not None and next_blackhole >= total:
                    triggers.append((next_blackhole, 2, "blackhole"))
                if triggers:
                    offset, _, kind = min(triggers)
                    if offset <= total + len(data):
                        cut = max(0, offset - total)
                        action = kind

            if data and corrupt_on:
                data, corrupted = self._corrupt(data, total, corrupt_at, corrupt_done,
                                                self._decider)
                if corrupted:
                    if corrupt_at is not None:
                        corrupt_done = True
                    LOG.debug("corrupted %s payload at offset %s", direction, total)

            remainder = b""
            if action == "blackhole" and cut is not None:
                remainder = data[cut:]
                data = data[:cut]
            elif action is not None and cut is not None:
                data = data[:cut]

            if not delayed and (data or remainder):
                delayed = True
                if delay > 0:
                    await asyncio.sleep(delay)

            if data:
                if not await self._forward(data, sink, bucket, direction, state):
                    return "aborted"
                total += len(data)

            if action == "fin":
                self.telemetry.injected_fin += 1
                LOG.info("injecting FIN after %s bytes (%s)", total, direction)
                state.closed = True
                await _close_writer(sink, timeout=0.5)
                self._teardown(state, sink)
                return "fin"
            if action == "rst":
                self.telemetry.injected_rst += 1
                LOG.info("injecting RST after %s bytes (%s)", total, direction)
                state.closed = True
                _abort_writer(sink)
                self._teardown(state, sink)
                return "rst"
            if action == "blackhole":
                self.telemetry.injected_blackholes += 1
                LOG.info("blackholing %sms after %s bytes (%s)", config.blackhole_ms,
                         total, direction)
                if config.blackhole_every_bytes:
                    next_blackhole = next_blackhole + config.blackhole_every_bytes
                else:
                    next_blackhole = None
                await asyncio.sleep(config.blackhole_ms / 1000.0)
                if remainder:
                    if not await self._forward(remainder, sink, bucket, direction, state):
                        return "aborted"
                    total += len(remainder)

        return "closed"

    async def _forward(
        self,
        data: bytes,
        sink: asyncio.StreamWriter,
        bucket: TokenBucket | None,
        direction: str,
        state: _Connection,
    ) -> bool:
        """Meter and write one payload chunk, returning False when the peer is gone."""
        if bucket is not None:
            await bucket.acquire(len(data))
        if state.closed:
            return False
        try:
            sink.write(data)
            await sink.drain()
        except (ConnectionError, OSError):
            state.closed = True
            return False
        if direction == "up":
            self.telemetry.bytes_up += len(data)
        else:
            self.telemetry.bytes_down += len(data)
        return True

    @staticmethod
    def _half_close(writer: asyncio.StreamWriter) -> None:
        with contextlib.suppress(Exception):
            if writer.can_write_eof():
                writer.write_eof()
            else:
                writer.close()

    @staticmethod
    def _teardown(state: _Connection, keep: asyncio.StreamWriter) -> None:
        for writer in (state.client_writer, state.up_writer):
            if writer is not None and writer is not keep:
                _abort_writer(writer)

    @staticmethod
    def _corrupt(
        data: bytes,
        offset: int,
        corrupt_at: int | None,
        done: bool,
        decider: FaultDecider,
    ) -> tuple[bytes, bool]:
        """Damage at most one byte of the chunk.

        A one-shot corrupt_at offset takes priority and always applies. Otherwise
        corruption is drawn from the seeded probability stream. "flip" inverts the
        byte, "truncate" deletes it, which shifts the remainder of the stream.
        """
        index: int | None = None
        if corrupt_at is not None and not done:
            candidate = corrupt_at - offset
            if 0 <= candidate < len(data):
                index = candidate
        elif decider.corrupt_prob > 0 and decider.should_corrupt():
            index = decider.corruption_offset(len(data))
        if index is None:
            return data, False
        if decider.corrupt_mode == "truncate":
            return data[:index] + data[index + 1:], True
        patched = bytearray(data)
        patched[index] ^= 0xFF
        return bytes(patched), True


def build_config(args: argparse.Namespace) -> FaultConfig:
    """Merge a profile preset with explicit CLI overrides.

    An override applies only when its flag was supplied, so "rate off" can
    remove a preset cap instead of being mistaken for an absent flag.
    """
    config = profile_preset(args.profile, seed=args.seed)
    overrides: dict[str, Any] = {}

    def put(field: str, value: Any) -> None:
        if value is not None:
            overrides[field] = value

    if args.rate is not None:
        overrides["rate_bytes_per_second"] = parse_byte_rate(args.rate)
    put("burst_bytes", args.burst_bytes)
    put("latency_rtt_ms", args.latency_ms)
    put("jitter_ms", args.jitter_ms)
    put("fault_direction", args.fault_direction)
    put("fin_after_bytes", args.fin_after_bytes)
    put("fin_prob", args.fin_prob)
    put("rst_after_bytes", args.rst_after_bytes)
    put("rst_prob", args.rst_prob)
    put("blackhole_after_bytes", args.blackhole_after_bytes)
    put("blackhole_every_bytes", args.blackhole_every_bytes)
    put("blackhole_ms", args.blackhole_ms)
    put("outage_window_ms", args.outage_window_ms)
    put("outage_period_ms", args.outage_period_ms)
    put("corrupt_mode", args.corrupt_mode)
    put("corrupt_prob", args.corrupt_prob)
    put("corrupt_at_bytes", args.corrupt_at_bytes)
    put("corrupt_direction", args.corrupt_direction)
    put("chunk_bytes", args.chunk_bytes)
    merged = dataclasses.replace(config, **overrides)
    merged.validate()
    return merged


def _endpoint(text: str) -> tuple[str, int]:
    try:
        return parse_endpoint(text)
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="fault_gateway.py",
        description="Deterministic fault-injection TCP/TLS proxy for Rovewire R0 stress tests.",
    )
    parser.add_argument("--listen", type=_endpoint, default=("127.0.0.1", 19000),
                        metavar="HOST:PORT",
                        help="local address to accept on (default 127.0.0.1:19000)")
    parser.add_argument("--upstream", type=_endpoint, required=True, metavar="HOST:PORT",
                        help="relay/worker address the gateway forwards to")
    parser.add_argument("--profile", choices=PROFILE_CHOICES, default="L0-Baseline",
                        help="built-in impairment profile (default L0-Baseline)")
    parser.add_argument("--seed", type=int, default=0,
                        help="deterministic RNG seed (default 0)")
    parser.add_argument("--rate", default=None, metavar="RATE",
                        help="byte/second cap, e.g. 64KiB, 512KiB, 4MiB, or off")
    parser.add_argument("--burst-bytes", type=float, default=None,
                        help="token-bucket burst size in bytes")
    parser.add_argument("--latency-ms", type=float, default=None, metavar="MS",
                        help="base round-trip latency")
    parser.add_argument("--jitter-ms", type=float, default=None, metavar="MS",
                        help="bounded uniform jitter added per direction")
    parser.add_argument("--fault-direction", choices=FAULT_DIRECTIONS, default=None,
                        help="direction that FIN/RST/blackhole apply to (default down)")
    parser.add_argument("--fin-after-bytes", type=int, default=None, metavar="N",
                        help="close the stream cleanly after N forwarded bytes")
    parser.add_argument("--fin-prob", type=float, default=None, metavar="P",
                        help="per-chunk probability of a clean mid-stream close")
    parser.add_argument("--rst-after-bytes", type=int, default=None, metavar="N",
                        help="reset the stream after N forwarded bytes")
    parser.add_argument("--rst-prob", type=float, default=None, metavar="P",
                        help="per-chunk probability of a mid-stream TCP RST")
    parser.add_argument("--blackhole-after-bytes", type=int, default=None, metavar="N",
                        help="stall forwarding without closing after N forwarded bytes")
    parser.add_argument("--blackhole-every-bytes", type=int, default=None, metavar="N",
                        help="repeat the blackhole stall every N further bytes")
    parser.add_argument("--blackhole-ms", type=float, default=None, metavar="MS",
                        help="duration of each blackhole stall")
    parser.add_argument("--outage-window-ms", type=float, default=None, metavar="MS",
                        help="length of each outage window")
    parser.add_argument("--outage-period-ms", type=float, default=None, metavar="MS",
                        help="period between outage windows")
    parser.add_argument("--corrupt-mode", choices=CORRUPT_MODES, default=None,
                        help="payload corruption mode; disabled unless explicitly set")
    parser.add_argument("--corrupt-prob", type=float, default=None, metavar="P",
                        help="per-chunk probability of corruption")
    parser.add_argument("--corrupt-at-bytes", type=int, default=None, metavar="N",
                        help="corrupt exactly once at byte offset N")
    parser.add_argument("--corrupt-direction", choices=FAULT_DIRECTIONS, default=None,
                        help="direction that corruption applies to (default down)")
    parser.add_argument("--chunk-bytes", type=int, default=None, metavar="N",
                        help="relay read size (default 16384)")
    parser.add_argument("--connection-timeout-ms", type=float, default=0.0, metavar="MS",
                        help="abort a proxied connection after this duration (0 disables)")
    parser.add_argument("--duration-ms", type=float, default=0.0, metavar="MS",
                        help="run for this long and exit (0 runs until interrupted)")
    parser.add_argument("--telemetry-file", default=None, metavar="PATH",
                        help="write the JSON summary here on shutdown and on SIGUSR1")
    parser.add_argument("--no-telemetry-stdout", action="store_true",
                        help="suppress the JSON summary on stdout")
    parser.add_argument("--log-level", default="info",
                        choices=("debug", "info", "warning", "error"),
                        help="log verbosity")
    return parser


async def run(args: argparse.Namespace) -> int:
    config = build_config(args)
    listen_host, listen_port = args.listen
    upstream_host, upstream_port = args.upstream
    telemetry = Telemetry(profile=config.profile, seed=config.seed)
    gateway = FaultGateway(
        config,
        listen_host,
        listen_port,
        upstream_host,
        upstream_port,
        telemetry=telemetry,
        connection_timeout_s=max(0.0, args.connection_timeout_ms) / 1000.0,
    )
    await gateway.start()
    print(f"fault-gateway listening on {listen_host}:{gateway.bound_port} -> "
          f"{upstream_host}:{upstream_port} profile={config.profile} seed={config.seed}",
          file=sys.stderr, flush=True)

    stop = asyncio.Event()
    emitted = False

    def emit() -> None:
        nonlocal emitted
        document = json.dumps(telemetry.snapshot())
        if not args.no_telemetry_stdout:
            print(document, flush=True)
        if args.telemetry_file:
            with open(args.telemetry_file, "w", encoding="utf-8") as handle:
                handle.write(document + "\n")
        emitted = True

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError, RuntimeError):
            loop.add_signal_handler(sig, stop.set)
    with contextlib.suppress(NotImplementedError, RuntimeError, AttributeError):
        loop.add_signal_handler(signal.SIGUSR1, emit)

    if args.duration_ms > 0:
        loop.call_later(args.duration_ms / 1000.0, stop.set)

    try:
        await stop.wait()
    finally:
        await gateway.stop()
        if not emitted:
            emit()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    logging.basicConfig(level=getattr(logging, args.log_level.upper()),
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        return asyncio.run(run(args))
    except ValueError as error:
        print(f"fault-gateway: {error}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
