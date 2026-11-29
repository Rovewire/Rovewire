"""Receiver fixture for an artifact in a private download directory."""

from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import os
import re
import errno
import subprocess
import sys
import tempfile
import unittest


@dataclass(frozen=True)
class Manifest:
    size: int
    digest: str

    def __post_init__(self):
        if type(self.size) is not int or not 0 <= self.size <= 2**63 - 1 or not re.fullmatch("[0-9a-f]{64}", self.digest):
            raise ValueError("invalid artifact manifest")


MAX_FIXTURE_REPORT_BYTES = 4 * 1024 * 1024


class Receiver:
    def __init__(self, directory, manifest):
        if manifest.size > MAX_FIXTURE_REPORT_BYTES:
            raise ValueError("report exceeds receiver limit")
        self.manifest = manifest
        self.partial = directory / f"{manifest.digest}.{manifest.size}.partial"
        self.complete = directory / manifest.digest

    @contextmanager
    def exclusive_access(self):
        # Both receivers keep the same lock inode across publication and retries.
        with (self.partial.parent / ".report-receiver.lock").open("a+b") as lock:
            try:
                if os.name == "nt":
                    import msvcrt
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                if error.errno not in (errno.EACCES, errno.EAGAIN):
                    raise
                raise BlockingIOError("report receiver is busy") from error
            yield

    def append(self, offset, data):
        with self.exclusive_access(), self.partial.open("ab") as stream:
            if stream.tell() != offset or offset + len(data) > self.manifest.size:
                raise ValueError("invalid artifact range")
            stream.write(data)

    def publish(self):
        with self.exclusive_access():
            with self.partial.open("rb") as stream:
                if os.fstat(stream.fileno()).st_size != self.manifest.size:
                    raise ValueError("incomplete artifact")
                digest = sha256()
                for block in iter(lambda: stream.read(65536), b""):
                    digest.update(block)
            if digest.hexdigest() != self.manifest.digest:
                self.partial.unlink()
                raise ValueError("artifact digest mismatch")
            self.partial.replace(self.complete)
            return self.complete


class ArtifactResumeTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.data = bytes(range(256)) * 1024
        self.manifest = Manifest(len(self.data), sha256(self.data).hexdigest())
        self.receiver = Receiver(self.root, self.manifest)

    def test_receiver_size_limit_before_staging(self):
        boundary = 4 * 1024 * 1024
        Receiver(self.root, Manifest(boundary, self.manifest.digest))
        with self.assertRaisesRegex(ValueError, "receiver limit"):
            Receiver(self.root, Manifest(boundary + 1, self.manifest.digest))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_resume_after_reopening_directory(self):
        cut = 70001
        self.receiver.append(0, self.data[:cut])
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.receiver.publish()
        self.assertFalse(self.receiver.complete.exists())
        resumed = Receiver(self.root, self.manifest)
        offset = resumed.partial.stat().st_size
        self.assertEqual(offset, cut)
        resumed.append(offset, self.data[offset:])
        self.assertEqual(resumed.publish().read_bytes(), self.data)
        self.assertFalse(resumed.partial.exists())

    def test_corrupt_resume_is_discarded_and_can_restart(self):
        self.receiver.append(0, self.data[:-1])
        self.receiver.append(len(self.data) - 1, b"X")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            self.receiver.publish()
        self.assertFalse(self.receiver.complete.exists())
        self.assertFalse(self.receiver.partial.exists())
        self.receiver.append(0, self.data)
        self.assertEqual(self.receiver.publish().read_bytes(), self.data)

    def test_corrupt_replacement_preserves_published_content(self):
        self.receiver.append(0, self.data)
        published = self.receiver.publish()
        retry = Receiver(self.root, self.manifest)
        retry.append(0, self.data[:-1])
        reopened = Receiver(self.root, self.manifest)
        reopened.append(reopened.partial.stat().st_size, b"X")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            reopened.publish()
        self.assertEqual(published.read_bytes(), self.data)
        self.assertFalse(reopened.partial.exists())

    def test_conflicting_length_cannot_discard_another_prefix(self):
        prefix = self.data[:1024]
        self.receiver.append(0, prefix)
        conflicting = Receiver(self.root, Manifest(len(prefix), self.manifest.digest))
        conflicting.append(0, prefix)
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            conflicting.publish()
        self.assertEqual(self.receiver.partial.read_bytes(), prefix)
        self.receiver.append(len(prefix), self.data[len(prefix):])
        self.assertEqual(self.receiver.publish().read_bytes(), self.data)

    def test_other_process_cannot_publish_while_a_writer_holds_the_lock(self):
        self.receiver.append(0, self.data)
        program = (
            "import sys; from test_resume import Manifest, Path, Receiver; "
            "receiver = Receiver(Path(sys.argv[1]), Manifest(int(sys.argv[2]), sys.argv[3])); "
            "receiver.publish()"
        )
        with self.receiver.exclusive_access():
            result = subprocess.run(
                [sys.executable, "-B", "-c", program, str(self.root),
                 str(self.manifest.size), self.manifest.digest],
                cwd=Path(__file__).parent, capture_output=True, text=True, timeout=15,
            )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("report receiver is busy", result.stderr)
        self.assertFalse(self.receiver.complete.exists())
        self.assertEqual(self.receiver.publish().read_bytes(), self.data)

    def test_gap_overlap_and_overflow_preserve_prefix(self):
        self.receiver.append(0, self.data[:8])
        for offset, block in [(9, b"x"), (7, b"x"), (8, self.data)]:
            with self.assertRaisesRegex(ValueError, "range"):
                self.receiver.append(offset, block)
        self.assertEqual(self.receiver.partial.read_bytes(), self.data[:8])
        self.assertFalse(self.receiver.complete.exists())


if __name__ == "__main__":
    unittest.main()
