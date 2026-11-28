"""Exercise the negotiation CLI and fixed-capability worker in one workspace."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile

from test_single_use import initialize, submit


def dispatch(binary, workspace, revision, required):
    hello = json.dumps({"revision": revision, "required": required, "optional": []}).encode()
    reply = subprocess.run(
        [binary, "project.test"], input=len(hello).to_bytes(4, "big") + hello,
        capture_output=True, check=True, timeout=10,
    ).stdout
    if len(reply) < 4 or int.from_bytes(reply[:4], "big") != len(reply) - 4:
        raise ValueError("invalid negotiation reply length")
    decision = json.loads(reply[4:])
    if decision == ["accepted", ["project.test"]]:
        submit(workspace, "paired-peer", "build-report",
               {"grant": "one-test", "capability": "project.test"})
    return decision


def verify(binary):
    with tempfile.TemporaryDirectory() as directory:
        workspace = Path(directory)
        initialize(workspace)
        starts = workspace / "starts"
        cases = [
            ("1", ["project.test", "unknown"], ["unsupported_feature", "unknown"], 0),
            ("2", ["project.test"], ["unsupported_revision"], 0),
            ("1", [], ["accepted", []], 0),
            ("1", ["project.test"], ["accepted", ["project.test"]], 1),
        ]
        for revision, required, expected, expected_starts in cases:
            actual = dispatch(binary, workspace, revision, required)
            count = len(starts.read_text().splitlines()) if starts.exists() else 0
            if actual != expected or count != expected_starts:
                raise AssertionError((actual, count))
            print(f"{actual} starts={count}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("negotiator", type=Path)
    verify(parser.parse_args().negotiator.resolve())
