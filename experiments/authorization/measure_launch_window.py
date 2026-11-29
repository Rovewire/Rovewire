"""Measure the local lease check through process creation and fixture entry."""

import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from unittest.mock import patch

from measure_local_submissions import measure


def measure_window(workspace):
    with patch.dict(os.environ, {"ROVEWIRE_MEASURE_LAUNCH": "1"}):
        verification = measure(workspace)
    authorized_creation = []
    authorized_entry = []
    creation = []
    entry = []
    for task in (workspace / "starts").read_text().splitlines():
        attempt = json.loads((workspace / f"{task}.json").read_bytes())["attempt"]
        checked, authorized, returned = map(int, (workspace / f"{attempt}.launch").read_text().split())
        entered = int((workspace / f"{attempt}.entry").read_text())
        if not checked <= authorized <= min(returned, entered):
            raise RuntimeError("Inconsistent monotonic timestamps")
        authorized_creation.append((returned - authorized) / 1_000_000)
        authorized_entry.append((entered - authorized) / 1_000_000)
        creation.append((returned - checked) / 1_000_000)
        entry.append((entered - checked) / 1_000_000)
    return {"verified_starts": verification["verified_starts"],
            "check_to_popen_return_ms": creation, "check_to_child_entry_ms": entry,
            "authorized_to_popen_return_ms": authorized_creation,
            "authorized_to_child_entry_ms": authorized_entry,
            "warm_median_entry_ms": median(entry[1:])}


if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        print(json.dumps(measure_window(Path(directory))))
