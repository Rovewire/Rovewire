"""Validate the v1 record draft against fixtures the campaign already trusts.

The draft is only useful if a receipt rendered from it is the receipt the
authorization fixture emits. These tests read the schema file itself, so the
enumerations and bounds under test are the published ones, and compare them
with lookup-receipts-v1.json and the live worker output.
"""

import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

from json_schema_lite import errors
from test_single_use import (ACCEPTANCE_WINDOW, REPLAY_RETENTION, InvalidAcceptanceDeadline,
                             validate_acceptance_deadline)


ROOT = Path(__file__).resolve().parents[2]
DRAFT = ROOT / "docs" / "schemas" / "task-attempt-event-v1.json"
EXAMPLES = Path(__file__).with_name("schema-examples-v1.json")
LOOKUP = Path(__file__).with_name("lookup-receipts-v1.json")
RELAY = Path(__file__).with_name("relay_worker.py")

# lookup-receipts-v1.json names one canonical state per receipt kind.
RECEIPT_STATES = {
    "success": ("exited", 0),
    "failure": ("exited", 17),
    "cooperativeStopExit": ("exited", 125),
    "signal": ("exited", -9),
    "running": ("running", None),
    "uncertain": ("outcome_unknown", None),
    "denied": ("dispatch_denied", None),
}
WIRE_STATES = ("running", "outcome_unknown", "dispatch_denied")


def draft():
    return json.loads(DRAFT.read_text(encoding="utf-8"))


def check(record, definition, root=None):
    root = root if root is not None else draft()
    return errors(record, {"$ref": f"#/$defs/{definition}"}, root)


def parse_receipt(text, root):
    """Parse one wire receipt with the published grammar and exit-code bounds."""
    if re.fullmatch(root["$defs"]["ReceiptWire"]["pattern"], text) is None:
        raise ValueError("receipt does not match the published grammar")
    task, token = text.split(" ")
    if token in WIRE_STATES:
        record = {"state": token, "exit_code": None}
    else:
        code = int(token)
        low, high = root["$defs"]["ReceiptWire"]["x-exit-code-range"]
        if root["$defs"]["ExitCode"]["minimum"] != low or root["$defs"]["ExitCode"]["maximum"] != high:
            raise ValueError("receipt bounds disagree with the exit-code record")
        if not low <= code <= high:
            raise ValueError("exit code outside the signed 32-bit range")
        record = {"state": "exited", "exit_code": code}
    record.update({"schema": "roverire.receipt.v1", "task_id": task, "attempt_id": None,
                   "request_id": None})
    return record


class SchemaDraftTest(unittest.TestCase):
    def setUp(self):
        self.root = draft()

    def test_examples_validate_against_the_draft(self):
        for example in json.loads(EXAMPLES.read_text(encoding="utf-8"))["valid"]:
            with self.subTest(definition=example["def"]):
                self.assertEqual(check(example["record"], example["def"]), [])

    def test_invalid_examples_are_rejected(self):
        for example in json.loads(EXAMPLES.read_text(encoding="utf-8"))["invalid"]:
            with self.subTest(definition=example["def"], why=example["why"]):
                self.assertNotEqual(check(example["record"], example["def"]), [])

    def test_lookup_receipts_v1_aligns_with_the_receipt_definitions(self):
        fixture = json.loads(LOOKUP.read_text(encoding="utf-8"))
        self.assertEqual(set(fixture["receipts"]), set(RECEIPT_STATES))
        for kind, text in fixture["receipts"].items():
            with self.subTest(kind=kind):
                record = parse_receipt(text, self.root)
                self.assertEqual((record["state"], record["exit_code"]), RECEIPT_STATES[kind])
                self.assertEqual(check(record, "Receipt"), [])
        for text in fixture["invalidReceipts"]:
            with self.subTest(invalid=text), self.assertRaises(ValueError):
                parse_receipt(text, self.root)

    def test_exit_code_bounds_match_the_wire_grammar(self):
        bounds = self.root["$defs"]["ExitCode"]
        self.assertEqual((bounds["minimum"], bounds["maximum"]), (-2 ** 31, 2 ** 31 - 1))
        task = "f7d1fac3-7e81-41fd-afeb-b47daf02639e"
        for code in (bounds["minimum"], bounds["maximum"]):
            self.assertEqual(parse_receipt(f"{task} {code}", self.root)["exit_code"], code)
        for code in (bounds["minimum"] - 1, bounds["maximum"] + 1):
            with self.subTest(code=code), self.assertRaises(ValueError):
                parse_receipt(f"{task} {code}", self.root)

    def test_enumerations_match_the_observed_wire_vocabulary(self):
        definitions = self.root["$defs"]
        self.assertEqual(set(definitions["ReceiptState"]["enum"]),
                         {"exited", "running", "outcome_unknown", "dispatch_denied"})
        self.assertEqual(set(definitions["EventKind"]["enum"]),
                         {"accepted", "started", "exited", "dispatch_denied", "outcome_unknown"})
        self.assertEqual(definitions["TaskState"]["enum"], definitions["AttemptState"]["enum"])
        self.assertEqual(definitions["Cursor"]["minimum"], 1)
        window = self.root["x-acceptance-window-seconds"]
        validate_acceptance_deadline(1000 + window, 1000)
        with self.assertRaises(InvalidAcceptanceDeadline):
            validate_acceptance_deadline(1001 + window, 1000)

    def test_retention_annotations_match_the_fixture(self):
        self.assertEqual(self.root["x-acceptance-window-seconds"], ACCEPTANCE_WINDOW)
        self.assertEqual(self.root["x-cancellation-retention-seconds"], REPLAY_RETENTION)

    def test_recovery_event_carries_no_exit_code(self):
        record = {"schema": "roverire.event.v1", "cursor": 3,
                  "task_id": "f7d1fac3-7e81-41fd-afeb-b47daf02639e",
                  "attempt_id": "2f1c6a48-9c3b-4f0e-8a57-1d6b0f5e7c11",
                  "request_id": "build-report", "kind": "outcome_unknown", "at": 1000,
                  "deadline": 1300, "exit_code": None}
        self.assertEqual(check(record, "Event"), [])
        self.assertNotEqual(check({**record, "exit_code": 0}, "Event"), [])

    def test_live_worker_events_and_receipt_validate(self):
        with tempfile.TemporaryDirectory() as directory:
            def relay(*arguments):
                return subprocess.check_output(
                    [sys.executable, "-B", str(RELAY), directory, *arguments],
                    text=True, timeout=30).strip()

            relay("init", "owner")
            relay("grant", "owner")
            task, code = relay("submit", "owner", "request").split()
            self.assertEqual(code, "0")
            events = json.loads(relay("events", "owner", "request", "0"))
            self.assertEqual([event["kind"] for event in events],
                             ["accepted", "started", "exited"])
            self.assertEqual([event["cursor"] for event in events], [1, 2, 3])
            self.assertEqual(check(events, "EventWireList"), [])
            for event in events:
                self.assertIn(event["kind"], self.root["$defs"]["EventKind"]["enum"])
            receipt = relay("lookup", "owner", "request")
            self.assertEqual(receipt, f"{task} {code}")
            self.assertEqual(check(receipt, "ReceiptWire"), [])
            record = parse_receipt(receipt, self.root)
            self.assertEqual(check(record, "Receipt"), [])


if __name__ == "__main__":
    unittest.main()
