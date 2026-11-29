"""Drive one sustained network outage through the R0 fault gateway.

The gateway's own outage window closes only its listener, so a relay that is
already running keeps forwarding. A sustained outage also has to cut the live
connection, so this driver stops the gateway process once the staged prefix
reaches the planned fraction and restarts it on the same assigned port after the
outage; every connection attempt in between is refused.

Two verdicts are measured: a writer that survives the whole outage and resumes
from its exact flushed offset, and a writer whose retry budget runs out and exits
non-zero while preserving a valid staged prefix for a later process restart.
"""

from dataclasses import dataclass, replace
from pathlib import Path
import argparse
import json
import shutil
import sys
import tempfile
import time

from bench_runner import DEFAULT_SEED, Worker, WorkerError, file_digest, filesystem_type
from bench_workers import DEFAULT_BATCH, EXIT_INCOMPLETE
from content import stream_digest
from gateway_stress import DEFAULT_GATEWAY, EMPTY_PLAN, Gateway
from stress_support import (MIB, EventPump, StressError, process_cpu_s,
                            reserve_ports, staged_size, staging_files)
from tiers import TIER_BY_IDENTIFIER


@dataclass(frozen=True)
class OutageCase:
    """One sustained-outage configuration and the verdict it must produce."""

    name: str
    tier: str
    rate: str
    cut_fraction: float = 0.35
    outage_s: float = 20.0
    max_outage: float = 0.0
    pre_publish: bool = False
    restart_writer: bool = False


CASES = {
    "recover-t17": OutageCase("recover-t17", "T17", "512KiB"),
    "recover-t21": OutageCase("recover-t21", "T21", "2MiB"),
    "budget-t17": OutageCase("budget-t17", "T17", "512KiB", max_outage=6.0,
                             pre_publish=True, restart_writer=True),
}
DEFAULT_CASES = ("recover-t17", "recover-t21", "budget-t17")


@dataclass(frozen=True)
class DriverOptions:
    """Settings shared by every case in one driver invocation."""

    gateway: Path
    seed: int = DEFAULT_SEED
    timeout: float = 180.0
    attempts: int = 2048
    retry_ms: float = 25.0
    retry_max_ms: float = 1000.0
    retry_jitter: float = 0.2
    read_timeout: float = 5.0
    batch_bytes: int = DEFAULT_BATCH
    port_start: int = 19200
    port_end: int = 19299
    quiet: bool = False
    keep_work: bool = False


def writer_arguments(case, options, port, size, digest, staging, published, max_outage):
    """Return the writer command line used by both the outage and restart runs."""
    return [
        "writer", "--host", "127.0.0.1", "--port", str(port),
        "--size", str(size), "--digest", digest,
        "--staging", str(staging), "--published", str(published),
        "--timeout", str(options.timeout), "--attempts", str(options.attempts),
        "--retry-ms", str(options.retry_ms), "--retry-max-ms", str(options.retry_max_ms),
        "--retry-jitter", str(options.retry_jitter), "--retry-seed", str(options.seed),
        "--read-timeout", str(options.read_timeout), "--batch-bytes", str(options.batch_bytes),
        "--max-outage", str(max_outage), "--deadline", str(options.timeout),
    ]


class OutageHarness:
    """One sender plus a gateway that is stopped and restarted on the same port."""

    def __init__(self, case, options, workdir):
        self.case = case
        self.options = options
        self.tier = TIER_BY_IDENTIFIER[case.tier]
        self.digest = stream_digest(options.seed, self.tier.size)
        self.root = Path(tempfile.mkdtemp(prefix=f"rovewire-outage-{case.name}-",
                                          dir=str(workdir)))
        self.staging = self.root / "staging"
        self.published = self.root / "published"
        self.published.mkdir(mode=0o755, parents=True, exist_ok=True)
        self.upstream_port, self.gateway_port, self.pre_upstream_port, self.pre_gateway_port = (
            reserve_ports(4, options.port_start, options.port_end))
        self.sender = None
        self.gateway = None
        self.last_telemetry = None
        self.prefix = self.staging / f"{self.digest}.{self.tier.size}.partial"

    def start_gateway(self, phase, listen_port=None, upstream_port=None, arguments=None):
        self.gateway = Gateway(self.options.gateway, listen_port or self.gateway_port,
                               upstream_port or self.upstream_port, "L0-Baseline",
                               self.options.seed,
                               ("--rate", self.case.rate) if arguments is None else arguments,
                               self.root / f"gateway-{phase}.log",
                               self.root / f"telemetry-{phase}.json")
        self.gateway.start()
        return self.gateway

    def stop_gateway(self):
        if self.gateway is not None:
            self.gateway.stop()
            self.last_telemetry = self.gateway.telemetry
            self.gateway = None

    def start_sender(self):
        self.staging.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.sender = Worker.spawn([
            "sender", "--host", "127.0.0.1", "--port", str(self.upstream_port),
            "--size", str(self.tier.size), "--seed", str(self.options.seed),
            "--plan", EMPTY_PLAN, "--timeout", str(self.options.timeout),
            "--accept-timeout", str(self.options.timeout),
        ])
        ready = self.sender.event(self.options.timeout)
        if int(ready.get("port") or 0) != self.upstream_port:
            raise StressError(f"upstream port {self.upstream_port} was not bound: {ready}")

    def stop_sender(self):
        if self.sender is not None:
            try:
                self.sender.drain(2.0)
                self.sender.finish(2.0)
            except (WorkerError, OSError, StressError):
                pass
            self.sender.kill()
            self.sender.close()
            self.sender = None

    def publish_cleanly(self):
        """Publish the artifact once so a later failure must leave it untouched.

        The pre-publication uses its own sender and gateway pair: a sender stops
        serving once it has reported a complete prefix, so it cannot be reused.
        """
        options = self.options
        sender = Worker.spawn([
            "sender", "--host", "127.0.0.1", "--port", str(self.pre_upstream_port),
            "--size", str(self.tier.size), "--seed", str(options.seed),
            "--plan", EMPTY_PLAN, "--timeout", str(options.timeout),
            "--accept-timeout", str(options.timeout),
        ])
        try:
            ready = sender.event(options.timeout)
            if int(ready.get("port") or 0) != self.pre_upstream_port:
                raise StressError(f"pre-publication upstream port was not bound: {ready}")
            self.start_gateway("pre-publish", self.pre_gateway_port, self.pre_upstream_port, ())
            try:
                writer = Worker.spawn(writer_arguments(
                    self.case, options, self.pre_gateway_port, self.tier.size, self.digest,
                    self.staging, self.published, 0.0))
                try:
                    final = _await_final(writer, options.timeout)
                    code = writer.finish(options.timeout)
                finally:
                    writer.kill()
                    writer.close()
            finally:
                self.stop_gateway()
        finally:
            sender.drain(2.0)
            sender.kill()
            sender.close()
        if code != 0 or not final.get("complete"):
            raise StressError("pre-publication did not complete")
        return (self.published / self.digest).stat()

    def observe(self, writer):
        """Follow the writer through the outage and return the case timeline."""
        case = self.case
        options = self.options
        cut_at = int(case.cut_fraction * self.tier.size)
        pump = EventPump(writer)
        timeline = {
            "attempts": 0, "offsets": [], "outage_offsets": [], "delays_ms": [],
            "attempts_during_outage": 0, "retries_during_outage": 0,
            "cut_reached": False, "staged_at_cut": 0, "prefix_after_flush": 0,
            "cpu_at_cut": 0.0, "cpu_during_outage": 0.0,
            "outage_started_at": None, "restore_started_at": None, "restored_at": None,
            "outage_refused_s": 0.0, "outage_actual_s": 0.0,
            "first_offset_after_restore": None, "final": None,
        }
        deadline = time.monotonic() + options.timeout
        writer_pid = writer.process.pid
        while True:
            batch = pump.read(0.02)
            now = time.monotonic()
            for event in batch:
                kind = event.get("event")
                if kind == "attempt":
                    offset = int(event.get("offset") or 0)
                    timeline["attempts"] += 1
                    timeline["offsets"].append(offset)
                    if timeline["restored_at"] is not None:
                        if timeline["first_offset_after_restore"] is None:
                            timeline["first_offset_after_restore"] = offset
                    elif timeline["outage_started_at"] is not None:
                        timeline["attempts_during_outage"] += 1
                        timeline["outage_offsets"].append(offset)
                elif kind == "retry":
                    if timeline["outage_started_at"] is not None and timeline["restored_at"] is None:
                        timeline["retries_during_outage"] += 1
                        timeline["delays_ms"].append(float(event.get("delay_ms") or 0.0))
                elif event.get("final"):
                    timeline["final"] = event
                    return timeline
            if not timeline["cut_reached"]:
                staged = staged_size(self.prefix)
                if staged >= cut_at:
                    timeline["cut_reached"] = True
                    timeline["staged_at_cut"] = staged
                    timeline["cpu_at_cut"] = process_cpu_s(writer_pid)
                    timeline["outage_started_at"] = now
                    self.gateway.process.kill()
                    self.gateway.process.wait(10)
            elif timeline["restored_at"] is None:
                if now - timeline["outage_started_at"] >= case.outage_s:
                    timeline["restore_started_at"] = now
                    self.stop_gateway()
                    self.start_gateway("phase2")
                    timeline["prefix_after_flush"] = staged_size(self.prefix)
                    timeline["cpu_during_outage"] = (process_cpu_s(writer_pid)
                                                     - timeline["cpu_at_cut"])
                    timeline["restored_at"] = time.monotonic()
                    timeline["outage_refused_s"] = (timeline["restore_started_at"]
                                                    - timeline["outage_started_at"])
                    timeline["outage_actual_s"] = (timeline["restored_at"]
                                                   - timeline["outage_started_at"])
            if pump.eof:
                return timeline
            if now > deadline:
                raise StressError("writer did not reach a verdict within its deadline")


def _await_final(worker, timeout):
    pump = EventPump(worker)
    events = pump.drain_until_final(timeout)
    return events[-1] if events else {}


def restart_writer(harness):
    """Resume the preserved prefix in a fresh writer process."""
    case = harness.case
    options = harness.options
    writer = Worker.spawn(writer_arguments(case, options, harness.gateway_port,
                                           harness.tier.size, harness.digest,
                                           harness.staging, harness.published, 0.0))
    try:
        pump = EventPump(writer)
        events = pump.drain_until_final(options.timeout)
        final = events[-1] if events else {}
        code = writer.finish(options.timeout)
    finally:
        writer.kill()
        writer.close()
    offsets = [int(event.get("offset") or 0) for event in events
               if event.get("event") == "attempt"]
    return {"exit": code, "final": final, "offsets": offsets}


def run_case(case, options, workdir):
    """Run one outage case and return its structured report."""
    harness = OutageHarness(case, options, workdir)
    report = {"case": case.name, "tier": case.tier, "size_bytes": harness.tier.size,
              "profile": "L0-Baseline", "rate": case.rate,
              "cut_fraction": case.cut_fraction, "outage_s": case.outage_s,
              "max_outage_s": case.max_outage, "retry_max_ms": options.retry_max_ms,
              "batch_bytes": options.batch_bytes, "expected_sha256": harness.digest}
    failures = []
    timeline = {}
    writer_exit = None
    published_before = None
    preserved_prefix = 0
    started = time.monotonic()
    try:
        try:
            harness.start_sender()
            if case.pre_publish:
                published_before = harness.publish_cleanly()
            harness.start_gateway("phase1")
            writer = Worker.spawn(writer_arguments(case, options, harness.gateway_port,
                                                   harness.tier.size, harness.digest,
                                                   harness.staging, harness.published,
                                                   case.max_outage))
            try:
                timeline = harness.observe(writer)
                writer_exit = writer.finish(options.timeout)
            finally:
                writer.kill()
                writer.close()

            preserved_prefix = staged_size(harness.prefix)
            if published_before is not None:
                # Judge preservation before any later run can republish the address.
                current = harness.published / harness.digest
                after = current.stat() if current.is_file() else None
                report["published_preserved"] = bool(
                    after is not None
                    and (published_before.st_ino, published_before.st_size,
                         published_before.st_mtime_ns)
                    == (after.st_ino, after.st_size, after.st_mtime_ns))
            if case.restart_writer:
                if timeline.get("outage_started_at") is None:
                    failures.append("the outage never started")
                else:
                    remaining = case.outage_s - (time.monotonic()
                                                 - timeline["outage_started_at"])
                    if remaining > 0:
                        time.sleep(remaining)  # connectivity stays down
                    report["outage_actual_s"] = round((time.monotonic()
                                                       - timeline["outage_started_at"]), 3)
                    report["outage_refused_s"] = report["outage_actual_s"]
                harness.stop_gateway()
                harness.start_gateway("phase2")
                restarted = restart_writer(harness)
                report["restart"] = {
                    "exit": restarted["exit"],
                    "complete": bool(restarted["final"].get("complete")),
                    "published_sha256": restarted["final"].get("published_sha256"),
                    "first_offset": restarted["offsets"][0] if restarted["offsets"] else None,
                    "resume_offset": (restarted["final"].get("offset_start")
                                      if restarted["final"] else None),
                    "final_offset": (restarted["final"].get("offset_end")
                                     if restarted["final"] else None),
                }
            harness.stop_sender()
        except (WorkerError, OSError, StressError) as failure:
            failures.append(f"{type(failure).__name__}: {failure}")
        finally:
            harness.stop_gateway()
            harness.stop_sender()

        final = timeline.get("final") or {}
        wall_ms = round((time.monotonic() - started) * 1000, 3)
        report.update({
            "wall_ms": wall_ms,
            "writer_exit": writer_exit,
            "staged_at_cut": timeline.get("staged_at_cut", 0),
            "staged_fraction": round(timeline.get("staged_at_cut", 0) / harness.tier.size, 4),
            "prefix_after_flush": timeline.get("prefix_after_flush") or preserved_prefix,
            "outage_actual_s": report.get("outage_actual_s")
            or round(timeline.get("outage_actual_s") or 0.0, 3),
            "outage_refused_s": report.get("outage_refused_s")
            or round(timeline.get("outage_refused_s") or 0.0, 3),
            "attempts": timeline.get("attempts", 0),
            "attempts_during_outage": timeline.get("attempts_during_outage", 0),
            "retries_during_outage": timeline.get("retries_during_outage", 0),
            "delays_ms": timeline.get("delays_ms", []),
            "outage_offsets": sorted(set(timeline.get("outage_offsets", []))),
            "first_offset_after_restore": timeline.get("first_offset_after_restore"),
            "cpu_during_outage_s": round(float(timeline.get("cpu_during_outage") or 0.0), 3),
            "complete": bool(final.get("complete")),
            "rejected": final.get("rejected"),
            "retry_budget_exhausted": bool(final.get("retry_budget_exhausted")),
            "offset_end": final.get("offset_end"),
            "resume_count": int(final.get("resume_events") or 0),
            "retry_count": int(final.get("retry_count") or 0),
            "peak_rss_kib": int(final.get("peak_rss_kib") or 0),
            "preserved_prefix_bytes": preserved_prefix,
            "throughput_mib_s": (round(harness.tier.size / (wall_ms / 1000) / MIB, 3)
                                 if wall_ms else 0.0),
            "telemetry_phase2": harness.last_telemetry,
        })
        published = harness.published / harness.digest
        published_ok = (published.is_file() and published.stat().st_size == harness.tier.size
                        and file_digest(published) == harness.digest)
        residue = staging_files(harness.staging)
        report["published_sha256"] = file_digest(published) if published.is_file() else None
        report["published_bytes_match"] = published_ok
        report["staging_residue"] = residue
        if published_before is not None and "published_preserved" not in report:
            after = published.stat() if published.is_file() else None
            report["published_preserved"] = bool(
                after is not None
                and (published_before.st_ino, published_before.st_size,
                     published_before.st_mtime_ns)
                == (after.st_ino, after.st_size, after.st_mtime_ns))
        failures.extend(_judge(case, report))
    finally:
        if not options.keep_work:
            shutil.rmtree(harness.root, ignore_errors=True)
    report["passed"] = not failures
    report["error"] = "; ".join(failures) if failures else None
    return report


def _judge(case, report):
    """Return every invariant the case failed to satisfy."""
    size = report["size_bytes"]
    failures = []
    if not report["outage_offsets"] and not case.restart_writer:
        failures.append("no connection attempt was made during the outage")
    # The flushed prefix is the authority: a socket backlog can trail the sample.
    fraction = report["prefix_after_flush"] / size if size else 0.0
    if not 0.3 <= fraction <= 0.55:
        failures.append(f"cut point {fraction:.3f} left the planned 30-50% band")
    if report["delays_ms"]:
        if max(report["delays_ms"]) > report["retry_max_ms"] + 0.001:
            failures.append("backoff exceeded its configured cap")
        if (report["attempts_during_outage"] > 8
                and max(report["delays_ms"]) < 0.8 * report["retry_max_ms"]):
            failures.append("backoff never reached its configured cap")
    if case.restart_writer:
        if report["writer_exit"] != EXIT_INCOMPLETE:
            failures.append(f"budget run exited {report['writer_exit']}, not {EXIT_INCOMPLETE}")
        if not report["retry_budget_exhausted"]:
            failures.append("writer did not report an exhausted retry budget")
        if report["preserved_prefix_bytes"] <= 0:
            failures.append("no staged prefix survived the budget run")
        if report.get("published_preserved") is False:
            failures.append("the budget run modified a published artifact")
        restart = report.get("restart") or {}
        if restart.get("exit") != 0 or not restart.get("complete"):
            failures.append("the restart run did not publish the artifact")
        if restart.get("first_offset") != report["preserved_prefix_bytes"]:
            failures.append("the restart run did not resume from the preserved prefix")
    else:
        if report["writer_exit"] != 0:
            failures.append(f"writer exited {report['writer_exit']} after the outage")
        if not report["complete"]:
            failures.append("writer did not complete the artifact")
        if report["outage_offsets"] and len(report["outage_offsets"]) != 1:
            failures.append("the staged prefix moved while the network was down")
        if report["outage_offsets"] and report["outage_offsets"][0] != report["prefix_after_flush"]:
            failures.append("attempt offsets during the outage disagreed with the flushed prefix")
        if report["first_offset_after_restore"] != report["prefix_after_flush"]:
            failures.append("the resumed connection did not start at the flushed offset")
        if (report["prefix_after_flush"] - report["staged_at_cut"]
                > report["batch_bytes"] + MIB):
            failures.append("the flushed prefix overshot the sampled cut point")
        if report["cpu_during_outage_s"] > 2.0:
            failures.append("the writer burned CPU while the network was down")
    if report["outage_actual_s"] < case.outage_s - 0.25:
        failures.append(f"the outage lasted {report['outage_actual_s']}s, not {case.outage_s}s")
    if report.get("rejected"):
        failures.append(f"writer rejected the artifact: {report['rejected']}")
    if not report["published_bytes_match"]:
        failures.append("published artifact failed the independent audit")
    if report["staging_residue"]:
        failures.append(f"staging residue: {', '.join(report['staging_residue'])}")
    return failures


def summarize(report):
    """Render one outage report as a compact block."""
    delays = report["delays_ms"]
    bounds = (f"min={min(delays):.1f} max={max(delays):.1f} ms" if delays else "none observed")
    lines = [
        f"{report['case']}: {'passed' if report['passed'] else 'FAILED'} "
        f"({report['tier']} {report['size_bytes']} B, rate={report['rate']}, "
        f"outage={report['outage_refused_s']}s refused / {report['outage_actual_s']}s restored)",
        f"  staged_at_cut={report['staged_at_cut']} B ({report['staged_fraction']:.1%}) "
        f"prefix_after_flush={report['prefix_after_flush']} B "
        f"offsets_during_outage={report['outage_offsets']}",
        f"  attempts_during_outage={report['attempts_during_outage']} "
        f"retries_during_outage={report['retries_during_outage']} backoff[{bounds}] "
        f"cpu_during_outage={report['cpu_during_outage_s']}s",
        f"  resume_offset={report['first_offset_after_restore']} "
        f"writer_exit={report['writer_exit']} complete={report['complete']} "
        f"budget_exhausted={report['retry_budget_exhausted']} "
        f"published={report['published_bytes_match']} residue={report['staging_residue'] or 'none'}",
    ]
    if "restart" in report:
        restart = report["restart"]
        lines.append(f"  restart: exit={restart['exit']} complete={restart['complete']} "
                     f"first_offset={restart['first_offset']} "
                     f"resume_offset={restart['resume_offset']} "
                     f"published_preserved={report.get('published_preserved')}")
    if report.get("error"):
        lines.append(f"  error: {report['error']}")
    return "\n".join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", type=Path, default=DEFAULT_GATEWAY,
                        help="path to the sibling fault_gateway.py (not copied)")
    parser.add_argument("--case", action="append", choices=sorted(CASES),
                        help="outage case to run; repeatable")
    parser.add_argument("--all", action="store_true", help="run every outage case")
    parser.add_argument("--outage", type=float, default=20.0, metavar="SECONDS",
                        help="sustained outage length applied to every case (default 20)")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--timeout", type=float, default=180.0)
    parser.add_argument("--attempts", type=int, default=2048, metavar="N")
    parser.add_argument("--retry-ms", type=float, default=25.0)
    parser.add_argument("--retry-max-ms", type=float, default=1000.0)
    parser.add_argument("--retry-jitter", type=float, default=0.2)
    parser.add_argument("--batch-bytes", type=int, default=DEFAULT_BATCH)
    parser.add_argument("--workdir", type=Path, default=None,
                        help="parent for case scratch space; defaults to the system temp dir")
    parser.add_argument("--jsonl", type=Path, default=None,
                        help="append one JSON case report per line")
    parser.add_argument("--keep-work", action="store_true",
                        help="keep case scratch space for inspection")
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
    if arguments.outage <= 0:
        parser.error("--outage must be positive")
    workdir = arguments.workdir if arguments.workdir is not None else Path(tempfile.gettempdir())
    workdir.mkdir(parents=True, exist_ok=True)
    fstype = filesystem_type(workdir)
    if fstype in {"9p", "drvfs", "virtiofs", "v9fs"}:
        print(f"warning: case scratch space {workdir} is on {fstype}", file=sys.stderr)
    names = arguments.case or (list(DEFAULT_CASES) if arguments.all else ["recover-t17"])
    options = DriverOptions(
        gateway=arguments.gateway, seed=arguments.seed, timeout=arguments.timeout,
        attempts=arguments.attempts, retry_ms=arguments.retry_ms,
        retry_max_ms=arguments.retry_max_ms, retry_jitter=arguments.retry_jitter,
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
            case = CASES[name]
            if arguments.outage != 20.0:
                case = replace(case, outage_s=arguments.outage)
            if not arguments.quiet:
                print(f"running outage case {name}...", file=sys.stderr)
            report = run_case(case, options, workdir)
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
