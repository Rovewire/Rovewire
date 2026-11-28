import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function negotiate(hello, supported) {
  if (!hello || typeof hello.revision !== "string" || !hello.revision.length || !Array.isArray(hello.required) || !Array.isArray(hello.optional)) {
    return ["invalid_hello"];
  }
  const offered = [...hello.required, ...hello.optional];
  if (offered.some(name => typeof name !== "string" || !name.length) ||
      new Set(offered).size !== offered.length) return ["invalid_hello"];
  if (hello.revision !== "1") return ["unsupported_revision"];
  const missing = hello.required.find(name => !supported.includes(name));
  if (missing !== undefined) return ["unsupported_feature", missing];
  return ["accepted", offered.filter(name => supported.includes(name))];
}

const vectors = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));
for (const {name, hello, supported, expect} of vectors) {
  test(name, () => assert.deepEqual(negotiate(hello, supported), expect));
}
