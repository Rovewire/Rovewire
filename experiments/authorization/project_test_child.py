"""Write the fixed worker fixture's start record and task-specific output."""

from contextlib import closing, suppress
import json
import os
from pathlib import Path
import sqlite3
import sys
import time


def record_start(task, deadline_ns):
    """Check again after the potentially blocking open, just before writing."""
    record = (task + "\n").encode("utf-8")
    if time.monotonic_ns() >= deadline_ns:
        return False
    with Path("starts").open("ab", buffering=0) as starts:
        if time.monotonic_ns() >= deadline_ns:
            return False
        if starts.write(record) != len(record):
            raise OSError("Incomplete workload start record")
    return True


if __name__ == "__main__":
    task, attempt, deadline_ns = sys.argv[1:]
    if os.environ.get("ROVEWIRE_MEASURE_LAUNCH") == "1":
        entered_ns = time.monotonic_ns()
        with suppress(OSError):
            Path(f"{attempt}.entry").write_text(str(entered_ns))
    if not record_start(task, int(deadline_ns)):
        with closing(sqlite3.connect("worker.sqlite")) as db, db:
            db.execute("INSERT INTO events VALUES (?, 2, 'dispatch_denied')", (attempt,))
        raise SystemExit(0)
    with closing(sqlite3.connect("worker.sqlite")) as db, db:
        db.execute("INSERT INTO events VALUES (?, 2, 'started')", (attempt,))
    with closing(sqlite3.connect("worker.sqlite")) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS attempt_stops(attempt TEXT PRIMARY KEY)")
        exit_code = 0
        hold_seconds = 60 if os.environ.get("ROVEWIRE_STREAM_FIXTURE") == "1" else 8
        deadline = time.monotonic() + hold_seconds
        release = Path(f"{attempt}.release")
        while True:
            if db.execute("SELECT 1 FROM attempt_stops WHERE attempt = ?", (attempt,)).fetchone():
                db.execute("CREATE TABLE IF NOT EXISTS observed_stops(attempt TEXT PRIMARY KEY)")
                db.execute("INSERT INTO observed_stops VALUES (?)", (attempt,))
                db.commit()
                raise SystemExit(125)
            if os.environ.get("ROVEWIRE_FAIL_PROJECT_TEST") == "1":
                exit_code = 17
                break
            if os.environ.get("ROVEWIRE_WAIT_FOR_RELEASE") != "1" or release.exists():
                break
            if time.monotonic() >= deadline:
                raise TimeoutError("fixture release deadline expired")
            time.sleep(0.02)
    with Path(f"{task}.json").open("x", encoding="utf-8") as report:
        result = {"task": task, "attempt": attempt, "capability": "project.test"}
        if exit_code:
            result["exit_code"] = exit_code
        json.dump(result, report)
        if os.environ.get("ROVEWIRE_LARGE_REPORT") == "1":
            remaining = 4 * 1024 * 1024 - report.tell()
            while remaining:
                count = min(remaining, 65536)
                report.write(" " * count)
                remaining -= count
    raise SystemExit(exit_code)
