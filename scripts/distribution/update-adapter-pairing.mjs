import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AGENT_IDS, SIX_PART_VERSION, VERSION_RE } from './verify-adapter-pairing.mjs';

export function readStoredZipEntries(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  const files = new Map();
  let pos = 0;
  while (pos + 4 <= bytes.length && bytes.readUInt32LE(pos) === 0x04034b50) {
    if (pos + 30 > bytes.length) throw new Error('Truncated ZIP local file header');
    const flags = bytes.readUInt16LE(pos + 6);
    const method = bytes.readUInt16LE(pos + 8);
    if (flags !== 0 || method !== 0) {
      throw new Error(`Unsupported ZIP entry flags=${flags} method=${method}; expected STORE method 0`);
    }
    const nameLen = bytes.readUInt16LE(pos + 26);
    const extraLen = bytes.readUInt16LE(pos + 28);
    const compressedSize = bytes.readUInt32LE(pos + 18);
    const uncompressedSize = bytes.readUInt32LE(pos + 22);
    if (compressedSize !== uncompressedSize) throw new Error('STORE entry compressed and uncompressed sizes differ');
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const end = dataStart + compressedSize;
    if (dataStart > bytes.length || end > bytes.length) throw new Error('Truncated ZIP entry data');
    const name = bytes.toString('utf8', nameStart, nameStart + nameLen);
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') || files.has(name)) {
      throw new Error(`Unsafe or duplicate ZIP entry name: ${name}`);
    }
    files.set(name, Buffer.from(bytes.subarray(dataStart, end)));
    pos = end;
  }
  return files;
}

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

export function updatePairing({ root, adapterVersion, releaseVersion, fromDir }) {
  root = resolve(root);
  fromDir = resolve(fromDir);
  const lockPath = join(root, 'apps/desktop/shared/adapter-assets.lock.json');
  const rulesDir = join(root, 'apps/desktop/shared/launcher/rules');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  if (!adapterVersion) adapterVersion = JSON.parse(readFileSync(join(fromDir, 'catalog.json'), 'utf8')).catalog_version;
  if (!VERSION_RE.test(adapterVersion || '')) {
    throw new Error(`Invalid or missing adapter version: ${adapterVersion}`);
  }
  releaseVersion = resolveReleaseVersion({ root, adapterVersion, releaseVersion });
  const assetName = 'rovewire-integration-v' + releaseVersion + '.zip';
  const zipBytes = readFileSync(join(fromDir, assetName));
  const sha256 = createHash('sha256').update(zipBytes).digest('hex');
  const bytes = zipBytes.length;
  const entries = readStoredZipEntries(zipBytes);
  const metaRaw = entries.get('integration.json');
  if (!metaRaw) throw new Error('Integration zip is missing integration.json');
  const meta = JSON.parse(metaRaw.toString('utf8'));
  assert.equal(meta.version, '0.0.1', 'integration.json version must be 0.0.1');
  if (!/^[0-9a-f]{40}$/.test(meta.commit || '')) throw new Error('integration.json commit must be a 40-character hex SHA');
  if (typeof meta.r3_contract_sha256 !== 'string' || !meta.r3_contract_sha256) {
    throw new Error('integration.json is missing r3_contract_sha256');
  }
  const releaseCatalogRaw = readFileSync(join(fromDir, 'catalog.json'), 'utf8');
  const releaseCatalogText = releaseCatalogRaw.replaceAll('\r\n', '\n');
  const zipCatalogEntry = entries.get('catalog.json');
  if (!zipCatalogEntry) throw new Error('Integration zip is missing catalog.json');
  const zipCatalogText = zipCatalogEntry.toString('utf8').replaceAll('\r\n', '\n');
  if (zipCatalogText !== releaseCatalogText) {
    throw new Error('Release catalog.json differs from integration zip catalog.json; verify-package.mjs requires them to be identical. Publish a consistent Adapter release before updating pairing.');
  }
  const catalog = JSON.parse(releaseCatalogText);
  if (catalog.catalog_version !== adapterVersion) {
    throw new Error(`catalog.json catalog_version ${catalog.catalog_version} does not match ${adapterVersion}`);
  }

  lock.tag = 'v' + releaseVersion;
  lock.commit = meta.commit;
  lock.asset = assetName;
  lock.bytes = bytes;
  lock.sha256 = sha256;
  lock.r3_contract_sha256 = meta.r3_contract_sha256;
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  writeFileSync(join(rulesDir, 'catalog.json'), zipCatalogText);
  for (const id of AGENT_IDS) {
    const discovery = entries.get(`discovery/${id}.json`);
    if (!discovery) throw new Error(`Integration zip is missing discovery/${id}.json`);
    writeFileSync(join(rulesDir, `${id}.json`), discovery);
  }
  return { adapterVersion, releaseVersion, tag: lock.tag, asset: lock.asset, commit: meta.commit, bytes, sha256 };
}

if (import.meta.main) {
  const defaultRoot = resolve(import.meta.dirname, '../..');
  const { values } = parseArgs({ options: {
    'adapter-version': { type: 'string' },
    'release-version': { type: 'string' },
    'release-tag': { type: 'string' },
    'from-dir': { type: 'string' },
    'root': { type: 'string' },
  } });
  const root = resolve(values.root || defaultRoot);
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
      adapterVersion = JSON.parse(readFileSync(join(fromDir, 'catalog.json'), 'utf8')).catalog_version;
    }
    releaseVersion = resolveReleaseVersion({ root, adapterVersion, releaseVersion });
    const assetName = 'rovewire-integration-v' + releaseVersion + '.zip';
    if (!fromDir) {
      releaseTag = releaseTag || 'v' + releaseVersion;
      tmpDir = mkdtempSync(join(tmpdir(), 'rovewire-adapter-pairing-'));
      execFileSync('gh', [
        'release', 'download', releaseTag,
        '--repo', 'Rovewire/Rovewire-Adapter',
        '--pattern', 'catalog.json',
        '--pattern', assetName,
        '--dir', tmpDir,
      ], { stdio: 'inherit' });
      fromDir = tmpDir;
    }
    const summary = updatePairing({ root, adapterVersion, releaseVersion, fromDir });
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}
