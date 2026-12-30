import { windowsTarget } from './windows-target.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { decodeIndex, rank, validVersion } from '../../apps/desktop/shared/service/adapter-updates.mjs';
import { readStoredZipEntries, requireEntry } from './adapter-archive.mjs';
import { bundledAgentIds, catalogAgentIds, SESSION_HOST_IDS } from './adapter-catalog.mjs';
import { checkAdapterRuntime, readIntegrationRuntime } from './common-runtime.mjs';
import armNode from './node-windows-arm64.json' with { type: 'json' };
import x64Node from './node-windows-x64.json' with { type: 'json' };

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Match the launcher's has_runtime minimum for both published inventories.
// The standalone CLI alone cannot start a managed adapter.
const cliHostModules = [
  'dist/cli.js', 'dist/installation.js', 'dist/host.js', 'dist/server.js',
  'dist/driver.js', 'dist/native-history.js', 'dist/journal.js', 'index.mjs',
];
const compiledModules = {
  codex: ['dist/cli.js', 'dist/index.js', 'dist/discovery.js', 'dist/compatibility.js',
    'dist/host.js', 'dist/server.js'],
  'claude-code': cliHostModules,
  antigravity: cliHostModules,
  dsh: ['dist/index.js', 'dsh-bootstrap.mjs', 'dist/dsh-host.js'],
  pi: ['dist/cli.js', 'dist/pi/discovery.js', 'dist/pi/approval.js', 'dist/host.js', 'dist/server.js'],
};

// Both drivers load at startup. Comparing ZIPs alone misses a module
// omitted from every session host.
export const SESSION_HOST_MODULES = Object.freeze([
  'acp-config', 'acp-events', 'acp-interactions', 'acp', 'changes', 'controls',
  'host', 'index', 'installation', 'interactions', 'inventory', 'pool', 'rpc',
  'turn', 'zcode-projection', 'zcode-rpc', 'zcode',
].map(name => 'session-host/' + name + '.mjs'));

function checkPackage(bytes, id, version, runtime, arch) {
  const files = readStoredZipEntries(bytes, { requireDirectory: true });
  const adapter = JSON.parse(requireEntry(files, 'adapter.json'));
  const pkg = JSON.parse(requireEntry(files, 'package.json'));
  assert.equal(pkg.version, version, id + ' package version');
  for (const [field, expected] of Object.entries({
    agent_id: id, adapter_id: id, version, platform: 'windows', arch, entry: 'launch.mjs',
    protocol_revision: 3, launch_contract: 1, runtime: 'node',
  })) {
    assert.equal(adapter[field], expected, id + ' adapter.json ' + field);
  }
  const minimum = adapter.min_node_version;
  assert.ok(typeof minimum === 'string' && validVersion.test(minimum) && minimum.split('.').length === 3 &&
    rank(minimum) <= rank((arch === 'arm64' ? armNode : x64Node).version), id + ' requires an incompatible Node.js runtime');
  requireEntry(files, 'launch.mjs');
  checkAdapterRuntime(files, id, runtime);
  if (SESSION_HOST_IDS.includes(id)) {
    for (const name of SESSION_HOST_MODULES) requireEntry(files, name);
    const modules = new Map();
    for (const name of files.keys()) {
      assert.ok(!name.startsWith('dist/'), id + ' must use the shared session host');
      if (!name.startsWith('session-host/')) continue;
      assert.match(name, /^session-host\/[\w.-]+\.mjs$/, id + ' unexpected session host file');
      modules.set(name, sha256(requireEntry(files, name)));
    }
    return modules;
  }
  for (const name of compiledModules[id]) requireEntry(files, name);
}

// Development directories may omit the independent downloads. In either
// mode, inspect every ZIP, including other versions and case variants.
export function checkAdapterZipNames(directory, ids, version, { requireAll = false, arch = 'x64' } = {}) {
  const expected = new Set(ids.map(id => `${id}-windows-${arch}-v${version}.zip`));
  const integration = `${windowsTarget(arch).integration}${version}.zip`;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!/\.zip$/i.test(entry.name)) continue;
    assert.ok(entry.isFile() && (entry.name === integration || expected.delete(entry.name)),
      'Missing or unexpected adapter ZIP: ' + entry.name);
  }
  if (requireAll) assert.equal(expected.size, 0, 'Missing or unexpected adapter ZIP: ' + [...expected].join(', '));
}

// A release must publish every catalog ZIP at the URL the launcher derives.
// Runtime updates remain independent and can select just one signed entry.
export function verifyAdapterDownloads({ directory, catalog, publicKey, integrationBytes, arch = 'x64' }) {
  const version = catalog.catalog_version;
  assert.ok(typeof version === 'string' && validVersion.test(version) && version.split('.').length === 6,
    'Signed downloads require a six-part release version');
  const ids = catalogAgentIds(catalog, version, undefined, arch);
  // Use the very bytes checked against the lock or about to be pinned. A
  // second integration ZIP in the downloads directory is not a reference.
  assert.ok(integrationBytes, 'Signed downloads require the paired integration ZIP');
  const integration = readStoredZipEntries(integrationBytes, { requireDirectory: true });
  assert.deepEqual(JSON.parse(requireEntry(integration, 'catalog.json')), catalog,
    'Integration catalog.json differs from the paired catalog');
  const runtime = readIntegrationRuntime(integration, ids);
  const index = readFileSync(join(directory, windowsTarget(arch).index));
  assert.ok(index.length <= 65536, 'Update index exceeds the desktop download limit');
  const envelope = JSON.parse(index);
  const signed = decodeIndex(envelope, [publicKey], ids, arch);
  assert.deepEqual(bundledAgentIds(JSON.parse(envelope.payload).adapters), ids, 'Index and catalog IDs differ');
  const suffix = `-windows-${arch}-v${version}.zip`;
  checkAdapterZipNames(directory, ids, version, { requireAll: true, arch });
  let sessionHost;
  for (const id of ids) {
    const asset = signed.get(id);
    const [artifact] = catalog.adapters[id].artifacts;
    assert.equal(asset.version, version, id + ' signed version');
    assert.equal(artifact.sha256, asset.sha256, id + ' catalog sha256');
    assert.equal(artifact.size_bytes, asset.size_bytes, id + ' catalog size_bytes');
    const file = join(directory, id + suffix);
    assert.equal(statSync(file).size, asset.size_bytes, id + ' ZIP size');
    const bytes = readFileSync(file);
    assert.equal(sha256(bytes), asset.sha256, id + ' ZIP SHA-256');
    const modules = checkPackage(bytes, id, version, runtime, arch);
    if (modules) {
      sessionHost ??= modules;
      assert.deepEqual(modules, sessionHost, id + ' must ship the same complete session host');
    }
  }
}
