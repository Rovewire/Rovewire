"""Verify cancellation replay across two process lifetimes using a private relay."""

import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path


def verify(probe, relay_url):
    keys = os.urandom(64)
    deadline = str(int(time.time()) + 120)
    receipt = re.compile(r"requester=([0-9a-f]{64}) worker=([0-9a-f]{64}) response=cancelled_before_acceptance")
    with tempfile.TemporaryDirectory() as workspace:
        identities = []
        for mode in ("cancel-before-restart", "submit-after-restart"):
            result = subprocess.run(
                [probe, mode, relay_url, workspace, deadline],
                input=keys, stdout=subprocess.PIPE, check=True, timeout=65,
            )
            match = receipt.fullmatch(result.stdout.decode().strip())
            if match is None or match[1] == match[2]:
                raise RuntimeError(f"Invalid endpoint identities or cancellation receipt in {mode}")
            identities.append(match.groups())
        if identities[0] != identities[1]:
            raise RuntimeError("Endpoint identities changed across restart")
        with closing(sqlite3.connect(Path(workspace) / "worker.sqlite")) as database:
            if database.execute("SELECT COUNT(*) FROM tasks").fetchone() != (0,):
                raise RuntimeError("Previously cancelled submission created a task")
        if (Path(workspace) / "starts").exists():
            raise RuntimeError("Previously cancelled submission launched a process")
    print("Two relayed cancellation receipts, stable endpoint identities, zero tasks and launches.")


if __name__ == "__main__":
    verify(*sys.argv[1:])
