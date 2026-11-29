import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bindingBytes, OwnerBindings, removalBytes } from "./bindings.mjs";
import { restoreBindings } from "./restore.mjs";
import { DatabaseSync } from "node:sqlite";

const worker = fileURLToPath(new URL("../authorization/relay_worker.py", import.meta.url));
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

test("a removal delivered during recovery persists in the active store", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-active-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("./relay-fixture.mjs", import.meta.url));
  const peer = randomBytes(32).toString("hex");
  const invokeAs = (key, operation, ...args) => execFileSync(process.execPath,
    [adapter, dir, operation, key, ...args], { encoding: "utf8", timeout: 15000 }).trim();
  const invoke = (operation, ...args) => invokeAs(peer, operation, ...args);
  const retained = randomBytes(32).toString("hex");
  invoke("init");
  invokeAs(retained, "enroll-control");
  invoke("snapshot");
  const envelope = invoke("sign-removal");
  invoke("restore");
  assert.equal(invoke("receive-removal", envelope), "applied");
  const node = readFileSync(join(dir, "node-id"), "utf8");
  for (const [filename, expected] of [["restored.sqlite", 1], ["identity.sqlite", 0]]) {
    const db = new DatabaseSync(join(dir, filename), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM removed_nodes WHERE node = ?").get(node).n, expected);
    } finally {
      db.close();
    }
  }
  assert.equal(invoke("submit", "pending-recovery"), "denied");
  assert.equal(existsSync(join(dir, "starts")), false);
  invoke("reconcile");
  assert.equal(invoke("submit", "after-recovery"), "denied");
  const receipt = invokeAs(retained, "submit", "after-recovery");
  assert.equal(receipt, readFileSync(join(dir, "starts"), "utf8").trim() + " 0");
});

test("invalid removal returns a denial and preserves the member's receipt", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-removal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("./relay-fixture.mjs", import.meta.url));
  const key = randomBytes(32).toString("hex");
  const invoke = (operation, ...args) => execFileSync(process.execPath,
    [adapter, dir, operation, key, ...args], { encoding: "utf8", timeout: 15000 }).trim();
  invoke("init");
  invoke("grant");
  const receipt = invoke("submit", "build");
  assert.match(receipt, /^[a-f0-9-]{36} 0$/);
  const signed = invoke("sign-removal");
  const altered = Buffer.from(signed, "base64");
  altered[altered.length - 1] ^= 1;
  assert.equal(invoke("receive-removal", altered.toString("base64")), "denied");
  assert.equal(invoke("lookup", "build"), receipt);
  assert.equal(invoke("receive-removal", signed), "applied");
  assert.equal(invoke("lookup", "build"), "denied");
  const reloaded = invoke("reload-removal");
  assert.equal(reloaded, signed);
  assert.equal(invoke("receive-removal", reloaded), "applied");
  assert.equal(invoke("lookup", "build"), "denied");
});

test("restored membership gates actual worker starts with independently valid grants", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = () => randomBytes(32).toString("hex");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const nodes = [0, 1].map(() => ({ nodeId: id(), revision: 1, previousKey: null, nextKey: id() }));
  const [a, b] = nodes;
  const source = join(dir, "source.sqlite");
  const snapshot = join(dir, "snapshot.sqlite");
  const destination = join(dir, "worker.sqlite");
  const manage = (nodeId, operation, ...args) => execFileSync(python, [
    "-B", worker, join(dir, nodeId), operation, nodeId, ...args,
  ], { encoding: "utf8", timeout: 15000 }).trim();
  const initial = new OwnerBindings(publicKey, source);
  try {
    for (const node of nodes) {
      initial.apply(node, sign(null, bindingBytes(node), privateKey));
      mkdirSync(join(dir, node.nodeId));
      manage(node.nodeId, "init");
      manage(node.nodeId, "grant");
    }
  } finally {
    initial.close();
  }
  copyFileSync(source, snapshot);
  const authority = new OwnerBindings(publicKey, source);
  const removal = sign(null, removalBytes(b.nodeId), privateKey);
  try {
    authority.recordRemoval(b.nodeId, removal);
    const challenge = await restoreBindings(publicKey, snapshot, destination);
    const receiver = new OwnerBindings(publicKey, destination);
    try {
      const dispatch = node => receiver.dispatchSync(node.nextKey,
        nodeId => manage(nodeId, "submit", "restore-check"));
      for (const node of nodes) assert.throws(() => dispatch(node), /membership unavailable/);
      receiver.recordRemoval(b.nodeId, removal);
      receiver.completeRecovery(sign(null, authority.checkpointBytes(challenge), privateKey));
      assert.throws(() => dispatch(b), /membership unavailable/);
      const receipt = dispatch(a);
      assert.match(receipt, /^[a-f0-9-]{36} 0$/);
      const rotated = { ...a, previousKey: a.nextKey, nextKey: id(), revision: 2 };
      const observer = new OwnerBindings(publicKey, destination, { readOnly: true });
      try {
        const lookup = key => observer.dispatchSync(key, nodeId => manage(nodeId, "lookup", "restore-check"));
        assert.equal(lookup(a.nextKey), receipt);
        receiver.apply(rotated, sign(null, bindingBytes(rotated), privateKey));
        assert.throws(() => lookup(a.nextKey), /membership unavailable/);
        assert.equal(lookup(rotated.nextKey), receipt);
        assert.throws(() => dispatch(a), /membership unavailable/);
        assert.equal(dispatch(rotated), receipt);
      } finally {
        observer.close();
      }
      assert.deepEqual(readFileSync(join(dir, a.nodeId, "starts"), "utf8").trim().split(/\r?\n/),
        [receipt.split(" ")[0]]);
      assert.equal(existsSync(join(dir, b.nodeId, "starts")), false);
    } finally {
      receiver.close();
    }
  } finally {
    authority.close();
  }
});

test("an observer reads during dispatch and loses access after removal", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-observer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const filename = join(dir, "identity.sqlite");
  const writer = new OwnerBindings(publicKey, filename);
  const record = {
    nodeId: randomBytes(32).toString("hex"), nextKey: randomBytes(32).toString("hex"),
    previousKey: null, revision: 1,
  };
  const observe = () => {
    const reader = new OwnerBindings(publicKey, filename, { readOnly: true });
    try {
      return reader.dispatchSync(record.nextKey, node => node);
    } finally {
      reader.close();
    }
  };
  try {
    writer.apply(record, sign(null, bindingBytes(record), privateKey));
    writer.dispatchSync(record.nextKey, () => assert.equal(observe(), record.nodeId));
    writer.recordRemoval(record.nodeId, sign(null, removalBytes(record.nodeId), privateKey));
    assert.throws(observe, /membership unavailable/);
  } finally {
    writer.close();
  }
});

test("signed membership expiry gates a worker with an unused task grant", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-membership-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const owner = generateKeyPairSync("ed25519");
  const key = () => randomBytes(32).toString("hex");
  const first = { nodeId: key(), revision: 1, previousKey: null, nextKey: key(), expiresAt: 100 };
  const rotated = { nodeId: first.nodeId, revision: 2, previousKey: first.nextKey, nextKey: key() };
  const signed = binding => sign(null, bindingBytes(binding), owner.privateKey);
  const store = new OwnerBindings(owner.publicKey);
  const invoke = op => execFileSync(python, ["-B", worker, dir, op, first.nodeId, ...(op === "submit" ? ["job"] : [])],
    { encoding: "utf8" }).trim();
  try {
    invoke("init");
    invoke("grant");
    assert.throws(() => store.apply({ ...first, expiresAt: 101 }, signed(first)), /signature/);
    store.apply(first, signed(first));
    store.apply(rotated, signed(rotated));
    const clock = t.mock.method(Date, "now", () => 99000);
    assert.equal(store.dispatchSync(rotated.nextKey, (_node, deadline) => deadline), 100);
    clock.mock.mockImplementation(() => 100000);
    assert.throws(() => store.dispatchSync(rotated.nextKey, () => invoke("submit")), /membership unavailable/);
    assert.equal(existsSync(join(dir, "starts")), false);
    const renewed = { ...rotated, revision: 3, previousKey: rotated.nextKey, nextKey: key(), expiresAt: 200 };
    store.apply(renewed, signed(renewed));
    const receipt = store.dispatchSync(renewed.nextKey, () => invoke("submit"));
    assert.equal(receipt, readFileSync(join(dir, "starts"), "utf8").trim() + " 0");
  } finally {
    store.close();
  }
});

test("a worker database from another membership domain stays inactive", t => {
  const root = mkdtempSync(join(tmpdir(), "rovewire-domain-restore-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("./relay-fixture.mjs", import.meta.url));
  const peer = randomBytes(32).toString("hex");
  const run = (dir, op, ...args) => execFileSync(process.execPath,
    [adapter, dir, op, peer, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const source = join(root, "source");
  const destination = join(root, "destination");
  for (const dir of [source, destination]) {
    mkdirSync(dir);
    run(dir, "init");
    run(dir, "grant");
  }
  const database = join(destination, "worker.sqlite");
  const original = join(root, "original.sqlite");
  copyFileSync(database, original);
  copyFileSync(join(source, "worker.sqlite"), database);
  assert.throws(() => run(destination, "submit", "restore-check"), /different membership owner/);
  assert.equal(existsSync(join(destination, "starts")), false);
  copyFileSync(original, database);
  const receipt = run(destination, "submit", "restore-check");
  assert.equal(receipt, readFileSync(join(destination, "starts"), "utf8").trim() + " 0");
});

test("rotating a paired key preserves one worker grant and retires the previous key", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-rotated-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("./relay-fixture.mjs", import.meta.url));
  const invoke = (operation, key, ...args) => execFileSync(process.execPath,
    [adapter, dir, operation, key, ...args], { encoding: "utf8", timeout: 15000 }).trim();
  const oldKey = randomBytes(32).toString("hex");
  const newKey = randomBytes(32).toString("hex");
  invoke("init", oldKey);
  invoke("grant", oldKey);
  invoke("rotate", newKey, oldKey);
  assert.equal(invoke("submit", oldKey, "build"), "denied");
  assert.equal(existsSync(join(dir, "starts")), false);
  const receipt = invoke("submit", newKey, "build");
  const starts = () => readFileSync(join(dir, "starts"), "utf8").trim().split(/\r?\n/);
  assert.equal(receipt, starts()[0] + " 0");
  assert.equal(invoke("lookup", oldKey, "build"), "denied");
  assert.equal(invoke("lookup", newKey, "build"), receipt);
  assert.equal(invoke("submit", newKey, "build"), receipt);
  assert.equal(starts().length, 1);
});
