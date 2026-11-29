"""Write the fixed worker fixture's start record and task-specific output."""

import json
import os
from pathlib import Path
import sqlite3
import sys


if __name__ == "__main__":
    task, attempt = sys.argv[1:]
    with Path("starts").open("a", encoding="utf-8") as starts:
        print(task, file=starts)
    with sqlite3.connect("worker.sqlite") as db:
        db.execute("INSERT INTO events VALUES (?, 2, 'started')", (attempt,))
    with Path(f"{task}.json").open("x", encoding="utf-8") as report:
        json.dump({"task": task, "attempt": attempt, "capability": "project.test"}, report)
        if os.environ.get("ROVEWIRE_LARGE_REPORT") == "1":
            remaining = 4 * 1024 * 1024 - report.tell()
            while remaining:
                count = min(remaining, 65536)
                report.write(" " * count)
                remaining -= count
