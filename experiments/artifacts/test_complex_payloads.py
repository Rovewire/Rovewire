"""Byte-exact composite payloads, multi-entry manifests and chunk reassembly."""

from hashlib import sha256
import json
import unittest

from payloads import (
    ManifestError,
    PayloadManifest,
    canonical_json,
    multibyte_text,
    nested_metadata,
    ordered_events,
    payload_chunks,
    reassemble_artifact,
    reassemble_entry,
    split_ranges,
)


def composite_entries():
    return [
        ("metadata.json", canonical_json(nested_metadata(12))),
        ("events.json", canonical_json(ordered_events(96))),
        ("notes/说明.txt", multibyte_text(64).encode("utf-8")),
        ("body.bin", bytes(range(256)) * 257 + b"tail"),
    ]


COMPOSITE_PATTERNS = {
    "metadata.json": (7, 64),
    "events.json": (65536 - 1, 13),
    "notes/说明.txt": (1, 2, 3),
    "body.bin": (4093, 65537, 1),
}


class ComplexPayloadTest(unittest.TestCase):
    def test_canonical_json_is_byte_stable_for_nested_metadata(self):
        metadata = nested_metadata(12)
        first = canonical_json(metadata)
        self.assertEqual(first, canonical_json(metadata))
        self.assertNotIn(b"\\u", first)
        self.assertIn("数据".encode("utf-8"), first)
        self.assertIn("🚀".encode("utf-8"), first)
        decoded = json.loads(first.decode("utf-8"))
        self.assertEqual(canonical_json(decoded), first)
        self.assertEqual(canonical_json(dict(reversed(list(metadata.items())))), first)
        depth = 0
        node = decoded
        while isinstance(node, dict) and "child" in node:
            depth += 1
            node = node["child"]
        self.assertEqual(depth, 12)
        self.assertEqual(node["kind"], "leaf")
        self.assertIsNone(node["flags"]["absent"])

    def test_ordered_event_array_survives_serialization(self):
        events = ordered_events(200)
        payload = canonical_json(events)
        parsed = json.loads(payload.decode("utf-8"))
        self.assertEqual(parsed, events)
        self.assertEqual(canonical_json(parsed), payload)
        self.assertEqual([event["sequence"] for event in parsed], list(range(200)))
        self.assertEqual([event["kind"] for event in parsed][:4],
                         ["progress", "warning", "result", "progress"])
        self.assertNotEqual([event["sequence"] for event in parsed],
                            [event["sequence"] for event in reversed(parsed)])

    def test_multibyte_text_reassembles_across_unicode_boundaries(self):
        text = multibyte_text(80)
        data = text.encode("utf-8")
        manifest = PayloadManifest.build([("notes/说明.txt", data)],
                                         patterns={"notes/说明.txt": (1, 3, 5, 7, 11)})
        entry = manifest.entries[0]
        chunks = payload_chunks(entry, data)
        self.assertGreater(len(chunks), 100)
        splits_inside_character = 0
        for _, block in chunks:
            try:
                block.decode("utf-8")
            except UnicodeDecodeError:
                splits_inside_character += 1
        self.assertGreater(splits_inside_character, 0)
        rebuilt = reassemble_entry(entry, chunks)
        self.assertEqual(rebuilt, data)
        self.assertEqual(rebuilt.decode("utf-8"), text)
        self.assertEqual(sha256(rebuilt).hexdigest(), entry.digest)
        self.assertEqual(manifest.digest, sha256(data).hexdigest())

    def test_multi_entry_manifest_is_consistent_and_byte_exact(self):
        entries = composite_entries()
        manifest = PayloadManifest.build(entries, patterns=COMPOSITE_PATTERNS)
        rebuilt = PayloadManifest.build(entries, patterns=COMPOSITE_PATTERNS)
        self.assertEqual(manifest.serialize(), rebuilt.serialize())
        self.assertEqual(manifest.digest, sha256(b"".join(data for _, data in entries)).hexdigest())
        self.assertEqual(manifest.size, sum(len(data) for _, data in entries))
        parsed = PayloadManifest.from_bytes(manifest.serialize())
        self.assertEqual(parsed.serialize(), manifest.serialize())
        self.assertEqual([entry.name for entry in parsed.entries], [name for name, _ in entries])
        self.assertIn("说明".encode("utf-8"), manifest.serialize())
        self.assertEqual(json.loads(manifest.serialize().decode("utf-8"))["schema"],
                         "rovewire.artifact.manifest/1")
        received = {entry.name: payload_chunks(entry, data)
                    for entry, (_, data) in zip(manifest.entries, entries)}
        self.assertEqual(reassemble_artifact(manifest, received),
                         b"".join(data for _, data in entries))
        for entry, (_, data) in zip(manifest.entries, entries):
            coverage = [(chunk.offset, chunk.offset + chunk.length) for chunk in entry.chunks]
            self.assertEqual(coverage[0][0], 0)
            self.assertEqual(coverage[-1][1], entry.size)
            for previous, following in zip(coverage, coverage[1:]):
                self.assertEqual(previous[1], following[0])
            self.assertEqual(sum(chunk.length for chunk in entry.chunks), entry.size)
            self.assertEqual(entry.digest, sha256(data).hexdigest())

    def test_every_byte_boundary_reassembles_the_same_text(self):
        text = multibyte_text(4)
        data = text.encode("utf-8")
        for pattern in ((1,), (2,), (3,), (5,), (64,), (65536 - 1, 13)):
            with self.subTest(pattern=pattern):
                manifest = PayloadManifest.build([("notes.txt", data)],
                                                 patterns={"notes.txt": pattern})
                entry = manifest.entries[0]
                self.assertEqual(reassemble_entry(entry, payload_chunks(entry, data)), data)
                self.assertEqual([end for _, _, end in split_ranges(len(data), pattern)][-1], len(data))

    def test_chunk_reassembly_rejects_missing_duplicate_and_tampered_chunks(self):
        data = bytes(range(256)) * 31 + b"end"
        manifest = PayloadManifest.build([("body.bin", data)],
                                         patterns={"body.bin": (4093, 1, 777)})
        entry = manifest.entries[0]
        chunks = payload_chunks(entry, data)
        self.assertGreaterEqual(len(chunks), 3)
        for received, message in [
            (chunks[:1] + chunks[2:], "missing chunk"),
            (chunks + [chunks[1]], "duplicate chunk"),
            (chunks + [(len(chunks), b"x")], "unexpected chunk"),
            (chunks[:1] + [(chunks[1][0], chunks[1][1][:-1])] + chunks[2:], "invalid chunk length"),
            (chunks[:1] + [(chunks[1][0], bytes([chunks[1][1][0] ^ 1]) + chunks[1][1][1:])] + chunks[2:],
             "chunk digest mismatch"),
        ]:
            with self.subTest(message=message):
                with self.assertRaisesRegex(ManifestError, message):
                    reassemble_entry(entry, received)
        with self.assertRaisesRegex(ManifestError, "missing entry"):
            reassemble_artifact(manifest, {})

    def test_manifest_rejects_gapped_overlapping_and_inconsistent_layouts(self):
        document = PayloadManifest.build([("body.bin", bytes(range(256)) * 8)],
                                         patterns={"body.bin": (512, 256)}).document()
        for mutation, message in [
            (lambda chunks: [{**chunks[0], "offset": 1}, *chunks[1:]], "invalid chunk layout"),
            (lambda chunks: [{**chunks[0], "length": chunks[0]["length"] - 1}, *chunks[1:]],
             "invalid chunk layout"),
            (lambda chunks: [chunks[0], {**chunks[1], "index": 9}, *chunks[2:]], "invalid chunk layout"),
            (lambda chunks: [{**chunks[0], "sha256": "0" * 64}, *chunks[1:]], None),
            (lambda chunks: [{**chunks[0], "index": -1}, *chunks[1:]], "invalid manifest chunk"),
        ]:
            with self.subTest(message=message):
                altered = json.loads(json.dumps(document))
                altered["entries"][0]["chunks"] = mutation(altered["entries"][0]["chunks"])
                if message is None:
                    parsed = PayloadManifest.from_document(altered)
                    self.assertEqual(parsed.entries[0].chunks[0].digest, "0" * 64)
                else:
                    with self.assertRaisesRegex(ManifestError, message):
                        PayloadManifest.from_document(altered)

    def test_manifest_identity_fields_are_validated(self):
        document = PayloadManifest.build(composite_entries(), patterns=COMPOSITE_PATTERNS).document()
        for mutation, message in [
            (lambda value: value.update(size=value["size"] + 1), "manifest length mismatch"),
            (lambda value: value.update(sha256="z" * 64), "invalid manifest document"),
            (lambda value: value.update(schema="other/1"), "invalid manifest schema"),
            (lambda value: value["entries"][0].update(name=value["entries"][1]["name"]),
             "duplicate entry name"),
            (lambda value: value["entries"][0].update(size=-1), "invalid manifest entry"),
        ]:
            with self.subTest(message=message):
                altered = json.loads(json.dumps(document))
                mutation(altered)
                with self.assertRaisesRegex(ManifestError, message):
                    PayloadManifest.from_document(altered)
        with self.assertRaisesRegex(ManifestError, "invalid manifest encoding"):
            PayloadManifest.from_bytes(b"{not json")
        with self.assertRaisesRegex(ValueError, "duplicate entry name"):
            PayloadManifest.build([("same", b"a"), ("same", b"b")])
        with self.assertRaisesRegex(ValueError, "invalid entry name"):
            PayloadManifest.build([("", b"a")])


if __name__ == "__main__":
    unittest.main()
