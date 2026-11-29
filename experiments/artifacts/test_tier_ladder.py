"""Verify the exact 24-tier ladder and selection semantics."""

import unittest

from tiers import KIB, MIB, TIERS, select_tiers


EXPECTED = [
    ("T01", "16 KiB", 16 * KIB),
    ("T02", "24 KiB + 13 B", 24 * KIB + 13),
    ("T03", "32 KiB - 1 B", 32 * KIB - 1),
    ("T04", "48 KiB + 7 B", 48 * KIB + 7),
    ("T05", "64 KiB", 64 * KIB),
    ("T06", "96 KiB + 13 B", 96 * KIB + 13),
    ("T07", "128 KiB - 1 B", 128 * KIB - 1),
    ("T08", "192 KiB + 7 B", 192 * KIB + 7),
    ("T09", "256 KiB", 256 * KIB),
    ("T10", "384 KiB + 13 B", 384 * KIB + 13),
    ("T11", "512 KiB - 1 B", 512 * KIB - 1),
    ("T12", "768 KiB + 7 B", 768 * KIB + 7),
    ("T13", "1 MiB", MIB),
    ("T14", "1.5 MiB + 13 B", 1536 * KIB + 13),
    ("T15", "2 MiB - 1 B", 2 * MIB - 1),
    ("T16", "3 MiB + 7 B", 3 * MIB + 7),
    ("T17", "4 MiB", 4 * MIB),
    ("T18", "6 MiB + 13 B", 6 * MIB + 13),
    ("T19", "8 MiB - 1 B", 8 * MIB - 1),
    ("T20", "12 MiB + 7 B", 12 * MIB + 7),
    ("T21", "16 MiB", 16 * MIB),
    ("T22", "24 MiB + 13 B", 24 * MIB + 13),
    ("T23", "32 MiB", 32 * MIB),
    ("T24", "64 MiB", 64 * MIB),
]


class TierLadderTest(unittest.TestCase):
    def test_ladder_has_the_expected_24_tiers(self):
        self.assertEqual(len(TIERS), 24)
        self.assertEqual([(tier.identifier, tier.label, tier.size) for tier in TIERS], EXPECTED)
        self.assertEqual([tier.identifier for tier in TIERS], [f"T{index:02d}" for index in range(1, 25)])

    def test_sizes_are_strictly_increasing_and_span_the_range(self):
        sizes = [tier.size for tier in TIERS]
        self.assertEqual(sizes, sorted(set(sizes)))
        self.assertEqual(sizes[0], 16384)
        self.assertEqual(sizes[-1], 67108864)
        self.assertEqual(sum(1 for size in sizes if size % KIB), 16)
        for identifier in ("T03", "T07", "T11", "T15", "T19"):
            size = next(tier.size for tier in TIERS if tier.identifier == identifier)
            with self.subTest(tier=identifier):
                self.assertEqual(size & (KIB - 1), KIB - 1)

    def test_selection_accepts_subsets_and_canonical_order(self):
        selected = select_tiers("T24, t1 ,T17")
        self.assertEqual([tier.identifier for tier in selected], ["T01", "T17", "T24"])
        self.assertEqual([tier.identifier for tier in select_tiers("T01,T01")], ["T01"])
        self.assertEqual([tier.identifier for tier in select_tiers("13")], ["T13"])
        self.assertEqual(select_tiers("T01"), (TIERS[0],))
        self.assertEqual(len(select_tiers(",".join(tier.identifier for tier in TIERS))), 24)

    def test_selection_rejects_unknown_or_empty_identifiers(self):
        for specification in ("", "T00", "T25", "T", "X1", "T01,,T02", "T01,", "  "):
            with self.subTest(specification=specification):
                with self.assertRaises(ValueError):
                    select_tiers(specification)
        with self.assertRaises(ValueError):
            select_tiers(None)


if __name__ == "__main__":
    unittest.main()
