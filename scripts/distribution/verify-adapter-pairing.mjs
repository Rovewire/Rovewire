import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const AGENT_IDS = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];
export const THREE_PART_VERSION = /^[0-9]{1,6}(\.[0-9]{1,6}){2}$/;
export const PAIRING_HINT = 'Please update pairing via scripts/distribution/update-adapter-pairing.mjs on a branch, merge pairing PR to main, then re-run release.';

function asObject(value) {
  return Buffer.isBuffer(value) || typeof value === 'string' ? JSON.parse(value.toString()) : value;
}

export function checkAdapterPairing({ adapterVersion, lock, catalog, downloadedCatalog, integrationBytes }) {
  if (!THREE_PART_VERSION.test(adapterVersion || '')) {
    throw new Error(`Invalid adapter version ${adapterVersion}. ${PAIRING_HINT}`);
  }
  const fail = message => { throw new Error(`${message}. ${PAIRING_HINT}`); };
  if (!lock || lock.tag !== 'adapters-v' + adapterVersion) {
    fail(`Lock tag ${lock?.tag} does not match expected adapters-v${adapterVersion}`);
  }
  if (lock.asset !== 'rovewire-integration-v0.0.1.zip') {
    fail(`Lock asset must be rovewire-integration-v0.0.1.zip, got ${lock.asset}`);
  }
  catalog = asObject(catalog);
  if (!catalog || catalog.catalog_version !== adapterVersion) {
    fail(`Local catalog_version ${catalog?.catalog_version} does not match adapter version ${adapterVersion}`);
  }
  for (const id of AGENT_IDS) {
    const expected = `https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v${adapterVersion}/${id}-windows-x64-v${adapterVersion}.zip`;
    const actual = catalog.adapters?.[id]?.artifacts?.[0]?.url;
    if (actual !== expected) fail(`Catalog artifact URL mismatch for ${id}: ${actual}`);
  }
  if (integrationBytes !== undefined && integrationBytes !== null) {
    const bytes = Buffer.isBuffer(integrationBytes) ? integrationBytes : Buffer.from(integrationBytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== lock.bytes) fail(`Integration zip size ${bytes.length} does not match lock.bytes ${lock.bytes}`);
    if (sha256 !== lock.sha256) fail(`Integration zip SHA-256 ${sha256} does not match lock.sha256 ${lock.sha256}`);
  }
  if (downloadedCatalog !== undefined && downloadedCatalog !== null) {
    const remote = asObject(downloadedCatalog);
    if (!isDeepStrictEqual(remote, catalog)) fail('Downloaded release catalog.json does not match local rules/catalog.json');
  }
  return { ok: true, adapterVersion };
}

if (import.meta.main) {
  const defaultRoot = resolve(import.meta.dirname, '../..');
  const { values } = parseArgs({ options: {
    'adapter-version': { type: 'string' },
    'integration': { type: 'string' },
    'catalog': { type: 'string' },
    'root': { type: 'string' },
  } });
  const root = resolve(values.root || defaultRoot);
  try {
    const lock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/adapter-assets.lock.json'), 'utf8'));
    const catalog = JSON.parse(readFileSync(join(root, 'apps/desktop/shared/launcher/rules/catalog.json'), 'utf8'));
    const adapterVersion = values['adapter-version'] || lock.tag.replace(/^adapters-v/, '');
    const result = checkAdapterPairing({
      adapterVersion,
      lock,
      catalog,
      downloadedCatalog: values.catalog ? readFileSync(values.catalog) : undefined,
      integrationBytes: values.integration ? readFileSync(values.integration) : undefined,
    });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(`Adapter pairing verification failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
