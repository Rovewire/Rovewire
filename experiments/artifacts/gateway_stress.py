"""Drive the artifact ladder through the R0 fault-injection gateway.

The gateway lives in the sibling experiments/fault-gateway directory and is
launched as a child process. Nothing is copied or imported here, so the artifact
experiment can exercise P1's own tool without owning or duplicating its code.

Every scenario fixes a seed and a listen port inside 19200-19299, records the
gateway telemetry counters and keeps the writer staging directories private.
"""

import argparse
import json
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

from bench_runner import (DEFAULT_SEED, Worker, WorkerError, file_digest, filesystem_type,
                          format_table, run_suite)
from bench_workers import DEFAULT_BATCH
from content import stream_digest
from receiver import ArtifactStore
from tiers import TIER_BY_IDENTIFIER, TIERS, select_tiers


DEFAULT_GATEWAY = Path(__file__).resolve().parents[1] / "fault-gateway" / "fault_gateway.py"
EMPTY_PLAN = '{"limits": [], "stalls": []}'


class GatewayError(RuntimeError):
    """The fault gateway could not be started, reached or stopped."""


@dataclass(frozen=True)
class Scenario:
    """One reproducible gateway configuration and the tiers it covers."""

    name: str
    profile: str
    tiers: str
    gateway_arguments: tuple = ()
    corrupt: bool = False
    read_timeout: float = 0.0


SCENARIOS = {
    "l0": Scenario("L0-Baseline", "L0-Baseline", "all"),
    "l1": Scenario("L1-Throttle", "L1-Throttle", "T01,T09,T13,T17,T21,T24",
                   ("--rate", "4MiB")),
    "shaping": Scenario("L1-Shaping", "L1-Throttle", "T17"),
    "l2": Scenario("L2-Flaky", "L2-Flaky", "T01,T09,T17,T21,T24",
                   ("--rate", "8MiB")),
    "l3": Scenario("L3-Chaos", "L3-Chaos", "T01,T09,T17,T21",
                   ("--rate", "16MiB", "--blackhole-after-bytes", "262144",
                    "--blackhole-every-bytes", "524288", "--blackhole-ms", "600"),
                   read_timeout=0.35),
    "corrupt": Scenario("Corrupt-Flip", "L0-Baseline", "T17",
                        ("--corrupt-mode", "flip", "--corrupt-at-bytes", "2097152"),
                        corrupt=True),
}
DEFAULT_SCENARIOS = ("l0", "l1", "shaping", "l2", "l3", "corrupt")


@dataclass(frozen=True)
class DriverOptions:
    """Settings shared by every scenario in one driver invocation."""

    gateway: Path
    seed: int = DEFAULT_SEED
    timeout: float = 180.0
    writer_attempts: int = 2048
    retry_ms: float = 25.0
    batch_bytes: int = DEFAULT_BATCH
    repeats: int = 1
    warmup: int = 0
    port_start: int = 19200
    port_end: int = 19299
    quiet: bool = False


def reserve_port(used, start=19200, stop=19299):
    """Return a free loopback port inside the assigned experiment range."""
    for port in range(start, stop + 1):
        if port in used:
            continue
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
        used.add(port)
        return port
    raise GatewayError(f"no free port inside {start}-{stop}")


class Gateway:
    """A running fault_gateway.py child process with its telemetry document."""

    def __init__(self, script, listen_port, upstream_port, profile, seed, arguments,
                 log_path, telemetry_path):
        self.script = Path(script)
        self.listen_port = listen_port
        self.upstream_port = upstream_port
        self.profile = profile
        self.seed = seed
        self.arguments = tuple(arguments)
        self.log_path = Path(log_path)
        self.telemetry_path = Path(telemetry_path)
        self.process = None
        self.log = None
        self.telemetry = None

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *error):
        self.stop()

    @property
    def address(self):
        return ("127.0.0.1", self.listen_port)

    def start(self):
        command = [
            sys.executable, "-B", str(self.script),
            "--listen", f"127.0.0.1:{self.listen_port}",
            "--upstream", f"127.0.0.1:{self.upstream_port}",
            "--profile", self.profile, "--seed", str(self.seed),
            "--log-level", "warning",
            "--telemetry-file", str(self.telemetry_path),
            *self.arguments,
        ]
        self.log = self.log_path.open("wb")
        self.process = subprocess.Popen(command, stdin=subprocess.DEVNULL,
                                        stdout=subprocess.DEVNULL, stderr=self.log)
        self._wait_for_listening()

    def _wait_for_listening(self, timeout=30.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise GatewayError(f"fault gateway exited {self.process.returncode}: {self.log_text()}")
            try:
                text = self.log_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                text = ""
            if "fault-gateway listening" in text:
                return
            time.sleep(0.02)
        raise GatewayError(f"fault gateway did not report a listener: {self.log_text()}")

    def stop(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
        try:
            self.process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        if self.log is not None:
            self.log.close()
            self.log = None
        try:
            self.telemetry = json.loads(self.telemetry_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.telemetry = None

    def log_text(self):
        try:
            return self.log_path.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            return ""


def transfer_once(upstream_port, gateway_port, size, seed, digest, staging, published,
                  attempts=1, timeout=60.0, read_timeout=None):
    """Run one sender and one writer through an already running gateway."""
    sender = Worker.spawn([
        "sender", "--host", "127.0.0.1", "--port", str(upstream_port),
        "--size", str(size), "--seed", str(seed), "--plan", EMPTY_PLAN,
        "--timeout", str(timeout),
    ])
    writer = None
    events = []
    code = None
    try:
        sender.event(timeout)
        writer = Worker.spawn([
            "writer", "--host", "127.0.0.1", "--port", str(gateway_port),
            "--size", str(size), "--digest", digest,
            "--staging", str(staging), "--published", str(published),
            "--timeout", str(timeout), "--attempts", str(attempts),
            "--retry-ms", "25", "--read-timeout", str(read_timeout or timeout),
        ])
        while True:
            event = writer.event(timeout)
            events.append(event)
            if event.get("final"):
                break
        code = writer.finish(timeout)
    finally:
        if writer is not None:
            writer.kill()
            writer.close()
        try:
            sender.drain(10.0)
            sender.finish(10.0)
        except (WorkerError, OSError):
            pass
        sender.kill()
        sender.close()
    final = events[-1] if events else {}
    return {"writer_exit": code, "rejected": final.get("rejected"),
            "complete": bool(final.get("complete")), "attempts": final.get("attempts"),
            "events": events}


def run_scenario(scenario, options, workdir):
    """Run one gateway scenario over its tier selection."""
    if scenario.corrupt:
        return run_corruption(scenario, options, workdir)
    used = set()
    upstream = reserve_port(used, options.port_start, options.port_end)
    gateway_port = reserve_port(used, options.port_start, options.port_end)
    report_directory = Path(tempfile.mkdtemp(prefix=f"rovewire-gw-{scenario.name}-",
                                             dir=str(workdir)))
    gateway = Gateway(options.gateway, gateway_port, upstream, scenario.profile,
                      options.seed, scenario.gateway_arguments,
                      report_directory / "gateway.log",
                      report_directory / "telemetry.json")
    started = time.monotonic()
    with gateway:
        selection = TIERS if scenario.tiers == "all" else select_tiers(scenario.tiers)
        records = run_suite(selection, interrupts="clean",
                            seed=options.seed, proxy=("127.0.0.1", gateway_port),
                            listen_port=upstream, timeout=options.timeout,
                            workdir=str(workdir), repeats=options.repeats,
                            warmups=options.warmup, writer_attempts=options.writer_attempts,
                            writer_retry_ms=options.retry_ms,
                            batch_bytes=options.batch_bytes,
                            workdir_fstype=filesystem_type(workdir),
                            writer_read_timeout=scenario.read_timeout)
    telemetry = gateway.telemetry
    return {
        "scenario": scenario.name,
        "profile": scenario.profile,
        "tiers": [record["tier"] for record in records],
        "port_range": [upstream, gateway_port],
        "wall_ms": round((time.monotonic() - started) * 1000, 3),
        "passed": all(record["passed"] for record in records),
        "records": records,
        "telemetry": telemetry,
        "gateway_log": str(report_directory / "gateway.log"),
    }


def run_corruption(scenario, options, workdir):
    """Prove a tampered transfer is rejected while the published artifact survives."""
    tier = TIER_BY_IDENTIFIER["T17"]
    report_directory = Path(tempfile.mkdtemp(prefix="rovewire-gw-corrupt-",
                                             dir=str(workdir)))
    store = ArtifactStore(report_directory / "store")
    digest = stream_digest(options.seed, tier.size)

    def transfer(tag, arguments):
        used = set()
        upstream = reserve_port(used, options.port_start, options.port_end)
        gateway_port = reserve_port(used, options.port_start, options.port_end)
        gateway = Gateway(options.gateway, gateway_port, upstream, scenario.profile,
                          options.seed, arguments,
                          report_directory / f"{tag}.log",
                          report_directory / f"{tag}-telemetry.json")
        with gateway:
            result = transfer_once(upstream, gateway_port, tier.size, options.seed, digest,
                                   store.staging, store.published, attempts=1,
                                   timeout=options.timeout)
        telemetry = gateway.telemetry
        published = store.published / digest
        return {
            "tag": tag,
            "writer_exit": result["writer_exit"],
            "complete": result["complete"],
            "rejected": result["rejected"],
            "attempts": result["attempts"],
            "staging_residue": store.staged(),
            "published_bytes_match": (published.is_file()
                                      and published.stat().st_size == tier.size
                                      and file_digest(published) == digest),
            "telemetry": telemetry,
        }

    steps = [transfer("clean-publish", ())]
    published = store.published / digest
    before = published.stat() if published.is_file() else None
    steps.append(transfer("tampered", scenario.gateway_arguments))
    after = published.stat() if published.is_file() else None
    preserved = (before is not None and after is not None
                 and (before.st_ino, before.st_size, before.st_mtime_ns)
                 == (after.st_ino, after.st_size, after.st_mtime_ns))
    steps.append(transfer("clean-retry", ()))
    verdict = (
        steps[0]["complete"] and steps[0]["published_bytes_match"]
        and steps[1]["rejected"] is not None and not steps[1]["complete"]
        and steps[1]["writer_exit"] == 4 and steps[1]["staging_residue"] == []
        and preserved
        and steps[2]["complete"] and steps[2]["published_bytes_match"]
        and store.staged() == []
    )
    return {
        "scenario": scenario.name,
        "profile": scenario.profile,
        "tiers": [tier.identifier],
        "passed": verdict,
        "expected_sha256": digest,
        "published_preserved": preserved,
        "steps": steps,
        "store": str(report_directory / "store"),
    }


def summarize(report):
    """Render one scenario report as a short human-readable block."""
    lines = []
    if "steps" in report:
        lines.append(f"{report['scenario']}: {'passed' if report['passed'] else 'FAILED'}")
        lines.append(f"  tier={report['tiers'][0]} expected_sha256={report['expected_sha256'][:16]}...")
        for step in report["steps"]:
            lines.append(f"  {step['tag']:<14} exit={step['writer_exit']} complete={step['complete']} "
                         f"rejected={step['rejected']} residue={step['staging_residue']} "
                         f"published_matches={step['published_bytes_match']}")
        lines.append(f"  published_preserved={report['published_preserved']}")
        return "\n".join(lines)
    lines.append(format_table(report["records"]))
    if len(report["records"]) == 1 and report["records"][0]["transfer_ms"]:
        record = report["records"][0]
        effective = record["size_bytes"] / (record["transfer_ms"] / 1000) / (1024 * 1024)
        lines.append(f"effective_transfer_mib_s={effective:.3f} "
                     f"(transfer_ms={record['transfer_ms']})")
    telemetry = report.get("telemetry") or {}
    counters = ["connections_total", "injected_fin", "injected_rst",
                "injected_blackholes", "injected_outages", "bytes_down"]
    values = ", ".join(f"{name}={telemetry.get(name)}" for name in counters)
    lines.append(f"{report['profile']} ports={report['port_range']} telemetry: {values}")
    return "\n".join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", type=Path, default=DEFAULT_GATEWAY,
                        help="path to the sibling fault_gateway.py (not copied)")
    parser.add_argument("--scenario", action="append", choices=sorted(SCENARIOS),
                        help="scenario to run; repeatable (default L0 only)")
    parser.add_argument("--all-scenarios", action="store_true",
                        help="run l0, l1, shaping, l2, l3 and corrupt in order")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--timeout", type=float, default=180.0)
    parser.add_argument("--workdir", type=Path, default=None,
                        help="parent for scenario scratch space; defaults to the system temp dir")
    parser.add_argument("--jsonl", type=Path, default=None,
                        help="append one JSON scenario report per line")
    parser.add_argument("--repeats", type=int, default=1, metavar="N")
    parser.add_argument("--warmup", type=int, default=0, metavar="N")
    parser.add_argument("--writer-attempts", type=int, default=2048, metavar="N",
                        help="connections each writer may open through the gateway")
    parser.add_argument("--retry-ms", type=float, default=25.0)
    parser.add_argument("--batch-bytes", type=int, default=DEFAULT_BATCH)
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
    if arguments.repeats < 1:
        parser.error("--repeats must be positive")
    if arguments.warmup < 0:
        parser.error("--warmup must not be negative")
    if arguments.writer_attempts < 1:
        parser.error("--writer-attempts must be positive")
    workdir = arguments.workdir if arguments.workdir is not None else Path(tempfile.gettempdir())
    workdir.mkdir(parents=True, exist_ok=True)
    fstype = filesystem_type(workdir)
    if fstype in {"9p", "drvfs", "virtiofs", "v9fs"}:
        print(f"warning: scenario scratch space {workdir} is on {fstype}", file=sys.stderr)
    names = arguments.scenario or (list(DEFAULT_SCENARIOS) if arguments.all_scenarios else ["l0"])
    options = DriverOptions(
        gateway=arguments.gateway, seed=arguments.seed, timeout=arguments.timeout,
        writer_attempts=arguments.writer_attempts, retry_ms=arguments.retry_ms,
        batch_bytes=arguments.batch_bytes, repeats=arguments.repeats,
        warmup=arguments.warmup, port_start=arguments.port_start,
        port_end=arguments.port_end, quiet=arguments.quiet,
    )
    sink = None
    reports = []
    try:
        if arguments.jsonl is not None:
            arguments.jsonl.parent.mkdir(parents=True, exist_ok=True)
            sink = arguments.jsonl.open("a", encoding="utf-8")
        for name in names:
            if not arguments.quiet:
                print(f"running scenario {name}...", file=sys.stderr)
            report = run_scenario(SCENARIOS[name], options, workdir)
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
