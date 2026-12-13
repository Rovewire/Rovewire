import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { confirmPendingRequest, MAX_CONFIRMATION_MS } from "../authorization/online-confirmation.mjs";
import { applyDecision, decisionBytes } from "../authorization/worker-decision.mjs";
import { restoreBindings } from "./restore.mjs";
import { bindingBytes, InvalidRemovalSignature, OwnerBindings, removalBytes } from "./bindings.mjs";

const [dir, operation, peerKey, arg] = process.argv.slice(2);
function verifiedAuthorityUrl(value) {
  const url = new URL(value);
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Remote authority requires HTTPS");
  }
  return url.href;
}

const configuredAuthority = operation === "init" && process.env.ROVEWIRE_FIXTURE_AUTHORITY_URL
  ? verifiedAuthorityUrl(process.env.ROVEWIRE_FIXTURE_AUTHORITY_URL) : null;
const file = name => join(dir, name);
const adapter = fileURLToPath(new URL("../authorization/relay_worker.py", import.meta.url));
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const worker = (action, node, ...args) => {
  // Stream submissions hold the child until the observer reconnects.
  const heldSubmission = process.env.ROVEWIRE_STREAM_FIXTURE === "1"
    && ["submit", "submit-leased", "submit-confirmed"].includes(action);
  return execFileSync(python, ["-B", adapter, dir, action, node, ...args],
    { encoding: "utf8", timeout: heldSubmission ? 70000 : 15000 }).trim();
};

function publishRemoval(signature) {
  const destination = file("removal.sig");
  const staged = file(`removal-${randomBytes(16).toString("hex")}.tmp`);
  writeFileSync(staged, signature, { flag: "wx", flush: true });
  try {
    linkSync(staged, destination);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!signature.equals(readFileSync(destination))) throw new Error("Conflicting removal signature");
  } finally {
    unlinkSync(staged);
  }
}

// Administrative operations are invoked by the test harness outside the QUIC connection.
if (operation === "init") {
  writeFileSync(file("active-store"), "identity.sqlite", { flag: "wx" });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(file("worker.sqlite"), "", { flag: "wx" });
  const db = new DatabaseSync(file("worker.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE membership_owner(id INTEGER PRIMARY KEY CHECK(id = 1), public_key TEXT NOT NULL)");
    db.prepare("INSERT INTO membership_owner VALUES (1, ?)").run(publicKey.export({ format: "jwk" }).x);
    if (configuredAuthority) {
      db.exec("CREATE TABLE online_authority(id INTEGER PRIMARY KEY, url TEXT NOT NULL)");
      db.prepare("INSERT INTO online_authority VALUES (1, ?)").run(configuredAuthority);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  writeFileSync(file("owner.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  writeFileSync(file("owner.pub"), publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  const issuer = generateKeyPairSync("ed25519");
  writeFileSync(file("grant-issuer.pem"), issuer.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  writeFileSync(file("grant-issuer.pub"), issuer.publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  writeFileSync(file("workspace-id"), randomBytes(32).toString("hex"), { flag: "wx" });
  writeFileSync(file("node-id"), randomBytes(32).toString("hex"), { flag: "wx" });
}
function openWorkerPolicyReader() {
  const db = new DatabaseSync(file("worker.sqlite"), { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

const owner = createPublicKey(readFileSync(file("owner.pub")));
if (operation !== "init") {
  const db = openWorkerPolicyReader();
  try {
    const paired = db.prepare("SELECT public_key FROM membership_owner WHERE id = 1").get();
    if (paired?.public_key !== owner.export({ format: "jwk" }).x) {
      throw new Error("Worker belongs to a different membership owner");
    }
  } finally {
    db.close();
  }
}
const active = readFileSync(file("active-store"), "utf8");
if (!["identity.sqlite", "restored.sqlite"].includes(active)) throw new Error("Invalid fixture store");
const peerOperation = ["submit", "cancel", "cancel-attempt", "lookup", "task-record", "manifest", "range", "events"].includes(operation);
const store = new OwnerBindings(owner, file(peerOperation || operation === "receive-removal" ? active : "identity.sqlite"), {
  readOnly: peerOperation && operation !== "submit" && operation !== "cancel",
});
function authorityUrl() {
  const db = openWorkerPolicyReader();
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'online_authority'").get()) return null;
    const policy = db.prepare("SELECT url FROM online_authority WHERE id = 1").get();
    if (!policy?.url) throw new Error("Missing online authority");
    return verifiedAuthorityUrl(policy.url);
  } finally {
    db.close();
  }
}

class AuthorityUnavailable extends Error {}

async function dispatchPeer() {
  let confirmationDeadline;
  let confirmedNode;
  const url = operation === "submit" && authorityUrl();
  if (url) {
    confirmedNode = store.dispatchSync(peerKey, node => node);
    const { receipt, sampledNs } = JSON.parse(worker("lookup-for-confirmation", confirmedNode, arg));
    if (receipt === null) {
      const payload = { capability: "project.test", grant: "one-test" };
      if (process.argv[6] !== undefined) {
        const deadline = Number(process.argv[6]);
        if (!Number.isSafeInteger(deadline) || String(deadline) !== process.argv[6]) return "invalid_deadline";
        payload.accept_by = deadline;
      }
      const inputDigest = createHash("sha256").update(JSON.stringify(payload, Object.keys(payload).sort())).digest("hex");
      const binding = { workspace: readFileSync(file("workspace-id"), "utf8"), peer: confirmedNode,
        requestId: arg, inputDigest };
      // Sample and enforce the monotonic deadline in the same local clock domain.
      // Waiting for the signature and launching the worker spend the same budget.
      confirmationDeadline = {
        wallSeconds: Math.floor((Date.now() + MAX_CONFIRMATION_MS) / 1000),
        monotonicNs: BigInt(sampledNs) + BigInt(MAX_CONFIRMATION_MS) * 1_000_000n,
      };
      const exchange = async (request, signal) => {
        const response = await fetch(url, {
          method: "POST", redirect: "error", body: JSON.stringify(request), signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          if ([502, 503, 504].includes(response.status)) throw new AuthorityUnavailable();
          throw new Error(`Authority returned HTTP ${response.status}`);
        }
        const { outcome, signature } = await response.json();
        if (typeof signature !== "string" || signature.length !== 128 || /[^0-9a-f]/i.test(signature)) {
          throw new Error("Invalid authority confirmation signature encoding");
        }
        return { outcome, signature: Buffer.from(signature, "hex") };
      };
      let outcome;
      try {
        outcome = await confirmPendingRequest(binding,
          createPublicKey(readFileSync(file("grant-issuer.pub"))), exchange, MAX_CONFIRMATION_MS);
      } catch (error) {
        if (error instanceof AuthorityUnavailable || ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause?.code) ||
            error.name === "TimeoutError") return "awaiting_authority";
        throw error;
      }
      if (outcome === "revoked") worker("revoke", confirmedNode);
    }
  }
  return store.dispatchSync(peerKey, (node, expiresAt) => {
    if (confirmedNode && confirmedNode !== node) throw new Error("Peer membership unavailable");
    if ((operation === "cancel" || operation === "cancel-attempt") && expiresAt !== null) {
      return worker(`${operation}-leased`, node, String(expiresAt), ...process.argv.slice(5));
    }
    if (confirmationDeadline) {
      const deadline = Math.min(expiresAt ?? Infinity, confirmationDeadline.wallSeconds);
      return worker("submit-confirmed", node, String(deadline), String(confirmationDeadline.monotonicNs),
        ...process.argv.slice(5));
    }
    if (operation === "submit" && expiresAt !== null) {
      return worker("submit-leased", node, String(expiresAt), ...process.argv.slice(5));
    }
    return worker(operation, node, ...process.argv.slice(5));
  });
}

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
    try {
      store.recordRemoval(bytes.subarray(0, 32).toString("hex"), bytes.subarray(32));
      console.log("applied");
    } catch (error) {
      if (!(error instanceof InvalidRemovalSignature)) throw error;
      console.log("denied");
    }
  } else if (peerOperation) {
    try {
      console.log(await dispatchPeer());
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
    } else if (operation === "reload-removal") {
      const signature = readFileSync(file("removal.sig"));
      if (!verify(null, removalBytes(node), owner, signature)) throw new Error("Invalid removal signature");
      console.log(Buffer.concat([Buffer.from(node, "hex"), signature]).toString("base64"));
    } else if (operation === "sign-removal" || operation === "remove") {
      const signature = sign(null, removalBytes(node), createPrivateKey(readFileSync(file("owner.pem"))));
      publishRemoval(signature);
      if (operation === "remove") store.recordRemoval(node, signature);
      else console.log(Buffer.concat([Buffer.from(node, "hex"), signature]).toString("base64"));
    } else if (operation === "restore") {
      const challenge = await restoreBindings(owner, file("snapshot.sqlite"), file("restored.sqlite"));
      writeFileSync(file("challenge"), challenge, { flag: "wx" });
      writeFileSync(file("next-store"), "restored.sqlite", { flag: "wx" });
      renameSync(file("next-store"), file("active-store"));
    } else if (operation === "reconcile") {
      const restored = new OwnerBindings(owner, file("restored.sqlite"));
      try {
        const issuedRemoval = readFileSync(file("removal.sig"));
        store.recordRemoval(node, issuedRemoval);
        restored.recordRemoval(node, issuedRemoval);
        const ownerTime = Math.floor(Date.now() / 1000);
        const checkpoint = store.checkpointBytes(readFileSync(file("challenge"), "utf8"), ownerTime);
        restored.completeRecovery(sign(null, checkpoint, createPrivateKey(readFileSync(file("owner.pem")))), ownerTime);
      } finally {
        restored.close();
      }
    } else if (operation === "sign-grant" || operation === "sign-revocation") {
      const grant = operation === "sign-grant";
      const issuedAt = Math.floor(Date.now() / 1000);
      const decision = {
        workspace: readFileSync(file("workspace-id"), "utf8"), peer: node,
        revision: grant ? 1 : 2, action: grant ? "grant" : "revoke", issuedAt, expiresAt: issuedAt + 300,
      };
      const signature = sign(null, decisionBytes(decision), readFileSync(file("grant-issuer.pem")));
      console.log(JSON.stringify({ decision, signature: signature.toString("hex") }));
    } else if (operation === "grant") {
      worker("grant", node);
    } else if (operation === "init" || operation === "rotate") {
      const initial = operation === "init";
      const record = { nodeId: node, revision: initial ? 1 : 2,
        previousKey: initial ? null : arg, nextKey: peerKey };
      const key = createPrivateKey(readFileSync(file("owner.pem")));
      if (initial && arg !== undefined) record.expiresAt = Number(arg);
      store.apply(record, sign(null, bindingBytes(record), key));
      if (initial) worker("init", node);
    } else {
      throw new Error("Unsupported fixture operation");
    }
  }
} finally {
  store.close();
}
