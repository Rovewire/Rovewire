import { windowsTarget } from './windows-target.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { catalogAgentIds } from './adapter-catalog.mjs';
import { readIntegration } from './adapter-archive.mjs';
import { verifyAdapterDownloads } from './verify-adapter-downloads.mjs';

export { AGENT_IDS } from './adapter-catalog.mjs';
// Versions have one to six numeric segments, each with one to six digits.
export const VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
// Kept as an alias for external callers; the three-part restriction no longer exists.
export const THREE_PART_VERSION = VERSION_RE;
export const SIX_PART_VERSION = /^[0-9]{1,6}(\.[0-9]{1,6}){5}$/;
export const PAIRING_HINT = 'Please update pairing via scripts/distribution/update-adapter-pairing.mjs on a branch, merge pairing PR to main, then re-run release.';

function asObject(value) {
  return Buffer.isBuffer(value) || typeof value === 'string' ? JSON.parse(value.toString()) : value;
}

export function checkAdapterPairing({
  adapterVersion, lock, catalog, downloadedCatalog, integrationBytes, rulesDir, adaptersDir, publicKey, arch = 'x64',
}) {
  const fail = message => { throw new Error(`${message}. ${PAIRING_HINT}`); };
  const localText = Buffer.isBuffer(catalog) || typeof catalog === 'string' ? catalog.toString() : undefined;
  catalog = asObject(catalog);
  const version = adapterVersion || catalog?.catalog_version || '';
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new Error(`Invalid adapter version ${version}. ${PAIRING_HINT}`);
  }
  if (!catalog || catalog.catalog_version !== version) {
    fail(`Local catalog_version ${catalog?.catalog_version} does not match adapter version ${version}`);
  }

  const prefix = windowsTarget(arch).integration;
  const suffix = '.zip';
  const asset = lock && typeof lock.asset === 'string' ? lock.asset : '';
  const assetVersion = asset.startsWith(prefix) && asset.endsWith(suffix) ? asset.slice(prefix.length, -suffix.length) : '';
  if (!VERSION_RE.test(assetVersion)) {
    fail(`Lock asset must be ${prefix}<version>.zip with one to six numeric segments, got ${lock?.asset}`);
  }
  const isSixPart = SIX_PART_VERSION.test(version);
  const legacyTag = !isSixPart && assetVersion === version && lock.tag === 'adapters-v' + version;
  const legacyVersion = !isSixPart && SIX_PART_VERSION.test(assetVersion) && assetVersion.endsWith('.' + version);
  if (assetVersion !== version && !legacyVersion) {
    fail(`Lock asset version ${assetVersion} does not match adapter version ${version}`);
  }
  if (!legacyTag && lock.tag !== 'v' + assetVersion) {
    fail(`Lock tag ${lock?.tag} must equal v${assetVersion} (legacy three-part locks may use adapters-v${version}) for integration asset ${lock.asset}`);
  }
  try {
    catalogAgentIds(catalog, assetVersion, lock.tag, arch);
  } catch (error) {
    fail(error.message);
  }
  if (downloadedCatalog != null && !isDeepStrictEqual(asObject(downloadedCatalog), catalog)) {
    fail('Downloaded release catalog.json does not match local rules/catalog.json');
  }
  if (adaptersDir && !integrationBytes) fail('Adapter ZIP verification requires the paired integration ZIP');
  if (integrationBytes !== undefined && integrationBytes !== null) {
    const bytes = Buffer.isBuffer(integrationBytes) ? integrationBytes : Buffer.from(integrationBytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== lock.bytes) fail(`Integration zip size ${bytes.length} does not match lock.bytes ${lock.bytes}`);
    if (sha256 !== lock.sha256) fail(`Integration zip SHA-256 ${sha256} does not match lock.sha256 ${lock.sha256}`);
    const integration = readIntegration(bytes, localText);
    if (!isDeepStrictEqual(integration.catalog, catalog)) fail('Integration catalog.json differs from the paired catalog');
    if ((Buffer.isBuffer(downloadedCatalog) || typeof downloadedCatalog === 'string') &&
        downloadedCatalog.toString().replaceAll('\r\n', '\n') !== integration.catalogText) {
      fail('Downloaded catalog.json and integration catalog.json must be identical');
    }
    for (const field of ['commit', 'host_session_revision', 'r3_contract_sha256']) {
      if (integration.meta[field] !== lock[field]) fail('Integration metadata mismatch for ' + field);
    }
    if (rulesDir) {
      for (const [id, rule] of integration.rules) {
        const local = readFileSync(join(rulesDir, id + '.json'), 'utf8');
        if (local.replaceAll('\r\n', '\n') !== rule.toString()) fail('Frozen rule mismatch for ' + id);
      }
    }
    if (adaptersDir) {
      verifyAdapterDownloads({ directory: adaptersDir, publicKey, catalog, integrationBytes: bytes, arch });
    }
  }
  return { ok: true, adapterVersion: version };
}

if (import.meta.main) {
  const defaultRoot = resolve(import.meta.dirname, '../..');
  const { values } = parseArgs({ options: {
    arch: { type: 'string', default: process.arch },
    'adapter-version': { type: 'string' },
    'integration': { type: 'string' },
    'adapters-dir': { type: 'string' },
    'catalog': { type: 'string' },
    'root': { type: 'string' },
  } });
  const root = resolve(values.root || defaultRoot);
  try {
    const target = windowsTarget(values.arch);
    const lock = JSON.parse(readFileSync(join(root, 'apps/desktop/shared', target.lock), 'utf8'));
    const rulesDir = join(root, 'apps/desktop/shared', target.rules);
    const catalog = readFileSync(join(rulesDir, 'catalog.json'));
    const adaptersDir = values['adapters-dir'];
    const result = checkAdapterPairing({
      arch: values.arch,
      adapterVersion: values['adapter-version'],
      lock,
      catalog,
      rulesDir,
      adaptersDir,
      publicKey: adaptersDir ? readFileSync(join(root, 'apps/desktop/shared/update-public-keys/adapter-index-public.pem')) : undefined,
      downloadedCatalog: values.catalog ? readFileSync(values.catalog) : undefined,
      integrationBytes: values.integration ? readFileSync(values.integration) : undefined,
    });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(`Adapter pairing verification failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
