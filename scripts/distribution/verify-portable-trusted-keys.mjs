import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { parseArgs } from 'node:util';

export function readZipEntry(zipBytes, entryName) {
  if (!Buffer.isBuffer(zipBytes)) zipBytes = Buffer.from(zipBytes);
  const minPos = Math.max(0, zipBytes.length - 65557);
  let eocd = -1;
  for (let pos = zipBytes.length - 22; pos >= minPos; pos--) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50 && pos + 22 + zipBytes.readUInt16LE(pos + 20) === zipBytes.length) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP end of central directory record not found');
  const count = zipBytes.readUInt16LE(eocd + 10);
  let pos = zipBytes.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (pos + 46 > zipBytes.length || zipBytes.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header');
    }
    const method = zipBytes.readUInt16LE(pos + 10);
    const compressedSize = zipBytes.readUInt32LE(pos + 20);
    const uncompressedSize = zipBytes.readUInt32LE(pos + 24);
    const nameLen = zipBytes.readUInt16LE(pos + 28);
    const extraLen = zipBytes.readUInt16LE(pos + 30);
    const commentLen = zipBytes.readUInt16LE(pos + 32);
    const localOffset = zipBytes.readUInt32LE(pos + 42);
    const name = zipBytes.toString('utf8', pos + 46, pos + 46 + nameLen);
    if (name === entryName) {
      if (localOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error('Invalid ZIP local header for ' + entryName);
      }
      const dataStart = localOffset + 30 + zipBytes.readUInt16LE(localOffset + 26) + zipBytes.readUInt16LE(localOffset + 28);
      if (dataStart + compressedSize > zipBytes.length) throw new Error('Truncated ZIP entry data for ' + entryName);
      const raw = zipBytes.subarray(dataStart, dataStart + compressedSize);
      const data = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : (() => { throw new Error('Unsupported ZIP method ' + method); })();
      if (data.length !== uncompressedSize) throw new Error('Uncompressed size mismatch for ' + entryName);
      return data;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('ZIP entry not found: ' + entryName);
}

export function verifyTrustedPublicKey({ zipBytes, publicKeyPem }) {
  const code = readZipEntry(zipBytes, 'service/adapter-updates.mjs').toString('utf8');
  assert.ok(code.includes('const trusted = ['), 'adapter-updates.mjs does not contain a trusted key list');
  assert.ok(!code.includes('const trusted = [];'), 'Portable archive still has an empty trusted key list (online updates disabled)');
  const base64Body = String(publicKeyPem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const escapedPem = String(publicKeyPem).trim().replace(/\r\n/g, '\n').replace(/\n/g, '\\n');
  if (!code.includes(base64Body) && !code.includes(escapedPem)) {
    throw new Error('Expected public key is not embedded in the portable trusted key list');
  }
  return { ok: true };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'zip': { type: 'string' },
    'public-key': { type: 'string' },
  } });
  if (!values.zip) throw new Error('Provide --zip <portable zip path>');
  const keyPath = values['public-key'] || resolve(import.meta.dirname, '../../apps/desktop/shared/update-public-keys/adapter-index-public.pem');
  const result = verifyTrustedPublicKey({ zipBytes: readFileSync(values.zip), publicKeyPem: readFileSync(keyPath, 'utf8') });
  process.stdout.write(JSON.stringify(result) + '\n');
}
