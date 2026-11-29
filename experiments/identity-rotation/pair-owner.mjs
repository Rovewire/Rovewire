import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OwnerBindings, ownerThumbprint } from "./bindings.mjs";

try {
  const [command, file, ...args] = process.argv.slice(2);
  const display = command === "fingerprint" && args.length === 0;
  const pair = command === "pair" && args.length === 2 && args.every(Boolean);
  if (!file || !(pair || display)) {
    throw new Error("Usage: fingerprint PUBLIC.pem | pair PUBLIC.pem TRUSTED_THUMBPRINT DATABASE");
  }
  const pem = readFileSync(file, "utf8").trim();
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/.test(pem)) {
    throw new Error("Expected one PEM public key");
  }
  const key = createPublicKey(pem);
  if (display) {
    console.log(ownerThumbprint(key));
  } else {
    const [expected, database] = args;
    OwnerBindings.pair(key, expected, resolve(database)).close();
    console.log("Owner binding store ready");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
