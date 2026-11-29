# Artifact resume and throughput experiment

This directory holds the private staging receiver, the composite payload
fixtures, the 24-tier size ladder and the fault-gateway stress driver used to
measure artifact resumption at 16 KiB through 64 MiB. Python 3.12 and the
standard library are sufficient.

## Modules

| File | Purpose |
| --- | --- |
| `receiver.py` | Content-addressed manifest, private staging receiver with a persistent descriptor and batched writes, artifact store. |
| `payloads.py` | Canonical JSON, nested metadata, ordered events, multibyte text and multi-entry manifests with chunk reassembly. |
| `tiers.py` | The exact 24-tier ladder and tier selection. |
| `content.py` | Deterministic streaming content for transfer measurements. |
| `bench_workers.py` | Sender and writer subprocesses, including bounded writer retries and the staged-prefix handshake. |
| `bench_runner.py` | Orchestrates disconnects, writer kills, resume accounting, audits, repeat medians and JSONL metrics. |
| `gateway_stress.py` | Launches the sibling fault-injection gateway and drives the L0-L3 and tamper scenarios. |
| `concurrent_stress.py` | Runs simultaneous large transfers, one private staging directory and one gateway per stream, into a shared published directory. |
| `long_outage.py` | Drives a sustained outage mid-transfer: one gateway stopped on the same port, one writer that must survive it, one writer that must stop inside its retry budget. |
| `stress_support.py` | Port reservation inside the assigned range, non-blocking worker event reads and live RSS/CPU sampling for the stress drivers. |

## Tier ladder

Tiers alternate powers of two with unaligned boundary offsets. Every ladder
label is exact; for example `24 KiB + 13 B` is 24,589 bytes.

| Tiers | Sizes |
| --- | --- |
| T01-T04 | 16 KiB, 24 KiB + 13 B, 32 KiB - 1 B, 48 KiB + 7 B |
| T05-T08 | 64 KiB, 96 KiB + 13 B, 128 KiB - 1 B, 192 KiB + 7 B |
| T09-T12 | 256 KiB, 384 KiB + 13 B, 512 KiB - 1 B, 768 KiB + 7 B |
| T13-T16 | 1 MiB, 1.5 MiB + 13 B, 2 MiB - 1 B, 3 MiB + 7 B |
| T17-T20 | 4 MiB, 6 MiB + 13 B, 8 MiB - 1 B, 12 MiB + 7 B |
| T21-T24 | 16 MiB, 24 MiB + 13 B, 32 MiB, 64 MiB |

## Running the suite

Run the complete ladder from this directory:

```bash
python3 -B bench_runner.py --all --interrupts both --jsonl results.jsonl
```

Run a subset, or compare interruption modes:

```bash
python3 -B bench_runner.py --tiers T01,T17,T24
python3 -B bench_runner.py --all --interrupts clean
python3 -B bench_runner.py --all --interrupts both --repeats 3 --warmup 1
```

Each tier creates a private temporary root, spawns one sender and one or more
writer processes, and removes the root even when a tier fails. Roots are created
under the system temporary directory by default; pass `--workdir` to place them
on a specific filesystem, because staging write and verification throughput
depends on it. The runner resolves the filesystem type of the staging path and
warns when it is a cross-filesystem bridge (9p/DrvFs, virtiofs, CIFS, NFS);
`--require-fast-workdir` turns that warning into a refusal. A tier passes only
when the published file matches an independently computed SHA-256 and length,
the published directory contains exactly the content address, and no staging
residue remains.

`--repeats N` measures a tier N times and reports medians for elapsed time,
throughput and verification cost while keeping the peak RSS of the noisiest
run; `--warmup N` runs are discarded first. One JSONL record per tier carries
the medians plus a compact `samples` array.

## Staging and verification

`StagingReceiver` keeps one descriptor open for the life of a connection.
`append` writes through immediately so a reopened process observes every byte,
while `append_batched` coalesces reads into one write of up to `batch_bytes`
(default 256 KiB) and flushes on `close`, so an abrupt kill loses at most one
batch and the sender resumes from the staged prefix on disk. The effective batch
never spans more than one eighth of the artifact, which keeps partial progress
observable for small tiers.

Verification hashes the staged file with `hashlib.file_digest`, then fsyncs the
file and atomically replaces the content address. Bytes are only exposed after
the full length and SHA-256 check; a mismatch discards the private prefix and
leaves any previously published artifact untouched.

## Metrics

Every JSONL record contains the required fields below plus phase timings that
are useful when comparing runs. `writer` is the receiving process that stages
the artifact; `reader` is the sending process that reads the local payload.

| Field | Meaning |
| --- | --- |
| `tier` | Ladder identifier, T01 through T24. |
| `size_bytes` | Exact artifact payload length. |
| `elapsed_ms` | Wall clock from sender start through final writer publication. |
| `throughput_mib_s` | `size_bytes` divided by `elapsed_ms`, including resume work. |
| `resume_count` | Connections that resumed from a nonzero staged offset. |
| `resume_offsets` | Byte offsets each resumed connection requested. |
| `writer_peak_rss_kib` | Peak resident set size across writer processes. |
| `reader_peak_rss_kib` | Peak resident set size of the sending process. |
| `sha256_ms` | Time the receiver spent re-reading the staged file for SHA-256. |
| `passed` | Whether the independent audit and resume accounting succeeded. |
| `writer_kills` | Writer processes killed mid-transfer at the planned byte. |
| `startup_ms` | Aggregate spawn-to-ready latency for writer processes. |
| `transfer_ms` | Aggregate time writers spent receiving bytes. |
| `publish_ms` | Time spent syncing and atomically replacing the content address. |
| `attempt_count` | Writer connections opened, including retries. |
| `retry_count` | Writer attempts abandoned for a transient fault. |
| `rejected` | Verification verdict when a transfer was refused. |
| `staging_fstype` | Filesystem backing the staging path, where discoverable. |
| `retry_budget_exhausted` | Whether a writer stopped because its outage budget ran out. |

## Interruption modes

- `clean` sends the artifact over one connection without interruptions.
- `disconnect` closes the first connection after one quarter of the payload.
- `kill` stops the first writer at half of the payload from the sender side.
- `both` combines the disconnect and the writer kill, so the artifact is
  received by three writer processes and resumed twice.

A resumed writer requests the contiguous byte count held by its staging file.
The sender never chooses the offset. The sender keeps accepting connections
until a writer confirms a complete staged prefix, so a writer that must retry
never races a closed listener.

## Writer retries

`--writer-attempts N` lets one writer process open up to N connections. A
connection that ends early resumes from the staged prefix; refusals (gateway
outage windows), resets, clean mid-stream closes and read stalls (`--writer-read-timeout`)
are retried with bounded exponential backoff that resets on staged progress.
Digest mismatches are terminal: a tampered stream is discarded rather than
retried, so a corrupting path can never publish.

`--retry-ms` sets the first delay and `--retry-max-ms` caps it. `--retry-jitter RATIO`
shortens each delay by up to that fraction, and the jitter source is seeded per
process so writers started together do not retry in lockstep; because jitter only
subtracts, the cap stays a hard bound. Only an attempt that shortened a stream
without any fault resumes with no delay at all, so a clean close cannot turn into
a tight reconnect loop. `--max-outage SECONDS` bounds how long a writer tolerates
retrying without staged progress: it flushes, reports `retry_budget_exhausted`,
keeps its staged prefix and exits with status 3, so a later process can resume the
same prefix without receiving a single byte twice.

## Proxy hook

`--proxy-host` and `--proxy-port` point every writer connection at a TCP
forwarding gateway, such as a fault-injection gateway. The sender still listens
locally; set a fixed `--listen-port` and configure the gateway upstream to
that address and port. Each resumed transfer opens a new connection to the
gateway, so the gateway must accept repeated connections rather than a single
long-lived tunnel.

## Fault-gateway stress driver

`gateway_stress.py` launches the R0 fault-injection gateway from
`experiments/fault-gateway/fault_gateway.py` as a child process. Nothing from
that module is copied into this directory; pass `--gateway` when the sibling
worktree lives elsewhere. Every scenario fixes `--seed` and uses loopback ports
inside the assigned 19200-19299 range.

```bash
python3 -B gateway_stress.py --gateway ../fault-gateway/fault_gateway.py \
    --all-scenarios --jsonl gateway.jsonl
```

Scenario scratch space defaults to the system temporary directory; pass
`--workdir` to keep logs, telemetry documents and staging roots somewhere
specific.

| Scenario | Profile | Tiers | Notes |
| --- | --- | --- | --- |
| `l0` | L0-Baseline | T01-T24 | Transparent proxy baseline, no faults. |
| `l1` | L1-Throttle | T01, T09, T13, T17, T21, T24 | `--rate 4MiB` keeps large tiers bounded while proving shaping. |
| `shaping` | L1-Throttle | T17 | Profile default 512 KiB/s; reports effective transfer rate. |
| `l2` | L2-Flaky | T01, T09, T17, T21, T24 | Real FIN/RST drops; `--rate 8MiB` bounds runtime. |
| `l3` | L3-Chaos | T01, T09, T17, T21 | RST, blackhole stalls and listener outages; 0.35 s writer read timeout turns a stall into a resume. |
| `corrupt` | L0-Baseline | T17 | `--corrupt-mode flip --corrupt-at-bytes 2097152`: reject, preserve, clean retry. |

Gateway runs use `--interrupts clean`; the injected faults supply every resume.
The driver reports the gateway telemetry counters (`connections_total`,
`injected_fin`, `injected_rst`, `injected_blackholes`, `injected_outages`).

## Concurrent large transfers

`concurrent_stress.py` runs several large transfers at once through
`fault_gateway.py`. A gateway instance relays exactly one upstream address, so a
concurrency level of N uses N gateway processes, each on its own reserved port
pair; every stream keeps a private staging directory while all streams publish
into one shared content-addressed directory. Streams are released behind one
barrier, so the transfer windows really overlap.

| Scenario | Streams | Tiers | Purpose |
| --- | --- | --- | --- |
| `medium` | 8 | T17, T18, T20, T21 (two each) | Mixed aligned and unaligned 4-16 MiB transfers. |
| `heavy` | 4 | T23, T24 (two each) | 32 MiB and 64 MiB transfers, the widest staging load. |

Each scenario runs under `l0` (L0-Baseline, transparent proxy) and `l2`
(L2-Flaky: 5% FIN and 5% RST per chunk at `--rate 8MiB`, so the tier ladder
completes through real drops rather than a clean path).

```bash
python3 -B concurrent_stress.py --gateway ../fault-gateway/fault_gateway.py \
    --all --jsonl concurrent.jsonl
```

A scenario passes only when every stream publishes its own digest, the published
directory contains exactly the expected digests, no staging file survives, and no
worker outlived its deadline. The report adds what single-stream runs cannot
show: aggregate throughput, the summed resume, retry and attempt counts, the
largest per-process peak RSS, the peak of the *summed* RSS of every live sender,
gateway and writer (sampled twice per poll interval, so a transient spike is not
missed), and the longest gap between writer events, which exposes pipe
starvation or a deadlock.

## Long outage

`long_outage.py` measures what happens when the network disappears for 20
seconds in the middle of a transfer. The gateway's own outage window closes only
its listener while live relays keep forwarding, so the driver models a full
outage instead: it stops the gateway process at the planned staged fraction,
which resets the live connection, and restarts a gateway on the same reserved port
after the outage. Every connection attempt in between is refused at the TCP
boundary, and the writer must stay alive inside its jittered backoff.

| Case | Tier | Gate | Verdict |
| --- | --- | --- | --- |
| `recover-t17` | T17, 512 KiB/s | 35% staged, 20 s outage | Writer resumes at the flushed offset and publishes. |
| `recover-t21` | T21, 2 MiB/s | 35% staged, 20 s outage | Same contract at 16 MiB. |
| `budget-t17` | T17, 512 KiB/s | 35% staged, 20 s outage, `--max-outage 6` | Writer stops inside its budget, keeps its prefix, and a restarted writer finishes it. |

```bash
python3 -B long_outage.py --gateway ../fault-gateway/fault_gateway.py --all \
    --jsonl outage.jsonl
```

The report records the staged fraction at the cut, the refused and restored
outage lengths, the attempt and retry counts during the outage, the observed
backoff bounds (which must stay under `--retry-max-ms`), the offset every
attempt asked for while the network was down, the offset of the first resumed
connection, the writer's CPU seconds while the outage lasted, the final SHA-256
and length, and any staging residue. The budget case also proves that a published
artifact kept its inode, size and modification time while a later writer reused
the preserved prefix.

The staged fraction is sampled from the file, so it trails the gateway by one
socket buffer: the writer reports the flushed prefix itself, and the offset it
resumes from is the authority.

## Tests

From the repository root:

```bash
python3 -m unittest discover -s experiments/artifacts -p "test_*.py" -v
```

`test_concurrent_stress.py` covers concurrent staging isolation, sibling-safe
publication, idempotent publication of identical content, concurrent rejection
that must not touch a published artifact, and descriptor accounting.
`test_long_outage.py` covers the bounded jittered delay contract plus a writer
that survives a sustained refusal window and one that stops inside its outage
budget and hands its prefix to a fresh process. Neither suite needs the sibling
fault gateway; the stress drivers do.

The stress drivers report their own metrics; pass `--jsonl` to keep one record
per scenario or case.
