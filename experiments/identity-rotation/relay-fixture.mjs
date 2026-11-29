import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { applyDecision } from "../authorization/worker-decision.mjs";
import { restoreBindings } from "./restore.mjs";
import { bindingBytes, OwnerBindings, removalBytes } from "./bindings.mjs";

const [dir, operation, peerKey, arg] = process.argv.slice(2);
const file = name => join(dir, name);
const adapter = fileURLToPath(new URL("../authorization/relay_worker.py", import.meta.url));
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const worker = (action, node, ...args) => execFileSync(python,
  ["-B", adapter, dir, action, node, ...args], { encoding: "utf8", timeout: 15000 }).trim();

// Administrative operations are invoked by the test harness outside the QUIC connection.
if (operation === "init") {
  writeFileSync(file("active-store"), "identity.sqlite", { flag: "wx" });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(file("owner.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  writeFileSync(file("owner.pub"), publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  const issuer = generateKeyPairSync("ed25519");
  writeFileSync(file("grant-issuer.pem"), issuer.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  writeFileSync(file("grant-issuer.pub"), issuer.publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  writeFileSync(file("workspace-id"), randomBytes(32).toString("hex"), { flag: "wx" });
  writeFileSync(file("node-id"), randomBytes(32).toString("hex"), { flag: "wx" });
}
const owner = createPublicKey(readFileSync(file("owner.pub")));
const active = readFileSync(file("active-store"), "utf8");
if (!["identity.sqlite", "restored.sqlite"].includes(active)) throw new Error("Invalid fixture store");
const peerOperation = ["submit", "cancel", "lookup", "task-record", "manifest", "range", "events"].includes(operation);
const store = new OwnerBindings(owner, file(peerOperation || operation === "receive-removal" ? active : "identity.sqlite"), {
  readOnly: peerOperation && operation !== "submit" && operation !== "cancel",
});
try {
  if (operation === "receive-decision") {
    if (typeof arg !== "string" || Buffer.byteLength(arg) > 1024) throw new Error("Invalid decision envelope");
    const { decision, signature } = JSON.parse(arg);
    if (typeof signature !== "string" || signature.length !== 128 || !/^[a-f0-9]+$/.test(signature)) {
      throw new Error("Invalid decision signature encoding");
    }
    const db = new DatabaseSync(file("worker.sqlite"));
    try {
      const issuer = createPublicKey(readFileSync(file("grant-issuer.pub")));
      applyDecision(db, readFileSync(file("workspace-id"), "utf8"), issuer, decision, Buffer.from(signature, "hex"));
      console.log("applied");
    } finally {
      db.close();
    }
  } else if (operation === "receive-removal") {
    if (!/^[A-Za-z0-9+/]{128}$/.test(arg)) throw new Error("Invalid removal envelope");
    const bytes = Buffer.from(arg, "base64");
    store.recordRemoval(bytes.subarray(0, 32).toString("hex"), bytes.subarray(32));
    console.log("applied");
  } else if (peerOperation) {
    try {
      console.log(store.dispatchSync(peerKey, node => worker(operation, node, ...process.argv.slice(5))));
    } catch (error) {
      if (error.message !== "Peer membership unavailable") throw error;
      console.log("denied");
    }
  } else {
    const node = readFileSync(file("node-id"), "utf8");
    if (operation === "enroll-control") {
      const nodeId = randomBytes(32).toString("hex");
      const binding = { nodeId, revision: 1, previousKey: null, nextKey: peerKey };
      const key = createPrivateKey(readFileSync(file("owner.pem")));
      store.apply(binding, sign(null, bindingBytes(binding), key));
      worker("grant", nodeId);
    } else if (operation === "snapshot") {
      const source = new DatabaseSync(file("identity.sqlite"), { readOnly: true });
      try {
        await backup(source, file("snapshot.sqlite"));
      } finally {
        source.close();
      }
    } else if (operation === "sign-removal" || operation === "remove") {
      const signature = sign(null, removalBytes(node), createPrivateKey(readFileSync(file("owner.pem"))));
      if (operation === "remove") store.recordRemoval(node, signature);
      else console.log(Buffer.concat([Buffer.from(node, "hex"), signature]).toString("base64"));
      writeFileSync(file("removal.sig"), signature, { flag: "wx" });
    } else if (operation === "restore") {
      const challenge = await restoreBindings(owner, file("snapshot.sqlite"), file("restored.sqlite"));
      writeFileSync(file("challenge"), challenge, { flag: "wx" });
      writeFileSync(file("next-store"), "restored.sqlite", { flag: "wx" });
      renameSync(file("next-store"), file("active-store"));
    } else if (operation === "reconcile") {
      const restored = new OwnerBindings(owner, file("restored.sqlite"));
      try {
        restored.recordRemoval(node, readFileSync(file("removal.sig")));
        const checkpoint = store.checkpointBytes(readFileSync(file("challenge"), "utf8"));
        restored.completeRecovery(sign(null, checkpoint, createPrivateKey(readFileSync(file("owner.pem")))));
      } finally {
        restored.close();
      }
    } else if (operation === "grant") {
      worker("grant", node);
    } else if (operation === "init" || operation === "rotate") {
      const initial = operation === "init";
      const record = { nodeId: node, revision: initial ? 1 : 2,
        previousKey: initial ? null : arg, nextKey: peerKey };
      const key = createPrivateKey(readFileSync(file("owner.pem")));
      store.apply(record, sign(null, bindingBytes(record), key));
      if (initial) worker("init", node);
    } else {
      throw new Error("Unsupported fixture operation");
    }
  }
} finally {
  store.close();
}
