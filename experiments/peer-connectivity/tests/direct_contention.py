"""Exchange peer identities and run the direct contention probe over loopback."""

import subprocess
import sys
import tempfile
from contextlib import ExitStack

from restarted_requester import read_identity


def verify(binary):
    address = "127.0.0.1:18765"
    with tempfile.TemporaryDirectory() as workspace, ExitStack() as stack:
        def start(*extra):
            process = stack.enter_context(subprocess.Popen(
                [binary, "direct-contention", address, *extra],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            ))
            stack.callback(process.kill)
            return process

        listener = start()
        worker = start(workspace)
        listener_id = read_identity(listener, "listener")
        worker_id = read_identity(worker, "worker")
        listener.stdin.write(worker_id + "\n")
        listener.stdin.flush()
        worker_output, _ = worker.communicate(listener_id + "\n", timeout=65)
        listener_output, _ = listener.communicate(timeout=10)
        if worker.returncode or worker_output.strip() != "starts=1 exit=0":
            raise RuntimeError("worker could not verify a single successful start")
        if listener.returncode or listener_output.strip() != "route=direct denied=1 receipt_matched=true lookup_matched=true reconnected=true":
            raise RuntimeError("listener could not verify contention and receipt recovery after reconnect")
        print("Direct listener verified one denial, one start and the original receipt.")


if __name__ == "__main__":
    verify(sys.argv[1])
