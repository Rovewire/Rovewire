import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { confirmationBytes, confirmPendingRequest } from "./online-confirmation.mjs";

test("the pending request survives authority disconnect, silence and signed revocation", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const binding = { workspace: "ab".repeat(32), peer: "cd".repeat(32),
    requestId: "01".repeat(16), inputDigest: "23".repeat(32) };
  const received = [];
  let silent = true;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    received.push(request);
    if (silent) return;
    const signature = sign(null, confirmationBytes(request, "revoked"), privateKey);
    res.end(JSON.stringify({ outcome: "revoked", signature: signature.toString("hex") }));
  });
  async function listen(port) {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
  }
  async function close() {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  t.after(close);
  await listen(0);
  const { port } = server.address();
  await close();
  const exchange = async (request, signal) => {
    const response = await fetch(`http://127.0.0.1:${port}/confirm`, {
      method: "POST", body: JSON.stringify(request), signal,
    });
    const { outcome, signature } = await response.json();
    return { outcome, signature: Buffer.from(signature, "hex") };
  };
  await assert.rejects(confirmPendingRequest(binding, publicKey, exchange, 2000),
    error => error.cause?.code === "ECONNREFUSED");
  await listen(port);
  await assert.rejects(confirmPendingRequest(binding, publicKey, exchange, 500),
    error => error.name === "TimeoutError");
  silent = false;
  assert.equal(await confirmPendingRequest(binding, publicKey, exchange, 2000), "revoked");
  assert.equal(received.length, 2);
  const [{ nonce: first, ...before }, { nonce: second, ...after }] = received;
  assert.deepEqual(before, binding);
  assert.deepEqual(after, binding);
  assert.notEqual(first, second);
});
