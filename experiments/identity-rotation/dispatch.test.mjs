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

const worker = fileURLToPath(new URL("../authorization/relay_worker.py", import.meta.url));
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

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
      receiver.apply(rotated, sign(null, bindingBytes(rotated), privateKey));
      assert.throws(() => dispatch(a), /membership unavailable/);
      assert.equal(dispatch(rotated), receipt);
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
