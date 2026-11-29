"""Hardened anti-tamper and staging isolation coverage for artifact publication."""

from hashlib import sha256
from pathlib import Path
import os
import stat
import tempfile
import unittest

from receiver import (
    ArtifactDigestMismatch,
    ArtifactRangeError,
    ArtifactStore,
    IncompleteArtifact,
    Manifest,
)


def artifact(size):
    return bytes(range(256)) * (size // 256) + bytes(range(size % 256))


class StagingHardeningTest(unittest.TestCase):
    def store(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        return ArtifactStore(Path(workspace.name))

    def test_tampering_anywhere_in_resumed_range_is_rejected(self):
        data = artifact(512 * 1024 + 13)
        manifest = Manifest.for_content(data)
        cut = 70001
        for position in ("start", "middle", "end"):
            with self.subTest(position=position):
                store = self.store()
                store.receiver(manifest).append(0, data[:cut])
                resumed = store.receiver(manifest)
                self.assertEqual(resumed.offset, cut)
                resumed.append(cut, data[cut:])
                index = {"start": cut, "middle": cut + (len(data) - cut) // 2, "end": len(data) - 1}[position]
                with resumed.partial.open("r+b") as stream:
                    stream.seek(index)
                    original = stream.read(1)
                    stream.seek(index)
                    stream.write(bytes([original[0] ^ 1]))
                with self.assertRaisesRegex(ArtifactDigestMismatch, "digest mismatch"):
                    resumed.verify_and_publish()
                self.assertFalse(resumed.complete.exists())
                self.assertEqual(store.staged(), [])

    def test_truncated_staging_cannot_publish_and_can_resume(self):
        data = artifact(64 * 1024 + 7)
        manifest = Manifest.for_content(data)
        store = self.store()
        receiver = store.receiver(manifest)
        receiver.append(0, data)
        self.assertFalse(store.published.exists())
        os.truncate(receiver.partial, len(data) - 37)
        with self.assertRaisesRegex(IncompleteArtifact, "incomplete artifact"):
            receiver.verify_and_publish()
        self.assertFalse(receiver.complete.exists())
        self.assertEqual(store.staged(), [receiver.partial.name])
        resumed = store.receiver(manifest)
        self.assertEqual(resumed.offset, len(data) - 37)
        resumed.append(resumed.offset, data[-37:])
        publication = resumed.verify_and_publish()
        self.assertEqual(publication.path.read_bytes(), data)
        self.assertEqual(store.staged(), [])

    def test_out_of_bounds_and_misaligned_writes_keep_prefix(self):
        data = artifact(384 * 1024 + 13)
        manifest = Manifest.for_content(data)
        store = self.store()
        receiver = store.receiver(manifest)
        receiver.append(0, data[:4096])
        resumed = store.receiver(manifest)
        resumed.append(4096, data[4096:5096])
        staged = resumed.partial.read_bytes()
        offset = resumed.offset
        self.assertEqual(offset, 5096)
        invalid = [
            (offset + 1, b"x"),
            (offset - 1, b"xy"),
            (-1, b"x"),
            (offset + 1, b""),
            (len(data), b"x"),
            (offset, bytes(len(data) - offset + 1)),
        ]
        for range_offset, block in invalid:
            with self.subTest(offset=range_offset, length=len(block)):
                with self.assertRaisesRegex(ArtifactRangeError, "invalid artifact range"):
                    resumed.append(range_offset, block)
        self.assertEqual(resumed.append(offset, b""), offset)
        self.assertEqual(resumed.partial.read_bytes(), staged)
        self.assertFalse(resumed.complete.exists())

    def test_conflicting_manifest_digest_is_isolated_from_published_artifact(self):
        first = artifact(128 * 1024)
        second = bytes([byte ^ 0xFF for byte in first])
        manifest = Manifest.for_content(first)
        conflicting = Manifest.for_content(second)
        self.assertEqual(manifest.size, conflicting.size)
        self.assertNotEqual(manifest.digest, conflicting.digest)
        store = self.store()
        initial = store.receiver(manifest)
        initial.append(0, first)
        published = initial.verify_and_publish()
        before = published.path.stat()
        self.assertEqual((published.path).read_bytes(), first)

        receiver = store.receiver(conflicting)
        self.assertNotEqual(receiver.partial.name, initial.partial.name)
        self.assertIn(conflicting.digest, receiver.partial.name)
        receiver.append(0, second[:-1])
        receiver.append(len(second) - 1, bytes([second[-1] ^ 1]))
        with self.assertRaisesRegex(ArtifactDigestMismatch, "digest mismatch"):
            receiver.verify_and_publish()
        after = published.path.stat()
        self.assertEqual(published.path.read_bytes(), first)
        self.assertEqual(
            (before.st_ino, before.st_size, before.st_mtime_ns),
            (after.st_ino, after.st_size, after.st_mtime_ns),
        )
        self.assertEqual(store.published_files(), [manifest.digest])
        self.assertEqual(store.staged(), [])

    def test_abandoned_secondary_update_leaves_published_artifact(self):
        first = artifact(96 * 1024 + 13)
        second = artifact(96 * 1024 + 13)[::-1]
        manifest = Manifest.for_content(first)
        update = Manifest.for_content(second)
        store = self.store()
        receiver = store.receiver(manifest)
        receiver.append(0, first)
        published = receiver.verify_and_publish()
        before = published.path.stat()

        secondary = store.receiver(update)
        secondary.append(0, second[: len(second) * 3 // 5])
        self.assertFalse(secondary.complete.exists())
        self.assertEqual(published.path.read_bytes(), first)
        self.assertEqual(store.staged(), [secondary.partial.name])
        self.assertEqual(store.published_files(), [manifest.digest])

        secondary.close()
        resumed = store.receiver(update)
        self.assertEqual(resumed.offset, secondary.offset)
        resumed.append(resumed.offset, second[resumed.offset:])
        updated = resumed.verify_and_publish()
        self.assertEqual(updated.path.read_bytes(), second)
        self.assertEqual(published.path.read_bytes(), first)
        after = published.path.stat()
        self.assertEqual(
            (before.st_ino, before.st_size, before.st_mtime_ns),
            (after.st_ino, after.st_size, after.st_mtime_ns),
        )
        self.assertEqual(store.published_files(), sorted([manifest.digest, update.digest]))
        self.assertEqual(store.staged(), [])

    @unittest.skipUnless(os.name == "posix", "private directory modes are POSIX")
    def test_staging_isolation_holds_until_publication(self):
        data = artifact(32 * 1024 - 1)
        manifest = Manifest.for_content(data)
        store = self.store()
        receiver = store.receiver(manifest)
        self.assertFalse(store.published.exists())
        receiver.append(0, data[:10001])
        self.assertFalse(receiver.complete.exists())
        self.assertEqual(store.published_files(), [])
        self.assertEqual(stat.S_IMODE(os.stat(store.staging).st_mode) & 0o077, 0)
        self.assertRegex(receiver.partial.name, "^[0-9a-f]{64}\\.%d\\.partial$" % manifest.size)
        self.assertEqual(receiver.offset, 10001)
        receiver.append(10001, data[10001:])
        publication = receiver.verify_and_publish()
        self.assertEqual(store.staged(), [])
        self.assertEqual(store.published_files(), [manifest.digest])
        self.assertEqual(publication.path.read_bytes(), data)

    def test_repeated_publication_of_same_content_is_idempotent(self):
        data = artifact(48 * 1024 + 7)
        manifest = Manifest.for_content(data)
        store = self.store()
        first = store.receiver(manifest)
        first.append(0, data)
        initial = first.verify_and_publish()
        second = store.receiver(manifest)
        second.append(0, data)
        repeated = second.verify_and_publish()
        self.assertEqual(initial.path.read_bytes(), data)
        self.assertEqual(repeated.path.read_bytes(), data)
        self.assertEqual(store.published_files(), [manifest.digest])
        self.assertEqual(store.staged(), [])

    def test_zero_length_artifact_publishes_empty_content(self):
        manifest = Manifest.for_content(b"")
        store = self.store()
        receiver = store.receiver(manifest)
        self.assertEqual(receiver.offset, 0)
        publication = receiver.verify_and_publish()
        self.assertEqual(publication.size, 0)
        self.assertEqual(publication.path.read_bytes(), b"")
        self.assertEqual(sha256(b"").hexdigest(), manifest.digest)
        self.assertEqual(store.staged(), [])


if __name__ == "__main__":
    unittest.main()
