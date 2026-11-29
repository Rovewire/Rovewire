"""Private staging receiver for a content-addressed artifact.

A receiver owns one contiguous staged prefix, keyed by digest and byte length
so that conflicting manifests cannot share bytes. Verified bytes are published
by atomically replacing the content-addressed path; staged bytes never appear at
the final path.

Staging keeps one descriptor open for the life of a connection. `append` writes
through immediately so a reopened process observes every byte, while
`append_batched` coalesces consecutive reads into one write of up to
`batch_bytes` and relies on `flush`/`close` at the end of every attempt.
"""

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import os
import re
import shutil
import time

try:  # Python 3.11 hashes a stream without a Python-level read loop
    from hashlib import file_digest as _file_digest
except ImportError:  # pragma: no cover - older interpreters keep the loop below
    _file_digest = None


HASH_BLOCK = 4 * 1024 * 1024
DEFAULT_BATCH_BYTES = 256 * 1024


def effective_batch_bytes(batch_bytes, size):
    """Batch size a receiver uses for an artifact of the given length.

    A batch never spans more than one eighth of the artifact, so partial staged
    progress stays observable for small tiers and interruption accounting.
    """
    if type(batch_bytes) is not int or batch_bytes <= 0:
        raise ValueError("invalid staging batch size")
    if type(size) is not int or size < 0:
        raise ValueError("invalid artifact size")
    return min(batch_bytes, max(1, size // 8))


@dataclass(frozen=True)
class Manifest:
    """Byte length and SHA-256 digest that identify an artifact."""

    size: int
    digest: str

    def __post_init__(self):
        if type(self.size) is not int or not 0 <= self.size <= 2**63 - 1:
            raise ValueError("invalid artifact manifest")
        if not isinstance(self.digest, str) or not re.fullmatch("[0-9a-f]{64}", self.digest):
            raise ValueError("invalid artifact manifest")

    @classmethod
    def for_content(cls, content):
        if not isinstance(content, (bytes, bytearray, memoryview)):
            raise TypeError("artifact content must be bytes")
        content = bytes(content)
        return cls(len(content), sha256(content).hexdigest())


class ArtifactError(ValueError):
    """Base class for rejected staging and publication attempts."""


class IncompleteArtifact(ArtifactError):
    """The staged prefix does not cover the manifest length yet."""


class ArtifactRangeError(ArtifactError):
    """A write does not extend the contiguous staged prefix."""


class ArtifactDigestMismatch(ArtifactError):
    """Staged bytes do not match the manifest digest."""


@dataclass(frozen=True)
class Publication:
    """A verified artifact that replaced its staging file at the content address."""

    path: Path
    size: int
    digest: str
    sha256_ms: float
    publish_ms: float


class StagingReceiver:
    """Write one artifact into a private staging directory, then publish it."""

    def __init__(self, staging_directory, published_directory, manifest,
                 batch_bytes=DEFAULT_BATCH_BYTES):
        if not isinstance(manifest, Manifest):
            raise TypeError("receiver requires an artifact manifest")
        if type(batch_bytes) is not int or batch_bytes <= 0:
            raise ValueError("invalid staging batch size")
        self.manifest = manifest
        self.staging_directory = Path(staging_directory)
        self.published_directory = Path(published_directory)
        self.staging_directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.partial = self.staging_directory / f"{manifest.digest}.{manifest.size}.partial"
        self.complete = self.published_directory / manifest.digest
        self.batch_bytes = effective_batch_bytes(batch_bytes, manifest.size)
        self._stream = None
        self._buffered = bytearray()
        self._staged = 0
        self._closed = False

    @property
    def offset(self):
        """Return the contiguous byte count a sender should resume from."""
        if self._stream is not None:
            return self._staged + len(self._buffered)
        if not self.partial.exists():
            return 0
        size = self.partial.stat().st_size
        if size > self.manifest.size:
            raise ArtifactRangeError("staged artifact exceeds manifest length")
        return size

    def append(self, offset, data):
        """Append bytes that become visible to a reopened staging file."""
        return self._append(offset, data, batched=False)

    def append_batched(self, offset, data):
        """Append bytes that may stay buffered until `flush` or `close`."""
        return self._append(offset, data, batched=True)

    def flush(self):
        """Write any buffered bytes to the staging file."""
        if self._stream is not None:
            self._flush(self._stream)

    def close(self):
        """Flush buffered bytes and release the staging descriptor."""
        stream, self._stream = self._stream, None
        if stream is None:
            return
        try:
            self._flush(stream)
        finally:
            stream.close()

    def digest(self):
        """Hash the staged file without loading it into memory."""
        with self.partial.open("rb") as stream:
            if _file_digest is not None:
                return _file_digest(stream, "sha256").hexdigest()
            checksum = sha256()
            for block in iter(lambda: stream.read(HASH_BLOCK), b""):
                checksum.update(block)
            return checksum.hexdigest()

    def verify_and_publish(self):
        """Check length and digest, then atomically expose the content address."""
        self.close()
        if not self.partial.exists():
            if self.manifest.size:
                raise IncompleteArtifact("incomplete artifact")
            self.partial.touch(mode=0o600)
        if self.partial.stat().st_size != self.manifest.size:
            raise IncompleteArtifact("incomplete artifact")
        verify_started = time.perf_counter()
        digest = self.digest()
        sha256_ms = (time.perf_counter() - verify_started) * 1000
        if digest != self.manifest.digest:
            self.discard()
            raise ArtifactDigestMismatch("artifact digest mismatch")
        publish_started = time.perf_counter()
        self._sync_file()
        self.published_directory.mkdir(mode=0o755, parents=True, exist_ok=True)
        os.replace(self.partial, self.complete)
        self._sync_directory()
        publish_ms = (time.perf_counter() - publish_started) * 1000
        self._closed = True
        return Publication(self.complete, self.manifest.size, digest,
                           round(sha256_ms, 3), round(publish_ms, 3))

    def discard(self):
        """Remove the staged prefix without touching published artifacts."""
        stream, self._stream = self._stream, None
        if stream is not None:
            stream.close()
        self._buffered.clear()
        self._staged = 0
        self._closed = True
        try:
            self.partial.unlink()
        except FileNotFoundError:
            pass

    def read_published(self):
        """Read the published artifact for independent verification."""
        return self.complete.read_bytes()

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.close()

    def __del__(self):
        # A receiver that is dropped without publishing must not leak its
        # staging descriptor for the life of the test or driver process.
        try:
            self.close()
        except Exception:
            pass

    def _append(self, offset, data, batched):
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("artifact data must be bytes")
        data = bytes(data)
        staged = self.offset
        if type(offset) is not int or offset < 0 or offset != staged or offset + len(data) > self.manifest.size:
            raise ArtifactRangeError("invalid artifact range")
        if not data:
            return staged
        stream = self._open_stream()
        if self._staged + len(self._buffered) != offset:
            raise ArtifactRangeError("invalid artifact range")
        if batched and len(data) < self.batch_bytes:
            self._buffered += data
            if len(self._buffered) >= self.batch_bytes:
                self._flush(stream)
        else:
            # Order any buffered prefix before the block that is written through.
            self._flush(stream)
            self._write(stream, data)
        return self.offset

    def _open_stream(self):
        if self._closed:
            raise ArtifactRangeError("staged artifact is closed")
        if self._stream is None:
            stream = self.partial.open("ab", buffering=0)
            try:
                size = os.fstat(stream.fileno()).st_size
                if size > self.manifest.size:
                    raise ArtifactRangeError("staged artifact exceeds manifest length")
            except BaseException:
                stream.close()
                raise
            self._stream = stream
            self._staged = size
        return self._stream

    def _flush(self, stream):
        if not self._buffered:
            return
        # Write the buffer in place: copying it would double the resident cost of
        # every batch for large artifacts.
        self._write(stream, self._buffered)
        self._buffered.clear()

    def _write(self, stream, data):
        """Write every byte of one block to the staging descriptor."""
        view = memoryview(data)
        try:
            while view:
                written = stream.write(view)
                if not written:
                    raise ArtifactRangeError("staging write made no progress")
                view = view[written:]
        finally:
            view.release()
        self._staged += len(data)

    def _sync_file(self):
        with self.partial.open("r+b") as stream:
            os.fsync(stream.fileno())

    def _sync_directory(self):
        try:
            descriptor = os.open(self.published_directory, os.O_RDONLY)
        except OSError:
            return
        try:
            os.fsync(descriptor)
        except OSError:
            pass
        finally:
            os.close(descriptor)


class ArtifactStore:
    """Own the private staging and published directories for one transfer run."""

    def __init__(self, root):
        self.root = Path(root)
        self.staging = self.root / "staging"
        self.published = self.root / "published"

    def receiver(self, manifest, batch_bytes=DEFAULT_BATCH_BYTES):
        return StagingReceiver(self.staging, self.published, manifest, batch_bytes)

    def staged(self):
        if not self.staging.exists():
            return []
        return sorted(path.name for path in self.staging.iterdir())

    def published_files(self):
        if not self.published.exists():
            return []
        return sorted(path.name for path in self.published.iterdir())

    def remove(self):
        shutil.rmtree(self.root, ignore_errors=True)
