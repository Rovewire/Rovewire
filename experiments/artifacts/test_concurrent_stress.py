"""Concurrent staging and publication isolation for the artifact receiver.

Many receivers stage different artifacts at the same time, both in private and in
one shared staging directory, and publish into one shared content-addressed
directory. Concurrent publication must add siblings without overwriting anyone,
and a discarded prefix must never touch another stream's bytes.
"""

from hashlib import sha256
from pathlib import Path
import os
import tempfile
import threading
import unittest

from content import stream
from receiver import ArtifactDigestMismatch, ArtifactStore, Manifest, StagingReceiver
from tiers import TIER_BY_IDENTIFIER


BATCH = 64 * 1024
TIER_IDS = ("T09", "T10", "T11", "T12")
SEEDS = (1001, 2003, 3011, 4001, 5003, 6007, 7001, 8009)


def manifest_for(seed, size):
    """Return the manifest of one stream's deterministic content."""
    checksum = sha256()
    for block in stream(seed, size):
        checksum.update(block)
    return Manifest(size, checksum.hexdigest())


def stage_stream(seed, manifest, staging, published, barrier, outcomes, tag):
    """Stage one stream on its own receiver and publish it."""
    receiver = StagingReceiver(staging, published, manifest, batch_bytes=BATCH)
    try:
        barrier.wait(30)
        offset = 0
        for block in stream(seed, manifest.size):
            receiver.append_batched(offset, block)
            offset += len(block)
        publication = receiver.verify_and_publish()
        outcomes[tag] = {"digest": publication.digest, "size": publication.size,
                         "partial": receiver.partial.name}
    except BaseException as failure:  # reported by the assertion that follows
        outcomes[tag] = {"error": f"{type(failure).__name__}: {failure}"}
    finally:
        receiver.close()


def run_threads(targets):
    threads = [threading.Thread(target=target, daemon=True) for target in targets]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    return all(not thread.is_alive() for thread in threads)


class ConcurrentStagingTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)

    def manifests(self):
        plans = []
        for index, identifier in enumerate(TIER_IDS):
            size = TIER_BY_IDENTIFIER[identifier].size
            plans.append((SEEDS[index], manifest_for(SEEDS[index], size)))
            plans.append((SEEDS[index + 4], manifest_for(SEEDS[index + 4], size)))
        return plans

    def test_private_staging_publishes_sibling_artifacts_without_collision(self):
        published = self.root / "published"
        plans = self.manifests()
        digests = [manifest.digest for _, manifest in plans]
        self.assertEqual(len(set(digests)), len(digests), "streams must not share a digest")
        barrier = threading.Barrier(len(plans))
        outcomes = {}
        targets = []
        for index, (seed, manifest) in enumerate(plans):
            staging = self.root / f"stream-{index}" / "staging"
            targets.append(lambda seed=seed, manifest=manifest, staging=staging, index=index:
                           stage_stream(seed, manifest, staging, published, barrier,
                                        outcomes, f"s{index}"))
        self.assertTrue(run_threads(targets), "a concurrent receiver did not return")
        self.assertEqual(len(outcomes), len(plans))
        for tag, outcome in outcomes.items():
            self.assertNotIn("error", outcome, f"{tag}: {outcome.get('error')}")
        self.assertEqual(sorted(path.name for path in published.iterdir()), sorted(digests))
        for seed, manifest in plans:
            target = published / manifest.digest
            self.assertEqual(target.stat().st_size, manifest.size)
            self.assertEqual(b"".join(stream(seed, manifest.size)), target.read_bytes())
        for index in range(len(plans)):
            staging = self.root / f"stream-{index}" / "staging"
            self.assertEqual(sorted(path.name for path in staging.iterdir()), [])

    def test_shared_staging_directory_isolates_concurrent_manifests(self):
        published = self.root / "published"
        staging = self.root / "staging"
        plans = self.manifests()[:4]
        barrier = threading.Barrier(len(plans))
        outcomes = {}
        targets = []
        for index, (seed, manifest) in enumerate(plans):
            targets.append(lambda seed=seed, manifest=manifest, index=index:
                           stage_stream(seed, manifest, staging, published, barrier,
                                        outcomes, f"s{index}"))
        self.assertTrue(run_threads(targets), "a concurrent receiver did not return")
        for tag, outcome in outcomes.items():
            self.assertNotIn("error", outcome, f"{tag}: {outcome.get('error')}")
        partials = [outcome["partial"] for outcome in outcomes.values()]
        self.assertEqual(len(set(partials)), len(partials),
                         "concurrent manifests shared one staging path")
        self.assertEqual(sorted(path.name for path in published.iterdir()),
                         sorted(manifest.digest for _, manifest in plans))
        self.assertEqual(sorted(path.name for path in staging.iterdir()), [])

    def test_identical_content_publication_is_idempotent_under_concurrency(self):
        published = self.root / "published"
        seed = SEEDS[0]
        manifest = manifest_for(seed, TIER_BY_IDENTIFIER["T09"].size)
        copies = 4
        barrier = threading.Barrier(copies)
        outcomes = {}
        targets = []
        for index in range(copies):
            staging = self.root / f"copy-{index}"
            targets.append(lambda index=index, staging=staging:
                           stage_stream(seed, manifest, staging, published, barrier,
                                        outcomes, f"c{index}"))
        self.assertTrue(run_threads(targets), "a concurrent receiver did not return")
        for tag, outcome in outcomes.items():
            self.assertNotIn("error", outcome, f"{tag}: {outcome.get('error')}")
            self.assertEqual(outcome["digest"], manifest.digest)
        self.assertEqual(sorted(path.name for path in published.iterdir()), [manifest.digest])
        self.assertEqual(published.joinpath(manifest.digest).read_bytes(),
                         b"".join(stream(seed, manifest.size)))
        for index in range(copies):
            self.assertEqual(sorted(path.name for path in (self.root / f"copy-{index}").iterdir()), [])

    def test_concurrent_rejection_cannot_touch_a_published_sibling(self):
        store = ArtifactStore(self.root / "store")
        size = TIER_BY_IDENTIFIER["T10"].size
        seed = SEEDS[1]
        manifest = manifest_for(seed, size)
        tampered = bytearray(b"".join(stream(seed, size)))
        tampered[size // 2] ^= 0xFF
        foreign = manifest_for(SEEDS[2], size)
        barrier = threading.Barrier(2)
        outcomes = {}

        def keeper():
            receiver = store.receiver(manifest, batch_bytes=BATCH)
            try:
                barrier.wait(30)
                offset = 0
                for block in stream(seed, size):
                    receiver.append_batched(offset, block)
                    offset += len(block)
                outcomes["keeper"] = receiver.verify_and_publish()
            except BaseException as failure:
                outcomes["keeper"] = failure
            finally:
                receiver.close()

        def rejecter():
            receiver = store.receiver(foreign, batch_bytes=BATCH)
            try:
                barrier.wait(30)
                offset = 0
                for start in range(0, size, 65536):
                    block = bytes(tampered[start:start + 65536])
                    receiver.append_batched(offset, block)
                    offset += len(block)
                receiver.verify_and_publish()
                outcomes["rejecter"] = AssertionError("tampered content was published")
            except ArtifactDigestMismatch as failure:
                outcomes["rejecter"] = failure
            except BaseException as failure:
                outcomes["rejecter"] = failure
            finally:
                receiver.close()

        self.assertTrue(run_threads([keeper, rejecter]), "a concurrent receiver did not return")
        self.assertNotIsInstance(outcomes["keeper"], BaseException, str(outcomes["keeper"]))
        self.assertIsInstance(outcomes["rejecter"], ArtifactDigestMismatch)
        self.assertEqual(outcomes["keeper"].digest, manifest.digest)
        self.assertEqual(store.staged(), [], "the rejected prefix survived its discard")
        self.assertEqual(store.published_files(), [manifest.digest])
        self.assertEqual(store.published.joinpath(manifest.digest).read_bytes(),
                         b"".join(stream(seed, size)))

    def test_concurrent_staging_leaves_no_descriptor_growth(self):
        descriptors = Path("/proc/self/fd")
        if not descriptors.is_dir():
            self.skipTest("descriptor accounting needs procfs")
        published = self.root / "published"
        plans = self.manifests()[:4]
        barrier = threading.Barrier(len(plans))
        outcomes = {}
        baseline = len(os.listdir(descriptors))
        for round_index in range(2):
            targets = []
            for index, (seed, manifest) in enumerate(plans):
                staging = self.root / f"round-{round_index}-{index}"
                targets.append(lambda seed=seed, manifest=manifest, staging=staging,
                               index=index, round_index=round_index:
                               stage_stream(seed, manifest, staging, published, barrier,
                                            outcomes, f"r{round_index}s{index}"))
            self.assertTrue(run_threads(targets), "a concurrent receiver did not return")
            barrier = threading.Barrier(len(plans))
        for tag, outcome in outcomes.items():
            self.assertNotIn("error", outcome, f"{tag}: {outcome.get('error')}")
        self.assertLessEqual(len(os.listdir(descriptors)), baseline + 2,
                             "concurrent staging leaked staging descriptors")


if __name__ == "__main__":
    unittest.main()
