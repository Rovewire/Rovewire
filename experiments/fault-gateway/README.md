# Fault-injection gateway harness

A standalone, deterministic TCP/TLS proxy for R0 feasibility work. It sits
between any requester and a relay or worker, forwards bytes without parsing the
protocol, and injects the impairments that P2 (relay end-to-end) and P3
(24-tier artifact resume) need to survive: bandwidth caps, latency jitter,
mid-stream FIN/RST, half-open blackhole stalls, outage windows and optional
payload corruption.

The proxy never terminates TLS, so SNI, ALPN and certificates are preserved
end to end; only the socket timing and integrity change. Every stochastic
decision is derived from `--seed`, so a failing scenario can be replayed
exactly.

The harness proxies **TCP only**. QUIC/UDP traffic (the iroh transport used by
`peer-connectivity`) needs a UDP-capable impairment layer and is out of scope
for this file.

## Quick start

Run the relay or worker under test first, then put the gateway in front of it,
then point the client at the gateway instead of the service.

```sh
# 1. the service under test, listening on 127.0.0.1:19001
# 2. the gateway in front of it, listening on 127.0.0.1:19000
python3 experiments/fault-gateway/fault_gateway.py \
  --listen 127.0.0.1:19000 \
  --upstream 127.0.0.1:19001 \
  --profile L2-Flaky \
  --seed 1234 \
  --telemetry-file /tmp/telemetry-l2.json

# 3. the client now dials 127.0.0.1:19000 (the gateway) instead of 19001
```

The gateway prints one readiness line on stderr and a JSON telemetry document
on stdout when it stops (Ctrl-C, SIGTERM, `--duration-ms`, or SIGUSR1).

## Stress profiles

Pass any profile with `--profile`. Explicit flags override the profile, so
`--profile L3-Chaos --rate 4MiB --blackhole-ms 0` is valid.

| Profile | Bandwidth | RTT / jitter | Injected faults |
| --- | --- | --- | --- |
| `L0-Baseline` | unlimited | 0 / 0 | none: pure pass-through |
| `L1-Throttle` | 512 KiB/s | 40 ms / 0-15 ms | none |
| `L2-Flaky` | 256 KiB/s | 60 ms / 0-30 ms | 5% FIN and 5% RST per forwarded chunk |
| `L3-Chaos` | 128 KiB/s | 120 ms / 0-60 ms | 8% RST per chunk, 150 ms blackhole stalls every 32 KiB, a 250 ms outage every 600 ms |

`L0-Baseline` is the control run: anything that fails under L0 is a harness or
product defect, not an injected impairment.

## Fault primitives

| Flag | Effect |
| --- | --- |
| `--rate 64KiB` | Token-bucket cap on forwarded bytes per direction (`64KiB`, `512KiB`, `4MiB`, `1048576`, `off`) |
| `--burst-bytes N` | Token-bucket burst; defaults to one 16 KiB read |
| `--latency-ms N` | Base round-trip latency, split one way into each direction |
| `--jitter-ms N` | Uniform `[0, N]` jitter added per direction, seeded |
| `--fin-after-bytes N` | Clean TCP close after exactly N forwarded bytes |
| `--fin-prob P` | Per-chunk probability of a clean mid-stream close |
| `--rst-after-bytes N` | Forced TCP RST (`SO_LINGER` 0) after exactly N bytes |
| `--rst-prob P` | Per-chunk probability of a mid-stream RST |
| `--blackhole-after-bytes N` | Forward N bytes, then stall for `--blackhole-ms` without closing the socket |
| `--blackhole-every-bytes N` | Repeat the stall every N further bytes |
| `--outage-window-ms N` / `--outage-period-ms N` | Close the listener for the window every period; new dials get `ECONNREFUSED`, then service resumes |
| `--fault-direction down\|up\|both` | Which direction FIN/RST/blackhole apply to (default `down`) |
| `--corrupt-mode flip\|truncate` | Opt-in payload damage; **disabled unless set**. `flip` inverts one byte, `truncate` deletes one byte |
| `--corrupt-prob P` / `--corrupt-at-bytes N` | Seed-driven corruption, or exactly one corruption at offset N |
| `--connection-timeout-ms N` | Abort a proxied connection after N ms (0 disables) |
| `--duration-ms N` | Run for N ms and exit; useful in scripts and CI |

Byte offsets for `fin`, `rst` and `blackhole` count forwarded payload in the
selected direction, so `--fin-after-bytes 4096` delivers exactly 4096 bytes and
then closes. A blackhole stall forwards up to the offset, pauses, and resumes the
same connection, which exercises half-open timeouts on the client side.

## Telemetry document

Written to `--telemetry-file` and to stdout on shutdown, and to the file on
SIGUSR1 while running.

| Field | Type | Meaning |
| --- | --- | --- |
| `profile` | string | Selected profile name, or `custom` |
| `seed` | integer | Seed for every RNG stream |
| `connections_total` | integer | Accepted client connections |
| `bytes_up` | integer | Payload bytes forwarded requester to upstream |
| `bytes_down` | integer | Payload bytes forwarded upstream to requester |
| `injected_fin` | integer | Clean mid-stream closes |
| `injected_rst` | integer | Forced TCP resets |
| `injected_blackholes` | integer | Half-open stalls |
| `injected_outages` | integer | Listener outage windows opened |
| `elapsed_ms` | float | Milliseconds since the listener was bound |
| `effective_throughput_bps` | float | `(bytes_up + bytes_down) * 1000 / elapsed_ms` |

```json
{"profile": "L2-Flaky", "seed": 1234, "connections_total": 12, "bytes_up": 0,
 "bytes_down": 327680, "injected_fin": 2, "injected_rst": 0,
 "injected_blackholes": 0, "injected_outages": 0, "elapsed_ms": 921.4,
 "effective_throughput_bps": 355634.2}
```

Assert on the counters, not on `effective_throughput_bps`: the latter includes
token-bucket bursts and idle time.

## P2: relay end-to-end

Point the requester's relay URL at the gateway and keep the relay itself
untouched. The gateway must sit on the same path as the relay, so dial
`--listen` from the requester.

```sh
# relay under test
# ./target/debug/relay --bind 127.0.0.1:19001

# L1 first, to prove the transport works at a realistic bandwidth and RTT
python3 experiments/fault-gateway/fault_gateway.py \
  --listen 127.0.0.1:19000 --upstream 127.0.0.1:19001 \
  --profile L1-Throttle --seed 20260101 \
  --telemetry-file /tmp/p2-l1.json

# then L2 for the flaky run; compare teardown and reconnect behaviour
python3 experiments/fault-gateway/fault_gateway.py \
  --listen 127.0.0.1:19000 --upstream 127.0.0.1:19001 \
  --profile L2-Flaky --seed 20260101 \
  --telemetry-file /tmp/p2-l2.json
```

Requester environment for that run: set the relay URL to
`http://127.0.0.1:19000` (or `https://...` when TLS is in use). The certificate
is validated against the relay, not the gateway.

## P3: 24-tier artifact resume

Resume tests need large transfers that break *and* recover mid-stream. Use
position-based faults for reproducibility and a slow link so the window is
observable.

```sh
# worker or file server under test on 127.0.0.1:19011
python3 experiments/fault-gateway/fault_gateway.py \
  --listen 127.0.0.1:19010 --upstream 127.0.0.1:19011 \
  --profile L3-Chaos --seed 42 \
  --rate 512KiB \
  --fin-after-bytes 262144 \
  --blackhole-after-bytes 1048576 --blackhole-ms 500 \
  --telemetry-file /tmp/p3-resume.json
```

`--fin-after-bytes 262144` cuts every attempt at 256 KiB, which forces the
resumer through a new range request. The blackhole at 1 MiB stalls the socket
without closing it, so the client's own half-open timeout has to fire.

For integrity and anti-tamper checks, enable corruption explicitly and expect a
digest mismatch rather than a size change:

```sh
python3 experiments/fault-gateway/fault_gateway.py \
  --listen 127.0.0.1:19010 --upstream 127.0.0.1:19011 \
  --profile L0-Baseline --seed 42 \
  --corrupt-mode flip --corrupt-at-bytes 1048576
```

`--corrupt-prob` without `--corrupt-mode` is inert by design: corruption is
opt-in only.

## Self-tests

```sh
python3 -m unittest discover -s experiments/fault-gateway -p "test_*.py" -v
```

The suite runs entirely on loopback with ephemeral ports, needs no network
access, and covers every primitive plus all four profiles. It disables asyncio
debug mode because `unittest.IsolatedAsyncioTestCase` otherwise instruments each
coroutine step and inflates loopback latency enough to invalidate the timing
assertions.

## Determinism notes

- `--seed` drives three independent streams: jitter samples, FIN/RST coin
  flips, and corruption draws. Enabling corruption therefore does not perturb
  the fault schedule of an existing replay.
- Byte offsets are deterministic; chunk-boundary decisions depend on how the
  kernel segments the stream, so replay the same seed on the same platform when
  comparing counter values.
- Rate limits are per connection and per direction, so N concurrent connections
  can each consume the configured cap.
