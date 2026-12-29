import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { catalogAgentIds } from './adapter-catalog.mjs';
import { checkAdapterPairing, SIX_PART_VERSION } from './verify-adapter-pairing.mjs';

// Capture the release once. The pairing verifier reads a private snapshot,
// and the payload uses the captured buffers, never a second download read.
export function packagedAdapters({ integration, lock, catalog, publicKey, keys, snapshot }) {
  const version = lock.tag.slice(1);
  assert.match(version, SIX_PART_VERSION);
  assert.equal(lock.asset, 'rovewire-integration-v' + version + '.zip');
  assert.equal(basename(integration), lock.asset, 'Unexpected integration asset');
  const pin = createPublicKey(publicKey);
  assert.equal(pin.asymmetricKeyType, 'ed25519');
  assert.ok(keys.includes(pin.export({ type: 'spki', format: 'pem' })), 'Missing paired update key');

  const frozen = JSON.parse(catalog);
  const ids = catalogAgentIds(frozen, version);
  const directory = dirname(integration);
  const suffix = '-windows-x64-v' + version + '.zip';
  const expected = [lock.asset, 'catalog.json', 'index.json', ...ids.map(id => id + suffix)];
  const entries = readdirSync(directory, { withFileTypes: true });
  assert.deepEqual(entries.map(entry => entry.name).sort(), expected.sort(), 'Unexpected adapter release inventory');
  assert.ok(entries.every(entry => entry.isFile()), 'Expected regular adapter release files');

  mkdirSync(snapshot);
  function capture(name, limit, exact = true) {
    const path = join(directory, name);
    const size = statSync(path).size;
    assert.ok(exact ? size === limit : size <= limit, 'Unexpected size for ' + name);
    const bytes = readFileSync(path);
    assert.equal(bytes.length, size, 'Changed size for ' + name);
    writeFileSync(join(snapshot, name), bytes, { flag: 'wx' });
    return bytes;
  }

  const integrationBytes = capture(lock.asset, lock.bytes);
  const downloadedCatalog = capture('catalog.json', Buffer.byteLength(catalog));
  assert.ok(downloadedCatalog.equals(Buffer.from(catalog)), 'Release catalog differs from the frozen catalog');
  const files = new Map([['resources/adapters/index.json', capture('index.json', 65536, false)]]);
  for (const id of ids) {
    const [artifact] = frozen.adapters[id].artifacts;
    files.set('resources/adapters/' + id + '.zip', capture(id + suffix, artifact.size_bytes));
  }
  checkAdapterPairing({
    adapterVersion: version, lock, catalog, downloadedCatalog, integrationBytes, adaptersDir: snapshot, publicKey,
  });
  return { ids, files };
}
