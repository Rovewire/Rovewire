import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { readZipEntry, verifyTrustedPublicKey } from './verify-portable-trusted-keys.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');

export function buildZip(entries) {
  // entries: Map or array of [name, Buffer, method(0|8)]
  const list = Array.isArray(entries) ? entries : [...entries].map(([name, data]) => [name, data, 8]);
  const chunks = [], centrals = [];
  let offset = 0;
  for (const [name, content, method = 8] of list) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    chunks.push(lh, nameBuf, compressed);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(compressed.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, eocd]);
}

// Windows checkouts may use CRLF; PEM key material is line-ending independent.
const repoPem = readFileSync(resolve(repoRoot, 'apps/desktop/shared/update-public-keys/adapter-index-public.pem'), 'utf8').replace(/\r\n/g, '\n');

test('committed public key is ed25519 with expected SPKI sha256 fingerprint', () => {
  assert.equal(repoPem, [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAABNWPVmLtnrYERR+ZOGUkmVK7uD0C2YznbZoXvwUlck=',
    '-----END PUBLIC KEY-----',
    '',
  ].join('\n'));
  const key = createPublicKey(repoPem);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  const fp = createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex');
  assert.equal(fp, '8547649765aaac7b4a39cd2117e1b557e99297179acd4f3115cc2f38947c4917');
});

test('readZipEntry reads deflate and store entries and verifyTrustedPublicKey checks embedded key', () => {
  const pemKey = createPublicKey(repoPem).export({ format: 'pem', type: 'spki' });
  const goodModule = "const trusted = [" + JSON.stringify(pemKey) + "];\n";
  for (const method of [0, 8]) {
    const zip = buildZip([
      ['service/adapter-updates.mjs', Buffer.from(goodModule), method],
      ['runtime/hello.txt', Buffer.from('hello world '.repeat(50)), method],
    ]);
    assert.equal(readZipEntry(zip, 'runtime/hello.txt').toString(), 'hello world '.repeat(50));
    assert.deepEqual(verifyTrustedPublicKey({ zipBytes: zip, publicKeyPem: repoPem }), { ok: true });
  }
  const emptyTrusted = buildZip([['service/adapter-updates.mjs', Buffer.from('const trusted = [];\n'), 8]]);
  assert.throws(() => verifyTrustedPublicKey({ zipBytes: emptyTrusted, publicKeyPem: repoPem }), /empty trusted/);
  const { publicKey } = generateKeyPairSync('ed25519');
  const otherPem = publicKey.export({ format: 'pem', type: 'spki' });
  const wrongKey = buildZip([['service/adapter-updates.mjs', Buffer.from('const trusted = [' + JSON.stringify(otherPem) + '];'), 8]]);
  assert.throws(() => verifyTrustedPublicKey({ zipBytes: wrongKey, publicKeyPem: repoPem }), /not embedded/);
  assert.throws(() => readZipEntry(buildZip([['a.txt', 'x', 0]]), 'missing.txt'), /not found/);
});
