"""Range evidence required by the physical report reconnect scenario."""

import unittest

from physical_lan import checkpoint_resume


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
