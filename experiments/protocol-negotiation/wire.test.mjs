import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const binary = process.env.ROVEWIRE_NEGOTIATOR;
assert.ok(binary, "Set ROVEWIRE_NEGOTIATOR to the compiled protocol-negotiation executable");
const vectors = ["vectors.json", "unicode-offers.json"].flatMap(file =>
  JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"))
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

for (const { name, hello, supported, expect } of vectors) {
  test(name, () => {
    const result = exchange(frame(Buffer.from(JSON.stringify(hello))), supported);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.readUInt32BE(), result.stdout.length - 4);
    assert.deepEqual(JSON.parse(result.stdout.subarray(4)), expect);
  });
}

for (const [name, input] of [
  ["truncated header", Buffer.alloc(3)],
  ["truncated payload", frame(Buffer.from("abc")).subarray(0, 6)],
  ["oversize declaration", Buffer.from([0, 0, 0x40, 1])],
]) {
  test(name, () => {
    const result = exchange(input);
    assert.notEqual(result.status, null);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout.length, 0);
  });
}

test("validate UTF-8 in ignored extension fields", () => {
  const prefix = Buffer.from('{"revision":"1","required":[],"optional":[],"extension":"');
  for (const [bytes, expected] of [
    [Buffer.from("é"), ["accepted", []]],
    [Buffer.from([0xff]), ["invalid_hello"]],
  ]) {
    const result = exchange(frame(Buffer.concat([prefix, bytes, Buffer.from('"}')])));
    assert.equal(result.status, 0);
    assert.deepEqual(result.stdout, frame(Buffer.from(JSON.stringify(expected))));
  }
});
