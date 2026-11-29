import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("removal publication survives abandoned staging and preserves conflicting evidence", t => {
  const dir = mkdtempSync(join(tmpdir(), "rovewire-removal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./relay-fixture.mjs", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [fixture, dir, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  run("init", "11".repeat(32));
  writeFileSync(join(dir, "removal-abandoned.tmp"), "partial");
  const envelope = run("sign-removal");
  assert.equal(run("sign-removal"), envelope);
  run("remove");
  assert.equal(run("reload-removal"), envelope);

  const destination = join(dir, "removal.sig");
  writeFileSync(destination, "damaged");
  assert.throws(() => run("sign-removal"));
  assert.throws(() => run("reload-removal"));
  assert.equal(readFileSync(destination, "utf8"), "damaged");
});
