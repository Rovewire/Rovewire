import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AGENT_IDS, THREE_PART_VERSION } from './verify-adapter-pairing.mjs';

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

export function updatePairing({ root, adapterVersion, fromDir }) {
  root = resolve(root);
  fromDir = resolve(fromDir);
  const lockPath = join(root, 'apps/desktop/shared/adapter-assets.lock.json');
  const rulesDir = join(root, 'apps/desktop/shared/launcher/rules');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  if (!adapterVersion) adapterVersion = JSON.parse(readFileSync(join(fromDir, 'catalog.json'), 'utf8')).catalog_version;
  if (!THREE_PART_VERSION.test(adapterVersion || '')) {
    throw new Error(`Invalid or missing adapter version: ${adapterVersion}`);
  }
  const zipBytes = readFileSync(join(fromDir, 'rovewire-integration-v0.0.1.zip'));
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

  lock.tag = 'adapters-v' + adapterVersion;
  lock.commit = meta.commit;
  lock.asset = 'rovewire-integration-v0.0.1.zip';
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
  return { adapterVersion, commit: meta.commit, bytes, sha256 };
}

if (import.meta.main) {
  const defaultRoot = resolve(import.meta.dirname, '../..');
  const { values } = parseArgs({ options: {
    'adapter-version': { type: 'string' },
    'release-tag': { type: 'string' },
    'from-dir': { type: 'string' },
    'root': { type: 'string' },
  } });
  let fromDir = values['from-dir'];
  let releaseTag = values['release-tag'];
  let adapterVersion = values['adapter-version'];
  let tmpDir;
  try {
    if (releaseTag && !adapterVersion) adapterVersion = releaseTag.replace(/^adapters-v/, '');
    if (!adapterVersion && fromDir) {
      adapterVersion = JSON.parse(readFileSync(join(fromDir, 'catalog.json'), 'utf8')).catalog_version;
    }
    if (!fromDir) {
      releaseTag = releaseTag || 'adapters-v' + adapterVersion;
      tmpDir = mkdtempSync(join(tmpdir(), 'rovewire-adapter-pairing-'));
      execFileSync('gh', [
        'release', 'download', releaseTag,
        '--repo', 'Rovewire/Rovewire-Adapter',
        '--pattern', 'catalog.json',
        '--pattern', 'rovewire-integration-v0.0.1.zip',
        '--dir', tmpDir,
      ], { stdio: 'inherit' });
      fromDir = tmpDir;
    }
    const summary = updatePairing({ root: values.root || defaultRoot, adapterVersion, fromDir });
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}
