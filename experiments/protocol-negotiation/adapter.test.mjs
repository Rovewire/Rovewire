import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function validName(value) {
  return typeof value === "string" && value.length > 0 && value.isWellFormed();
}

function negotiate(hello, supported) {
  if (!hello || !validName(hello.revision) || !Array.isArray(hello.required) || !Array.isArray(hello.optional)) {
    return ["invalid_hello"];
  }
  const offered = [...hello.required, ...hello.optional];
  if (offered.some(name => !validName(name)) ||
      new Set(offered).size !== offered.length) return ["invalid_hello"];
  if (hello.revision !== "1") return ["unsupported_revision"];
  const missing = hello.required.find(name => !supported.includes(name));
  if (missing !== undefined) return ["unsupported_feature", missing];
  return ["accepted", offered.filter(name => supported.includes(name))];
}

const vectors = ["vectors.json", "unicode-offers.json"].flatMap(file =>
  JSON.parse(readFileSync(new URL(`../../crates/protocol/fixtures/${file}`, import.meta.url), "utf8"))
);
for (const {name, hello, supported, expect} of vectors) {
  test(name, () => assert.deepEqual(negotiate(hello, supported), expect));
}
