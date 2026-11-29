import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bindingBytes, OwnerBindings } from "./bindings.mjs";

const cli = fileURLToPath(new URL("./pair-owner.mjs", import.meta.url));

test("pairing a replacement owner requires fresh enrollment in a separate store", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-repair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 5000 });
  function owner(name) {
    const keys = generateKeyPairSync("ed25519");
    const file = join(dir, name + ".pem");
    writeFileSync(file, keys.publicKey.export({ format: "pem", type: "spki" }));
    const fingerprint = invoke("fingerprint", file);
    assert.equal(fingerprint.status, 0, fingerprint.stderr);
    return { ...keys, file, pin: fingerprint.stdout.trim() };
  }
  function pair(identity, pin, db, error) {
    const result = invoke("pair", identity.file, pin, db);
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    if (error) assert.match(result.stderr, error);
  }

  const original = owner("original");
  const replacement = owner("replacement");
  const oldDb = join(dir, "original.sqlite");
  const newDb = join(dir, "replacement.sqlite");
  pair(original, original.pin, oldDb);
  const binding = { nodeId: randomBytes(32).toString("hex"), revision: 1,
    previousKey: null, nextKey: randomBytes(32).toString("hex") };
  const oldSignature = sign(null, bindingBytes(binding), original.privateKey);
  const oldStore = new OwnerBindings(original.publicKey, oldDb);
  try {
    oldStore.apply(binding, oldSignature);
  } finally {
    oldStore.close();
  }

  pair(replacement, replacement.pin, oldDb, /different owner/);
  pair(replacement, original.pin, newDb, /thumbprint mismatch/);
  assert.equal(existsSync(newDb), false);
  pair(replacement, replacement.pin, newDb);
  const fresh = new OwnerBindings(replacement.publicKey, newDb);
  try {
    assert.equal(fresh.matchesPeer(binding.nodeId, binding.nextKey), false);
    assert.throws(() => fresh.apply(binding, oldSignature), /signature/);
    assert.equal(fresh.matchesPeer(binding.nodeId, binding.nextKey), false);
    fresh.apply(binding, sign(null, bindingBytes(binding), replacement.privateKey));
    assert.equal(fresh.matchesPeer(binding.nodeId, binding.nextKey), true);
  } finally {
    fresh.close();
  }

  const preserved = new OwnerBindings(original.publicKey, oldDb, { readOnly: true });
  try {
    assert.equal(preserved.matchesPeer(binding.nodeId, binding.nextKey), true);
  } finally {
    preserved.close();
  }
});
