import { restoreBindings } from './restore.mjs';
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("a restored store remains unavailable until it matches a fresh owner checkpoint", async t => {
  let source;
  const dir = mkdtempSync(join(tmpdir(), "rovewire-checkpoint-"));
  t.after(() => {
    source?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const db = join(dir, "owner.sqlite");
  const backup = join(dir, "restored.sqlite");
  const id = () => randomBytes(32).toString("hex");
  const enroll = () => ({ nodeId: id(), revision: 1, previousKey: null, nextKey: id() });
  const [a, b] = [enroll(), enroll()];
  const initial = new OwnerBindings(publicKey, db);
  try {
    for (const item of [a, b]) initial.apply(item, sign(null, bindingBytes(item), privateKey));
  } finally {
    initial.close();
  }
  copyFileSync(db, backup);
  source = new OwnerBindings(publicKey, db);
  const removal = sign(null, removalBytes(b.nodeId), privateKey);
  source.recordRemoval(b.nodeId, removal);
  const incoming = join(dir, "incoming");
  mkdirSync(incoming);
  const destination = join(incoming, "imported.sqlite");
  const replacementOwner = generateKeyPairSync("ed25519");
  await assert.rejects(restoreBindings(replacementOwner.publicKey, backup, destination), /different owner/);
  assert.deepEqual(readdirSync(incoming), []);
  const imports = await Promise.allSettled([
    restoreBindings(publicKey, backup, destination),
    restoreBindings(publicKey, backup, destination),
  ]);
  const published = imports.filter(result => result.status === "fulfilled");
  const refused = imports.filter(result => result.status === "rejected");
  assert.equal(published.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.code, "EEXIST");
  const challenge = published[0].value;
  await assert.rejects(restoreBindings(publicKey, backup, destination), { code: "EEXIST" });
  const restored = new OwnerBindings(publicKey, destination);

  try {

    assert.equal(restored.matchesPeer(a.nodeId, a.nextKey), false);
    assert.throws(() => restored.checkpointBytes(challenge), /awaiting recovery/);
  } finally {
    restored.close();
  }
  const reopened = new OwnerBindings(publicKey, destination);
  try {
    assert.equal(reopened.matchesPeer(b.nodeId, b.nextKey), false);
    const proof = sign(null, source.checkpointBytes(challenge), privateKey);
    assert.throws(() => reopened.completeRecovery(proof), /checkpoint mismatch/);
    reopened.recordRemoval(b.nodeId, removal);
    assert.throws(() => reopened.completeRecovery(sign(null, source.checkpointBytes(id()), privateKey)), /mismatch/);
    assert.equal(reopened.matchesPeer(a.nodeId, a.nextKey), false);
    const replacementProof = sign(null, source.checkpointBytes(challenge), replacementOwner.privateKey);
    assert.throws(() => reopened.completeRecovery(replacementProof), /checkpoint mismatch/);
    assert.equal(reopened.matchesPeer(a.nodeId, a.nextKey), false);
    reopened.completeRecovery(proof);
    assert.equal(reopened.matchesPeer(a.nodeId, a.nextKey), true);
    assert.equal(reopened.matchesPeer(b.nodeId, b.nextKey), false);
    assert.throws(() => reopened.completeRecovery(proof), /No pending recovery/);
  } finally {
    reopened.close();
  }
});
