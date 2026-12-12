import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { confirmationBytes, confirmPendingRequest } from "./online-confirmation.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const binding = { workspace: "ab".repeat(32), peer: "cd".repeat(32),
  requestId: "01".repeat(16), inputDigest: "23".repeat(32) };
const reply = (request, outcome) => ({ outcome, signature: sign(null, confirmationBytes(request, outcome), privateKey) });

test("an online confirmation cannot request more than five seconds", async () => {
  const exchange = request => reply(request, "current");
  assert.equal(await confirmPendingRequest(binding, publicKey, exchange, 5000), "current");
  await assert.rejects(confirmPendingRequest(binding, publicKey, exchange, 5001), /Invalid confirmation window/);
});

test("a new exchange rejects a previously signed response for the same request", async () => {
  let previous;
  assert.equal(await confirmPendingRequest(binding, publicKey, request => {
    previous = reply(request, "current");
    return previous;
  }, 1000), "current");
  await assert.rejects(confirmPendingRequest(binding, publicKey, () => previous, 1000), /Invalid authority/);
  assert.equal(await confirmPendingRequest(binding, publicKey, request => reply(request, "revoked"), 1000), "revoked");
});

test("missing, delayed and differently bound confirmations cannot report current", async () => {
  await assert.rejects(confirmPendingRequest(binding, publicKey, () => { throw Error("offline"); }, 1000), /offline/);
  for (const outcome of ["current", "revoked"]) {
    await assert.rejects(confirmPendingRequest(binding, publicKey, async request => {
      await delay(30);
      return reply(request, outcome);
    }, 5), { name: "TimeoutError", message: "Authority confirmation expired" });
  }
  await assert.rejects(confirmPendingRequest(binding, publicKey, request =>
    reply({ ...request, inputDigest: "00".repeat(32) }, "current"), 1000), /Invalid authority/);
});
