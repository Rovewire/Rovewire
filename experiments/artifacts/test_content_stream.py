"""Verify deterministic content streams resume at exact byte offsets."""

from hashlib import sha256
import unittest

from content import BLOCK, STRIPE, stream, stream_digest


class ContentStreamTest(unittest.TestCase):
    def test_stream_matches_its_digest_across_stripe_boundaries(self):
        size = STRIPE + 4096 + 13
        data = b"".join(stream(11, size))
        self.assertEqual(len(data), size)
        self.assertEqual(sha256(data).hexdigest(), stream_digest(11, size))
        self.assertEqual(data[:BLOCK], b"".join(stream(11, BLOCK, 0, BLOCK)))

    def test_resume_slice_matches_full_content(self):
        size = 2 * STRIPE + 777
        data = b"".join(stream(29, size))
        for start in (0, 1, BLOCK - 1, STRIPE - 1, STRIPE, STRIPE + 13, size - 1, size):
            with self.subTest(start=start):
                resumed = b"".join(stream(29, size, start))
                self.assertEqual(resumed, data[start:])
                self.assertEqual(len(resumed), size - start)

    def test_different_seeds_produce_different_content(self):
        self.assertNotEqual(stream_digest(1, STRIPE), stream_digest(2, STRIPE))
        self.assertEqual(stream_digest(7, 0), sha256(b"").hexdigest())

    def test_invalid_ranges_are_rejected(self):
        for arguments in ((-1, 10, 0, BLOCK), (1, -1, 0, BLOCK), (1, 10, -1, BLOCK),
                          (1, 10, 11, BLOCK), (1, 10, 0, 0)):
            with self.subTest(arguments=arguments):
                with self.assertRaises(ValueError):
                    list(stream(*arguments))


if __name__ == "__main__":
    unittest.main()
