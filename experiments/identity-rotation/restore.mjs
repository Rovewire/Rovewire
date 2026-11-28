import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { OwnerBindings } from "./bindings.mjs";

// Publish only after the pending recovery challenge is committed to the staged database.
export async function restoreBindings(ownerPublicKey, snapshot, destination) {
  const stage = mkdtempSync(join(dirname(destination), ".restore-"));
  const file = join(stage, "bindings.sqlite");
  try {
    const source = new DatabaseSync(snapshot, { readOnly: true });
    try {
      const owner = source.prepare("SELECT key FROM owner WHERE id = 1").get();
      if (owner?.key !== ownerPublicKey.export({ format: "jwk" }).x) {
        throw new Error("Snapshot belongs to a different owner");
      }
      await backup(source, file);
    } finally {
      source.close();
    }
    const store = new OwnerBindings(ownerPublicKey, file);
    let challenge;
    try {
      challenge = store.beginRecovery();
    } finally {
      store.close();
    }
    linkSync(file, destination);
    return challenge;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
