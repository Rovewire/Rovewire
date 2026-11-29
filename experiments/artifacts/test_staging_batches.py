"""Batched staging keeps crash recovery honest while cutting write syscalls."""

from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path
import os
import tempfile
import unittest

from receiver import ArtifactRangeError, ArtifactStore, Manifest, StagingReceiver


def artifact(size):
    return bytes(range(256)) * (size // 256) + bytes(range(size % 256))


def stage_batched_prefix(root, manifest, prefix, tail, ready, hold):
    """Stage two full batches, then hold a buffered tail that a kill must lose."""
    receiver = StagingReceiver(Path(root) / "staging", Path(root) / "published", manifest,
                               batch_bytes=64 * 1024)
    receiver.append_batched(0, prefix)
    receiver.append_batched(len(prefix), tail)
    ready.set()
    hold.wait()


class BatchedStagingTest(unittest.TestCase):
    def store(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        return ArtifactStore(Path(workspace.name))

    def test_batched_offset_is_logical_and_close_flushes_every_byte(self):
        data = artifact(1024 * 1024 + 7)
        manifest = Manifest.for_content(data)
        store = self.store()
        receiver = store.receiver(manifest, batch_bytes=256 * 1024)
        offset = 0
        while offset < len(data):
            block = data[offset:offset + 64 * 1024]
            receiver.append_batched(offset, block)
            offset += len(block)
            self.assertEqual(receiver.offset, offset)
        # The descriptor holds the tail until it is asked to make it visible.
        on_disk = receiver.partial.stat().st_size
        self.assertLess(on_disk, len(data))
        receiver.flush()
        self.assertGreaterEqual(receiver.partial.stat().st_size, on_disk)
        publication = receiver.verify_and_publish()
        self.assertEqual(publication.digest, manifest.digest)
        self.assertEqual(publication.path.read_bytes(), data)

    def test_batch_is_clamped_to_an_eighth_of_the_artifact(self):
        manifest = Manifest.for_content(artifact(16 * 1024))
        store = self.store()
        receiver = store.receiver(manifest, batch_bytes=8 * 1024 * 1024)
        self.assertEqual(receiver.batch_bytes, 2 * 1024)
        tiny = store.receiver(Manifest.for_content(b"x" * 7), batch_bytes=4096)
        self.assertEqual(tiny.batch_bytes, 1)
        for invalid in (0, -1, 1.5, True):
            with self.subTest(batch=invalid):
                with self.assertRaisesRegex(ValueError, "batch size"):
                    store.receiver(manifest, batch_bytes=invalid)

    def test_killed_writer_resumes_from_the_flushed_prefix(self):
        data = artifact(512 * 1024 + 13)
        manifest = Manifest.for_content(data)
        flushed = 2 * 64 * 1024
        context = get_context("spawn")
        with tempfile.TemporaryDirectory() as temporary:
            ready, hold = context.Event(), context.Event()
            writer = context.Process(target=stage_batched_prefix,
                                     args=(temporary, manifest, data[:flushed],
                                           data[flushed:flushed + 1000], ready, hold))
            writer.start()
            try:
                self.assertTrue(ready.wait(15), "writer did not stage its batches")
            finally:
                writer.kill()
                writer.join(10)
                writer.close()
            self.assertFalse((Path(temporary) / "published" / manifest.digest).exists())
            resumed = StagingReceiver(Path(temporary) / "staging",
                                      Path(temporary) / "published", manifest,
                                      batch_bytes=64 * 1024)
            self.assertEqual(resumed.offset, flushed)
            resumed.append_batched(flushed, data[flushed:])
            publication = resumed.verify_and_publish()
            self.assertEqual(publication.path.read_bytes(), data)

    def test_batched_and_direct_appends_preserve_order(self):
        data = artifact(300 * 1024 + 37)
        manifest = Manifest.for_content(data)
        receiver = self.store().receiver(manifest, batch_bytes=64 * 1024)
        receiver.append_batched(0, data[:1000])
        receiver.append(1000, data[1000:2000])
        receiver.append_batched(2000, data[2000:])
        publication = receiver.verify_and_publish()
        self.assertEqual(publication.path.read_bytes(), data)

    def test_discard_drops_buffered_bytes_and_keeps_published_artifact(self):
        published_content = artifact(64 * 1024)
        published_manifest = Manifest.for_content(published_content)
        store = self.store()
        initial = store.receiver(published_manifest)
        initial.append(0, published_content)
        published = initial.verify_and_publish()
        before = published.path.stat()

        replacement = artifact(64 * 1024)[::-1]
        receiver = store.receiver(Manifest.for_content(replacement), batch_bytes=4096)
        receiver.append_batched(0, replacement[:1000])
        receiver.discard()
        self.assertEqual(store.staged(), [])
        after = published.path.stat()
        self.assertEqual((before.st_ino, before.st_size, before.st_mtime_ns),
                         (after.st_ino, after.st_size, after.st_mtime_ns))
        self.assertEqual(published.path.read_bytes(), published_content)

    def test_closed_receiver_rejects_further_appends(self):
        manifest = Manifest.for_content(artifact(4096))
        receiver = self.store().receiver(manifest)
        receiver.discard()
        with self.assertRaisesRegex(ArtifactRangeError, "closed"):
            receiver.append(0, b"x")

    def test_published_digest_matches_independent_hash(self):
        data = artifact(2 * 1024 * 1024 + 11)
        manifest = Manifest.for_content(data)
        self.assertEqual(manifest.digest, sha256(data).hexdigest())
        receiver = self.store().receiver(manifest, batch_bytes=128 * 1024)
        receiver.append_batched(0, data)
        publication = receiver.verify_and_publish()
        self.assertEqual(publication.size, len(data))
        self.assertGreaterEqual(publication.sha256_ms, 0.0)
        self.assertEqual(os.path.getsize(publication.path), len(data))


if __name__ == "__main__":
    unittest.main()
