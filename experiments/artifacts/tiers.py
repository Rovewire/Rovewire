"""Size ladder for artifact resume and throughput measurements."""

from dataclasses import dataclass
import re


KIB = 1024
MIB = 1024 * 1024


@dataclass(frozen=True)
class Tier:
    """One ladder step with a stable identifier and an exact byte length."""

    identifier: str
    label: str
    size: int


TIERS = (
    Tier("T01", "16 KiB", 16 * KIB),
    Tier("T02", "24 KiB + 13 B", 24 * KIB + 13),
    Tier("T03", "32 KiB - 1 B", 32 * KIB - 1),
    Tier("T04", "48 KiB + 7 B", 48 * KIB + 7),
    Tier("T05", "64 KiB", 64 * KIB),
    Tier("T06", "96 KiB + 13 B", 96 * KIB + 13),
    Tier("T07", "128 KiB - 1 B", 128 * KIB - 1),
    Tier("T08", "192 KiB + 7 B", 192 * KIB + 7),
    Tier("T09", "256 KiB", 256 * KIB),
    Tier("T10", "384 KiB + 13 B", 384 * KIB + 13),
    Tier("T11", "512 KiB - 1 B", 512 * KIB - 1),
    Tier("T12", "768 KiB + 7 B", 768 * KIB + 7),
    Tier("T13", "1 MiB", MIB),
    Tier("T14", "1.5 MiB + 13 B", 1536 * KIB + 13),
    Tier("T15", "2 MiB - 1 B", 2 * MIB - 1),
    Tier("T16", "3 MiB + 7 B", 3 * MIB + 7),
    Tier("T17", "4 MiB", 4 * MIB),
    Tier("T18", "6 MiB + 13 B", 6 * MIB + 13),
    Tier("T19", "8 MiB - 1 B", 8 * MIB - 1),
    Tier("T20", "12 MiB + 7 B", 12 * MIB + 7),
    Tier("T21", "16 MiB", 16 * MIB),
    Tier("T22", "24 MiB + 13 B", 24 * MIB + 13),
    Tier("T23", "32 MiB", 32 * MIB),
    Tier("T24", "64 MiB", 64 * MIB),
)

TIER_BY_IDENTIFIER = {tier.identifier: tier for tier in TIERS}


def select_tiers(specification):
    """Resolve a comma-separated selection such as "T01,T17,T24" in ladder order."""
    if not isinstance(specification, str):
        raise ValueError("tier selection must be text")
    tokens = [token.strip() for token in specification.split(",")]
    if not all(tokens):
        raise ValueError("invalid tier selection")
    selected = set()
    for token in tokens:
        match = re.fullmatch("[Tt]?0*([0-9]{1,2})", token)
        if match is None:
            raise ValueError(f"unknown tier identifier: {token}")
        identifier = f"T{int(match.group(1)):02d}"
        if identifier not in TIER_BY_IDENTIFIER:
            raise ValueError(f"unknown tier identifier: {token}")
        selected.add(identifier)
    return tuple(tier for tier in TIERS if tier.identifier in selected)
