"""Exercise report checkpoint recovery with distinct requester processes on a private relay."""

import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import uuid

from restarted_requester import read_identity


def verify(probe, relay):
    key = os.urandom(32)
    with tempfile.TemporaryDirectory() as root:
        workspace, output = (Path(root) / name for name in ("worker", "reports"))
        workspace.mkdir()
        output.mkdir()
        worker = subprocess.Popen(
            [probe, "serve-report", relay, workspace], env={**os.environ, "ROVEWIRE_LARGE_REPORT": "1"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        try:
            args = [relay, read_identity(worker, "worker"), uuid.uuid4().hex]
            with subprocess.Popen([probe, "submit-peer", *args], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE) as submit:
                try:
                    submit.stdin.write(key)
                    submit.stdin.flush()
                    worker.stdin.write(read_identity(submit, "requester") + "\n")
                    worker.stdin.flush()
                    receipt, _ = submit.communicate(timeout=65)
                    if submit.returncode or b"submission_reply_lost=true" not in receipt.splitlines():
                        raise RuntimeError("expected one submission with a lost receipt")
                finally:
                    submit.kill()

            def run(mode):
                return subprocess.check_output([probe, mode, *args, output], input=key, timeout=180).splitlines()

            if b"checkpoint_bytes=70001" not in run("checkpoint-report"):
                raise RuntimeError("first process did not confirm its checkpoint")
            if any(path.name[0] != "." for path in output.iterdir()):
                raise RuntimeError("partial report published before restart")
            resumed = run("resume-report")
            summary, _ = worker.communicate(timeout=65)
            evidence = "resumed_offset=70001 resumed_bytes=4124303"
            if (worker.returncode or summary.splitlines() != [evidence, "receipt_matched=true starts=1"]
                    or resumed.count(evidence.encode()) != 1):
                raise RuntimeError("unexpected range or execution evidence")
            source, = workspace.glob("*.json")
            digest = hashlib.sha256(source.read_bytes()).hexdigest()
            if (sorted(p.name for p in output.iterdir()) != [".report-receiver.lock", digest]
                    or source.stat().st_size != 4194304 or (output / digest).read_bytes() != source.read_bytes()):
                raise RuntimeError("published report differs from worker report")
            print(evidence, "starts=1", f"sha256={digest}")
        finally:
            worker.kill()
            worker.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("probe")
    parser.add_argument("relay")
    arguments = parser.parse_args()
    verify(arguments.probe, arguments.relay)
