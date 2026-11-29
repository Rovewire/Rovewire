"""Run concurrent large artifact transfers through the R0 fault gateway.

Each stream owns a private staging directory and its own gateway process,
because fault_gateway.py relays a single upstream address per process. Every
stream publishes into one shared content-addressed directory, so concurrent
publication must add siblings without overwriting them.

Streams start behind one barrier, so the transfer window really overlaps. Ports
are reserved inside the assigned 19200-19299 range before any process starts.
"""

from dataclasses import dataclass
from pathlib import Path
import argparse
import json
import shutil
import sys
import tempfile
import threading
import time

from bench_runner import DEFAULT_SEED, Worker, WorkerError, file_digest, filesystem_type
from bench_workers import DEFAULT_BATCH
from content import stream_digest
from gateway_stress import DEFAULT_GATEWAY, EMPTY_PLAN, Gateway
from stress_support import (MIB, EventPump, StressError, StressSampler,
                            process_peak_rss_kib, reserve_ports, staging_files)
from tiers import TIER_BY_IDENTIFIER


PROFILES = {
    "l0": ("L0-Baseline", ()),
    "l2": ("L2-Flaky", ("--rate", "8MiB")),
}


@dataclass(frozen=True)
class Scenario:
    """One concurrency level and the ladder tiers it mixes."""

    name: str
    tiers: tuple
    copies: int

    @property
    def streams(self):
        """Return one stream identifier per concurrent transfer."""
        return tuple(f"{tier}-{copy}" for tier in self.tiers for copy in range(1, self.copies + 1))


SCENARIOS = {
    "medium": Scenario("A-Medium-Large", ("T17", "T18", "T20", "T21"), 2),
    "heavy": Scenario("B-Heavy", ("T23", "T24"), 2),
}
DEFAULT_SCENARIOS = ("medium", "heavy")


@dataclass(frozen=True)
class DriverOptions:
    """Settings shared by every stream in one driver invocation."""

    gateway: Path
    seed: int = DEFAULT_SEED
    timeout: float = 300.0
    attempts: int = 2048
    retry_ms: float = 25.0
    retry_jitter: float = 0.2
    read_timeout: float = 30.0
    batch_bytes: int = DEFAULT_BATCH
    port_start: int = 19200
    port_end: int = 19299
    quiet: bool = False
    keep_work: bool = False


def build_streams(scenario, options):
    """Return the stream descriptors with distinct content seeds."""
    streams = []
    for index, identifier in enumerate(scenario.streams):
        tier = TIER_BY_IDENTIFIER[identifier.split("-")[0]]
        streams.append({"identifier": identifier, "tier": tier,
                        "seed": options.seed + index * 7919,
                        "digest": stream_digest(options.seed + index * 7919, tier.size)})
    return streams


class StreamRun:
    """One sender, gateway and writer trio plus its measured outcome."""

    def __init__(self, stream, gateway_arguments, profile, options, root, published, ports,
                 barrier, sampler):
        self.stream = stream
        self.gateway_arguments = gateway_arguments
        self.profile = profile
        self.options = options
        self.root = root
        self.published = published
        self.ports = ports
        self.barrier = barrier
        self.sampler = sampler
        self.record = {"identifier": stream["identifier"], "tier": stream["tier"].identifier,
                       "size_bytes": stream["tier"].size}

    def run(self):
        """Start the trio, wait for the writer verdict and audit the artifacts."""
        stream = self.stream
        tier = stream["tier"]
        digest = stream["digest"]
        options = self.options
        staging = self.root / stream["identifier"] / "staging"
        staging.mkdir(parents=True, exist_ok=True)
        report_root = self.root / stream["identifier"] / "reports"
        report_root.mkdir(parents=True, exist_ok=True)
        upstream_port, gateway_port = self.ports
        failures = []
        sender = None
        gateway = None
        writer = None
        writer_peak = 0
        reader_peak = 0
        started = 0.0
        finished = 0.0
        try:
            sender = Worker.spawn([
                "sender", "--host", "127.0.0.1", "--port", str(upstream_port),
                "--size", str(tier.size), "--seed", str(stream["seed"]),
                "--plan", EMPTY_PLAN, "--timeout", str(options.timeout),
                "--accept-timeout", str(options.timeout),
            ])
            self.sampler.track(sender.process.pid)
            ready = sender.event(options.timeout)
            if int(ready.get("port") or 0) != upstream_port:
                failures.append(f"upstream port {upstream_port} was not bound")
            gateway = Gateway(options.gateway, gateway_port, upstream_port, self.profile,
                              stream["seed"], self.gateway_arguments,
                              report_root / "gateway.log", report_root / "telemetry.json")
            gateway.start()
            self.sampler.track(gateway.process.pid)
            self.barrier.wait(options.timeout)
            writer = Worker.spawn([
                "writer", "--host", "127.0.0.1", "--port", str(gateway_port),
                "--size", str(tier.size), "--digest", digest,
                "--staging", str(staging), "--published", str(self.published),
                "--timeout", str(options.timeout),
                "--attempts", str(options.attempts),
                "--retry-ms", str(options.retry_ms),
                "--retry-jitter", str(options.retry_jitter),
                "--retry-seed", str(stream["seed"]),
                "--retry-max-ms", "1000",
                "--read-timeout", str(options.read_timeout),
                "--batch-bytes", str(options.batch_bytes),
                "--deadline", str(options.timeout),
            ])
            self.sampler.track(writer.process.pid)
            self.sampler.track_progress(stream["identifier"],
                                        staging / f"{digest}.{tier.size}.partial")
            started = time.monotonic()
            pump = EventPump(writer)
            events = []
            while True:
                batch = pump.read(0.02)
                now = time.monotonic()
                for event in batch:
                    events.append(event)
                    if event.get("final"):
                        finished = now
                if events and events[-1].get("final"):
                    break
                if pump.eof:
                    break
                if now - started > options.timeout:
                    raise StressError("writer did not publish within its deadline")
            final = events[-1] if events else {}
            if not final.get("final"):
                failures.append("writer reached no verdict")
            code = writer.finish(options.timeout)
            # Publication removes the staging prefix; stop watching it now.
            self.sampler.untrack_progress(stream["identifier"])
            writer_peak = int(final.get("peak_rss_kib") or 0)
            if code != 0:
                failures.append(f"writer exited {code}")
            if final.get("rejected"):
                failures.append(f"writer rejected the artifact: {final['rejected']}")
            if not final.get("complete"):
                failures.append("writer did not complete the artifact")
            if final.get("published_sha256") != digest:
                failures.append("writer published an unexpected digest")
            self.record.update({
                "elapsed_ms": round(((finished or time.monotonic()) - started) * 1000, 3),
                "writer_started_at": started,
                "writer_finished_at": finished or time.monotonic(),
                "resume_count": int(final.get("resume_events") or 0),
                "retry_count": int(final.get("retry_count") or 0),
                "attempt_count": int(final.get("attempts") or 0),
                "writer_peak_rss_kib": writer_peak,
                "sha256_ms": float(final.get("sha256_ms") or 0.0),
                "publish_ms": float(final.get("publish_ms") or 0.0),
                "transfer_ms": float(final.get("transfer_ms") or 0.0),
            })
            try:
                sender_events = sender.drain(min(10.0, options.timeout))
                sender.finish(10.0)
                if sender_events:
                    reader_peak = int(sender_events[-1].get("peak_rss_kib") or 0)
            except (WorkerError, OSError, StressError):
                # A published artifact is the authority; stop a lingering sender quietly.
                reader_peak = process_peak_rss_kib(sender.process.pid)
                if not (self.published / digest).is_file():
                    failures.append("sender did not finish")
        except (WorkerError, OSError, StressError, threading.BrokenBarrierError) as failure:
            failures.append(f"{type(failure).__name__}: {failure}")
        finally:
            for worker in (writer, sender):
                if worker is not None:
                    self.sampler.untrack(worker.process.pid)
                    worker.kill()
                    worker.close()
            if gateway is not None:
                self.sampler.untrack(gateway.process.pid)
                gateway.stop()
        if gateway is not None and gateway.telemetry is not None:
            self.record["telemetry"] = gateway.telemetry
        published = self.published / digest
        published_ok = (published.is_file() and published.stat().st_size == tier.size
                        and file_digest(published) == digest)
        residue = staging_files(staging)
        if not published_ok:
            failures.append("published artifact failed the independent audit")
        if residue:
            failures.append(f"staging residue: {', '.join(residue)}")
        self.record.update({
            "profile": self.profile,
            "reader_peak_rss_kib": reader_peak,
            "progress_gap_max_ms": round(self.sampler.stalls.get(stream["identifier"], 0.0) * 1000, 3),
            "throughput_mib_s": round(tier.size / (self.record["elapsed_ms"] / 1000) / MIB, 3)
            if self.record.get("elapsed_ms") else 0.0,
            "published_sha256": file_digest(published) if published.is_file() else None,
            "published_bytes_match": published_ok,
            "staging_residue": residue,
            "passed": not failures,
            "error": "; ".join(failures) if failures else None,
        })
        return self.record


def run_mix(scenario, profile_key, options, workdir):
    """Run one concurrency scenario under one gateway profile."""
    profile, gateway_arguments = PROFILES[profile_key]
    streams = build_streams(scenario, options)
    root = Path(tempfile.mkdtemp(prefix=f"rovewire-conc-{profile_key}-", dir=str(workdir)))
    published = root / "published"
    published.mkdir(mode=0o755, parents=True, exist_ok=True)
    ports = reserve_ports(2 * len(streams), options.port_start, options.port_end)
    barrier = threading.Barrier(len(streams))
    sampler = StressSampler()
    records = []
    sampler.start()
    started = time.monotonic()
    try:
        runs = [StreamRun(stream, gateway_arguments, profile, options, root, published,
                          (ports[2 * index], ports[2 * index + 1]), barrier, sampler)
                for index, stream in enumerate(streams)]
        threads = []
        for run in runs:
            thread = threading.Thread(target=_guarded, args=(run, records), daemon=True,
                                      name=f"stream-{run.stream['identifier']}")
            thread.start()
            threads.append(thread)
        for thread in threads:
            thread.join(options.timeout + 60)
        stragglers = [thread.name for thread in threads if thread.is_alive()]
        wall_ms = round((time.monotonic() - started) * 1000, 3)
        if stragglers:
            records.append({"identifier": ",".join(stragglers), "passed": False,
                            "error": "stream did not return within its deadline"})
        listing = sorted(path.name for path in published.iterdir()) if published.exists() else []
    finally:
        sampler.stop()
        if not options.keep_work:
            shutil.rmtree(root, ignore_errors=True)
    ordered = sorted(records, key=lambda item: (item.get("tier") or "", item.get("identifier")))
    expected = sorted(stream["digest"] for stream in streams)
    total_bytes = sum(item.get("size_bytes") or 0 for item in ordered)
    started_at = [item.get("writer_started_at") for item in ordered
                  if item.get("writer_started_at")]
    finished_at = [item.get("writer_finished_at") for item in ordered
                   if item.get("writer_finished_at")]
    window_ms = (round((max(finished_at) - min(started_at)) * 1000, 3)
                 if started_at and finished_at else 0.0)
    peak_gap_ms = max([item.get("progress_gap_max_ms") or 0.0 for item in ordered] or [0.0])
    report = {
        "scenario": scenario.name,
        "profile": profile,
        "concurrency": len(streams),
        "tiers": [stream["tier"].identifier for stream in streams],
        "seeds": [stream["seed"] for stream in streams],
        "ports": ports,
        "wall_ms": wall_ms,
        "transfer_window_ms": window_ms,
        "aggregate_mib_s": round(total_bytes / (window_ms / 1000) / MIB, 3) if window_ms else 0.0,
        "total_bytes": total_bytes,
        "writer_peak_rss_kib": max([item.get("writer_peak_rss_kib") or 0 for item in ordered] or [0]),
        "reader_peak_rss_kib": max([item.get("reader_peak_rss_kib") or 0 for item in ordered] or [0]),
        "aggregate_peak_rss_kib": sampler.peak_kib,
        "total_resumes": sum(item.get("resume_count") or 0 for item in ordered),
        "total_retries": sum(item.get("retry_count") or 0 for item in ordered),
        "total_attempts": sum(item.get("attempt_count") or 0 for item in ordered),
        "peak_progress_gap_ms": round(peak_gap_ms, 3),
        "staging_residue": [name for item in ordered for name in item.get("staging_residue") or []],
        "published_listing_ok": listing == expected,
        "published_listing": listing,
        "telemetry": _sum_telemetry(ordered),
        "streams": ordered,
        "passed": (bool(ordered) and all(item.get("passed") for item in ordered)
                   and listing == expected
                   and not any(item.get("staging_residue") for item in ordered)
                   and peak_gap_ms < 5000),
    }
    return report


def _guarded(run, records):
    try:
        records.append(run.run())
    except Exception as failure:  # a stream must never strand its siblings
        records.append({"identifier": run.stream["identifier"], "passed": False,
                        "error": f"{type(failure).__name__}: {failure}"})


TELEMETRY_COUNTERS = ("connections_total", "bytes_up", "bytes_down", "injected_fin",
                      "injected_rst", "injected_blackholes", "injected_outages")


def _sum_telemetry(records):
    totals = {}
    for record in records:
        telemetry = record.get("telemetry") or {}
        for name in TELEMETRY_COUNTERS:
            value = telemetry.get(name)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                totals[name] = totals.get(name, 0) + value
    return totals


def format_streams(report):
    """Render the per-stream rows of one scenario report."""
    header = ["stream", "tier", "MiB", "elapsed_ms", "MiB/s", "resumes", "retries",
              "attempts", "writer_kib", "sha", "pass"]
    rows = []
    for item in report["streams"]:
        rows.append([
            item.get("identifier", "-"), item.get("tier", "-"),
            f"{(item.get('size_bytes') or 0) / MIB:.2f}",
            f"{item.get('elapsed_ms') or 0:.1f}",
            f"{item.get('throughput_mib_s') or 0:.2f}",
            str(item.get("resume_count", 0)), str(item.get("retry_count", 0)),
            str(item.get("attempt_count", 0)), str(item.get("writer_peak_rss_kib", 0)),
            "ok" if item.get("published_bytes_match") else "BAD",
            "yes" if item.get("passed") else "FAIL",
        ])
    widths = [max([len(header[index])] + [len(row[index]) for row in rows])
              for index in range(len(header))]
    lines = ["  ".join(value.ljust(widths[index]) for index, value in enumerate(header))]
    lines.append("  ".join("-" * width for width in widths))
    for row in rows:
        lines.append("  ".join(value.ljust(widths[index]) for index, value in enumerate(row)))
    return "\n".join(lines)


def summarize(report):
    """Render one scenario report as a compact block."""
    lines = [f"{report['scenario']} {report['profile']}: "
             f"{'passed' if report['passed'] else 'FAILED'} "
             f"({report['concurrency']} streams, {report['total_bytes'] / MIB:.1f} MiB, "
             f"{report['aggregate_mib_s']:.2f} MiB/s aggregate, {report['wall_ms'] / 1000:.1f} s)"]
    lines.append(format_streams(report))
    telemetry = report.get("telemetry") or {}
    counters = ["connections_total", "injected_fin", "injected_rst",
                "injected_blackholes", "injected_outages"]
    values = ", ".join(f"{name}={telemetry.get(name, 0)}" for name in counters)
    lines.append(f"resumes={report['total_resumes']} retries={report['total_retries']} "
                 f"attempts={report['total_attempts']} "
                 f"writer_peak={report['writer_peak_rss_kib']} KiB "
                 f"reader_peak={report['reader_peak_rss_kib']} KiB "
                 f"aggregate_peak={report['aggregate_peak_rss_kib']} KiB")
    lines.append(f"ports={report['ports'][0]}-{report['ports'][-1]} "
                 f"transfer_window={report['transfer_window_ms']:.0f} ms "
                 f"peak_progress_gap={report['peak_progress_gap_ms']:.0f} ms "
                 f"residue={report['staging_residue'] or 'none'} telemetry: {values}")
    for item in report["streams"]:
        if item.get("error"):
            lines.append(f"  {item.get('identifier')}: {item['error']}")
    return "\n".join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", type=Path, default=DEFAULT_GATEWAY,
                        help="path to the sibling fault_gateway.py (not copied)")
    parser.add_argument("--scenario", action="append", choices=sorted(SCENARIOS),
                        help="concurrency scenario to run; repeatable")
    parser.add_argument("--all", action="store_true", help="run every scenario")
    parser.add_argument("--profile", action="append", choices=sorted(PROFILES),
                        help="gateway profile to run; repeatable (default l0 and l2)")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--timeout", type=float, default=300.0)
    parser.add_argument("--attempts", type=int, default=2048, metavar="N",
                        help="connections each writer may open through its gateway")
    parser.add_argument("--retry-ms", type=float, default=25.0)
    parser.add_argument("--retry-jitter", type=float, default=0.2)
    parser.add_argument("--read-timeout", type=float, default=30.0)
    parser.add_argument("--batch-bytes", type=int, default=DEFAULT_BATCH)
    parser.add_argument("--workdir", type=Path, default=None,
                        help="parent for scenario scratch space; defaults to the system temp dir")
    parser.add_argument("--jsonl", type=Path, default=None,
                        help="append one JSON scenario report per line")
    parser.add_argument("--keep-work", action="store_true",
                        help="keep scenario scratch space for inspection")
    parser.add_argument("--port-start", type=int, default=19200)
    parser.add_argument("--port-end", type=int, default=19299)
    parser.add_argument("--quiet", action="store_true")
    return parser


def main(argv=None):
    parser = build_parser()
    arguments = parser.parse_args(argv)
    if not (19200 <= arguments.port_start <= arguments.port_end <= 19299):
        parser.error("--port-start/--port-end must stay inside the assigned 19200-19299 range")
    if not arguments.gateway.is_file():
        print(f"error: fault gateway not found at {arguments.gateway}", file=sys.stderr)
        return 2
    if not 0.0 <= arguments.retry_jitter <= 1.0:
        parser.error("--retry-jitter must stay between 0 and 1")
    workdir = arguments.workdir if arguments.workdir is not None else Path(tempfile.gettempdir())
    workdir.mkdir(parents=True, exist_ok=True)
    fstype = filesystem_type(workdir)
    if fstype in {"9p", "drvfs", "virtiofs", "v9fs"}:
        print(f"warning: scenario scratch space {workdir} is on {fstype}", file=sys.stderr)
    names = arguments.scenario or (list(DEFAULT_SCENARIOS) if arguments.all else ["medium"])
    profiles = arguments.profile or ["l0", "l2"]
    options = DriverOptions(
        gateway=arguments.gateway, seed=arguments.seed, timeout=arguments.timeout,
        attempts=arguments.attempts, retry_ms=arguments.retry_ms,
        retry_jitter=arguments.retry_jitter, read_timeout=arguments.read_timeout,
        batch_bytes=arguments.batch_bytes, port_start=arguments.port_start,
        port_end=arguments.port_end, quiet=arguments.quiet, keep_work=arguments.keep_work,
    )
    sink = None
    reports = []
    try:
        if arguments.jsonl is not None:
            arguments.jsonl.parent.mkdir(parents=True, exist_ok=True)
            sink = arguments.jsonl.open("a", encoding="utf-8")
        for name in names:
            for profile_key in profiles:
                if not arguments.quiet:
                    print(f"running {name} under {profile_key}...", file=sys.stderr)
                report = run_mix(SCENARIOS[name], profile_key, options, workdir)
                reports.append(report)
                print(summarize(report))
                if sink is not None:
                    sink.write(json.dumps(report, sort_keys=True) + "\n")
                    sink.flush()
    finally:
        if sink is not None:
            sink.close()
    return 0 if all(report["passed"] for report in reports) else 1


if __name__ == "__main__":
    raise SystemExit(main())
