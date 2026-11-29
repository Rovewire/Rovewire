"""Private staging receiver for a content-addressed artifact.

A receiver owns one contiguous staged prefix, keyed by digest and byte length
so that conflicting manifests cannot share bytes. Verified bytes are published
by atomically replacing the content-addressed path; staged bytes never appear at
the final path.
"""

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import os
import re
import shutil
import time


HASH_BLOCK = 1024 * 1024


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

    def __init__(self, staging_directory, published_directory, manifest):
        if not isinstance(manifest, Manifest):
            raise TypeError("receiver requires an artifact manifest")
        self.manifest = manifest
        self.staging_directory = Path(staging_directory)
        self.published_directory = Path(published_directory)
        self.staging_directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.partial = self.staging_directory / f"{manifest.digest}.{manifest.size}.partial"
        self.complete = self.published_directory / manifest.digest

    @property
    def offset(self):
        """Return the contiguous byte count a sender should resume from."""
        if not self.partial.exists():
            return 0
        size = self.partial.stat().st_size
        if size > self.manifest.size:
            raise ArtifactRangeError("staged artifact exceeds manifest length")
        return size

    def append(self, offset, data):
        """Append bytes that start exactly at the current staged offset."""
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("artifact data must be bytes")
        data = bytes(data)
        staged = self.offset
        if type(offset) is not int or offset < 0 or offset != staged or offset + len(data) > self.manifest.size:
            raise ArtifactRangeError("invalid artifact range")
        if data:
            with self.partial.open("ab") as stream:
                if stream.tell() != offset:
                    raise ArtifactRangeError("invalid artifact range")
                stream.write(data)
                stream.flush()
        return self.offset

    def digest(self):
        """Hash the staged file without loading it into memory."""
        checksum = sha256()
        with self.partial.open("rb") as stream:
            for block in iter(lambda: stream.read(HASH_BLOCK), b""):
                checksum.update(block)
        return checksum.hexdigest()

    def verify_and_publish(self):
        """Check length and digest, then atomically expose the content address."""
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
        return Publication(self.complete, self.manifest.size, digest, round(sha256_ms, 3), round(publish_ms, 3))

    def discard(self):
        """Remove the staged prefix without touching published artifacts."""
        try:
            self.partial.unlink()
        except FileNotFoundError:
            pass

    def read_published(self):
        """Read the published artifact for independent verification."""
        return self.complete.read_bytes()

    def _sync_file(self):
        with self.partial.open("rb") as stream:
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

    def receiver(self, manifest):
        return StagingReceiver(self.staging, self.published, manifest)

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
