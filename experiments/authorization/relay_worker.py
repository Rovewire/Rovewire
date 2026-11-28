"""Local adapter for the relayed project.test fixture."""

import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from test_single_use import initialize, submit


def main(workspace, operation, peer, *arguments):
    if operation == "init":
        initialize(workspace, granted_peer=None)
    elif operation == "grant":
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
            db.execute("INSERT INTO grants(id, peer, capability, issued_at, expires_at) VALUES ('one-test', ?, 'project.test', strftime('%s', 'now'), strftime('%s', 'now') + 300) ON CONFLICT(peer, id) DO NOTHING", (peer,))
    elif operation == "revoke":
        with closing(sqlite3.connect(workspace / "worker.sqlite")) as db, db:
            db.execute("INSERT INTO revoked_grants VALUES (?, 'one-test') ON CONFLICT DO NOTHING",
                       (peer,))
    elif operation == "submit":
        request_id, = arguments
        try:
            task, code = submit(workspace, peer, request_id,
                                {"grant": "one-test", "capability": "project.test"})
        except PermissionError:
            print("denied")
        else:
            print(f"{task} {code}")
    else:
        raise ValueError(operation)


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
