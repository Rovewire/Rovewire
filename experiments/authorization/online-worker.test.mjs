import { execFile } from "node:child_process";
import { randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { confirmationBytes } from "./online-confirmation.mjs";

for (const outcome of ["current", "revoked"]) {
  test("worker retries a disconnected authority and observes " + outcome, async t => {
    const dir = mkdtempSync(join(tmpdir(), "rove-authority-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const peer = randomBytes(32).toString("hex");
    const requestId = randomBytes(16).toString("hex");
    let available = false;
    let disconnect = false;
    let holdResponse = false;
    let signatureSuffix = "";
    const challenges = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      if (disconnect) {
        req.socket.destroy();
        return;
      }
      if (!available) {
        res.writeHead(503).end();
        return;
      }
      const request = JSON.parse(body);
      challenges.push(request);
      if (holdResponse) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"outcome":');
        return;
      }
      const signature = sign(null, confirmationBytes(request, outcome),
        readFileSync(join(dir, "grant-issuer.pem")));
      res.end(JSON.stringify({ outcome, signature: signature.toString("hex") + signatureSuffix }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    const invoke = async (op, args = [], env = process.env) => {
      const adapter = fileURLToPath(new URL("../identity-rotation/relay-fixture.mjs", import.meta.url));
      return (await promisify(execFile)(process.execPath, [adapter, dir, op, peer, ...args],
        { env, timeout: 15000 })).stdout.trim();
    };
    await invoke("init", [], { ...process.env, ROVEWIRE_FIXTURE_AUTHORITY_URL: "http://127.0.0.1:" + port });
    await invoke("grant");
    assert.equal(await invoke("submit", [requestId]), "awaiting_authority");
    assert.equal(await invoke("lookup", [requestId]), "not_found");
    assert.equal(existsSync(join(dir, "starts")), false);
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise(resolve => server.close(resolve)));
    assert.equal(await invoke("submit", [requestId]), "awaiting_authority");
    assert.equal(await invoke("lookup", [requestId]), "not_found");
    assert.equal(existsSync(join(dir, "starts")), false);
    disconnect = true;
    assert.equal(await invoke("submit", [requestId]), "awaiting_authority");
    assert.equal(await invoke("lookup", [requestId]), "not_found");
    assert.equal(existsSync(join(dir, "starts")), false);
    disconnect = false;
    available = true;
    holdResponse = true;
    assert.equal(await invoke("submit", [requestId]), "awaiting_authority");
    assert.equal(await invoke("lookup", [requestId]), "not_found");
    assert.equal(existsSync(join(dir, "starts")), false);
    holdResponse = false;
    signatureSuffix = "!";
    await assert.rejects(invoke("submit", [requestId]), /Invalid authority confirmation/);
    assert.equal(await invoke("lookup", [requestId]), "not_found");
    assert.equal(existsSync(join(dir, "starts")), false);
    signatureSuffix = "";
    if (outcome === "current") {
      // Simulate six elapsed seconds at local handoff with no wall-clock advance.
      // This uses a real signature and affects only the worker receiving it.
      writeFileSync(join(dir, "sitecustomize.py"), [
        "import sys, time",
        "if 'submit-confirmed' in sys.argv:",
        "    clock = time.monotonic_ns",
        "    time.monotonic_ns = lambda: clock() + 6_000_000_000",
      ].join("\n"));
      assert.equal(await invoke("submit", [requestId], { ...process.env, PYTHONPATH: dir }), "awaiting_authority");
      assert.equal(await invoke("lookup", [requestId]), "not_found");
      assert.equal(existsSync(join(dir, "starts")), false);
    }
    const receipt = await invoke("submit", [requestId]);
    assert.equal(challenges.length, outcome === "current" ? 4 : 3);
    assert.equal(challenges[0].requestId, requestId);
    assert.equal(new Set(challenges.map(request => request.nonce)).size, challenges.length);
    for (const request of challenges.slice(1)) {
      assert.deepEqual({ ...challenges[0], nonce: request.nonce }, request);
    }
    if (outcome === "current") {
      assert.equal(receipt, readFileSync(join(dir, "starts"), "utf8").trim() + " 0");
      assert.equal(await invoke("submit", [requestId]), receipt);
      assert.equal(readFileSync(join(dir, "starts"), "utf8").trim().split(/\r?\n/).length, 1);
    } else {
      assert.equal(receipt, "denied");
      assert.equal(existsSync(join(dir, "starts")), false);
    }
  });
}

test("remote plaintext authority is rejected before worker initialization", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rove-plaintext-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("../identity-rotation/relay-fixture.mjs", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath,
    [adapter, dir, "init", randomBytes(32).toString("hex")],
    { env: { ...process.env, ROVEWIRE_FIXTURE_AUTHORITY_URL: "http://authority.example.invalid" } }),
    /Remote authority requires HTTPS/);
  assert.equal(existsSync(join(dir, "active-store")), false);
});
