"""Start the fixed workload in a PID namespace bound to the launching worker."""

import ctypes
import os
import signal
import sys


PR_SET_PDEATHSIG = 1


def main():
    expected_parent = int(sys.argv[1])
    libc = ctypes.CDLL(None, use_errno=True)
    # PR_SET_PDEATHSIG applies to this process across an ordinary exec.
    if libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    if os.getppid() != expected_parent:
        raise SystemExit("Worker exited before namespace setup")
    os.execl(sys.argv[2], "unshare", "--user", "--pid", "--fork", "--kill-child",
              sys.executable, *sys.argv[3:])


if __name__ == "__main__":
    main()
