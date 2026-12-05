"""Exercise report checkpoint recovery with distinct requester processes on a private relay."""

from concurrent.futures import ThreadPoolExecutor
import argparse
import hashlib
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import uuid

from restarted_requester import read_identity


def kill_after_checkpoint(command, key):
    with subprocess.Popen(command, env={**os.environ, "ROVEWIRE_HOLD_REPORT_CHECKPOINT": "1"},
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        process.stdin.write(key)
        process.stdin.close()
        def checkpoint_ready():
            return any(line.rstrip() == b"checkpoint_bytes=70001" for line in process.stdout)

        with ThreadPoolExecutor(max_workers=1) as reader:
            try:
                if not reader.submit(checkpoint_ready).result(timeout=120):
                    raise RuntimeError("requester exited before checkpoint")
            finally:
                process.kill()
                process.wait(timeout=10)
        if process.returncode != -signal.SIGKILL:
            raise RuntimeError("requester did not terminate by SIGKILL")


def verify(probe, relay, *, kill_requester=False, corrupt=False):
    key = os.urandom(32)
    with tempfile.TemporaryDirectory() as root:
        workspace, output = (Path(root) / name for name in ("worker", "reports"))
        workspace.mkdir()
        output.mkdir()
        worker_mode = "serve-corrupt-report" if corrupt else "serve-report"
        worker = subprocess.Popen(
            [probe, worker_mode, relay, workspace], env={**os.environ, "ROVEWIRE_LARGE_REPORT": "1"},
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

            if corrupt:
                rejected = subprocess.run([probe, "fetch-report", *args, output], input=key,
                                          capture_output=True, timeout=180)
                summary, _ = worker.communicate(timeout=65)
                checkpoint = "resumed_offset=70001 resumed_bytes=4124303"
                if (not rejected.returncode or worker.returncode
                        or rejected.stdout.splitlines().count(checkpoint.encode()) != 1
                        or b"Error: report integrity mismatch" not in rejected.stderr.splitlines()
                        or summary.splitlines() != [checkpoint, "receipt_matched=true starts=1"]
                        or [p.name for p in output.iterdir()] != [".report-receiver.lock"]):
                    raise RuntimeError("corrupted report did not reach the expected verifier rejection")
                print(checkpoint, "integrity_mismatch=true published=false starts=1")
                return
            if kill_requester:
                kill_after_checkpoint([probe, "checkpoint-report", *args, output], key)
            elif b"checkpoint_bytes=70001" not in run("checkpoint-report"):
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
    parser.add_argument("--kill-requester", action="store_true")
    parser.add_argument("--corrupt", action="store_true")
    arguments = parser.parse_args()
    verify(arguments.probe, arguments.relay, kill_requester=arguments.kill_requester, corrupt=arguments.corrupt)
