"""Composite payloads and multi-entry manifests for artifact verification."""

from dataclasses import dataclass
from hashlib import sha256
import json
import re


DEFAULT_PATTERN = (65536,)
SCHEMA = "rovewire.artifact.manifest/1"
DIGEST = re.compile("[0-9a-f]{64}")


class ManifestError(ValueError):
    """A manifest document or a received chunk set is inconsistent."""


def canonical_json(value):
    """Serialize a value as deterministic UTF-8 JSON without escaping non-ASCII."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode("utf-8")


def decode_json(data):
    """Decode UTF-8 JSON bytes and surface decoding failures as manifest errors."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise ManifestError("invalid manifest encoding")
    try:
        return json.loads(bytes(data).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ManifestError("invalid manifest encoding") from None


def _valid_digest(value):
    return isinstance(value, str) and DIGEST.fullmatch(value) is not None


def _valid_count(value):
    return type(value) is int and value >= 0


def split_ranges(size, pattern=DEFAULT_PATTERN):
    """Return contiguous (index, offset, end) ranges for a repeating chunk pattern."""
    if not _valid_count(size):
        raise ValueError("invalid payload size")
    limits = tuple(pattern) or DEFAULT_PATTERN
    if any(not _valid_count(limit) or limit <= 0 for limit in limits):
        raise ValueError("invalid chunk pattern")
    ranges = []
    position = 0
    while position < size:
        end = min(position + limits[len(ranges) % len(limits)], size)
        ranges.append((len(ranges), position, end))
        position = end
    return ranges


@dataclass(frozen=True)
class Chunk:
    """One transferred range of an entry with its own digest."""

    index: int
    offset: int
    length: int
    digest: str

    @classmethod
    def from_data(cls, index, offset, data):
        return cls(index, offset, len(data), sha256(data).hexdigest())

    def document(self):
        return {"index": self.index, "offset": self.offset, "length": self.length, "sha256": self.digest}

    @classmethod
    def from_document(cls, document):
        if not isinstance(document, dict):
            raise ManifestError("invalid manifest chunk")
        try:
            chunk = cls(document["index"], document["offset"], document["length"], document["sha256"])
        except (KeyError, TypeError):
            raise ManifestError("invalid manifest chunk") from None
        if not all((_valid_count(chunk.index), _valid_count(chunk.offset), _valid_count(chunk.length),
                    _valid_digest(chunk.digest))):
            raise ManifestError("invalid manifest chunk")
        return chunk


@dataclass(frozen=True)
class Entry:
    """One named artifact entry described by a contiguous chunk sequence."""

    name: str
    size: int
    digest: str
    chunks: tuple

    @classmethod
    def from_data(cls, name, data, pattern=DEFAULT_PATTERN):
        if not isinstance(name, str) or not name:
            raise ValueError("invalid entry name")
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("entry payload must be bytes")
        data = bytes(data)
        chunks = tuple(Chunk.from_data(index, offset, data[offset:end])
                       for index, offset, end in split_ranges(len(data), pattern))
        return cls(name, len(data), sha256(data).hexdigest(), chunks)

    def document(self):
        return {"name": self.name, "size": self.size, "sha256": self.digest,
                "chunks": [chunk.document() for chunk in self.chunks]}

    @classmethod
    def from_document(cls, document):
        if not isinstance(document, dict):
            raise ManifestError("invalid manifest entry")
        try:
            name, size, digest = document["name"], document["size"], document["sha256"]
            chunks = tuple(Chunk.from_document(chunk) for chunk in document["chunks"])
        except (KeyError, TypeError):
            raise ManifestError("invalid manifest entry") from None
        if not isinstance(name, str) or not name or not _valid_count(size) or not _valid_digest(digest):
            raise ManifestError("invalid manifest entry")
        position = 0
        for index, chunk in enumerate(chunks):
            if chunk.index != index or chunk.offset != position:
                raise ManifestError("invalid chunk layout")
            position += chunk.length
        if position != size:
            raise ManifestError("invalid chunk layout")
        return cls(name, size, digest, chunks)


@dataclass(frozen=True)
class PayloadManifest:
    """A byte length, digest and ordered entries for a composite artifact."""

    entries: tuple
    size: int
    digest: str

    @classmethod
    def build(cls, entries, patterns=None, default_pattern=DEFAULT_PATTERN):
        """Build a manifest over ordered (name, bytes) entries."""
        built = []
        names = set()
        checksum = sha256()
        size = 0
        for name, payload in entries:
            if name in names:
                raise ValueError("duplicate entry name")
            entry = Entry.from_data(name, payload, (patterns or {}).get(name, default_pattern))
            names.add(name)
            built.append(entry)
            checksum.update(bytes(payload))
            size += entry.size
        return cls(tuple(built), size, checksum.hexdigest())

    def document(self):
        return {"schema": SCHEMA, "size": self.size, "sha256": self.digest,
                "entries": [entry.document() for entry in self.entries]}

    def serialize(self):
        """Return the canonical, byte-exact manifest representation."""
        return canonical_json(self.document())

    @classmethod
    def from_document(cls, document):
        if not isinstance(document, dict) or document.get("schema") != SCHEMA:
            raise ManifestError("invalid manifest schema")
        try:
            size, digest = document["size"], document["sha256"]
            entries = tuple(Entry.from_document(entry) for entry in document["entries"])
        except (KeyError, TypeError):
            raise ManifestError("invalid manifest document") from None
        if not _valid_count(size) or not _valid_digest(digest):
            raise ManifestError("invalid manifest document")
        names = [entry.name for entry in entries]
        if len(set(names)) != len(names):
            raise ManifestError("duplicate entry name")
        if sum(entry.size for entry in entries) != size:
            raise ManifestError("manifest length mismatch")
        return cls(entries, size, digest)

    @classmethod
    def from_bytes(cls, data):
        return cls.from_document(decode_json(data))


def payload_chunks(entry, data):
    """Return the (index, bytes) chunk sequence described by an entry."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise TypeError("entry payload must be bytes")
    data = bytes(data)
    if len(data) != entry.size or sha256(data).hexdigest() != entry.digest:
        raise ManifestError("payload does not match its entry")
    return [(chunk.index, data[chunk.offset:chunk.offset + chunk.length]) for chunk in entry.chunks]


def reassemble_entry(entry, received):
    """Rebuild one entry from (index, bytes) chunks received in any order."""
    blocks = {}
    for index, payload in received:
        if not _valid_count(index) or index >= len(entry.chunks):
            raise ManifestError("unexpected chunk")
        if index in blocks:
            raise ManifestError("duplicate chunk")
        if not isinstance(payload, (bytes, bytearray, memoryview)):
            raise ManifestError("invalid chunk payload")
        blocks[index] = bytes(payload)
    body = bytearray()
    for chunk in entry.chunks:
        if chunk.index not in blocks:
            raise ManifestError("missing chunk")
        block = blocks[chunk.index]
        if len(block) != chunk.length:
            raise ManifestError("invalid chunk length")
        if sha256(block).hexdigest() != chunk.digest:
            raise ManifestError("chunk digest mismatch")
        if len(body) != chunk.offset:
            raise ManifestError("chunk range mismatch")
        body.extend(block)
    if len(body) != entry.size:
        raise ManifestError("incomplete entry")
    if sha256(body).hexdigest() != entry.digest:
        raise ManifestError("entry digest mismatch")
    return bytes(body)


def reassemble_artifact(manifest, received):
    """Rebuild the full artifact from per-entry received chunk sequences."""
    parts = []
    for entry in manifest.entries:
        if entry.name not in received:
            raise ManifestError("missing entry")
        parts.append(reassemble_entry(entry, received[entry.name]))
    data = b"".join(parts)
    if len(data) != manifest.size:
        raise ManifestError("incomplete artifact")
    if sha256(data).hexdigest() != manifest.digest:
        raise ManifestError("artifact digest mismatch")
    return data


def nested_metadata(depth=12):
    """Build deterministic metadata nested to the requested number of layers."""
    if not _valid_count(depth):
        raise ValueError("invalid metadata depth")
    node = {
        "kind": "leaf",
        "text": "末端数据 🧪",
        "numbers": [0, 1, 2**53 - 1],
        "flags": {"enabled": True, "absent": None},
    }
    for level in range(depth, 0, -1):
        node = {"layer": level, "child": node, "tags": [f"tag-{level}", "标签", "🚀"]}
    return node


def ordered_events(count=256, started_at_ms=1700000000000):
    """Build an ordered event array whose sequence field matches list order."""
    if not _valid_count(count):
        raise ValueError("invalid event count")
    events = []
    for sequence in range(count):
        events.append({
            "sequence": sequence,
            "kind": ("progress", "warning", "result")[sequence % 3],
            "observed_at_ms": started_at_ms + sequence * 250,
            "detail": f"分片 {sequence:03d} — 🚀",
            "payload": {"exit_code": 0 if sequence % 5 == 0 else None, "tags": [str(sequence), "事件"]},
        })
    return events


def multibyte_text(rounds=120):
    """Build UTF-8 text mixing three-byte CJK and four-byte emoji characters."""
    if not _valid_count(rounds):
        raise ValueError("invalid text rounds")
    return "".join(f"{index}: 数据流 ✓ 🚀 鍵盤テスト — 中文测试 😀\n" for index in range(rounds))
