import assert from 'node:assert/strict';
import { requireEntry } from './adapter-archive.mjs';
import { SESSION_HOST_IDS } from './adapter-catalog.mjs';

const common = '@rovewire-labs/common';

// The integration carries declarations and { types, default } exports. The
// signed ZIPs ship the same modules with the runtime targets as strings.
function readRuntime(files, prefix) {
  const pkg = JSON.parse(requireEntry(files, prefix + 'package.json'));
  assert.equal(pkg.name, common, 'Unexpected common package');
  assert.equal(pkg.type, 'module', 'Unexpected common package type');
  assert.equal(typeof pkg.version, 'string', 'Missing common package version');
  assert.ok(pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports),
    'Missing common exports');
  const targets = new Map();
  for (const [key, entry] of Object.entries(pkg.exports)) {
    const target = typeof entry === 'string' ? entry : entry?.default;
    assert.ok(/^(?:\.|\.\/[\w-]+)$/.test(key) && typeof target === 'string' &&
      /^\.\/dist\/[\w-]+\.js$/.test(target), 'Invalid common export ' + key);
    // An additional condition such as "import" could take precedence over
    // default, even when every file in the two packages is identical.
    if (typeof entry !== 'string') {
      assert.ok(Object.keys(entry).every(key => key === 'default' || key === 'types'),
        'Unexpected condition in common export ' + key);
      if (Object.hasOwn(entry, 'types')) assert.equal(entry.types, target.slice(0, -3) + '.d.ts');
    }
    targets.set(key, target);
  }

  const modules = new Map();
  for (const name of files.keys()) {
    if (!name.toLowerCase().startsWith(prefix)) continue;
    const path = name.slice(prefix.length);
    assert.ok(name.startsWith(prefix), 'Unexpected common package path ' + name);
    if (path === 'package.json' || /^dist\/[\w-]+\.d\.ts$/.test(path)) continue;
    assert.match(path, /^dist\/[\w-]+\.js$/, 'Unexpected common runtime file ' + name);
    modules.set(path, requireEntry(files, name));
  }
  for (const target of targets.values()) {
    assert.ok(modules.has(target.slice(2)), 'Missing ZIP entry ' + prefix + target.slice(2));
  }
  return { version: pkg.version, targets, modules };
}

export function readIntegrationRuntime(files, ids) {
  const runtime = readRuntime(files, 'common/');
  const required = ['index', 'contract-data'];
  if (ids.some(id => SESSION_HOST_IDS.includes(id))) required.push('server', 'journal');
  for (const name of required) {
    const key = name === 'index' ? '.' : './' + name;
    assert.equal(runtime.targets.get(key), './dist/' + name + '.js', 'Invalid common export ' + key);
  }
  return runtime;
}

export function checkAdapterRuntime(files, id, expected) {
  const actual = readRuntime(files, 'node_modules/' + common + '/');
  assert.equal(actual.version, expected.version, id + ' common package version');
  assert.deepEqual(actual.targets, expected.targets, id + ' common exports differ from the paired integration');
  for (const [path, data] of expected.modules) {
    const label = path === 'dist/contract-data.js' ? 'R3 contract' : 'common/' + path;
    assert.ok(actual.modules.get(path)?.equals(data), id + ' ' + label + ' differs from the paired integration');
  }
  for (const path of actual.modules.keys()) {
    assert.ok(expected.modules.has(path), id + ' unexpected common/' + path);
  }
}
