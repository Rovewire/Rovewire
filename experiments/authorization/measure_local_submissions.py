"""Measure local project.test submissions from admission through durable receipt."""

import hashlib
import json
import sqlite3
import statistics
import tempfile
import time
from contextlib import closing
from pathlib import Path

from test_single_use import initialize, submit


def measure(workspace):
    initialize(workspace, granted_peer=None)
    samples = []
    tasks = []
    with closing(sqlite3.connect(workspace / "worker.sqlite")) as db:
        for index in range(11):
            grant = f"local-{index}"
            with db:
                db.execute(
                    """INSERT INTO grants(id, peer, capability, issued_at, expires_at)
                       VALUES (?, 'local', 'project.test', strftime('%s', 'now'), strftime('%s', 'now') + 300)""",
                    (grant,),
                )
            start = time.perf_counter_ns()
            task, code = submit(workspace, "local", grant, {"grant": grant, "capability": "project.test"})
            elapsed_ms = (time.perf_counter_ns() - start) / 1_000_000
            report = (workspace / f"{task}.json").read_bytes()
            stored = db.execute(
                "SELECT exit_code, size, sha256 FROM tasks JOIN reports USING(task) WHERE task = ?",
                (task,),
            ).fetchone()
            if code != 0 or stored != (0, len(report), hashlib.sha256(report).hexdigest()):
                raise RuntimeError(f"Receipt or report mismatch for submission {index}")
            tasks.append(task)
            samples.append(elapsed_ms)
    if len(set(tasks)) != len(tasks) or (workspace / "starts").read_text().splitlines() != tasks:
        raise RuntimeError("Child starts differ from the accepted tasks")
    warm = samples[1:]
    return {
        "first_ms": samples[0], "warm_ms": warm, "median_ms": statistics.median(warm),
        "min_ms": min(warm), "max_ms": max(warm), "verified_starts": len(tasks),
    }


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        print(json.dumps(measure(Path(directory))))
