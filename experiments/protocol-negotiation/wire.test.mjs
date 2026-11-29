import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const binary = process.env.ROVEWIRE_NEGOTIATOR;
assert.ok(binary, "Set ROVEWIRE_NEGOTIATOR to the compiled protocol-negotiation executable");
const vectors = ["vectors.json", "unicode-offers.json"].flatMap(file =>
  JSON.parse(readFileSync(new URL(`../../crates/protocol/fixtures/${file}`, import.meta.url), "utf8"))
);

function frame(payload) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

function exchange(input, supported = []) {
  const run = spawnSync(binary, supported, { input, timeout: 5000 });
  if (run.error) throw run.error;
  return run;
}

function expectReply(payload, supported, expected) {
  const result = exchange(frame(payload), supported);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.readUInt32BE(), result.stdout.length - 4);
  assert.deepEqual(JSON.parse(result.stdout.subarray(4)), expected);
}

for (const { name, hello, supported, expect } of vectors) {
  test(name, () => expectReply(Buffer.from(JSON.stringify(hello)), supported, expect));
}

const unicodeHello = Buffer.from(JSON.stringify({ revision: "1", required: ["璁＄畻"], optional: [] }));
const maximumHello = Buffer.concat([unicodeHello, Buffer.alloc(16_384 - unicodeHello.length, 0x20)]);

test("accept a multibyte offer at the byte limit", () => {
  expectReply(maximumHello, ["璁＄畻"], ["accepted", ["璁＄畻"]]);
});

for (const [field, value] of Object.entries({ revision: '"1"', required: "[]", optional: "[]" })) {
  test(`reject duplicate ${field} in the encoded object`, () => {
    const raw = `{"revision":"1","required":[],"optional":[],"${field}":${value}}`;
    expectReply(Buffer.from(raw), [], ["invalid_hello"]);
  });
}

test("return a framed rejection for an empty JSON body", () => {
  expectReply(Buffer.alloc(0), [], ["invalid_hello"]);
});

test("require valid UTF-8 in ignored extension fields", () => {
  const prefix = Buffer.from('{"revision":"1","required":[],"optional":[],"extension":"');
  const suffix = Buffer.from('"}');
  for (const [extension, expected] of [
    [Buffer.from("é"), ["accepted", []]],
    [Buffer.from([0xff]), ["invalid_hello"]],
  ]) {
    const result = exchange(frame(Buffer.concat([prefix, extension, suffix])));
    assert.equal(result.status, 0);
    assert.deepEqual(result.stdout, frame(Buffer.from(JSON.stringify(expected))));
  }
});

const validFrame = frame(unicodeHello);
for (const [name, input] of [
  ["valid hello followed by one byte", Buffer.concat([validFrame, Buffer.from([0])])],
  ["two valid hellos on one stream", Buffer.concat([validFrame, validFrame])],
  ["truncated header", Buffer.alloc(3)],
  ["truncated payload", frame(Buffer.from("abc")).subarray(0, 6)],
  ["oversize declaration", Buffer.from([0, 0, 0x40, 1])],
  ["complete multibyte offer one byte over the limit", frame(Buffer.concat([maximumHello, Buffer.from(" ")]))],
]) {
  test(name, () => {
    const result = exchange(input);
    assert.notEqual(result.status, null);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout.length, 0);
  });
}
