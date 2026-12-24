import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { THREE_PART_VERSION, VERSION_RE, checkAdapterPairing } from './verify-adapter-pairing.mjs';
import { readStoredZipEntries, updatePairing } from './update-adapter-pairing.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const IDS = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];
const VERSION = '0.0.1.26.1224.1';
const NEXT_VERSION = '0.0.1.26.1225.1';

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

function makeCatalog(version, releaseVersion = version) {
  const adapters = {};
  for (const id of IDS) {
    adapters[id] = { artifacts: [{ url: `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${releaseVersion}/${id}-windows-x64-v${releaseVersion}.zip` }] };
  }
  return { schema_version: 1, catalog_version: version, adapters };
}

function makeFromDir(dir, version = VERSION, overrides = {}) {
  mkdirSync(dir, { recursive: true });
  const releaseVersion = overrides.releaseVersion || version;
  const assetName = `rovewire-integration-v${releaseVersion}.zip`;
  const catalogText = JSON.stringify(overrides.catalog || makeCatalog(version, releaseVersion), null, 2) + '\n';
  const commit = overrides.commit || '1234567890abcdef1234567890abcdef12345678';
  const r3 = 'f'.repeat(64);
  const entries = new Map([
    ['integration.json', Buffer.from(JSON.stringify({ version: '0.0.1', commit, r3_contract_sha256: r3, host_session_revision: 3 }))],
    ['catalog.json', Buffer.from(overrides.zipCatalogText || catalogText)],
  ]);
  for (const id of IDS) entries.set(`discovery/${id}.json`, Buffer.from(JSON.stringify({ id, version }) + '\n'));
  const zip = buildStoreZip(entries);
  writeFileSync(join(dir, 'catalog.json'), catalogText);
  writeFileSync(join(dir, assetName), zip);
  return { assetName, catalogText, zip, entries, commit, r3, version, releaseVersion };
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'rw-pair-root-'));
  mkdirSync(join(root, 'apps/desktop/shared/launcher'), { recursive: true });
  cpSync(join(repoRoot, 'apps/desktop/shared/adapter-assets.lock.json'), join(root, 'apps/desktop/shared/adapter-assets.lock.json'));
  cpSync(join(repoRoot, 'apps/desktop/shared/launcher/rules'), join(root, 'apps/desktop/shared/launcher/rules'), { recursive: true });
  cpSync(join(repoRoot, 'release.config.json'), join(root, 'release.config.json'));
  return root;
}

test('VERSION_RE accepts one to six numeric segments and rejects seven or invalid characters', () => {
  for (const version of ['0.0.1', VERSION, '1', '1.2.3.4.5.6']) {
    assert.equal(VERSION_RE.test(version), true, version);
    assert.equal(THREE_PART_VERSION.test(version), true, version);
  }
  for (const version of ['0.0.1.26.1224.1.1', '1.2.3.4.5.6.7', 'v0.0.1', '0..1', '1234567.1', '0.0.1-beta', '']) {
    assert.equal(VERSION_RE.test(version), false, version);
  }
});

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

test('updatePairing writes a unified six-part lock and checkAdapterPairing validates it', () => {
  const root = makeRoot();
  const from = mkdtempSync(join(tmpdir(), 'rw-pair-from-'));
  try {
    const beforeLock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8'));
    const fixture = makeFromDir(from, VERSION);
    const summary = updatePairing({ root, adapterVersion: VERSION, fromDir: from });
    assert.equal(summary.adapterVersion, VERSION);
    assert.equal(summary.releaseVersion, VERSION);
    assert.equal(summary.commit, fixture.commit);
    assert.equal(summary.bytes, fixture.zip.length);
    assert.equal(summary.sha256, createHash('sha256').update(fixture.zip).digest('hex'));
    const lockText = readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8');
    const afterLock = JSON.parse(lockText);
    assert.deepEqual(Object.keys(afterLock), Object.keys(beforeLock));
    assert.equal(afterLock.repository, beforeLock.repository);
    assert.equal(afterLock.host_session_revision, beforeLock.host_session_revision);
    assert.equal(afterLock.node_major, beforeLock.node_major);
    assert.equal(afterLock.tag, 'v' + VERSION);
    assert.equal(afterLock.asset, 'rovewire-integration-v' + VERSION + '.zip');
    assert.equal(afterLock.commit, fixture.commit);
    assert.equal(afterLock.r3_contract_sha256, fixture.r3);
    assert.ok(lockText.endsWith('\n'));
    assert.equal(readFileSync(join(root, 'apps/desktop/shared/launcher/rules/catalog.json'), 'utf8'), fixture.catalogText);
    for (const id of IDS) {
      assert.equal(readFileSync(join(root, `apps/desktop/shared/launcher/rules/${id}.json`), 'utf8'), fixture.entries.get(`discovery/${id}.json`).toString());
    }
    const base = {
      adapterVersion: VERSION,
      lock: afterLock,
      catalog: JSON.parse(fixture.catalogText),
      downloadedCatalog: Buffer.from(fixture.catalogText),
      integrationBytes: fixture.zip,
    };
    assert.deepEqual(checkAdapterPairing(base), { ok: true, adapterVersion: VERSION });
    assert.deepEqual(checkAdapterPairing({ ...base, adapterVersion: undefined }), { ok: true, adapterVersion: VERSION });
    assert.throws(() => checkAdapterPairing({ ...base, adapterVersion: 'bad-version' }), /update-adapter-pairing\.mjs/);
    assert.throws(() => checkAdapterPairing({ ...base, adapterVersion: '0.0.1.26.1224.1.1' }), /update-adapter-pairing\.mjs/);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, tag: 'adapters-v' + VERSION } }), /merge.*main.*re-run/s);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, tag: 'v' + NEXT_VERSION } }), /must equal/);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, asset: 'other.zip' } }), /asset/);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, asset: 'rovewire-integration-v1.2.zip' } }), /update-adapter-pairing\.mjs/);
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...afterLock, tag: 'v' + NEXT_VERSION, asset: 'rovewire-integration-v' + NEXT_VERSION + '.zip' } }), /does not match|must equal/);
    const flipped = Buffer.from(fixture.zip); flipped[40] ^= 0xff;
    assert.throws(() => checkAdapterPairing({ ...base, integrationBytes: flipped }), /SHA-256/);
    assert.throws(() => checkAdapterPairing({ ...base, integrationBytes: Buffer.concat([fixture.zip, Buffer.from('x')]) }), /size/);
    assert.throws(() => checkAdapterPairing({ ...base, downloadedCatalog: Buffer.from(JSON.stringify(makeCatalog(NEXT_VERSION))) }), /Downloaded/);
    const badUrlCatalog = makeCatalog(VERSION);
    badUrlCatalog.adapters.pi.artifacts[0].url = 'https://example.com/wrong.zip';
    assert.throws(() => checkAdapterPairing({ ...base, catalog: badUrlCatalog }), /pi/);
    assert.throws(() => updatePairing({ root, adapterVersion: NEXT_VERSION, fromDir: from }), /ENOENT/);
    const mismatchDir = join(from, 'mismatch');
    makeFromDir(mismatchDir, NEXT_VERSION, { zipCatalogText: '{"different":true}\n' });
    assert.throws(() => updatePairing({ root, adapterVersion: NEXT_VERSION, fromDir: mismatchDir }), /identical/);
    assert.throws(() => updatePairing({ root, adapterVersion: VERSION, releaseVersion: '26.1224.1', fromDir: from }), /six numeric parts/);
    assert.throws(() => updatePairing({ root, adapterVersion: VERSION, releaseVersion: NEXT_VERSION, fromDir: from }), /must equal/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
});

test('three-part adapter versions remain valid and can derive or use a six-part integration release', () => {
  const root = makeRoot();
  const from = mkdtempSync(join(tmpdir(), 'rw-pair-legacy-update-'));
  try {
    const fixture = makeFromDir(from, '26.1224.1', { releaseVersion: VERSION });
    const summary = updatePairing({ root, adapterVersion: '26.1224.1', fromDir: from });
    assert.equal(summary.adapterVersion, '26.1224.1');
    assert.equal(summary.releaseVersion, VERSION);
    assert.equal(summary.tag, 'v' + VERSION);
    assert.equal(summary.asset, fixture.assetName);
    const lock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8'));
    assert.deepEqual(checkAdapterPairing({ adapterVersion: '26.1224.1', lock, catalog: JSON.parse(fixture.catalogText) }), { ok: true, adapterVersion: '26.1224.1' });
    const threePartLock = { ...lock, tag: 'v0.0.1', asset: 'rovewire-integration-v0.0.1.zip' };
    assert.deepEqual(checkAdapterPairing({ lock: threePartLock, catalog: makeCatalog('0.0.1') }), { ok: true, adapterVersion: '0.0.1' });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
});

test('updatePairing CLI --from-dir updates by six-part version and offline verification accepts it', () => {
  const root = makeRoot();
  const from = mkdtempSync(join(tmpdir(), 'rw-pair-cli-'));
  try {
    const fixture = makeFromDir(from, VERSION);
    const script = fileURLToPath(new URL('./update-adapter-pairing.mjs', import.meta.url));
    const verifyScript = fileURLToPath(new URL('./verify-adapter-pairing.mjs', import.meta.url));
    const out = JSON.parse(execFileSync(process.execPath, [script, '--adapter-version', VERSION, '--from-dir', from, '--root', root], { encoding: 'utf8' }));
    assert.equal(out.adapterVersion, VERSION);
    assert.equal(out.releaseVersion, VERSION);
    assert.equal(out.tag, 'v' + VERSION);
    assert.equal(out.asset, fixture.assetName);
    const verified = execFileSync(process.execPath, [verifyScript, '--root', root, '--integration', join(from, fixture.assetName), '--catalog', join(from, 'catalog.json')], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(verified), { ok: true, adapterVersion: VERSION });
    const explicit = updatePairing({ root, adapterVersion: VERSION, releaseVersion: VERSION, fromDir: from });
    assert.equal(explicit.releaseVersion, VERSION);
    assert.equal(explicit.asset, fixture.assetName);
    const fromReleaseVersion = JSON.parse(execFileSync(process.execPath, [script, '--release-version', VERSION, '--from-dir', from, '--root', root], { encoding: 'utf8' }));
    assert.equal(fromReleaseVersion.adapterVersion, VERSION);
    assert.equal(fromReleaseVersion.releaseVersion, VERSION);
    assert.equal(fromReleaseVersion.tag, 'v' + VERSION);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  }
});

test('current repo pairing files pass checkAdapterPairing and via CLI', () => {
  const lock = JSON.parse(readFileSync(join(repoRoot, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8'));
  const catalog = JSON.parse(readFileSync(join(repoRoot, 'apps/desktop/shared/launcher/rules/catalog.json'), 'utf8'));
  const version = catalog.catalog_version;
  assert.match(version, VERSION_RE);
  assert.equal(lock.tag, 'v' + version);
  assert.equal(lock.asset, 'rovewire-integration-v' + version + '.zip');
  assert.deepEqual(checkAdapterPairing({ adapterVersion: version, lock, catalog }), { ok: true, adapterVersion: version });
  assert.deepEqual(checkAdapterPairing({ lock, catalog }), { ok: true, adapterVersion: version });
  const verifyScript = fileURLToPath(new URL('./verify-adapter-pairing.mjs', import.meta.url));
  const out = JSON.parse(execFileSync(process.execPath, [verifyScript, '--root', repoRoot], { encoding: 'utf8' }));
  assert.deepEqual(out, { ok: true, adapterVersion: version });
  // An unrelated integration asset name must not be accepted for the pinned version.
  assert.throws(() => checkAdapterPairing({ lock: { ...lock, asset: 'rovewire-integration-v9.9.9.zip' }, catalog }));
});
