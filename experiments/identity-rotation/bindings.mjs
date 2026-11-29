import { createHash, randomBytes, verify } from "node:crypto";

import { DatabaseSync } from "node:sqlite";

const publicKeyPattern = /^[a-f0-9]{64}$/;

function isKey(value) {
  return typeof value === "string" && value.length === 64 && publicKeyPattern.test(value);
}

export function bindingBytes({ nodeId, revision, previousKey, nextKey }) {
  if (!isKey(nodeId) || !Number.isSafeInteger(revision) || revision < 1 ||
      !isKey(nextKey) || (previousKey !== null && !isKey(previousKey))) {
    throw new Error("Invalid binding fields");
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

// One verifier represents one owner trust domain. Pairing supplies the trusted
// owner key out of band. Callers supply peer keys from authenticated connections.
export class OwnerBindings {
  #owner;
  #db;
  #readOnly;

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
    });
  }

  recordRemoval(nodeId, signature) {
    if (!verify(null, removalBytes(nodeId), this.#owner, signature)) {
      throw new Error("Invalid owner signature");
    }
    this.#db.prepare("INSERT INTO removed_nodes VALUES (?) ON CONFLICT(node) DO NOTHING").run(nodeId);
  }

  beginRecovery() {
    const challenge = randomBytes(32).toString("hex");
    this.#db.prepare("INSERT OR REPLACE INTO recovery VALUES (1, ?)").run(challenge);
    return challenge;
  }

  #checkpoint(challenge) {
    if (!isKey(challenge)) throw new Error("Invalid recovery challenge");
    const bindings = this.#db.prepare("SELECT node, revision, key FROM bindings ORDER BY node").all()
      .map(({ node, revision, key }) => [node, revision, key]);
    const removed = this.#db.prepare("SELECT node FROM removed_nodes ORDER BY node").all()
      .map(({ node }) => node);
    const digest = createHash("sha256").update(JSON.stringify([bindings, removed])).digest("hex");
    return Buffer.from(JSON.stringify(["rovewire.experimental.restore-checkpoint.v1", challenge, digest]));
  }

  // The owner signs this projection from its current authoritative store.
  checkpointBytes(challenge) {
    let bytes;
    this.#transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM recovery").get()) throw new Error("Store awaiting recovery");
      bytes = this.#checkpoint(challenge);
    });
    return bytes;
  }

  completeRecovery(signature) {
    this.#transaction(() => {
      const pending = this.#db.prepare("SELECT challenge FROM recovery WHERE id = 1").get();
      if (!pending) throw new Error("No pending recovery");
      if (!verify(null, this.#checkpoint(pending.challenge), this.#owner, signature)) {
        throw new Error("Recovery checkpoint mismatch");
      }
      this.#db.exec("DELETE FROM recovery WHERE id = 1");
    });
  }

  // The synchronous fixture dispatch holds the local decision stable through child launch.
  dispatchSync(authenticatedKey, launch) {
    return this.#transaction(() => {
      const nodeId = this.#resolvePeer(authenticatedKey);
      if (!nodeId) throw new Error("Peer membership unavailable");
      return launch(nodeId);
    });
  }

  #resolvePeer(authenticatedKey) {
    if (!isKey(authenticatedKey)) return undefined;
    return this.#db.prepare(`
      SELECT node FROM bindings WHERE key = ?
      AND NOT EXISTS (SELECT 1 FROM recovery)
      AND NOT EXISTS (SELECT 1 FROM removed_nodes WHERE node = bindings.node)
    `).get(authenticatedKey)?.node;
  }

  matchesPeer(nodeId, authenticatedKey) {
    return isKey(nodeId) && this.#resolvePeer(authenticatedKey) === nodeId;
  }
}
