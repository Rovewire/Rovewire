import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { AGENT_IDS, SESSION_HOST_IDS } from './adapter-catalog.mjs';
import { SESSION_HOST_MODULES } from './verify-adapter-downloads.mjs';
import { packagedAdapters } from './packaged-adapters.mjs';

const version = '0.0.2.26.1228.4';
const suffix = '-windows-x64-v' + version + '.zip';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const legacy = AGENT_IDS.filter(id => !SESSION_HOST_IDS.includes(id));
const cli = ['index.mjs', 'dist/cli.js', 'dist/driver.js', 'dist/host.js', 'dist/installation.js',
  'dist/journal.js', 'dist/native-history.js', 'dist/server.js'];
const modules = {
  codex: ['dist/cli.js', 'dist/compatibility.js', 'dist/discovery.js', 'dist/host.js',
    'dist/index.js', 'dist/server.js'],
  'claude-code': cli,
  antigravity: cli,
  dsh: ['dsh-bootstrap.mjs', 'dist/dsh-host.js', 'dist/index.js'],
  pi: ['dist/cli.js', 'dist/host.js', 'dist/pi/approval.js', 'dist/pi/discovery.js', 'dist/server.js'],
};

// STORE fixtures with both local headers and a central directory.
function zip(entries) {
  const chunks = [], directory = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const path = Buffer.from(name), data = Buffer.from(value);
    const header = Buffer.alloc(30), record = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(path.length, 26);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    chunks.push(header, path, data);
    directory.push(record, path);
    offset += header.length + path.length + data.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, central, end]);
}

function fixture(t, ids = legacy, edit) {
  const root = mkdtempSync(join(tmpdir(), 'packaged-adapters-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'release');
  mkdirSync(directory);
  const lock = {
    tag: 'v' + version, asset: 'rovewire-integration-v' + version + '.zip', commit: 'a'.repeat(40),
    host_session_revision: 3, r3_contract_sha256: 'b'.repeat(64),
  };
  const catalog = { schema_version: 1, protocol_revision: 3, catalog_version: version, adapters: {} };
  const common = new Map();
  const exports = {};
  for (const name of ['index', 'contract-data', 'journal', 'server']) {
    exports[name === 'index' ? '.' : './' + name] = './dist/' + name + '.js';
    common.set('dist/' + name + '.js', 'export {};');
  }
  common.set('package.json', JSON.stringify({ name: '@rovewire-labs/common', type: 'module', version, exports }));
  const integration = new Map([['integration.json', JSON.stringify({
    version: '0.0.1', commit: lock.commit, host_session_revision: 3, r3_contract_sha256: lock.r3_contract_sha256,
    catalog_schema: 1, discovery_schema: 1, launch_contract: 1,
  })]]);
  for (const [path, value] of common) integration.set('common/' + path, value);
  const offers = {};
  for (const id of [...ids].reverse()) {
    const identity = { schema_version: 1, agent_id: id, adapter_id: id };
    integration.set('discovery/' + id + '.json', JSON.stringify(identity));
    const entries = new Map([
      ['adapter.json', JSON.stringify({ ...identity, version, platform: 'windows', arch: 'x64', entry: 'launch.mjs',
        protocol_revision: 3, launch_contract: 1, runtime: 'node', min_node_version: '24.0.0' })],
      ['package.json', JSON.stringify({ version })], ['launch.mjs', 'export {};'],
    ]);
    for (const [path, value] of common) entries.set('node_modules/@rovewire-labs/common/' + path, value);
    for (const name of modules[id] ?? SESSION_HOST_MODULES) entries.set(name, 'export {};');
    edit?.(id, entries);
    const bytes = zip(entries);
    const digest = { sha256: sha256(bytes), size_bytes: bytes.length };
    writeFileSync(join(directory, id + suffix), bytes);
    offers[id] = { ...digest, version, notes: 'Adapter ' + id };
    catalog.adapters[id] = { artifacts: [{
      ...digest, os: 'windows', arch: 'x64', runtime_env: 'native', format: 'zip', entry: 'launch.mjs',
      url: 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/' + lock.tag + '/' + id + suffix,
    }] };
  }
  const frozen = Buffer.from(JSON.stringify(catalog) + '\n');
  writeFileSync(join(directory, 'catalog.json'), frozen);
  integration.set('catalog.json', frozen);
  const bytes = zip(integration);
  lock.bytes = bytes.length;
  lock.sha256 = sha256(bytes);
  writeFileSync(join(directory, lock.asset), bytes);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  function publish(adapters = offers, key = privateKey) {
    const payload = JSON.stringify({ format: 'rovewire-windows-x64-r3-v1', adapters });
    const signature = sign(null, Buffer.from(payload), key).toString('base64');
    writeFileSync(join(directory, 'index.json'), JSON.stringify({ payload, signature }, null, 2) + '\n');
  }
  publish();
  const options = { integration: join(directory, lock.asset), lock, catalog: frozen, publicKey: Buffer.from(pem), keys: [pem] };
  let call = 0;
  const load = () => packagedAdapters({ ...options, snapshot: join(root, 'input-' + call++) }).files;
  return { directory, load, options, publish, offers };
}

for (const ids of [legacy, AGENT_IDS]) {
  test('stages the exact signed index and ' + ids.length + ' frozen ZIPs in catalog order', t => {
    const { directory, load, options } = fixture(t, ids);
    const files = load();
    const prefix = 'resources/adapters/';
    assert.deepEqual([...files.keys()], [prefix + 'index.json', ...ids.map(id => prefix + id + '.zip')]);
    const index = join(directory, 'index.json');
    assert.deepEqual(files.get(prefix + 'index.json'), readFileSync(index));
    for (const id of ids) assert.deepEqual(files.get(prefix + id + '.zip'), readFileSync(join(directory, id + suffix)));
    const original = files.get(prefix + 'pi.zip');
    const path = join(directory, 'pi' + suffix);
    const bad = Buffer.from(original);
    bad[40] ^= 1;
    writeFileSync(path, bad);
    assert.notDeepEqual(original, bad);
    assert.throws(load, /ZIP SHA-256/);
    writeFileSync(path, original.subarray(1));
    assert.throws(load, /size/);
    writeFileSync(path, original);
    writeFileSync(options.integration, Buffer.alloc(options.lock.bytes));
    assert.throws(load, /SHA-256/);
  });
}

test('rejects incomplete, mixed or expanded release directories and mismatched frozen inputs', t => {
  const { directory, load, options } = fixture(t);
  const path = join(directory, 'pi' + suffix);
  for (const name of ['pi-windows-x64-v0.0.1.26.1225.1.zip', 'other' + suffix, 'extra.txt']) {
    const extra = join(directory, name);
    writeFileSync(extra, 'extra');
    assert.throws(load, /inventory/);
    rmSync(extra);
  }
  const index = join(directory, 'index.json');
  renameSync(index, index + '.partial');
  assert.throws(load, /inventory/);
  renameSync(index + '.partial', index);
  const published = join(directory, 'catalog.json');
  writeFileSync(published, options.catalog.toString().replace('windows', 'invalid'));
  assert.throws(load, /catalog/);
  writeFileSync(published, options.catalog);
  rmSync(path);
  assert.throws(load, /inventory/);
  mkdirSync(path);
  assert.throws(load, /regular/);
});

test('the repository signer is required even when a second update key is embedded', t => {
  const { directory, load, options, publish, offers } = fixture(t);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  options.keys.push(publicKey.export({ type: 'spki', format: 'pem' }));
  load();
  publish(offers, privateKey);
  assert.throws(load, /invalid_index/);
  publish();
  options.keys.shift();
  assert.throws(load, /paired update key/);
  options.keys.push(options.publicKey.toString());
  const index = join(directory, 'index.json');
  const envelope = JSON.parse(readFileSync(index));
  envelope.payload += ' ';
  writeFileSync(index, JSON.stringify(envelope));
  assert.throws(load, /invalid_index/);
  writeFileSync(index, Buffer.alloc(65537));
  assert.throws(load, /size/);
});

test('a valid signature cannot change the pinned set, version, size or digest', t => {
  const { load, publish, offers } = fixture(t);
  const { pi, ...partial } = offers;
  publish(partial);
  assert.throws(load, /Missing required adapter/);
  publish({ ...offers, '../escape': pi });
  assert.throws(load, /Unknown adapter/);
  for (const [field, value] of [['version', '0.0.2.26.1228.5'], ['size_bytes', pi.size_bytes + 1], ['sha256', '0'.repeat(64)]]) {
    publish({ ...offers, pi: { ...pi, [field]: value } });
    assert.throws(load, new RegExp(field));
  }
});

test('the inner runtime is still checked when the lock, signed hashes and package agree', t => {
  const { load } = fixture(t, AGENT_IDS, (id, files) => {
    if (id === 'cursor') files.delete('session-host/host.mjs');
  });
  assert.throws(load, /session-host\/host\.mjs/);
});

test('release names never supply an ID, platform, version or integration commit', t => {
  const { load, options } = fixture(t);
  const original = options.catalog;
  const editCatalog = edit => {
    const catalog = JSON.parse(original);
    edit(catalog.adapters);
    options.catalog = Buffer.from(JSON.stringify(catalog) + '\n');
  };
  editCatalog(adapters => { adapters['../foreign'] = adapters.pi; });
  assert.throws(load, /Unknown adapter/);
  editCatalog(adapters => { adapters.pi.artifacts[0].arch = 'arm64'; });
  assert.throws(load, /Invalid Windows adapter/);
  editCatalog(adapters => { adapters.pi.artifacts[0].url = adapters.codex.artifacts[0].url; });
  assert.throws(load, /URL mismatch/);
  options.catalog = original;
  options.lock.commit = 'f'.repeat(40);
  assert.throws(load, /metadata mismatch for commit/);
  options.lock.tag = 'v0.0.2.26.1229.1';
  assert.throws(load, /rovewire-integration/);
});

test('reference bytes stay fixed if a valid signed index is reformatted later', t => {
  const { load, directory } = fixture(t);
  const path = join(directory, 'index.json');
  const first = load();
  const original = readFileSync(path);
  writeFileSync(path, JSON.stringify(JSON.parse(original)));
  const second = load();
  const entry = 'resources/adapters/index.json';
  assert.deepEqual(first.get(entry), original);
  assert.notDeepEqual(first.get(entry), second.get(entry));
  assert.deepEqual(second.get(entry), readFileSync(path));
});
