import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindingBytes, OwnerBindings } from "./bindings.mjs";

const [dir, operation, peerKey, arg] = process.argv.slice(2);
const file = name => join(dir, name);
const adapter = fileURLToPath(new URL("../authorization/relay_worker.py", import.meta.url));
const worker = (action, node, ...args) => execFileSync("python3",
  ["-B", adapter, dir, action, node, ...args], { encoding: "utf8", timeout: 15000 }).trim();

// Administrative operations are invoked by the test harness outside the QUIC connection.
if (operation === "init") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(file("owner.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  writeFileSync(file("owner.pub"), publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  writeFileSync(file("node-id"), randomBytes(32).toString("hex"), { flag: "wx" });
}
const store = new OwnerBindings(createPublicKey(readFileSync(file("owner.pub"))), file("identity.sqlite"));
try {
  if (operation === "submit") {
    try {
      console.log(store.dispatchSync(peerKey, node => worker("submit", node, arg)));
    } catch (error) {
      if (error.message !== "Peer membership unavailable") throw error;
      console.log("denied");
    }
  } else {
    const node = readFileSync(file("node-id"), "utf8");
    if (operation === "grant") {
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
