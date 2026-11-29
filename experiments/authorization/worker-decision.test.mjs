import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyDecision, decisionBytes } from "./worker-decision.mjs";

for (const ordering of [["grant", "revoke"], ["revoke", "grant"]]) {
  test("worker dispatch after " + ordering.join(" then "), t => {
    const dir = mkdtempSync(join(tmpdir(), "rovewire-worker-decision-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const key = () => randomBytes(32).toString("hex");
    const workspace = key(), peer = key(), control = key();
    const issuer = generateKeyPairSync("ed25519");
    const call = (action, node, ...args) => execFileSync(
      process.env.PYTHON || (process.platform === "win32" ? "python" : "python3"),
      ["-B", fileURLToPath(new URL("./relay_worker.py", import.meta.url)), dir, action, node, ...args],
      { encoding: "utf8", timeout: 15000 }).trim();
    call("init", peer);
    const issuedAt = Math.floor(Date.now() / 1000);
    const grant = { workspace, peer, revision: 1, action: "grant", issuedAt, expiresAt: issuedAt + 300 };
    const revoke = { ...grant, revision: 2, action: "revoke" };
    const deliver = (record, signingKey = issuer.privateKey) => {
      const db = new DatabaseSync(join(dir, "worker.sqlite"));
      try {
        applyDecision(db, workspace, issuer.publicKey, record, sign(null, decisionBytes(record), signingKey));
      } finally {
        db.close();
      }
    };
    for (const action of [...ordering, "grant"]) deliver(action === "grant" ? grant : revoke);
    assert.equal(call("submit", peer, "queued"), "denied");
    assert.equal(existsSync(join(dir, "starts")), false);
    const allowed = { ...grant, peer: control };
    assert.throws(() => deliver(allowed, generateKeyPairSync("ed25519").privateKey), /Untrusted/);
    assert.throws(() => deliver({ ...allowed, workspace: key() }), /Untrusted/);
    assert.equal(call("submit", control, "queued"), "denied");
    deliver(allowed);
    const receipt = call("submit", control, "queued");
    deliver(allowed);
    assert.equal(call("submit", control, "another"), "denied");
    assert.equal(receipt, readFileSync(join(dir, "starts"), "utf8").trim() + " 0");
  });
}

test("the adapter authenticates delivered grant decisions independently of membership", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-delivered-grant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("../identity-rotation/relay-fixture.mjs", import.meta.url));
  const peer = randomBytes(32).toString("hex");
  const invoke = (operation, ...args) => execFileSync(process.execPath,
    [adapter, dir, operation, peer, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 }).trim();
  invoke("init");
  const issuedAt = Math.floor(Date.now() / 1000);
  const grant = { peer: readFileSync(join(dir, "node-id"), "utf8"),
    workspace: readFileSync(join(dir, "workspace-id"), "utf8"), revision: 1,
    action: "grant", issuedAt, expiresAt: issuedAt + 300 };
  const deliver = (decision, issuerFile) => invoke("receive-decision", JSON.stringify({
    decision, signature: sign(null, decisionBytes(decision), readFileSync(join(dir, issuerFile))).toString("hex"),
  }));
  assert.throws(() => deliver(grant, "owner.pem"), /Untrusted worker decision/);
  assert.equal(invoke("submit", "pending"), "denied");
  const signature = sign(null, decisionBytes(grant), readFileSync(join(dir, "grant-issuer.pem"))).toString("hex");
  const conditional = { ...grant, freshness: "online-required" };
  assert.throws(() => invoke("receive-decision", JSON.stringify({ decision: conditional, signature })),
    /Unsupported worker decision fields/);
  assert.throws(() => decisionBytes(conditional), /Unsupported worker decision fields/);
  assert.equal(invoke("submit", "pending"), "denied");
  deliver(grant, "grant-issuer.pem");
  deliver({ ...grant, revision: 2, action: "revoke" }, "grant-issuer.pem");
  deliver(grant, "grant-issuer.pem");
  assert.equal(invoke("submit", "pending"), "denied");
  assert.equal(existsSync(join(dir, "starts")), false);
});
