import { createHash, randomBytes, verify } from "node:crypto";

import { DatabaseSync } from "node:sqlite";

const publicKeyPattern = /^[a-f0-9]{64}$/;

function isKey(value) {
  return typeof value === "string" && value.length === 64 && publicKeyPattern.test(value);
}

export function bindingBytes({ nodeId, revision, previousKey, nextKey, expiresAt }) {
  if (!isKey(nodeId) || !Number.isSafeInteger(revision) || revision < 1 ||
      !isKey(nextKey) || (previousKey !== null && !isKey(previousKey))) {
    throw new Error("Invalid binding fields");
  }
  if (expiresAt !== undefined) {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new Error("Invalid binding expiry");
    return Buffer.from(JSON.stringify([
      "rovewire.experimental.expiring-transport-binding.v2", nodeId, revision, previousKey, nextKey, expiresAt,
    ]));
  }
  return Buffer.from(JSON.stringify([
    "rovewire.experimental.transport-binding.v1", nodeId, revision, previousKey, nextKey,
  ]));
}

// Removal applies to the enrolled node across all transport-key rotations.
export function removalBytes(nodeId) {
  if (!isKey(nodeId)) throw new Error("Invalid removed node ID");
  return Buffer.from(JSON.stringify(["rovewire.experimental.membership-removal.v1", nodeId]));
}

export function ownerThumbprint(key) {
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected a paired Ed25519 owner public key");
  }
  const { crv, kty, x } = key.export({ format: "jwk" });
  return createHash("sha256").update(JSON.stringify({ crv, kty, x })).digest("base64url");
}

export class InvalidRemovalSignature extends Error {
  constructor() {
    super("Invalid owner signature");
  }
}

// One verifier represents one owner trust domain. Pairing supplies the trusted
// owner key out of band. Callers supply peer keys from authenticated connections.
export class OwnerBindings {
  #owner;
  #db;
  #readOnly;

  // Obtain the expected thumbprint over the operator's trusted pairing channel.
  static pair(ownerPublicKey, expectedThumbprint, filename) {
    if (ownerThumbprint(ownerPublicKey) !== expectedThumbprint) throw new Error("Owner thumbprint mismatch");
    return new OwnerBindings(ownerPublicKey, filename);
  }

  constructor(ownerPublicKey, filename = ":memory:", { readOnly = false } = {}) {
    if (ownerPublicKey.type !== "public" || ownerPublicKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Expected a paired Ed25519 owner public key");
    }
    this.#owner = ownerPublicKey;
    this.#readOnly = readOnly;
    this.#db = new DatabaseSync(filename, { readOnly });
    const owner = ownerPublicKey.export({ format: "jwk" }).x;
    try {
      this.#db.exec("PRAGMA busy_timeout = 5000");
      if (readOnly) {
        this.#verifyOwner(owner);
        return;
      }
      this.#transaction(() => {
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS membership_clock (node TEXT PRIMARY KEY, observed_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS membership_leases (node TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS recovery (id INTEGER PRIMARY KEY CHECK (id = 1), challenge TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS removed_nodes (node TEXT PRIMARY KEY NOT NULL);
          CREATE TABLE IF NOT EXISTS bindings (
            node TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, key TEXT UNIQUE NOT NULL
          );
        `);
        this.#db.prepare("INSERT INTO owner VALUES (1, ?) ON CONFLICT(id) DO NOTHING").run(owner);
        this.#verifyOwner(owner);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #verifyOwner(owner) {
    if (this.#db.prepare("SELECT key FROM owner WHERE id = 1").get()?.key !== owner) {
      throw new Error("Store belongs to a different owner");
    }
  }

  #transaction(action) {
    this.#db.exec(this.#readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = action();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  apply(binding, signature) {
    const bytes = bindingBytes(binding);
    if (!verify(null, bytes, this.#owner, signature)) throw new Error("Invalid owner signature");
    const { nodeId, revision, previousKey, nextKey } = binding;
    this.#transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM removed_nodes WHERE node = ?").get(nodeId)) {
        throw new Error("Node membership removed");
      }
      const current = this.#db.prepare("SELECT revision, key FROM bindings WHERE node = ?").get(nodeId);
      if (revision !== (current?.revision ?? 0) + 1 || previousKey !== (current?.key ?? null)) {
        throw new Error("Binding does not extend current revision");
      }
      if (previousKey === nextKey) throw new Error("Replacement key is unchanged");
      if (this.#db.prepare("SELECT 1 FROM bindings WHERE key = ?").get(nextKey)) {
        throw new Error("Transport key already bound");
      }
      this.#db.prepare(`
        INSERT INTO bindings (node, revision, key) VALUES (?, ?, ?)
        ON CONFLICT(node) DO UPDATE SET revision = excluded.revision, key = excluded.key
      `).run(nodeId, revision, nextKey);
      // Legacy rotation records cannot clear an existing membership deadline.
      if (binding.expiresAt !== undefined) {
        this.#db.prepare("INSERT OR REPLACE INTO membership_leases VALUES (?, ?)").run(nodeId, binding.expiresAt);
      }
    });
  }

  recordRemoval(nodeId, signature) {
    if (!verify(null, removalBytes(nodeId), this.#owner, signature)) {
      throw new InvalidRemovalSignature();
    }
    this.#db.prepare("INSERT INTO removed_nodes VALUES (?) ON CONFLICT(node) DO NOTHING").run(nodeId);
  }

  beginRecovery() {
    const challenge = randomBytes(32).toString("hex");
    this.#db.prepare("INSERT OR REPLACE INTO recovery VALUES (1, ?)").run(challenge);
    return challenge;
  }

  #checkpoint(challenge, ownerTime) {
    if (!isKey(challenge)) throw new Error("Invalid recovery challenge");
    const bindings = this.#db.prepare("SELECT node, revision, key FROM bindings ORDER BY node").all()
      .map(({ node, revision, key }) => [node, revision, key]);
    const removed = this.#db.prepare("SELECT node FROM removed_nodes ORDER BY node").all()
      .map(({ node }) => node);
    const leases = this.#db.prepare("SELECT node, expires_at FROM membership_leases ORDER BY node").all()
      .map(({ node, expires_at }) => [node, expires_at]);
    const projection = leases.length ? [bindings, removed, leases] : [bindings, removed];
    const digest = createHash("sha256").update(JSON.stringify(projection)).digest("hex");
    if (leases.length) {
      if (!Number.isSafeInteger(ownerTime) || ownerTime < 0) throw new Error("Missing recovery time");
      return Buffer.from(JSON.stringify(["rovewire.experimental.timed-checkpoint.v2", challenge, digest, ownerTime]));
    }
    return Buffer.from(JSON.stringify(["rovewire.experimental.restore-checkpoint.v1", challenge, digest]));
  }

  // The owner signs this projection from its current authoritative store.
  checkpointBytes(challenge, ownerTime) {
    let bytes;
    this.#transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM recovery").get()) throw new Error("Store awaiting recovery");
      bytes = this.#checkpoint(challenge, ownerTime);
    });
    return bytes;
  }

  completeRecovery(signature, ownerTime) {
    this.#transaction(() => {
      const pending = this.#db.prepare("SELECT challenge FROM recovery WHERE id = 1").get();
      if (!pending) throw new Error("No pending recovery");
      if (!verify(null, this.#checkpoint(pending.challenge, ownerTime), this.#owner, signature)) {
        throw new Error("Recovery checkpoint mismatch");
      }
      if (ownerTime !== undefined) {
        this.#db.prepare(`
          INSERT INTO membership_clock (node, observed_at)
          SELECT node, ? FROM membership_leases WHERE true
          ON CONFLICT(node) DO UPDATE SET observed_at = MAX(observed_at, excluded.observed_at)
        `).run(ownerTime);
      }
      this.#db.exec("DELETE FROM recovery WHERE id = 1");
    });
  }

  // The synchronous fixture dispatch holds the local decision stable through child launch.
  dispatchSync(authenticatedKey, launch) {
    const denied = Symbol("membership unavailable");
    const result = this.#transaction(() => {
      const now = Math.floor(Date.now() / 1000);
      if (!this.#readOnly && isKey(authenticatedKey)) {
        this.#db.prepare(`
          INSERT INTO membership_clock (node, observed_at)
          SELECT bindings.node, ? FROM bindings JOIN membership_leases USING (node)
          WHERE key = ?
          ON CONFLICT(node) DO UPDATE SET observed_at = MAX(observed_at, excluded.observed_at)
        `).run(now, authenticatedKey);
      }
      const member = this.#resolvePeer(authenticatedKey, now);
      if (!member) return denied;
      return launch(member.node, member.expires_at);
    });
    // Commit the local clock observation even when dispatch is denied.
    if (result === denied) throw new Error("Peer membership unavailable");
    return result;
  }

  #resolvePeer(authenticatedKey, now = Math.floor(Date.now() / 1000)) {
    if (!isKey(authenticatedKey)) return undefined;
    if (this.#readOnly && !this.#db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name IN ('membership_leases', 'membership_clock')"
    ).get()) {
      return this.#db.prepare(`
        SELECT node, NULL AS expires_at FROM bindings WHERE key = ?
          AND NOT EXISTS (SELECT 1 FROM recovery)
          AND NOT EXISTS (SELECT 1 FROM removed_nodes WHERE node = bindings.node)
      `).get(authenticatedKey);
    }
    return this.#db.prepare(`
      SELECT bindings.node, expires_at FROM bindings LEFT JOIN membership_leases USING (node)
      LEFT JOIN membership_clock USING (node)
      WHERE key = ? AND (expires_at IS NULL OR (expires_at > ? AND COALESCE(observed_at, ?) <= ?))
      AND NOT EXISTS (SELECT 1 FROM recovery)
      AND NOT EXISTS (SELECT 1 FROM removed_nodes WHERE node = bindings.node)
    `).get(authenticatedKey, now, now, now);
  }

  matchesPeer(nodeId, authenticatedKey) {
    return isKey(nodeId) && this.#resolvePeer(authenticatedKey)?.node === nodeId;
  }
}
