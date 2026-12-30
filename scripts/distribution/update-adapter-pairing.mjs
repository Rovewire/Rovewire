import { windowsTarget } from './windows-target.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runtimeForDsh } from './dsh-runtime.mjs';
import { checkAdapterPairing, SIX_PART_VERSION, VERSION_RE } from './verify-adapter-pairing.mjs';
import { readIntegration } from './adapter-archive.mjs';
import { checkAdapterZipNames, verifyAdapterDownloads } from './verify-adapter-downloads.mjs';

export { readStoredZipEntries } from './adapter-archive.mjs';

export function readBaseVersion(root) {
  let config;
  try {
    config = JSON.parse(readFileSync(join(root, 'release.config.json'), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return '0.0.1';
    throw error;
  }
  const base = config.base_version || '0.0.1';
  if (!VERSION_RE.test(base)) throw new Error(`Invalid base_version in release.config.json: ${base}`);
  return base;
}

export function resolveReleaseVersion({ root, adapterVersion, releaseVersion }) {
  if (!VERSION_RE.test(adapterVersion || '')) {
    throw new Error(`Invalid or missing adapter version: ${adapterVersion}`);
  }
  const adapterIsSixPart = SIX_PART_VERSION.test(adapterVersion);
  let resolved;
  if (releaseVersion) {
    resolved = releaseVersion;
    if (!SIX_PART_VERSION.test(resolved)) {
      throw new Error(`Invalid release version ${resolved}; expected six numeric parts such as 0.0.1.26.1224.1`);
    }
    if (adapterIsSixPart && resolved !== adapterVersion) {
      throw new Error(`Invalid release version ${resolved}; it must equal adapter version ${adapterVersion}`);
    }
  } else if (adapterIsSixPart) {
    resolved = adapterVersion;
  } else {
    resolved = `${readBaseVersion(root)}.${adapterVersion}`;
  }
  if (!SIX_PART_VERSION.test(resolved)) {
    throw new Error(`Invalid release version ${resolved}; expected six numeric parts such as 0.0.1.26.1224.1`);
  }
  return resolved;
}

export function updatePairing({ root, adapterVersion, releaseVersion, fromDir, arch = 'x64' }) {
  const target = windowsTarget(arch);
  root = resolve(root);
  fromDir = resolve(fromDir);
  const shared = join(root, 'apps/desktop/shared');
  const lockPath = join(shared, target.lock);
  const rulesDir = join(shared, target.rules);
  const lock = JSON.parse(readFileSync(join(shared, 'adapter-assets.lock.json'), 'utf8'));
  const releaseCatalogText = readFileSync(join(fromDir, target.catalog), 'utf8');
  if (!adapterVersion) adapterVersion = JSON.parse(releaseCatalogText).catalog_version;
  if (!VERSION_RE.test(adapterVersion || '')) {
    throw new Error(`Invalid or missing adapter version: ${adapterVersion}`);
  }
  releaseVersion = resolveReleaseVersion({ root, adapterVersion, releaseVersion });
  const assetName = target.integration + releaseVersion + '.zip';
  const zipBytes = readFileSync(join(fromDir, assetName));
  const sha256 = createHash('sha256').update(zipBytes).digest('hex');
  const bytes = zipBytes.length;
  const { meta, catalog, catalogText, rules } = readIntegration(zipBytes, releaseCatalogText);

  lock.tag = 'v' + releaseVersion;
  lock.commit = meta.commit;
  lock.asset = assetName;
  lock.bytes = bytes;
  lock.sha256 = sha256;
  lock.r3_contract_sha256 = meta.r3_contract_sha256;
  // Finish validating all rules, IDs and download targets before writing any pin.
  checkAdapterPairing({ adapterVersion, lock, catalog, arch });
  for (const [id, bytes] of rules) {
    const { platforms } = JSON.parse(bytes);
    if (!Array.isArray(platforms) || platforms.length !== 1 || platforms[0].os !== 'windows' ||
        (id !== 'dsh' && platforms[0].arch !== arch)) throw Error('Discovery target mismatch for ' + id);
  }
  if (existsSync(join(fromDir, target.index))) {
    const publicKey = readFileSync(join(root, 'apps/desktop/shared/update-public-keys/adapter-index-public.pem'));
    verifyAdapterDownloads({ directory: fromDir, catalog, publicKey, integrationBytes: zipBytes, arch });
  } else {
    if (arch === 'arm64') throw Error('Expected signed ARM64 release');
    checkAdapterZipNames(fromDir, Object.keys(catalog.adapters), releaseVersion);
  }
  const runtime = runtimeForDsh(JSON.parse(rules.get('dsh')), arch);
  const runtimeDir = join(root, 'scripts/distribution');
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(join(runtimeDir, 'node-windows-' + arch + '.json'), JSON.stringify(runtime, null, 2) + '\n');
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  writeFileSync(join(rulesDir, 'catalog.json'), catalogText);
  for (const [id, discovery] of rules) {
    writeFileSync(join(rulesDir, `${id}.json`), discovery);
  }
  return { adapterVersion, releaseVersion, tag: lock.tag, asset: lock.asset, commit: meta.commit, bytes, sha256 };
}

if (import.meta.main) {
  const defaultRoot = resolve(import.meta.dirname, '../..');
  const { values } = parseArgs({ options: {
    arch: { type: 'string', default: 'x64' },
    'adapter-version': { type: 'string' },
    'release-version': { type: 'string' },
    'release-tag': { type: 'string' },
    'from-dir': { type: 'string' },
    'root': { type: 'string' },
  } });
  const root = resolve(values.root || defaultRoot);
  const target = windowsTarget(values.arch);
  let fromDir = values['from-dir'];
  let releaseTag = values['release-tag'];
  let adapterVersion = values['adapter-version'];
  let releaseVersion = values['release-version'];
  let tmpDir;
  try {
    if (releaseTag && !adapterVersion) {
      if (releaseTag.startsWith('adapters-v')) adapterVersion = releaseTag.slice('adapters-v'.length);
      else if (releaseTag.startsWith('v')) adapterVersion = releaseTag.slice(1);
    }
    if (releaseTag && !releaseVersion && releaseTag.startsWith('v') && SIX_PART_VERSION.test(releaseTag.slice(1))) {
      releaseVersion = releaseTag.slice(1);
    }
    if (!adapterVersion && releaseVersion && SIX_PART_VERSION.test(releaseVersion)) {
      adapterVersion = releaseVersion;
    }
    if (!adapterVersion && fromDir) {
      adapterVersion = JSON.parse(readFileSync(join(fromDir, target.catalog), 'utf8')).catalog_version;
    }
    releaseVersion = resolveReleaseVersion({ root, adapterVersion, releaseVersion });
    const assetName = target.integration + releaseVersion + '.zip';
    if (!fromDir) {
      releaseTag = releaseTag || 'v' + releaseVersion;
      tmpDir = mkdtempSync(join(tmpdir(), 'rovewire-adapter-pairing-'));
      const signedRelease = SIX_PART_VERSION.test(adapterVersion);
      execFileSync('gh', [
        'release', 'download', releaseTag,
        '--repo', 'Rovewire/Rovewire-Adapter',
        '--pattern', target.catalog,
        '--pattern', assetName,
        ...(signedRelease ? ['--pattern', target.index, '--pattern', `*-windows-${target.arch}-v${releaseVersion}.zip`] : []),
        '--dir', tmpDir,
      ], { stdio: 'inherit' });
      if (signedRelease && !existsSync(join(tmpDir, target.index))) {
        throw new Error('The Adapter release is missing its signed ' + target.index);
      }
      fromDir = tmpDir;
    }
    const summary = updatePairing({ root, adapterVersion, releaseVersion, fromDir, arch: target.arch });
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}
