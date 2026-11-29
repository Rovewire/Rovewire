"""Run the artifact resume and throughput ladder over loopback TCP.

Each tier transfers deterministic content through a sender process and one or
more writer processes. A writer reports its own staged offset, so disconnects
and writer kills force a real resume. Every tier is audited against an
independent SHA-256 and length before its temporary root is removed.
"""

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import argparse
import json
import os
import select
import subprocess
import sys
import tempfile
import time

from content import stream_digest
from receiver import ArtifactStore
from tiers import TIERS, select_tiers


WORKER = Path(__file__).with_name("bench_workers.py")
MIB = 1024 * 1024
AUDIT_BLOCK = 1024 * 1024
DEFAULT_SEED = 20261129


class WorkerError(RuntimeError):
    """A benchmark worker failed or missed its deadline."""


@dataclass(frozen=True)
class Options:
    """Settings shared by every tier in one suite run."""

    seed: int
    interrupts: str
    listen_host: str
    listen_port: int
    proxy: tuple
    timeout: float
    workdir: Path


class Worker:
    """Read newline-delimited JSON events from one worker subprocess."""

    def __init__(self, process):
        self.process = process
        self.buffer = b""

    @classmethod
    def spawn(cls, arguments):
        process = subprocess.Popen(
            [sys.executable, "-B", str(WORKER), *arguments],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0,
        )
        return cls(process)

    def event(self, timeout):
        """Return the next event, raising a role-level failure."""
        deadline = time.monotonic() + timeout
        while b"\n" not in self.buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise WorkerError("worker did not report within its deadline")
            readable, _, _ = select.select([self.process.stdout], [], [], remaining)
            if not readable:
                raise WorkerError("worker did not report within its deadline")
            block = os.read(self.process.stdout.fileno(), 65536)
            if not block:
                raise WorkerError("worker exited without reporting")
            self.buffer += block
        line, _, self.buffer = self.buffer.partition(b"\n")
        event = json.loads(line.decode("utf-8"))
        if event.get("error") and "connection" not in event:
            raise WorkerError(event["error"])
        return event

    def drain(self, timeout):
        """Read events until the sender reports completion."""
        events = []
        while True:
            event = self.event(timeout)
            events.append(event)
            if event.get("done"):
                return events

    def finish(self, timeout):
        try:
            return self.process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.kill()
            raise WorkerError("worker did not exit within its deadline") from None

    def stderr_text(self):
        if self.process.stderr is None:
            return ""
        return self.process.stderr.read().decode("utf-8", "replace").strip()

    def kill(self):
        if self.process.poll() is None:
            self.process.kill()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass

    def close(self):
        for stream in (self.process.stdout, self.process.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


def process_peak_rss_kib(pid):
    """Read a live process's peak resident set size from the kernel."""
    try:
        with open(f"/proc/{pid}/status", "r", encoding="ascii") as status:
            for line in status:
                if line.startswith("VmHWM:"):
                    return int(line.split()[1])
    except (OSError, ValueError):
        pass
    return 0


def staged_bytes(store):
    if not store.staging.exists():
        return 0
    return sum(path.stat().st_size for path in store.staging.iterdir())


def file_digest(path):
    checksum = sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(AUDIT_BLOCK), b""):
            checksum.update(block)
    return checksum.hexdigest()


def interrupt_plan(size, interrupts):
    """Describe connection budgets, kill points and expected resumes per tier."""
    if interrupts == "clean":
        return {"limits": [], "stalls": [], "kills": {}, "resumes": 0}
    first = max(1, size // 4)
    second = max(first + 1, size // 2)
    if interrupts == "disconnect":
        return {"limits": [first], "stalls": [], "kills": {}, "resumes": 1}
    if interrupts == "kill":
        return {"limits": [second], "stalls": [5.0], "kills": {0: second}, "resumes": 1}
    if interrupts == "both":
        return {"limits": [first, second - first], "stalls": [0.0, 5.0],
                "kills": {1: second}, "resumes": 2}
    raise ValueError(f"unknown interrupt mode: {interrupts}")


def client_host(host):
    return "127.0.0.1" if host in ("", "0.0.0.0", "::") else host


def run_tier(tier, options):
    """Run one tier and return its structured metrics record."""
    expected_digest = stream_digest(options.seed, tier.size)
    plan = interrupt_plan(tier.size, options.interrupts)
    connections = len(plan["limits"]) + 1
    root = Path(tempfile.mkdtemp(prefix=f"rovewire-{tier.identifier}-", dir=options.workdir))
    store = ArtifactStore(root)
    sender = None
    writers = []
    failures = []
    writer_peak = 0
    reader_peak = 0
    transfer_ms = 0.0
    startup_ms = 0.0
    sha256_ms = 0.0
    publish_ms = 0.0
    resumes = 0
    resume_offsets = []
    kills = 0
    started = time.perf_counter()
    elapsed = 0.0
    try:
        try:
            sender = Worker.spawn([
                "sender", "--host", options.listen_host, "--port", str(options.listen_port),
                "--size", str(tier.size), "--seed", str(options.seed),
                "--plan", json.dumps({"limits": plan["limits"], "stalls": plan["stalls"]}),
                "--timeout", str(options.timeout),
            ])
            ready = sender.event(options.timeout)
            if options.proxy:
                host, port = options.proxy
            else:
                host, port = client_host(options.listen_host), ready["port"]
            for index in range(connections):
                spawn_started = time.perf_counter()
                writer = Worker.spawn([
                    "writer", "--host", host, "--port", str(port),
                    "--size", str(tier.size), "--digest", expected_digest,
                    "--staging", str(store.staging), "--published", str(store.published),
                    "--timeout", str(options.timeout),
                ])
                writers.append(writer)
                ready_event = writer.event(options.timeout)
                startup_ms += (time.perf_counter() - spawn_started) * 1000
                if ready_event.get("offset"):
                    resumes += 1
                    resume_offsets.append(ready_event["offset"])
                if index in plan["kills"]:
                    target = plan["kills"][index]
                    sampled = 0
                    killed = False
                    deadline = time.monotonic() + options.timeout
                    while time.monotonic() < deadline:
                        if writer.process.poll() is not None:
                            break
                        sampled = max(sampled, process_peak_rss_kib(writer.process.pid))
                        if staged_bytes(store) >= target:
                            writer.process.kill()
                            killed = True
                            kills += 1
                            break
                        time.sleep(0.001)
                    writer.finish(5)
                    writer_peak = max(writer_peak, sampled)
                    if not killed:
                        failures.append(f"{tier.identifier} writer {index} exited before the planned kill")
                    continue
                event = writer.event(options.timeout)
                code = writer.finish(options.timeout)
                writer_peak = max(writer_peak, int(event.get("peak_rss_kib") or 0))
                transfer_ms += float(event.get("transfer_ms") or 0)
                expected_code = 0 if event.get("complete") else 3
                if event.get("complete"):
                    sha256_ms += float(event.get("sha256_ms") or 0)
                    publish_ms += float(event.get("publish_ms") or 0)
                if code != expected_code:
                    failures.append(f"{tier.identifier} writer {index} exited {code}: {writer.stderr_text()}")
            sender_events = sender.drain(options.timeout)
            reader_peak = int(sender_events[-1].get("peak_rss_kib") or 0)
            sender_code = sender.finish(options.timeout)
            if sender_code != 0:
                failures.append(f"{tier.identifier} sender exited {sender_code}: {sender.stderr_text()}")
        except (WorkerError, OSError, KeyError, ValueError) as failure:
            failures.append(f"{tier.identifier} {type(failure).__name__}: {failure}")
        finally:
            elapsed = time.perf_counter() - started
            for writer in writers:
                writer.kill()
                writer.close()
            if sender is not None:
                sender.kill()
                sender.close()

        published = store.published / expected_digest
        published_digest = None
        if published.is_file() and published.stat().st_size == tier.size:
            published_digest = file_digest(published)
        residue = store.staged()
        if published_digest != expected_digest:
            failures.append("published artifact digest mismatch")
        if residue:
            failures.append(f"staging residue: {', '.join(residue)}")
        if resumes != plan["resumes"]:
            failures.append(f"expected {plan['resumes']} resumes, observed {resumes}")
        if kills != len(plan["kills"]):
            failures.append(f"expected {len(plan['kills'])} writer kills, observed {kills}")
        if store.published_files() != [expected_digest]:
            failures.append("published directory is not content addressed")
        record = {
            "tier": tier.identifier,
            "label": tier.label,
            "size_bytes": tier.size,
            "elapsed_ms": round(elapsed * 1000, 3),
            "throughput_mib_s": round(tier.size / (elapsed * MIB), 3) if elapsed else 0.0,
            "resume_count": resumes,
            "resume_offsets": resume_offsets,
            "writer_peak_rss_kib": writer_peak,
            "reader_peak_rss_kib": reader_peak,
            "sha256_ms": round(sha256_ms, 3),
            "passed": not failures,
            "interrupts": options.interrupts,
            "writer_kills": kills,
            "writer_processes": connections,
            "startup_ms": round(startup_ms, 3),
            "transfer_ms": round(transfer_ms, 3),
            "publish_ms": round(publish_ms, 3),
            "expected_sha256": expected_digest,
            "published_sha256": published_digest,
            "staging_residue": residue,
            "error": "; ".join(failures) if failures else None,
        }
    finally:
        store.remove()
    return record


def run_suite(tiers, interrupts="both", seed=DEFAULT_SEED, proxy=None, listen_host="127.0.0.1",
              listen_port=0, timeout=120.0, workdir=None, jsonl=None, progress=None):
    """Run selected tiers in ladder order and optionally append JSONL metrics."""
    if workdir is not None:
        Path(workdir).mkdir(parents=True, exist_ok=True)
    options = Options(seed=seed, interrupts=interrupts, listen_host=listen_host,
                      listen_port=listen_port, proxy=proxy, timeout=timeout,
                      workdir=Path(workdir) if workdir else None)
    interrupt_plan(1, interrupts)
    sink = None
    records = []
    try:
        if jsonl is not None:
            sink = Path(jsonl)
            sink.parent.mkdir(parents=True, exist_ok=True)
            sink = sink.open("a", encoding="utf-8")
        for tier in tiers:
            record = run_tier(tier, options)
            records.append(record)
            if sink is not None:
                sink.write(json.dumps(record, sort_keys=True) + "\n")
                sink.flush()
                os.fsync(sink.fileno())
            if progress is not None:
                progress(record)
    finally:
        if sink is not None:
            sink.close()
    return records


def format_table(records):
    """Format records as the compact Round 1 summary table."""
    columns = [
        ("tier", lambda record: record["tier"]),
        ("size", lambda record: record["label"]),
        ("bytes", lambda record: str(record["size_bytes"])),
        ("elapsed_ms", lambda record: f"{record['elapsed_ms']:.1f}"),
        ("MiB/s", lambda record: f"{record['throughput_mib_s']:.2f}"),
        ("resumes", lambda record: str(record["resume_count"])),
        ("writer_kib", lambda record: str(record["writer_peak_rss_kib"])),
        ("reader_kib", lambda record: str(record["reader_peak_rss_kib"])),
        ("sha256_ms", lambda record: f"{record['sha256_ms']:.1f}"),
        ("pass", lambda record: "yes" if record["passed"] else "FAIL"),
    ]
    header = [name for name, _ in columns]
    rows = [[format_value(record) for _, format_value in columns] for record in records]
    widths = [max([len(header[index])] + [len(row[index]) for row in rows])
              for index in range(len(columns))]
    lines = ["  ".join(value.ljust(widths[index]) for index, value in enumerate(header))]
    lines.append("  ".join("-" * width for width in widths))
    for row in rows:
        lines.append("  ".join(value.ljust(widths[index]) for index, value in enumerate(row)))
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--all", action="store_true", help="run all 24 tiers")
    selection.add_argument("--tiers", metavar="LIST",
                           help="comma-separated identifiers such as T01,T17,T24")
    parser.add_argument("--interrupts", choices=("both", "disconnect", "kill", "clean"),
                        default="both", help="mid-transfer interruptions injected in every tier")
    parser.add_argument("--proxy-host", help="fault-injection gateway host used by artifact writers")
    parser.add_argument("--proxy-port", type=int, help="fault-injection gateway port")
    parser.add_argument("--listen-host", default="127.0.0.1", help="sender listen address")
    parser.add_argument("--listen-port", type=int, default=0,
                        help="sender listen port; 0 selects a free port")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help="deterministic content seed")
    parser.add_argument("--timeout", type=float, default=120.0, help="per-worker deadline in seconds")
    parser.add_argument("--workdir", type=Path, help="parent for per-tier temporary roots")
    parser.add_argument("--jsonl", type=Path, help="append one metrics record per tier")
    parser.add_argument("--quiet", action="store_true", help="suppress per-tier progress lines")
    arguments = parser.parse_args(argv)
    if (arguments.proxy_host is None) != (arguments.proxy_port is None):
        parser.error("--proxy-host and --proxy-port must be supplied together")
    if arguments.proxy_port is not None and arguments.listen_port == 0:
        print("warning: --proxy-port needs a fixed --listen-port for the gateway upstream",
              file=sys.stderr)
    try:
        tiers = TIERS if arguments.all else select_tiers(arguments.tiers)
    except ValueError as failure:
        parser.error(str(failure))
    proxy = (arguments.proxy_host, arguments.proxy_port) if arguments.proxy_host else None

    def progress(record):
        print(f"{record['tier']} {record['label']}: {record['elapsed_ms']:.0f} ms, "
              f"{record['throughput_mib_s']:.2f} MiB/s, resumes={record['resume_count']}, "
              f"writer={record['writer_peak_rss_kib']} KiB, reader={record['reader_peak_rss_kib']} KiB, "
              f"{'passed' if record['passed'] else 'FAILED'}", file=sys.stderr)

    records = run_suite(tiers, interrupts=arguments.interrupts, seed=arguments.seed, proxy=proxy,
                        listen_host=arguments.listen_host, listen_port=arguments.listen_port,
                        timeout=arguments.timeout, workdir=arguments.workdir,
                        jsonl=arguments.jsonl, progress=None if arguments.quiet else progress)
    print(format_table(records))
    return 0 if all(record["passed"] for record in records) else 1


if __name__ == "__main__":
    raise SystemExit(main())
