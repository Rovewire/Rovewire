"""Shared plumbing for the concurrency and long-outage stress drivers.

Both drivers run the same worker subprocesses as the tier ladder, so this module
holds only what those drivers add: port reservation inside the assigned range,
non-blocking event reads, and live process memory/CPU sampling.
"""

from pathlib import Path
import json
import os
import select
import socket
import threading
import time


MIB = 1024 * 1024
DEFAULT_PORT_START = 19200
DEFAULT_PORT_END = 19299
POLL_INTERVAL = 0.02


class StressError(RuntimeError):
    """A stress driver could not reserve a port, start or observe a process."""


def reserve_ports(count, start=DEFAULT_PORT_START, stop=DEFAULT_PORT_END):
    """Reserve count distinct loopback ports inside the assigned range."""
    if type(count) is not int or count < 1:
        raise ValueError("port count must be a positive integer")
    ports = []
    for port in range(start, stop + 1):
        if len(ports) == count:
            break
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
        ports.append(port)
    if len(ports) != count:
        raise StressError(f"only {len(ports)} of {count} ports were free inside {start}-{stop}")
    return ports


class EventPump:
    """Read newline-delimited worker events without blocking on one pipe."""

    def __init__(self, worker):
        self.worker = worker
        self.buffer = b""
        self.closed = False
        self.eof = False

    def read(self, timeout):
        """Return the events that arrive within timeout seconds."""
        events = []
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            while b"\n" in self.buffer:
                line, _, self.buffer = self.buffer.partition(b"\n")
                if line.strip():
                    events.append(json.loads(line.decode("utf-8")))
            if self.eof:
                return events
            remaining = deadline - time.monotonic()
            if remaining <= 0.0:
                return events
            stream = self.worker.process.stdout
            if stream is None:
                self.eof = True
                return events
            readable, _, _ = select.select([stream], [], [], min(remaining, POLL_INTERVAL))
            if not readable:
                continue
            block = os.read(stream.fileno(), 65536)
            if not block:
                self.eof = True
                return events
            self.buffer += block

    def drain_until_final(self, timeout):
        """Collect events until the terminal writer record arrives."""
        events = []
        deadline = time.monotonic() + timeout
        while True:
            batch = self.read(min(POLL_INTERVAL, max(0.0, deadline - time.monotonic())))
            for event in batch:
                events.append(event)
                if event.get("final"):
                    return events
            if self.eof:
                if events:
                    return events
                raise StressError("worker closed its event pipe without a final record")
            if time.monotonic() >= deadline:
                raise StressError("worker did not report a final record within its deadline")


def _read_stat(pid):
    try:
        text = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
    except OSError:
        return None
    return text[text.rindex(")") + 2:].split()


def process_rss_kib(pid):
    """Return a live process's resident set size in KiB."""
    try:
        for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1])
    except (OSError, ValueError):
        pass
    return 0


def process_peak_rss_kib(pid):
    """Return a live process's peak resident set size in KiB."""
    try:
        for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines():
            if line.startswith("VmHWM:"):
                return int(line.split()[1])
    except (OSError, ValueError):
        pass
    return 0


def process_cpu_s(pid):
    """Return a live process's user plus system CPU seconds."""
    fields = _read_stat(pid)
    if fields is None or len(fields) < 13:
        return 0.0
    ticks = int(fields[11]) + int(fields[12])
    return round(ticks / os.sysconf("SC_CLK_TCK"), 3)


class StressSampler:
    """Sample the summed RSS of a process set and each stream's staged progress.

    A stream that stops staging bytes is invisible in its event pipe until it
    retries, so staged progress is the signal that separates a slow transfer from
    a starved or deadlocked one.
    """

    def __init__(self, interval=POLL_INTERVAL):
        self.interval = interval
        self._pids = set()
        self._progress = {}
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self.peak_kib = 0
        self.samples = 0
        self.stalls = {}

    def __enter__(self):
        return self.start()

    def __exit__(self, *error):
        self.stop()

    def start(self):
        self._thread = threading.Thread(target=self._run, name="stress-sampler", daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(5)

    def track(self, pid):
        if pid:
            with self._lock:
                self._pids.add(int(pid))

    def untrack(self, pid):
        if pid:
            with self._lock:
                self._pids.discard(int(pid))

    def track_progress(self, tag, path):
        """Watch one stream's staging prefix for stalled progress."""
        with self._lock:
            self._progress[tag] = [Path(path), -1, time.monotonic(), 0.0]

    def untrack_progress(self, tag):
        """Freeze a stream's stall record once its writer has finished."""
        with self._lock:
            self._progress.pop(tag, None)

    def sample(self):
        """Return the summed resident set size of every tracked process."""
        with self._lock:
            pids = tuple(self._pids)
            progress = [(tag, state) for tag, state in self._progress.items()]
        total = sum(process_rss_kib(pid) for pid in pids)
        self.samples += 1
        self.peak_kib = max(self.peak_kib, total)
        now = time.monotonic()
        for tag, state in progress:
            path, seen, changed_at, stalled = state
            size = staged_size(path)
            if size != seen:
                state[1], state[2] = size, now
            else:
                stalled = max(stalled, now - changed_at)
                state[3] = stalled
                self.stalls[tag] = stalled
        return total

    def _run(self):
        while not self._stop.is_set():
            self.sample()
            self._stop.wait(self.interval)


def staged_size(path):
    """Return the bytes visible in one staging prefix, or zero before it exists."""
    try:
        return Path(path).stat().st_size
    except OSError:
        return 0


def staging_files(directory):
    """Return the staging file names that remain after a run."""
    try:
        return sorted(path.name for path in Path(directory).iterdir() if path.is_file())
    except OSError:
        return []
