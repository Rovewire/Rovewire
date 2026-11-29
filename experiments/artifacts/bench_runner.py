"""Run the artifact resume and throughput ladder over loopback TCP.

Each tier transfers deterministic content through a sender process and one or
more writer processes. A writer reports its own staged offset, so disconnects
and writer kills force a real resume; a writer may also open several connections
itself when a fault gateway drops or stalls one. Every tier is audited against
an independent SHA-256 and length before its temporary root is removed.
"""

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import argparse
import json
import os
import re
import select
import statistics
import subprocess
import sys
import tempfile
import time

from bench_workers import EXIT_INCOMPLETE, EXIT_REJECTED
from content import stream_digest
from receiver import DEFAULT_BATCH_BYTES, ArtifactStore, effective_batch_bytes
from tiers import TIERS, select_tiers

try:  # Python 3.11 hashes a stream without a Python-level read loop
    from hashlib import file_digest as _file_digest
except ImportError:  # pragma: no cover - older interpreters keep the loop below
    _file_digest = None


WORKER = Path(__file__).with_name("bench_workers.py")
MIB = 1024 * 1024
AUDIT_BLOCK = 4 * 1024 * 1024
DEFAULT_SEED = 20261129
SLOW_STAGING_FILESYSTEMS = frozenset(
    {"9p", "drvfs", "virtiofs", "v9fs", "fuseblk", "cifs", "smb3", "nfs", "nfs4"})
_OCTAL_ESCAPE = re.compile(r"\\([0-7]{3})")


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
    writer_attempts: int = 1
    writer_retry_ms: float = 25.0
    writer_retry_jitter: float = 0.0
    writer_max_outage: float = 0.0
    writer_read_timeout: float = 0.0
    batch_bytes: int = DEFAULT_BATCH_BYTES
    repeats: int = 1
    warmups: int = 0
    workdir_fstype: str = None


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
        """Return the next event, raising only when the worker stays silent."""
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
        return json.loads(line.decode("utf-8"))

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
    """Hash a published artifact with the standard-library stream helper."""
    with path.open("rb") as stream:
        if _file_digest is not None:
            return _file_digest(stream, "sha256").hexdigest()
        checksum = sha256()
        for block in iter(lambda: stream.read(AUDIT_BLOCK), b""):
            checksum.update(block)
        return checksum.hexdigest()


def _unescape_mount_point(text):
    return _OCTAL_ESCAPE.sub(lambda match: chr(int(match.group(1), 8)), text)


def filesystem_type(path):
    """Return the filesystem type backing a path where the kernel reveals it."""
    try:
        entries = Path("/proc/self/mountinfo").read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    target = os.path.realpath(str(path))
    best = None
    for line in entries:
        before, _, after = line.partition(" - ")
        fields = before.split()
        parts = after.split()
        if len(fields) < 5 or not parts:
            continue
        mount_point = _unescape_mount_point(fields[4])
        if target == mount_point or target.startswith(mount_point.rstrip("/") + "/"):
            if best is None or len(mount_point) > len(best[0]):
                best = (mount_point, parts[0])
    return best[1] if best else None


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


def collect_writer(writer, timeout, counters):
    """Read writer events until the terminal record, counting attempts."""
    while True:
        event = writer.event(timeout)
        kind = event.get("event")
        if kind == "attempt":
            counters["attempts"] += 1
            offset = event.get("offset")
            if offset:
                counters["resumes"] += 1
                counters["offsets"].append(offset)
            continue
        if kind == "retry":
            counters["retries"] += 1
            continue
        return event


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
    kills = 0
    kill_wait_ms = 0.0
    rejected = None
    budget_exhausted = False
    counters = {"attempts": 0, "resumes": 0, "retries": 0, "offsets": []}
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
                    "--attempts", str(options.writer_attempts),
                    "--retry-ms", str(options.writer_retry_ms),
                    "--retry-jitter", str(options.writer_retry_jitter),
                    "--max-outage", str(options.writer_max_outage),
                    "--read-timeout", str(options.writer_read_timeout or options.timeout),
                    "--batch-bytes", str(options.batch_bytes),
                    "--deadline", str(options.timeout),
                ])
                writers.append(writer)
                ready_event = writer.event(options.timeout)
                startup_ms += (time.perf_counter() - spawn_started) * 1000
                counters["attempts"] += 1
                if ready_event.get("offset"):
                    counters["resumes"] += 1
                    counters["offsets"].append(ready_event["offset"])
                if index in plan["kills"]:
                    target = plan["kills"][index]
                    # A writer may hold up to one batch in memory, so the planned
                    # kill byte is covered once staged bytes plus one batch reach it.
                    slack = effective_batch_bytes(options.batch_bytes, tier.size)
                    sampled = 0
                    killed = False
                    kill_started = time.monotonic()
                    deadline = kill_started + options.timeout
                    while time.monotonic() < deadline:
                        if writer.process.poll() is not None:
                            break
                        sampled = max(sampled, process_peak_rss_kib(writer.process.pid))
                        if staged_bytes(store) + slack >= target:
                            writer.process.kill()
                            killed = True
                            kills += 1
                            kill_wait_ms = max(kill_wait_ms,
                                               (time.monotonic() - kill_started) * 1000)
                            break
                        time.sleep(0.001)
                    writer.finish(5)
                    writer_peak = max(writer_peak, sampled)
                    if not killed:
                        failures.append(f"{tier.identifier} writer {index} exited before the planned kill")
                    continue
                event = collect_writer(writer, options.timeout, counters)
                code = writer.finish(options.timeout)
                writer_peak = max(writer_peak, int(event.get("peak_rss_kib") or 0))
                transfer_ms += float(event.get("transfer_ms") or 0)
                if event.get("rejected"):
                    rejected = event["rejected"]
                if event.get("retry_budget_exhausted"):
                    budget_exhausted = True
                if event.get("complete"):
                    sha256_ms += float(event.get("sha256_ms") or 0)
                    publish_ms += float(event.get("publish_ms") or 0)
                expected_code = (EXIT_REJECTED if event.get("rejected")
                                 else 0 if event.get("complete") else EXIT_INCOMPLETE)
                if code != expected_code:
                    failures.append(f"{tier.identifier} writer {index} exited {code}: {writer.stderr_text()}")
            published = store.published / expected_digest
            expected_present = published.is_file() and published.stat().st_size == tier.size
            grace = 2.0
            try:
                sender_events = sender.drain(grace)
                reader_peak = int(sender_events[-1].get("peak_rss_kib") or 0)
                sender_code = sender.finish(grace)
            except (WorkerError, OSError) as failure:
                # A fault injected on the completing connection can swallow the
                # writer's status byte. The published artifact is the authority,
                # so a lingering sender after publication is stopped quietly.
                reader_peak = process_peak_rss_kib(sender.process.pid)
                sender.kill()
                sender_code = sender.process.returncode
                if not expected_present:
                    failures.append(f"{tier.identifier} sender did not finish: {failure}")
            else:
                if sender_code != 0 and expected_present:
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
        if options.writer_attempts > 1:
            if counters["resumes"] < plan["resumes"]:
                failures.append(f"expected at least {plan['resumes']} resumes, "
                                f"observed {counters['resumes']}")
        elif counters["resumes"] != plan["resumes"]:
            failures.append(f"expected {plan['resumes']} resumes, observed {counters['resumes']}")
        if kills != len(plan["kills"]):
            failures.append(f"expected {len(plan['kills'])} writer kills, observed {kills}")
        if rejected:
            failures.append(f"rejected tampered transfer: {rejected}")
        if store.published_files() != sorted(filter(None, [expected_digest])):
            failures.append("published directory is not content addressed")
        record = {
            "tier": tier.identifier,
            "label": tier.label,
            "size_bytes": tier.size,
            "elapsed_ms": round(elapsed * 1000, 3),
            "throughput_mib_s": round(tier.size / (elapsed * MIB), 3) if elapsed else 0.0,
            "resume_count": counters["resumes"],
            "resume_offsets": counters["offsets"],
            "writer_peak_rss_kib": writer_peak,
            "reader_peak_rss_kib": reader_peak,
            "sha256_ms": round(sha256_ms, 3),
            "passed": not failures,
            "interrupts": options.interrupts,
            "writer_kills": kills,
            "kill_wait_ms": round(kill_wait_ms, 3),
            "writer_processes": connections,
            "attempt_count": counters["attempts"],
            "retry_count": counters["retries"],
            "max_attempts": options.writer_attempts,
            "retry_budget_exhausted": budget_exhausted,
            "rejected": rejected,
            "startup_ms": round(startup_ms, 3),
            "transfer_ms": round(transfer_ms, 3),
            "publish_ms": round(publish_ms, 3),
            "expected_sha256": expected_digest,
            "published_sha256": published_digest,
            "staging_residue": residue,
            "staging_fstype": options.workdir_fstype,
            "error": "; ".join(failures) if failures else None,
        }
    finally:
        store.remove()
    return record


def median(values):
    return round(statistics.median(values), 3)


def summarize_samples(tier, samples, warmups):
    """Collapse repeated runs of one tier into a median record plus samples."""
    record = dict(samples[-1])
    record["elapsed_ms"] = median([sample["elapsed_ms"] for sample in samples])
    record["throughput_mib_s"] = (round(tier.size / (record["elapsed_ms"] / 1000) / MIB, 3)
                                  if record["elapsed_ms"] else 0.0)
    for key in ("sha256_ms", "transfer_ms", "startup_ms", "publish_ms"):
        record[key] = median([sample[key] for sample in samples])
    record["writer_peak_rss_kib"] = max(sample["writer_peak_rss_kib"] for sample in samples)
    record["reader_peak_rss_kib"] = max(sample["reader_peak_rss_kib"] for sample in samples)
    record["resume_count"] = max(sample["resume_count"] for sample in samples)
    record["attempt_count"] = max(sample["attempt_count"] for sample in samples)
    record["retry_count"] = max(sample["retry_count"] for sample in samples)
    record["passed"] = all(sample["passed"] for sample in samples)
    errors = sorted({sample["error"] for sample in samples if sample["error"]})
    record["error"] = "; ".join(errors) if errors else None
    record["staging_residue"] = sorted({name for sample in samples
                                       for name in sample["staging_residue"]})
    record["samples"] = [
        {key: sample[key] for key in ("elapsed_ms", "throughput_mib_s", "sha256_ms",
                                      "writer_peak_rss_kib", "resume_count", "retry_count")}
        for sample in samples
    ]
    record["repeats"] = len(samples)
    record["warmups"] = warmups
    return record


def run_suite(tiers, interrupts="both", seed=DEFAULT_SEED, proxy=None, listen_host="127.0.0.1",
              listen_port=0, timeout=120.0, workdir=None, jsonl=None, progress=None,
              repeats=1, warmups=0, writer_attempts=1, writer_retry_ms=25.0,
              batch_bytes=DEFAULT_BATCH_BYTES, workdir_fstype=None,
              writer_read_timeout=0.0, writer_retry_jitter=0.0, writer_max_outage=0.0):
    """Run selected tiers in ladder order and optionally append JSONL metrics."""
    if type(repeats) is not int or repeats < 1:
        raise ValueError("repeats must be a positive integer")
    if type(warmups) is not int or warmups < 0:
        raise ValueError("warmups must not be negative")
    if type(writer_attempts) is not int or writer_attempts < 1:
        raise ValueError("writer attempts must be a positive integer")
    if workdir is not None:
        Path(workdir).mkdir(parents=True, exist_ok=True)
        workdir = Path(workdir)
    options = Options(seed=seed, interrupts=interrupts, listen_host=listen_host,
                      listen_port=listen_port, proxy=proxy, timeout=timeout,
                      workdir=workdir, writer_attempts=writer_attempts,
                      writer_retry_ms=writer_retry_ms, batch_bytes=batch_bytes,
                      repeats=repeats, warmups=warmups, workdir_fstype=workdir_fstype,
                      writer_read_timeout=writer_read_timeout,
                      writer_retry_jitter=writer_retry_jitter,
                      writer_max_outage=writer_max_outage)
    interrupt_plan(1, interrupts)
    sink = None
    records = []
    try:
        if jsonl is not None:
            sink = Path(jsonl)
            sink.parent.mkdir(parents=True, exist_ok=True)
            sink = sink.open("a", encoding="utf-8")
        for tier in tiers:
            for _ in range(warmups):
                run_tier(tier, options)
            samples = [run_tier(tier, options) for _ in range(repeats)]
            record = summarize_samples(tier, samples, warmups) if repeats > 1 else dict(samples[0])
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
    """Format records as the compact summary table."""
    columns = [
        ("tier", lambda record: record["tier"]),
        ("size", lambda record: record["label"]),
        ("bytes", lambda record: str(record["size_bytes"])),
        ("runs", lambda record: str(record.get("repeats", 1))),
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
    parser.add_argument("--workdir", type=Path,
                        help="parent for per-tier temporary roots; defaults to the system temp dir")
    parser.add_argument("--jsonl", type=Path, help="append one metrics record per tier")
    parser.add_argument("--quiet", action="store_true", help="suppress per-tier progress lines")
    parser.add_argument("--repeats", type=int, default=1, metavar="N",
                        help="measured runs per tier reported as medians (default 1)")
    parser.add_argument("--warmup", type=int, default=0, metavar="N",
                        help="discarded warm-up runs per tier (default 0)")
    parser.add_argument("--writer-attempts", type=int, default=1, metavar="N",
                        help="connections one writer process may open (default 1)")
    parser.add_argument("--retry-ms", type=float, default=25.0, metavar="MS",
                        help="first retry backoff for a faulted writer connection")
    parser.add_argument("--retry-jitter", type=float, default=0.0, metavar="RATIO",
                        help="fraction of each retry delay randomized away (0..1)")
    parser.add_argument("--max-outage", type=float, default=0.0, metavar="SECONDS",
                        help="stop retrying after this long without staged progress; 0 disables")
    parser.add_argument("--writer-read-timeout", type=float, default=0.0, metavar="SECONDS",
                        help="per-read deadline that turns a stall into a resume; 0 uses --timeout")
    parser.add_argument("--batch-bytes", type=int, default=DEFAULT_BATCH_BYTES, metavar="N",
                        help="staging write batch size (default 256 KiB)")
    parser.add_argument("--require-fast-workdir", action="store_true",
                        help="refuse a workdir on a cross-filesystem bridge")
    arguments = parser.parse_args(argv)
    if (arguments.proxy_host is None) != (arguments.proxy_port is None):
        parser.error("--proxy-host and --proxy-port must be supplied together")
    if arguments.proxy_port is not None and arguments.listen_port == 0:
        print("warning: --proxy-port needs a fixed --listen-port for the gateway upstream",
              file=sys.stderr)
    if arguments.repeats < 1:
        parser.error("--repeats must be positive")
    if arguments.warmup < 0:
        parser.error("--warmup must not be negative")
    if arguments.writer_attempts < 1:
        parser.error("--writer-attempts must be positive")
    if arguments.batch_bytes < 1:
        parser.error("--batch-bytes must be positive")
    if not 0.0 <= arguments.retry_jitter <= 1.0:
        parser.error("--retry-jitter must stay between 0 and 1")
    if arguments.max_outage < 0:
        parser.error("--max-outage must not be negative")
    try:
        tiers = TIERS if arguments.all else select_tiers(arguments.tiers)
    except ValueError as failure:
        parser.error(str(failure))
    proxy = (arguments.proxy_host, arguments.proxy_port) if arguments.proxy_host else None
    workdir = arguments.workdir if arguments.workdir is not None else Path(tempfile.gettempdir())
    fstype = filesystem_type(workdir)
    if fstype in SLOW_STAGING_FILESYSTEMS:
        print(f"warning: staging path {workdir} is on {fstype}, a cross-filesystem bridge; "
              f"staging writes and fsync latency will be dominated by it", file=sys.stderr)
        if arguments.require_fast_workdir:
            print(f"error: --require-fast-workdir rejects {fstype}; choose a local ext4 or tmpfs path",
                  file=sys.stderr)
            return 2

    def progress(record):
        print(f"{record['tier']} {record['label']}: {record['elapsed_ms']:.0f} ms, "
              f"{record['throughput_mib_s']:.2f} MiB/s, resumes={record['resume_count']}, "
              f"writer={record['writer_peak_rss_kib']} KiB, reader={record['reader_peak_rss_kib']} KiB, "
              f"{'passed' if record['passed'] else 'FAILED'}", file=sys.stderr)

    records = run_suite(tiers, interrupts=arguments.interrupts, seed=arguments.seed, proxy=proxy,
                        listen_host=arguments.listen_host, listen_port=arguments.listen_port,
                        timeout=arguments.timeout, workdir=workdir,
                        jsonl=arguments.jsonl, progress=None if arguments.quiet else progress,
                        repeats=arguments.repeats, warmups=arguments.warmup,
                        writer_attempts=arguments.writer_attempts,
                        writer_retry_ms=arguments.retry_ms, batch_bytes=arguments.batch_bytes,
                        workdir_fstype=fstype,
                        writer_read_timeout=arguments.writer_read_timeout,
                        writer_retry_jitter=arguments.retry_jitter,
                        writer_max_outage=arguments.max_outage)
    print(format_table(records))
    return 0 if all(record["passed"] for record in records) else 1


if __name__ == "__main__":
    raise SystemExit(main())
