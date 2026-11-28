import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindingBytes, OwnerBindings } from "./bindings.mjs";

test("reopening preserves the owner and the last committed rotation", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-bindings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "bindings.sqlite");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = () => randomBytes(32).toString("hex");
  const first = { nodeId: id(), revision: 1, previousKey: null, nextKey: id() };
  const second = { ...first, revision: 2, previousKey: first.nextKey, nextKey: id() };
  const signature = binding => sign(null, bindingBytes(binding), privateKey);
  const original = new OwnerBindings(publicKey, filename);
  try {
    original.apply(first, signature(first));
    original.apply(second, signature(second));
  } finally {
    original.close();
  }
  assert.throws(() => new OwnerBindings(generateKeyPairSync("ed25519").publicKey, filename), /different owner/);
  const reopened = new OwnerBindings(publicKey, filename);
  try {
    assert.throws(() => reopened.apply(first, signature(first)), /revision/);
    assert.equal(reopened.matchesPeer(first.nodeId, first.nextKey), false);
    assert.equal(reopened.matchesPeer(first.nodeId, second.nextKey), true);
  } finally {
    reopened.close();
  }
});
