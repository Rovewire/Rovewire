import { verify } from "node:crypto";

const decisionFields = new Set(["workspace", "peer", "revision", "action", "issuedAt", "expiresAt"]);

// This fixture issues one immutable project.test grant per peer and workspace.
export function decisionBytes(decision) {
  const fields = Object.keys(decision);
  if (fields.length !== decisionFields.size || fields.some(field => !decisionFields.has(field))) {
    throw new Error("Unsupported worker decision fields");
  }
  const { workspace, peer, revision, action, issuedAt, expiresAt } = decision;
  for (const id of [workspace, peer]) {
    if (typeof id !== "string" || id.length !== 64 || !/^[0-9a-f]+$/.test(id)) {
      throw new Error("Invalid decision identity");
    }
  }
  if (!(revision === 1 && action === "grant" || revision === 2 && action === "revoke") ||
      !Number.isSafeInteger(issuedAt) || issuedAt < 0 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt) {
    throw new Error("Invalid worker decision");
  }
  return Buffer.from(JSON.stringify(["rovewire.experimental.worker-decision.v1", workspace, peer,
    "one-test", "project.test", revision, action, issuedAt, expiresAt]));
}

// The receiving worker supplies its own workspace identity and trusted issuer.
export function applyDecision(db, workspace, issuer, decision, signature) {
  if (decision.workspace !== workspace || issuer.asymmetricKeyType !== "ed25519" ||
      !verify(null, decisionBytes(decision), issuer, signature)) {
    throw new Error("Untrusted worker decision");
  }
  const { peer, action, issuedAt, expiresAt } = decision;
  if (action === "revoke") {
    db.prepare("INSERT INTO revoked_grants(peer, id) VALUES (?, 'one-test') ON CONFLICT DO NOTHING").run(peer);
  } else {
    db.prepare(`INSERT INTO grants(id, peer, capability, issued_at, expires_at)
      SELECT 'one-test', ?, 'project.test', ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM revoked_grants WHERE peer = ? AND id = 'one-test')
      ON CONFLICT(peer, id) DO NOTHING`).run(peer, issuedAt, expiresAt, peer);
  }
}
