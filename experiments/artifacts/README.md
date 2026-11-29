# Artifact resume and throughput experiment

This directory holds the private staging receiver, the composite payload
fixtures and the 24-tier size ladder used to measure artifact resumption at
16 KiB through 64 MiB. Python 3.12 and the standard library are sufficient.

## Modules

| File | Purpose |
| --- | --- |
| `receiver.py` | Content-addressed manifest, private staging receiver and artifact store. |
| `payloads.py` | Canonical JSON, nested metadata, ordered events, multibyte text and multi-entry manifests with chunk reassembly. |
| `tiers.py` | The exact 24-tier ladder and tier selection. |
| `content.py` | Deterministic streaming content for transfer measurements. |
| `bench_workers.py` | Sender and writer subprocesses used by the runner. |
| `bench_runner.py` | Orchestrates disconnects, writer kills, resume accounting, audits and JSONL metrics. |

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
python3 -B bench_runner.py --all --interrupts disconnect
python3 -B bench_runner.py --all --interrupts kill
```

Each tier creates a private temporary root, spawns one sender and one or more
writer processes, and removes the root even when a tier fails. Roots are created
under the system temporary directory by default; pass `--workdir` to place them
on a specific filesystem, because staging write and verification throughput
depends on it. A tier passes
only when the published file matches an independently computed SHA-256 and
length, the published directory contains exactly the content address, and no
staging residue remains.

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
| `resume_count` | Writer processes that resumed from a nonzero staged offset. |
| `resume_offsets` | Byte offsets each resumed writer requested. |
| `writer_peak_rss_kib` | Peak resident set size across writer processes. |
| `reader_peak_rss_kib` | Peak resident set size of the sending process. |
| `sha256_ms` | Time the receiver spent re-reading the staged file for SHA-256. |
| `passed` | Whether the independent audit and resume accounting succeeded. |
| `writer_kills` | Writer processes killed mid-transfer at the planned byte. |
| `startup_ms` | Aggregate spawn-to-ready latency for writer processes. |
| `transfer_ms` | Aggregate time completed writers spent receiving bytes. |
| `publish_ms` | Time spent syncing and atomically replacing the content address. |

## Interruption modes

- `clean` sends the artifact over one connection without interruptions.
- `disconnect` closes the first connection after one quarter of the payload.
- `kill` stops the first writer at half of the payload from the sender side.
- `both` combines the disconnect and the writer kill, so the artifact is
  received by three writer processes and resumed twice.

A resumed writer requests the contiguous byte count held by its staging file.
The sender never chooses the offset.

## Proxy hook

`--proxy-host` and `--proxy-port` point every writer connection at a TCP
forwarding gateway, such as a fault-injection gateway. The sender still listens
locally; set a fixed `--listen-port` and configure the gateway upstream to
that address and port. Each resumed transfer opens a new connection to the
gateway, so the gateway must accept repeated connections rather than a single
long-lived tunnel.

## Tests

From the repository root:

```bash
python3 -m unittest discover -s experiments/artifacts -p "test_*.py" -v
```
