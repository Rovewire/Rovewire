import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { AGENT_IDS, THREE_PART_VERSION, VERSION_RE, checkAdapterPairing } from './verify-adapter-pairing.mjs';
import { readStoredZipEntries, updatePairing } from './update-adapter-pairing.mjs';
import { SESSION_HOST_MODULES, verifyAdapterDownloads } from './verify-adapter-downloads.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const IDS = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];
const NEW_IDS = [
  'zcode', 'kimi-code', 'opencode', 'copilot', 'hermes',
  'minimax-code', 'cline', 'kilo', 'qoder', 'cursor',
];
const ALL_IDS = [...IDS, ...NEW_IDS];
// Keep the fixture inventory independent of the verifier. These are the
// managed entry points shipped by the original Windows packages.
const CLI_HOST = ['index.mjs', 'dist/cli.js', 'dist/driver.js', 'dist/host.js', 'dist/installation.js',
  'dist/journal.js', 'dist/native-history.js', 'dist/server.js'];
const COMPILED = {
  codex: ['dist/cli.js', 'dist/compatibility.js', 'dist/discovery.js', 'dist/host.js',
    'dist/index.js', 'dist/server.js'],
  'claude-code': CLI_HOST,
  antigravity: CLI_HOST,
  dsh: ['dsh-bootstrap.mjs', 'dist/dsh-host.js', 'dist/index.js'],
  pi: ['dist/cli.js', 'dist/host.js', 'dist/pi/approval.js', 'dist/pi/discovery.js', 'dist/server.js'],
};
const COMMON = 'node_modules/@rovewire-labs/common';
const CONTRACT_DATA = Buffer.from('export const registry = {};');
const VERSION = '0.0.1.26.1224.1';
const NEXT_VERSION = '0.0.1.26.1225.1';

export function buildStoreZip(files) {
  const chunks = [];
  const records = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    chunks.push(header, nameBuf, data);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    records.push(record, nameBuf);
    offset += header.length + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(records.length / 2, 8);
  end.writeUInt16LE(records.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

function makeCatalog(version, releaseVersion = version, ids = IDS) {
  const adapters = {};
  for (const id of ids) {
    adapters[id] = { artifacts: [{
      os: 'windows', arch: 'x64', runtime_env: 'native', format: 'zip', entry: 'launch.mjs',
      url: `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${releaseVersion}/${id}-windows-x64-v${releaseVersion}.zip`,
      size_bytes: 1024, sha256: 'a'.repeat(64),
    }] };
  }
  return { schema_version: 1, protocol_revision: 3, catalog_version: version, adapters };
}

function addCommon(files, prefix, expanded) {
  const integration = prefix === 'common';
  const exports = {};
  const names = ['index', 'gateway-transport', 'gateway-wire', 'json', 'manifest', 'session-exchange',
    'live-window', 'contract-data', 'workspace', 'launch-contract'];
  if (expanded) names.push('journal', 'server');
  for (const name of names) {
    const path = './dist/' + name + '.js';
    const types = './dist/' + name + '.d.ts';
    exports[name === 'index' ? '.' : './' + name] = integration ? { types, default: path } : path;
    files.set(prefix + path.slice(1), name === 'contract-data' ? CONTRACT_DATA : `export const name = '${name}';`);
    if (integration) files.set(prefix + types.slice(1), 'export declare const name: string;');
  }
  files.set(prefix + '/package.json', JSON.stringify({
    name: '@rovewire-labs/common', version: '0.0.1', type: 'module', exports,
  }));
}

function makeFromDir(dir, version = VERSION, overrides = {}) {
  mkdirSync(dir, { recursive: true });
  const releaseVersion = overrides.releaseVersion || version;
  const assetName = `rovewire-integration-v${releaseVersion}.zip`;
  const catalog = overrides.catalog || makeCatalog(version, releaseVersion, overrides.ids);
  const ids = Object.keys(catalog.adapters);
  const catalogText = JSON.stringify(catalog, null, 2) + '\n';
  const commit = overrides.commit || '1234567890abcdef1234567890abcdef12345678';
  const r3 = overrides.r3 || 'f'.repeat(64);
  const entries = new Map([
    ['integration.json', Buffer.from(JSON.stringify({
      version: '0.0.1', commit, r3_contract_sha256: r3, host_session_revision: 3,
      catalog_schema: 1, discovery_schema: 1, launch_contract: 1,
    }))],
    ['catalog.json', Buffer.from(overrides.zipCatalogText || catalogText)],
  ]);
  addCommon(entries, 'common', ids.some(id => NEW_IDS.includes(id)));
  for (const id of ids) {
    const rule = id === 'dsh'
      ? JSON.parse(readFileSync(join(repoRoot, 'apps/desktop/shared/launcher/rules/dsh.json'), 'utf8'))
      : { schema_version: 1, agent_id: id, adapter_id: id, display_name: id, platforms: [{ os: 'windows', arch: 'x64' }] };
    entries.set(`discovery/${id}.json`, Buffer.from(JSON.stringify(rule) + '\n'));
  }
  overrides.edit?.(entries);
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

test('DSH runtime follows the paired rule and rejects an unknown override before updating pins', t => {
  const root = makeRoot();
  const from = mkdtempSync(join(tmpdir(), 'rw-dsh-pair-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(from, { recursive: true, force: true });
  });
  const runtime = join(root, 'scripts/distribution/node-windows-x64.json');
  const lock = join(root, 'apps/desktop/shared/adapter-assets.lock.json');
  const dsh = join(root, 'apps/desktop/shared/launcher/rules/dsh.json');
  const rule = JSON.parse(readFileSync(dsh, 'utf8'));
  const engines = rule.platforms[0].identity.engines;
  const { entries, assetName } = makeFromDir(from);
  function pair() {
    entries.set('discovery/dsh.json', Buffer.from(JSON.stringify(rule) + '\n'));
    writeFileSync(join(from, assetName), buildStoreZip(entries));
    updatePairing({ root, adapterVersion: VERSION, fromDir: from });
    return JSON.parse(readFileSync(runtime, 'utf8'));
  }

  delete engines.node_by_version;
  const legacy = pair();
  assert.equal(legacy.version, '24.17.0');
  const range = '^24.22.3 || >=26.13.1';
  engines.node_by_version = { '0.3.0-rc.4': range, '0.3.0-rc.5': range };
  const candidate = pair();
  assert.equal(candidate.version, '24.24.0');
  assert.equal(candidate.bytes, 91081032);
  assert.equal(candidate.sha256, '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e');
  assert.equal(candidate.license_bytes, 157609);
  assert.equal(candidate.license_sha256, '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b');

  const extended = { ...engines.node_by_version, '0.4.0-rc.1': range };
  engines.node_by_version = extended;
  assert.deepEqual(pair(), candidate);
  assert.deepEqual(JSON.parse(readFileSync(dsh, 'utf8')).platforms[0].identity.engines.node_by_version, extended);

  const pins = () => [lock, dsh, runtime].map(file => readFileSync(file, 'utf8'));
  const saved = pins();
  for (const value of [null, {}, { '*': '*' }, { '0.3.0-rc.5': range }, { '0.3.0-rc.4': range },
    { '0.3.0-rc.4': range, '0.3.0-rc.5': '>=24' }, { '0.4.0-rc.1': range },
    { ...extended, '0.4.0-rc.1': '>=24' }, { ...extended, '0.4.0-alpha.2': range }]) {
    engines.node_by_version = value;
    assert.throws(pair, /Unreviewed DSH engine override/);
    assert.deepEqual(pins(), saved);
  }
  delete engines.node_by_version;
  assert.deepEqual(pair(), legacy);
  delete engines.node;
  assert.throws(pair, /Unexpected legacy DSH engine/);
  rule.platforms[0].arch = 'arm64';
  assert.throws(pair, /Unexpected DSH architecture/);
});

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
  assert.throws(() => readStoredZipEntries(zip.subarray(0, zip.indexOf('world!') + 5)), /Truncated/);
  assert.throws(() => readStoredZipEntries(buildStoreZip([['A.json', 'x'], ['a.json', 'y']])), /duplicate/);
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

test('catalog validation accepts both published sets and rejects missing, unknown or swapped adapters', () => {
  assert.deepEqual(AGENT_IDS, ALL_IDS);
  const lock = { tag: 'v' + VERSION, asset: `rovewire-integration-v${VERSION}.zip` };
  const check = catalog => checkAdapterPairing({ catalog, lock });
  for (const ids of [IDS, [...ALL_IDS].reverse()]) {
    assert.equal(check(makeCatalog(VERSION, VERSION, ids)).ok, true);
    for (const id of ids) {
      const missing = makeCatalog(VERSION, VERSION, ids.filter(name => name !== id));
      assert.throws(() => check(missing), new RegExp('Missing required adapter ' + id));
    }
    for (const id of ['qoder-cn', 'unsupported', 'constructor']) {
      const extra = makeCatalog(VERSION, VERSION, [...ids, id]);
      assert.throws(() => check(extra), /Unknown adapter/);
    }
  }
  for (const id of NEW_IDS) {
    const catalog = makeCatalog(VERSION, VERSION, ALL_IDS);
    const [artifact] = catalog.adapters[id].artifacts;
    artifact.url = catalog.adapters.pi.artifacts[0].url;
    assert.throws(() => check(catalog), new RegExp('URL mismatch for ' + id));
  }
  const duplicate = makeCatalog(VERSION, VERSION, ALL_IDS);
  duplicate.adapters.cursor.artifacts.push(duplicate.adapters.pi.artifacts[0]);
  assert.throws(() => check(duplicate), /one Windows artifact for cursor/);
});

test('pairing copies all fifteen discovery rules and pins the new R3 digest without accepting the old one', t => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fromDir = join(root, 'download');
  const fixture = makeFromDir(fromDir, NEXT_VERSION, { ids: ALL_IDS, r3: 'd'.repeat(64) });
  updatePairing({ root, fromDir });
  const lock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json')));
  const rulesDir = join(root, 'apps/desktop/shared/launcher/rules');
  const catalog = readFileSync(join(rulesDir, 'catalog.json'));
  assert.equal(lock.r3_contract_sha256, fixture.r3);
  assert.equal(catalog.toString(), fixture.catalogText);
  for (const id of ALL_IDS) {
    assert.deepEqual(readFileSync(join(rulesDir, id + '.json')), fixture.entries.get(`discovery/${id}.json`));
  }
  const base = { catalog, rulesDir, lock, integrationBytes: fixture.zip };
  assert.equal(checkAdapterPairing(base).ok, true);
  for (const [field, value] of [['r3_contract_sha256', 'e'.repeat(64)], ['commit', 'a'.repeat(40)], ['host_session_revision', 2]]) {
    assert.throws(() => checkAdapterPairing({ ...base, lock: { ...lock, [field]: value } }), new RegExp(field));
  }
  writeFileSync(join(rulesDir, 'cursor.json'), fixture.entries.get('discovery/cline.json'));
  assert.throws(() => checkAdapterPairing(base), /Frozen rule mismatch for cursor/);
});

test('development pairing rejects stray ZIPs before writing pins, even without an index', t => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fromDir = join(root, 'download');
  const { zip } = makeFromDir(fromDir, NEXT_VERSION, { ids: ALL_IDS });
  const snapshot = () => ['adapter-assets.lock.json', 'launcher/rules/catalog.json', 'launcher/rules/pi.json']
    .map(name => readFileSync(join(root, 'apps/desktop/shared', name)));
  const before = snapshot();
  for (const name of [`pi-windows-x64-v${VERSION}.zip`, `rovewire-integration-v${VERSION}.ZIP`, 'backup.zip']) {
    const path = join(fromDir, name);
    writeFileSync(path, zip);
    assert.throws(() => updatePairing({ root, fromDir }), /unexpected adapter ZIP/);
    assert.deepEqual(snapshot(), before);
    rmSync(path);
  }
  writeFileSync(join(fromDir, `pi-windows-x64-v${VERSION}.zip.sha256`), 'checksum');
  assert.equal(updatePairing({ root, fromDir }).releaseVersion, NEXT_VERSION);
});

test('invalid integration inputs fail before any pairing files are changed', t => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fromDir = join(root, 'download');
  const paths = [
    'apps/desktop/shared/adapter-assets.lock.json',
    'apps/desktop/shared/launcher/rules/catalog.json',
    'apps/desktop/shared/launcher/rules/codex.json',
  ];
  const snapshot = () => paths.map(path => readFileSync(join(root, path)));
  const before = snapshot();
  const badUrl = makeCatalog(NEXT_VERSION, NEXT_VERSION, ALL_IDS);
  badUrl.adapters.cursor.artifacts[0].url = 'https://example.invalid/cursor.zip';
  for (const [options, message] of [
    [{ ids: ALL_IDS.slice(1) }, /Missing required adapter codex/],
    [{ ids: [...ALL_IDS, 'qoder-cn'] }, /Unknown adapter/],
    [{ catalog: badUrl }, /URL mismatch for cursor/],
    [{ edit: entries => entries.delete('discovery/cursor.json') }, /discovery\/cursor/],
    [{ edit: entries => entries.set('discovery/cursor.json', entries.get('discovery/cline.json')) }, /rule for cursor/],
    [{ edit: entries => entries.set('discovery/extra.json', '{}') }, /Unexpected discovery/],
    [{ edit: entries => entries.delete('common/dist/journal.js') }, /journal\.js/],
    [{ edit: entries => entries.delete('common/dist/server.js') }, /server\.js/],
  ]) {
    makeFromDir(fromDir, NEXT_VERSION, { ids: ALL_IDS, ...options });
    assert.throws(() => updatePairing({ root, fromDir }), message);
    assert.deepEqual(snapshot(), before);
  }
});

function signedDownloads(directory, ids, {
  editZip, editId = 'cursor', editIndex, editIntegration, sessionModules = SESSION_HOST_MODULES,
} = {}) {
  const version = NEXT_VERSION;
  const catalog = makeCatalog(version, version, ids);
  const adapters = {};
  for (const id of ids) {
    const manifest = {
      schema_version: 1, agent_id: id, adapter_id: id, version, platform: 'windows', arch: 'x64',
      runtime: 'node', entry: 'launch.mjs', protocol_revision: 3, launch_contract: 1,
      min_node_version: NEW_IDS.includes(id) ? '24.17.0' : id === 'dsh' ? '24.9.0' : '22.19.0',
    };
    const files = new Map([
      ['adapter.json', JSON.stringify(manifest)],
      ['package.json', JSON.stringify({ version })],
      ['launch.mjs', 'export {};'],
    ]);
    addCommon(files, COMMON, ids.length === ALL_IDS.length);
    for (const name of COMPILED[id] ?? sessionModules) files.set(name, 'export {};');
    if (id === editId) editZip?.(files);
    const zip = buildStoreZip(files);
    writeFileSync(join(directory, `${id}-windows-x64-v${version}.zip`), zip);
    const digest = { size_bytes: zip.length, sha256: createHash('sha256').update(zip).digest('hex') };
    Object.assign(catalog.adapters[id].artifacts[0], digest);
    adapters[id] = { ...digest, version, notes: 'Update ' + id };
  }
  editIndex?.(adapters);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const payload = JSON.stringify({ format: 'rovewire-windows-x64-r3-v1', adapters });
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
  writeFileSync(join(directory, 'index.json'), JSON.stringify({ payload, signature }));
  const { zip: integrationBytes } = makeFromDir(directory, version, { catalog, edit: editIntegration });
  return { directory, catalog, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), integrationBytes };
}

test('release verifies signed independent ZIPs against the integration and detects tampering', t => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyDir = join(root, 'apps/desktop/shared/update-public-keys');
  mkdirSync(keyDir);
  for (const ids of [IDS, ALL_IDS]) {
    const dir = join(root, 'downloads-' + ids.length);
    mkdirSync(dir);
    const { catalog, publicKey, integrationBytes } = signedDownloads(dir, ids);
    writeFileSync(join(keyDir, 'adapter-index-public.pem'), publicKey);
    updatePairing({ root, fromDir: dir });
    const lock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json')));
    const base = { catalog, lock, adaptersDir: dir, publicKey, integrationBytes };
    const oldZip = join(dir, `pi-windows-x64-v${VERSION}.zip`);
    cpSync(join(dir, `pi-windows-x64-v${NEXT_VERSION}.zip`), oldZip);
    assert.throws(() => checkAdapterPairing(base), /unexpected adapter ZIP/);
    assert.throws(() => updatePairing({ root, fromDir: dir }), /unexpected adapter ZIP/);
    rmSync(oldZip);
    rmSync(join(dir, lock.asset));
    assert.equal(checkAdapterPairing(base).ok, true);
    // The caller may have obtained the verified integration separately.
    // A different ZIP beside index.json must not replace those bytes.
    makeFromDir(dir, NEXT_VERSION, {
      catalog, edit: files => files.set('common/dist/index.js', 'export const other = true;'),
    });
    assert.equal(checkAdapterPairing(base).ok, true);
    writeFileSync(join(dir, lock.asset), integrationBytes);
    const id = ids.at(-1);
    const path = join(dir, `${id}-windows-x64-v${NEXT_VERSION}.zip`);
    const bytes = readFileSync(path);
    bytes[50] ^= 1;
    writeFileSync(path, bytes);
    assert.throws(() => checkAdapterPairing(base), /ZIP SHA-256/);
    assert.throws(() => updatePairing({ root, fromDir: dir }), /ZIP SHA-256/);
    const indexPath = join(dir, 'index.json');
    const index = JSON.parse(readFileSync(indexPath));
    index.payload += ' ';
    writeFileSync(indexPath, JSON.stringify(index));
    assert.throws(() => checkAdapterPairing(base), /invalid_index/);
    assert.throws(() => updatePairing({ root, fromDir: dir }), /invalid_index/);
  }
});

test('a signed change to common JavaScript fails before pairing writes and during release verification', t => {
  for (const [ids, id, module] of [
    [IDS, 'pi', 'gateway-wire'],
    [ALL_IDS, 'codex', 'journal'],
    [ALL_IDS, 'cursor', 'server'],
  ]) {
    const root = makeRoot();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const shared = join(root, 'apps/desktop/shared');
    const dir = join(root, 'downloads');
    mkdirSync(dir);
    mkdirSync(join(shared, 'update-public-keys'));
    // Change the module before computing ZIP hashes, catalog and signature.
    // The signed ZIP and the integration still agree on contract-data.js.
    const path = 'dist/' + module + '.js';
    const { catalog, publicKey, integrationBytes } = signedDownloads(dir, ids, {
      editId: id, editZip: files => files.set(COMMON + '/' + path, 'export const changed = true;'),
    });
    writeFileSync(join(shared, 'update-public-keys/adapter-index-public.pem'), publicKey);
    const snapshot = () => ['adapter-assets.lock.json', 'launcher/rules/catalog.json', 'launcher/rules/pi.json']
      .map(file => readFileSync(join(shared, file)));
    const before = snapshot();
    const mismatch = { message: id + ' common/' + path + ' differs from the paired integration' };
    assert.throws(() => updatePairing({ root, fromDir: dir }), mismatch);
    assert.deepEqual(snapshot(), before);

    // A development pairing can be made from only the integration and
    // catalog. The release verifier must still compare every signed ZIP.
    const fromDir = join(root, 'integration-only');
    makeFromDir(fromDir, NEXT_VERSION, { catalog });
    updatePairing({ root, fromDir });
    const lock = JSON.parse(readFileSync(join(shared, 'adapter-assets.lock.json')));
    assert.throws(() => checkAdapterPairing({
      catalog, lock, integrationBytes, adaptersDir: dir, publicKey,
    }), mismatch);
  }
});

test('both release inventories require the managed runtime of each compiled adapter', t => {
  const root = mkdtempSync(join(tmpdir(), 'rw-pair-compiled-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [ids, empty] of [[IDS, false], [ALL_IDS, true]]) {
    const dir = join(root, String(ids.length));
    mkdirSync(dir);
    // Damage the runtime before hashing and signing. The catalog, signature
    // and common modules still match, including the original five-package layout.
    for (const id of IDS) {
      for (const name of COMPILED[id]) {
        const args = signedDownloads(dir, ids, {
          editId: id,
          editZip(files) {
            if (empty) files.set(name, '');
            else files.delete(name);
          },
        });
        assert.throws(() => verifyAdapterDownloads(args), { message: 'Missing ZIP entry ' + name },
          id + (empty ? ' empty ' : ' missing ') + name);
      }
    }
  }
});

test('identical signed session hosts must each contain the complete launcher runtime', t => {
  assert.equal(new Set(SESSION_HOST_MODULES).size, 17, 'Expected the full launcher module inventory');
  const dir = mkdtempSync(join(tmpdir(), 'rw-pair-session-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Omit the same module from all ten ZIPs before computing the catalog
  // and signature. Comparing their file hashes with one another still succeeds.
  for (const missing of SESSION_HOST_MODULES) {
    const args = signedDownloads(dir, ALL_IDS, {
      sessionModules: SESSION_HOST_MODULES.filter(name => name !== missing),
    });
    assert.throws(() => verifyAdapterDownloads(args), { message: 'Missing ZIP entry ' + missing });
  }
});

function editCommonExports(files, edit) {
  const name = COMMON + '/package.json';
  const pkg = JSON.parse(files.get(name));
  edit(pkg.exports);
  files.set(name, JSON.stringify(pkg));
}

test('a valid signature cannot authorize a different release, agent, contract or incomplete runtime', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-pair-downloads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [changes, message] of [
    [{ editIndex: entries => delete entries.pi }, /Missing required adapter pi/],
    [{ editIndex: entries => { entries.other = entries.cursor; } }, /Unknown adapter/],
    [{ editIndex: entries => { entries.cursor.version = VERSION; } }, /cursor signed version/],
    [{ editIndex: entries => { entries.cursor.sha256 = 'e'.repeat(64); } }, /cursor catalog sha256/],
    [{ editZip: files => files.set('adapter.json', JSON.stringify({ agent_id: 'cline' })) }, /cursor adapter.json agent_id/],
    [{ editZip: files => {
      const manifest = JSON.parse(files.get('adapter.json'));
      files.set('adapter.json', JSON.stringify({ ...manifest, min_node_version: '999.0.0' }));
    } }, /incompatible Node/],
    [{ editZip: files => files.delete('session-host/index.mjs') }, /session-host\/index\.mjs/],
    [{ editZip: files => files.set('session-host/inventory.mjs', '') }, /Missing ZIP entry session-host\/inventory\.mjs/],
    [{ editZip: files => files.set('session-host/acp.mjs', 'export const changed = true;') }, /same complete session host/],
    [{ editZip: files => files.set('session-host/extra.mjs', 'export {};') }, /same complete session host/],
    [{ editZip: files => files.set('dist/cli.js', 'export {};') }, /must use the shared session host/],
    [{ editZip: files => files.delete(COMMON + '/dist/journal.js') }, /journal\.js/],
    [{ editZip: files => files.set(COMMON + '/dist/contract-data.js', 'other') }, /R3 contract/],
    [{ editZip: files => files.set(COMMON + '/dist/extra.js', 'export {};') }, /cursor unexpected common\/dist\/extra\.js/],
    [{ editIntegration: files => files.set('common/dist/extra.js', 'export {};') }, /codex common\/dist\/extra\.js/],
    [{ editIntegration: files => files.set('common/dist/server.js', 'export {};') }, /codex common\/dist\/server\.js/],
    [{ editZip: files => editCommonExports(files, targets => delete targets['./manifest']) }, /cursor common exports/],
    [{ editZip: files => editCommonExports(files, targets => {
      targets['./extra'] = targets['./workspace'];
    }) }, /cursor common exports/],
    [{ editZip: files => editCommonExports(files, targets => {
      targets['./gateway-wire'] = targets['./json'];
    }) }, /cursor common exports/],
    [{ editZip: files => editCommonExports(files, targets => {
      targets['./journal'] = { import: targets['./server'], default: targets['./journal'] };
    }) }, /Unexpected condition in common export .\/journal/],
  ]) {
    const args = signedDownloads(dir, ALL_IDS, changes);
    assert.throws(() => verifyAdapterDownloads(args), message);
  }
  const args = signedDownloads(dir, ALL_IDS);
  assert.throws(() => verifyAdapterDownloads({
    ...args, integrationBytes: undefined, contractData: CONTRACT_DATA,
  }), /require the paired integration ZIP/);
  const suffix = `-windows-x64-v${NEXT_VERSION}.zip`;
  const cursor = join(dir, 'cursor' + suffix);
  const archive = readFileSync(cursor);
  rmSync(cursor);
  assert.throws(() => verifyAdapterDownloads(args), /Missing or unexpected adapter ZIP/);
  writeFileSync(cursor, archive);
  writeFileSync(join(dir, 'unknown' + suffix), archive);
  assert.throws(() => verifyAdapterDownloads(args), /Missing or unexpected adapter ZIP/);
});

test('three-part adapter versions remain valid and can derive or use a six-part integration release', () => {
  const root = makeRoot();
  const from = mkdtempSync(join(tmpdir(), 'rw-pair-legacy-update-'));
  try {
    writeFileSync(join(root, 'release.config.json'), JSON.stringify({ base_version: '0.0.1' }));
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
    const verified = execFileSync(process.execPath, [verifyScript, '--arch', 'x64', '--root', root, '--integration', join(from, fixture.assetName), '--catalog', join(from, 'catalog.json')], { encoding: 'utf8' });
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
