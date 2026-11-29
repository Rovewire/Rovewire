import { linkSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { OwnerBindings } from "./bindings.mjs";

// Publish only after the pending recovery challenge is committed to the staged database.
export async function restoreBindings(ownerPublicKey, snapshot, destination) {
  const stage = mkdtempSync(join(dirname(destination), ".restore-"));
  const file = join(stage, "bindings.sqlite");
  let publishedBySymlink = false;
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
    if (process.platform === "android") {
      // The app UID can publish a relative symlink exclusively in its private directory.
      // Its target directory becomes part of the restored store.
      symlinkSync(join(basename(stage), basename(file)), destination);
      publishedBySymlink = true;
    } else {
      linkSync(file, destination);
    }
    return challenge;
  } finally {
    if (!publishedBySymlink) rmSync(stage, { recursive: true, force: true });
  }
}
