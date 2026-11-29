"""Deterministic streaming content for artifact transfer measurements."""

from functools import lru_cache
from hashlib import sha256, shake_128
import struct


STRIPE = 1024 * 1024
BLOCK = 64 * 1024


@lru_cache(maxsize=4)
def stripe(seed):
    """Return a deterministic one-megabyte base block for a numeric seed."""
    return shake_128(struct.pack("<Q", int(seed) & (2**64 - 1))).digest(STRIPE)


def stream(seed, size, start=0, block=BLOCK):
    """Yield deterministic content in blocks between start and size."""
    if type(seed) is not int or seed < 0:
        raise ValueError("invalid content seed")
    if type(size) is not int or size < 0 or type(start) is not int or not 0 <= start <= size:
        raise ValueError("invalid content range")
    if type(block) is not int or block <= 0:
        raise ValueError("invalid content block")
    base = stripe(seed)
    position = start
    while position < size:
        offset = position % len(base)
        length = min(block, size - position, len(base) - offset)
        yield base[offset:offset + length]
        position += length


def stream_digest(seed, size):
    """Hash the deterministic content without materializing it."""
    checksum = sha256()
    for block in stream(seed, size):
        checksum.update(block)
    return checksum.hexdigest()
