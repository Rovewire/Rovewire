"""Write the fixed worker fixture's start record and task-specific output."""

import json
import os
from pathlib import Path
import sqlite3
import sys
import time


if __name__ == "__main__":
    task, attempt, deadline_ns = sys.argv[1:]
    if time.monotonic_ns() >= int(deadline_ns):
        with sqlite3.connect("worker.sqlite") as db:
            db.execute("INSERT INTO events VALUES (?, 2, 'dispatch_denied')", (attempt,))
        raise SystemExit(0)
    with Path("starts").open("a", encoding="utf-8") as starts:
        print(task, file=starts)
    with sqlite3.connect("worker.sqlite") as db:
        db.execute("INSERT INTO events VALUES (?, 2, 'started')", (attempt,))
    if os.environ.get("ROVEWIRE_FAIL_PROJECT_TEST") == "1":
        raise SystemExit(17)
    if os.environ.get("ROVEWIRE_WAIT_FOR_RELEASE") == "1":
        deadline = time.monotonic() + 8
        while not Path(f"{attempt}.release").exists():
            if time.monotonic() >= deadline:
                raise TimeoutError("fixture release deadline expired")
            time.sleep(0.02)
    with Path(f"{task}.json").open("x", encoding="utf-8") as report:
        json.dump({"task": task, "attempt": attempt, "capability": "project.test"}, report)
        if os.environ.get("ROVEWIRE_LARGE_REPORT") == "1":
            remaining = 4 * 1024 * 1024 - report.tell()
            while remaining:
                count = min(remaining, 65536)
                report.write(" " * count)
                remaining -= count
