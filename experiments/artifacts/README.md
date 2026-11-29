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
are retried with exponential backoff that resets on staged progress. Digest
mismatches are terminal: a tampered stream is discarded rather than retried, so
a corrupting path can never publish.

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

## Tests

From the repository root:

```bash
python3 -m unittest discover -s experiments/artifacts -p "test_*.py" -v
```
