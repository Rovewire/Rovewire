import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkAdapterPairing } from './verify-adapter-pairing.mjs';
import { readStoredZipEntries, updatePairing } from './update-adapter-pairing.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const IDS = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];

export function buildStoreZip(files) {
  const chunks = [];
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    chunks.push(header, nameBuf, data);
  }
  return Buffer.concat(chunks);
}

function makeCatalog(version) {
  const adapters = {};
  for (const id of IDS) {
    adapters[id] = { artifacts: [{ url: `https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v${version}/${id}-windows-x64-v${version}.zip` }] };
  }
  return { schema_version: 1, catalog_version: version, adapters };
}

function makeFromDir(dir, version = '26.1224.1', overrides = {}) {
  mkdirSync(dir, { recursive: true });
  const catalogText = JSON.stringify(makeCatalog(version), null, 2) + '\n';
  const commit = overrides.commit || '1234567890abcdef1234567890abcdef12345678';
  const r3 = 'f'.repeat(64);
  const entries = new Map([
    ['integration.json', Buffer.from(JSON.stringify({ version: '0.0.1', commit, r3_contract_sha256: r3, host_session_revision: 3 }))],
    ['catalog.json', Buffer.from(overrides.zipCatalogText || catalogText)],
  ]);
  for (const id of IDS) entries.set(`discovery/${id}.json`, Buffer.from(JSON.stringify({ id, version }) + '\n'));
  const zip = buildStoreZip(entries);
  writeFileSync(join(dir, 'catalog.json'), catalogText);
  writeFileSync(join(dir, 'rovewire-integration-v0.0.1.zip'), zip);
  return { catalogText, zip, entries, commit, r3 };
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'rw-pair-root-'));
  mkdirSync(join(root, 'apps/desktop/shared/launcher'), { recursive: true });
  cpSync(join(repoRoot, 'apps/desktop/shared/adapter-assets.lock.json'), join(root, 'apps/desktop/shared/adapter-assets.lock.json'));
  cpSync(join(repoRoot, 'apps/desktop/shared/launcher/rules'), join(root, 'apps/desktop/shared/launcher/rules'), { recursive: true });
  return root;
}

test('readStoredZipEntries parses STORE entries and rejects non-STORE or unsafe entries', () => {
  const entries = new Map([['a.json', Buffer.from('hello')], ['sub/b.json', Buffer.from('world!')]]);
  const zip = buildStoreZip(entries);
  const parsed = readStoredZipEntries(zip);
  assert.equal(parsed.size, 2);
  assert.equal(parsed.get('a.json').toString(), 'hello');
  assert.equal(parsed.get('sub/b.json').toString(), 'world!');
  const badMethod = Buffer.from(zip);
  badMethod.writeUInt16LE(8, 8);
  assert.throws(() => readStoredZipEntries(badMethod), /method=8/);
  const badZip = buildStoreZip(new Map([['../evil.json', Buffer.from('x')]]));
  assert.throws(() => readStoredZipEntries(badZip), /Unsafe/);
  assert.throws(() => readStoredZipEntries(zip.subarray(0, zip.length - 1)), /Truncated/);
});

test('updatePairing updates temp root lock and rules, and checkAdapterPairing validates success and failures', () => {
  const root = makeRoot();
  const from = mkdtempSync(join(tmpdir(), 'rw-pair-from-'));
  try {
    const beforeLock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8'));
    const fixture = makeFromDir(from, '26.1224.1');
    const summary = updatePairing({ root, adapterVersion: '26.1224.1', fromDir: from });
    assert.equal(summary.commit, fixture.commit);
    assert.equal(summary.bytes, fixture.zip.length);
    assert.equal(summary.sha256, fixture.sha256 || summary.sha256);
    const lockText = readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8');
    const afterLock = JSON.parse(lockText);
    assert.deepEqual(Object.keys(afterLock), Object.keys(beforeLock));
    assert.equal(afterLock.repository, beforeLock.repository);
    assert.equal(afterLock.host_session_revision, beforeLock.host_session_revision);
    assert.equal(afterLock.node_major, beforeLock.node_major);
    assert.equal(afterLock.tag, 'adapters-v26.1224.1');
    assert.equal(afterLock.asset, 'rovewire-integration-v0.0.1.zip');
    assert.ok(lockText.endsWith('\n'));
    assert.equal(readFileSync(join(root, 'apps/desktop/shared/launcher/rules/catalog.json'), 'utf8'), fixture.catalogText);
    for (const id of IDS) {
      assert.equal(readFileSync(join(root, `apps/desktop/shared/launcher/rules/${id}.json`), 'utf8'), fixture.entries.get(`discovery/${id}.json`).toString());
    }
    const base = {
      adapterVersion: '26.1224.1',
      lock: afterLock,
      catalog: JSON.parse(fixture.catalogText),
      downloadedCatalog: Buffer.from(fixture.catalogText),
      integrationBytes: fixture.zip,
    };
    assert.deepEqual(checkAdapterPairing(base), { ok: true, adapterVersion: '26.1224.1' });
    assert.throws(() => checkAdapterPairing({ ...base, adapterVersion: 'bad-version' }), /update-adapter-pairing\.mjs/);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, tag: 'adapters-v9.9.9' } }), /merge.*main.*re-run/s);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, asset: 'other.zip' } }), /asset/);
    const flipped = Buffer.from(fixture.zip); flipped[40] ^= 0xff;
    assert.throws(() => checkAdapterPairing({ ...base, integrationBytes: flipped }), /SHA-256/);
    assert.throws(() => checkAdapterPairing({ ...base, integrationBytes: Buffer.concat([fixture.zip, Buffer.from('x')]) }), /size/);
    assert.throws(() => checkAdapterPairing({ ...base, downloadedCatalog: Buffer.from('{"catalog_version":"26.1225.1"}') }), /Downloaded/);
    const badUrlCatalog = makeCatalog('26.1224.1');
    badUrlCatalog.adapters.pi.artifacts[0].url = 'https://example.com/wrong.zip';
    assert.throws(() => checkAdapterPairing({ ...base, catalog: badUrlCatalog }), /pi/);
    assert.throws(() => updatePairing({ root, adapterVersion: '26.1225.1', fromDir: from }), /catalog_version/);
    const mismatchDir = join(from, 'mismatch');
    makeFromDir(mismatchDir, '26.1225.1', { zipCatalogText: '{"different":true}\n' });
    assert.throws(() => updatePairing({ root, adapterVersion: '26.1225.1', fromDir: mismatchDir }), /identical/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
});

test('current repo pairing files pass checkAdapterPairing for pinned 0.0.1', () => {
  const lock = JSON.parse(readFileSync(join(repoRoot, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8'));
  const catalog = JSON.parse(readFileSync(join(repoRoot, 'apps/desktop/shared/launcher/rules/catalog.json'), 'utf8'));
  assert.deepEqual(checkAdapterPairing({ adapterVersion: '0.0.1', lock, catalog }), { ok: true, adapterVersion: '0.0.1' });
});
