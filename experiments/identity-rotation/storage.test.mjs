import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindingBytes, removalBytes, OwnerBindings } from "./bindings.mjs";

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

test("owner removal persists across reopen and dominates late enrollment", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-removal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "bindings.sqlite");
  const owner = generateKeyPairSync("ed25519");
  const outsider = generateKeyPairSync("ed25519");
  const id = () => randomBytes(32).toString("hex");
  const enroll = () => ({ nodeId: id(), revision: 1, previousKey: null, nextKey: id() });
  const [a, b, late] = [enroll(), enroll(), enroll()];
  const signed = record => sign(null, bindingBytes(record), owner.privateKey);
  const removal = node => sign(null, removalBytes(node), owner.privateKey);
  const store = new OwnerBindings(owner.publicKey, filename);
  try {
    for (const record of [a, b]) store.apply(record, signed(record));
    assert.throws(() => store.recordRemoval(b.nodeId, sign(null, removalBytes(b.nodeId), outsider.privateKey)), /signature/);
    assert.equal(store.matchesPeer(b.nodeId, b.nextKey), true);
    store.recordRemoval(b.nodeId, removal(b.nodeId));
    store.recordRemoval(late.nodeId, removal(late.nodeId));
  } finally {
    store.close();
  }
  const restored = new OwnerBindings(owner.publicKey, filename);
  try {
    restored.recordRemoval(b.nodeId, removal(b.nodeId));
    assert.equal(restored.matchesPeer(a.nodeId, a.nextKey), true);
    assert.equal(restored.matchesPeer(b.nodeId, b.nextKey), false);
    assert.throws(() => restored.apply(late, signed(late)), /membership removed/);
    const rotate = { ...b, previousKey: b.nextKey, revision: 2, nextKey: id() };
    assert.throws(() => restored.apply(rotate, signed(rotate)), /membership removed/);
  } finally {
    restored.close();
  }
});

test("a pre-removal backup requires independently retained removal evidence", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = join(dir, "live.sqlite");
  const backup = join(dir, "backup.sqlite");
  const recovered = join(dir, "recovered.sqlite");
  const evidence = join(dir, "owner-removal.json");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = () => randomBytes(32).toString("hex");
  const enroll = () => ({ nodeId: id(), revision: 1, previousKey: null, nextKey: id() });
  const a = enroll();
  const b = enroll();

  const initial = new OwnerBindings(publicKey, live);
  try {
    for (const record of [a, b]) {
      initial.apply(record, sign(null, bindingBytes(record), privateKey));
    }
  } finally {
    initial.close();
  }
  copyFileSync(live, backup);

  const signature = sign(null, removalBytes(b.nodeId), privateKey);
  writeFileSync(evidence, JSON.stringify({ nodeId: b.nodeId, signature: signature.toString("base64") }));
  const current = new OwnerBindings(publicKey, live);
  try {
    current.recordRemoval(b.nodeId, signature);
    assert.equal(current.matchesPeer(b.nodeId, b.nextKey), false);
  } finally {
    current.close();
  }

  copyFileSync(backup, recovered);
  const restored = new OwnerBindings(publicKey, recovered);
  try {
    // Negative control: the backup alone predates the owner's removal.
    assert.equal(restored.matchesPeer(b.nodeId, b.nextKey), true);
    const record = JSON.parse(readFileSync(evidence, "utf8"));
    restored.recordRemoval(record.nodeId, Buffer.from(record.signature, "base64"));
  } finally {
    restored.close();
  }

  const verified = new OwnerBindings(publicKey, recovered);
  try {
    assert.equal(verified.matchesPeer(a.nodeId, a.nextKey), true);
    assert.equal(verified.matchesPeer(b.nodeId, b.nextKey), false);
  } finally {
    verified.close();
  }
});
