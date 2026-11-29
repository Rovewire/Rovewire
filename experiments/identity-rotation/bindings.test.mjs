import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";
import { bindingBytes, OwnerBindings } from "./bindings.mjs";

test("only an owner-authorized successor retains the paired node identity", () => {
  const owner = generateKeyPairSync("ed25519");
  const outsider = generateKeyPairSync("ed25519");
  const transport = () => generateKeyPairSync("ed25519").publicKey
    .export({ format: "jwk" }).x;
  const key = () => Buffer.from(transport(), "base64url").toString("hex");
  const bindings = new OwnerBindings(owner.publicKey);
  const nodeId = randomBytes(32).toString("hex");
  const first = { nodeId, revision: 1, previousKey: null, nextKey: key() };
  const second = { nodeId, revision: 2, previousKey: first.nextKey, nextKey: key() };
  const signature = (binding, signer = owner) => sign(null, bindingBytes(binding), signer.privateKey);

  bindings.apply(first, signature(first));
  assert.throws(() => bindings.apply(second, signature(second, outsider)), /owner signature/);
  assert.throws(() => bindings.apply({ ...second, nextKey: key() }, signature(second)), /owner signature/);
  assert.equal(bindings.matchesPeer(nodeId, first.nextKey), true);
  assert.equal(bindings.matchesPeer(nodeId, second.nextKey), false);

  bindings.apply(second, signature(second));
  assert.throws(() => bindings.apply(first, signature(first)), /revision/);
  assert.equal(bindings.matchesPeer(nodeId, first.nextKey), false);
  assert.equal(bindings.matchesPeer(nodeId, second.nextKey), true);
  const other = { ...first, nodeId: randomBytes(32).toString("hex"), nextKey: second.nextKey };
  assert.throws(() => bindings.apply(other, signature(other)), /already bound/);
});

test("binding fields require canonical scalar identifiers", () => {
  const key = "a".repeat(64);
  const binding = { nodeId: key, revision: 1, previousKey: null, nextKey: key };
  for (const value of [[key], key + "\n", key.toUpperCase()]) {
    assert.throws(() => bindingBytes({ ...binding, nodeId: value }), /Invalid binding/);
  }
});

test("the enrolled transport key cannot replace the missing owner signing key", t => {
  const owner = generateKeyPairSync("ed25519");
  const transport = generateKeyPairSync("ed25519");
  const store = new OwnerBindings(owner.publicKey);
  t.after(() => store.close());
  const first = {
    nodeId: randomBytes(32).toString("hex"), revision: 1, previousKey: null,
    nextKey: Buffer.from(transport.publicKey.export({ format: "jwk" }).x, "base64url").toString("hex"),
  };
  store.apply(first, sign(null, bindingBytes(first), owner.privateKey));
  const successor = { ...first, revision: 2, previousKey: first.nextKey, nextKey: randomBytes(32).toString("hex") };
  assert.throws(
    () => store.apply(successor, sign(null, bindingBytes(successor), transport.privateKey)),
    /owner signature/,
  );
  assert.equal(store.matchesPeer(first.nodeId, first.nextKey), true);
  assert.equal(store.matchesPeer(first.nodeId, successor.nextKey), false);
});
