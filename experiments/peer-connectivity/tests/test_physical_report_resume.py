"""Range evidence required by the physical report reconnect scenario."""

import unittest

from physical_lan import checkpoint_resume, integrity_rejection


class CheckpointResumeTest(unittest.TestCase):
    def test_single_expected_checkpoint(self):
        self.assertTrue(checkpoint_resume([
            "receipt=ok", "resumed_offset=70001 resumed_bytes=4124303", "verified_bytes=4194304",
        ]))

    def test_missing_or_ambiguous_checkpoint(self):
        valid = "resumed_offset=70001 resumed_bytes=4124303"
        for lines in ([], [valid, valid], ["resumed_offset=0 resumed_bytes=4194304"],
                      ["resumed_offset=70001"], ["resumed_offset=70001 resumed_bytes=4194304"]):
            with self.subTest(lines=lines):
                self.assertFalse(checkpoint_resume(lines))


class IntegrityRejectionTest(unittest.TestCase):
    def test_requires_verifier_failure_after_resume_with_only_receiver_lock(self):
        checkpoint = ["resumed_offset=70001 resumed_bytes=4124303"]
        mismatch = "Error: report integrity mismatch"
        lock = [".report-receiver.lock"]
        self.assertTrue(integrity_rejection(1, mismatch, checkpoint, lock))
        for args in ((0, mismatch, checkpoint, lock), (1, "connection lost", checkpoint, lock),
                     (1, mismatch, [], lock), (1, mismatch, checkpoint, []),
                     (1, mismatch, checkpoint, lock + [".partial"]),
                     (1, mismatch, checkpoint, lock + ["ab" * 32])):
            with self.subTest(args=args):
                self.assertFalse(integrity_rejection(*args))
