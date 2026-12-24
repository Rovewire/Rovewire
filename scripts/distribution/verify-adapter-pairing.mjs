import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const AGENT_IDS = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];
// Versions have one to six numeric segments, each with one to six digits.
export const VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
// Kept as an alias for external callers; the three-part restriction no longer exists.
export const THREE_PART_VERSION = VERSION_RE;
export const SIX_PART_VERSION = /^[0-9]{1,6}(\.[0-9]{1,6}){5}$/;
export const PAIRING_HINT = 'Please update pairing via scripts/distribution/update-adapter-pairing.mjs on a branch, merge pairing PR to main, then re-run release.';

function asObject(value) {
  return Buffer.isBuffer(value) || typeof value === 'string' ? JSON.parse(value.toString()) : value;
}

export function checkAdapterPairing({ adapterVersion, lock, catalog, downloadedCatalog, integrationBytes }) {
  const fail = message => { throw new Error(`${message}. ${PAIRING_HINT}`); };
  catalog = asObject(catalog);
  const version = adapterVersion || catalog?.catalog_version || '';
  if (!VERSION_RE.test(version)) {
    throw new Error(`Invalid adapter version ${version}. ${PAIRING_HINT}`);
  }
  if (!catalog || catalog.catalog_version !== version) {
    fail(`Local catalog_version ${catalog?.catalog_version} does not match adapter version ${version}`);
  }

  const prefix = 'rovewire-integration-v';
  const suffix = '.zip';
  const asset = lock && typeof lock.asset === 'string' ? lock.asset : '';
  const assetVersion = asset.startsWith(prefix) && asset.endsWith(suffix) ? asset.slice(prefix.length, -suffix.length) : '';
  if (!VERSION_RE.test(assetVersion)) {
    fail(`Lock asset must be ${prefix}<version>.zip with one to six numeric segments, got ${lock?.asset}`);
  }
  const isSixPart = SIX_PART_VERSION.test(version);
  let expectedUrlBase;
  if (assetVersion === version && lock.tag === 'v' + version) {
    // Current format: the Adapter summary tag and integration asset use the same release version.
    expectedUrlBase = `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${version}`;
  } else if (!isSixPart && assetVersion === version && lock.tag === 'adapters-v' + version) {
    // Legacy committed locks kept the pre-unification tag and per-adapter URLs.
    expectedUrlBase = `https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v${version}`;
  } else if (!isSixPart && SIX_PART_VERSION.test(assetVersion) && assetVersion.endsWith('.' + version) && lock.tag === 'v' + assetVersion) {
    // Legacy three-part Adapter versions may still be paired with a six-part integration release.
    expectedUrlBase = `https://github.com/Rovewire/Rovewire-Adapter/releases/download/${lock.tag}`;
  } else if (assetVersion !== version) {
    fail(`Lock asset version ${assetVersion} does not match adapter version ${version}`);
  } else {
    fail(`Lock tag ${lock?.tag} must equal v${version} (legacy three-part locks may use adapters-v${version}) for integration asset ${lock.asset}`);
  }
  const zipVersion = assetVersion;
  for (const id of AGENT_IDS) {
    const expected = `${expectedUrlBase}/${id}-windows-x64-v${zipVersion}.zip`;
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
  return { ok: true, adapterVersion: version };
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
    const result = checkAdapterPairing({
      adapterVersion: values['adapter-version'],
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
