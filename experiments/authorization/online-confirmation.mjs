import { randomBytes, verify } from "node:crypto";
import { performance } from "node:perf_hooks";

export const MAX_CONFIRMATION_MS = 5000;

// Each exchange covers a single pending project.test on the fixed single-use grant.
export function confirmationBytes(request, outcome) {
  const { workspace, peer, requestId, inputDigest, nonce } = request;
  for (const [value, length] of [[workspace, 64], [peer, 64], [requestId, 32], [inputDigest, 64], [nonce, 64]]) {
    if (typeof value !== "string" || value.length !== length || !/^[a-f0-9]+$/.test(value)) {
      throw new Error("Invalid confirmation binding");
    }
  }
  if (outcome !== "current" && outcome !== "revoked") throw new Error("Invalid authority outcome");
  return Buffer.from(JSON.stringify(["rovewire.experimental.online-confirmation.v1", workspace,
    peer, "one-test", "project.test", 1, requestId, inputDigest, nonce, outcome]));
}

export async function confirmPendingRequest(binding, issuer, exchange, maxAgeMs) {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > MAX_CONFIRMATION_MS) {
    throw new Error("Invalid confirmation window");
  }
  const request = Object.freeze({ ...binding, nonce: randomBytes(32).toString("hex") });
  confirmationBytes(request, "current");
  const started = performance.now();
  const signal = AbortSignal.timeout(maxAgeMs);
  const { outcome, signature } = await exchange(request, signal);
  if (issuer.asymmetricKeyType !== "ed25519" ||
      !verify(null, confirmationBytes(request, outcome), issuer, signature)) {
    throw new Error("Invalid authority confirmation");
  }
  if (performance.now() - started >= maxAgeMs) {
    throw new DOMException("Authority confirmation expired", "TimeoutError");
  }
  return outcome;
}
