import { verify } from "node:crypto";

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

// One verifier represents one owner trust domain. Pairing supplies the trusted
// owner key out of band. Callers supply peer keys from authenticated connections.
export class OwnerBindings {
  #owner;
  #nodes = new Map();

  constructor(ownerPublicKey) {
    if (ownerPublicKey.type !== "public" || ownerPublicKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Expected a paired Ed25519 owner public key");
    }
    this.#owner = ownerPublicKey;
  }

  apply(binding, signature) {
    const bytes = bindingBytes(binding);
    if (!verify(null, bytes, this.#owner, signature)) throw new Error("Invalid owner signature");
    const { nodeId, revision, previousKey, nextKey } = binding;
    const current = this.#nodes.get(nodeId);
    if (revision !== (current?.revision ?? 0) + 1 || previousKey !== (current?.key ?? null)) {
      throw new Error("Binding does not extend current revision");
    }
    if (previousKey === nextKey) throw new Error("Replacement key is unchanged");
    for (const entry of this.#nodes.values()) {
      if (entry.key === nextKey) throw new Error("Transport key already bound");
    }
    this.#nodes.set(nodeId, { revision, key: nextKey });
  }

  matchesPeer(nodeId, authenticatedKey) {
    const current = this.#nodes.get(nodeId);
    return current !== undefined && current.key === authenticatedKey;
  }
}
