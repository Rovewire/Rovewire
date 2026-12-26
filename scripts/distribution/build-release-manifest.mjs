import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bundledAgentIds, catalogAgentIds } from './adapter-catalog.mjs';

export { AGENT_IDS } from './adapter-catalog.mjs';
const sha256Hex = data => createHash('sha256').update(data).digest('hex');

export function packageEntry({ filePath, name, kind, agentId = null, os = 'windows', arch = 'amd64', version, releaseTag, url, extra }) {
  const data = readFileSync(filePath);
  const entry = {
    name: name || basename(filePath),
    kind,
    agent_id: agentId,
    os,
    arch,
    version,
    size_bytes: data.length,
    sha256: sha256Hex(data),
    release_tag: releaseTag,
    url,
  };
  if (extra && typeof extra === 'object') Object.assign(entry, extra);
  return entry;
}

function checkBundledAdapters(packages, adapterVersion) {
  const portable = packages.filter(entry => entry.kind === 'desktop-portable');
  assert.ok(portable.length, 'Missing desktop portable package');
  for (const entry of portable) {
    for (const id of bundledAgentIds(entry.bundled_adapters)) {
      assert.equal(entry.bundled_adapters[id], adapterVersion, 'Bundled adapter version mismatch for ' + id);
    }
  }
}

export function buildReleaseManifest({ repository = 'Rovewire/Rovewire', releaseVersion, adapterVersion, commit, createdAt = new Date().toISOString(), packages }) {
  assert.equal(adapterVersion, releaseVersion, 'Adapter and desktop release versions must match');
  checkBundledAdapters(packages, adapterVersion);
  return {
    schema_version: 1,
    repository,
    release_version: releaseVersion,
    adapter_version: adapterVersion,
    commit,
    created_at: createdAt,
    packages,
  };
}

function sumLine(item) {
  if (typeof item === 'string') {
    const data = readFileSync(item);
    return sha256Hex(data) + '  ' + basename(item) + '\n';
  }
  const name = item.name || basename(item.filePath);
  if (name === 'SHA256SUMS.txt') return '';
  const sha = item.sha256 || sha256Hex(readFileSync(item.filePath));
  return sha + '  ' + name + '\n';
}

export function writeSha256Sums(entriesOrFiles, outPath) {
  const lines = (entriesOrFiles || []).map(item => {
    if (typeof item === 'object' && (item.name || item.filePath) && (item.name || basename(item.filePath)) === 'SHA256SUMS.txt') return '';
    return sumLine(item);
  }).filter(Boolean);
  writeFileSync(outPath, lines.join(''));
  return outPath;
}

export function verifyLocalAssets(manifest, dir) {
  assert.equal(manifest.adapter_version, manifest.release_version, 'Adapter and desktop release versions must match');
  checkBundledAdapters(manifest.packages, manifest.adapter_version);
  let verified = 0;
  for (const entry of manifest.packages) {
    if (entry.name === 'release-manifest.json') continue;
    const file = join(dir, entry.name);
    if (!existsSync(file)) throw new Error('Missing release asset: ' + entry.name);
    const data = readFileSync(file);
    if (data.length !== entry.size_bytes) throw new Error('Size mismatch for ' + entry.name);
    if (sha256Hex(data) !== entry.sha256) throw new Error('SHA-256 mismatch for ' + entry.name);
    verified++;
  }
  return { ok: true, verified };
}

function bundledFromCatalog(catalog, version) {
  assert.equal(catalog.catalog_version, version, 'Catalog and adapter versions must match');
  return Object.fromEntries(catalogAgentIds(catalog, version).map(id => [id, version]));
}

export function prepareReleaseAssets({
  assetsDir,
  portableZipPath,
  releaseVersion,
  adapterVersion,
  bundledAdapters,
  catalogPath,
  commit,
  repository = 'Rovewire/Rovewire',
  releaseTag = 'v' + releaseVersion,
  createdAt,
}) {
  if (catalogPath) {
    const paired = bundledFromCatalog(JSON.parse(readFileSync(catalogPath, 'utf8')), adapterVersion);
    if (bundledAdapters) assert.deepEqual(bundledAdapters, paired, 'Bundled adapters must match the catalog');
    bundledAdapters = paired;
  }
  mkdirSync(assetsDir, { recursive: true });
  const zipName = 'Rovewire-' + releaseVersion + '-windows-amd64.zip';
  const destZip = join(assetsDir, zipName);
  if (resolve(portableZipPath) !== resolve(destZip)) copyFileSync(portableZipPath, destZip);
  const releaseUrl = name => 'https://github.com/' + repository + '/releases/download/' + releaseTag + '/' + name;
  const portable = packageEntry({
    filePath: destZip, name: zipName, kind: 'desktop-portable', os: 'windows', arch: 'amd64', version: releaseVersion,
    releaseTag, url: releaseUrl(zipName), extra: { bundled_adapters: bundledAdapters },
  });
  const name = 'CHANGELOG.md';
  const changelog = packageEntry({
    filePath: join(assetsDir, name), name, kind: 'changelog', version: releaseVersion,
    releaseTag, url: releaseUrl(name),
  });
  const payload = [portable, changelog];
  const sumsPath = join(assetsDir, 'SHA256SUMS.txt');
  writeSha256Sums(payload, sumsPath);
  const sumsEntry = packageEntry({
    filePath: sumsPath, name: 'SHA256SUMS.txt', kind: 'checksums', version: releaseVersion,
    releaseTag, url: releaseUrl('SHA256SUMS.txt'),
  });
  const packages = [portable, sumsEntry, changelog];
  const manifest = buildReleaseManifest({ repository, releaseVersion, adapterVersion, commit, createdAt, packages });
  writeFileSync(join(assetsDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  verifyLocalAssets(manifest, assetsDir);
  return { manifest, manifestPath: join(assetsDir, 'release-manifest.json'), sumsPath, zipName, assetsDir };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'assets-dir': { type: 'string' },
    'portable-zip': { type: 'string' },
    'release-version': { type: 'string' },
    'adapter-version': { type: 'string' },
    'commit': { type: 'string' },
    'repository': { type: 'string' },
    'catalog': { type: 'string' },
    'verify-dir': { type: 'string' },
  } });
  const defaultCatalog = resolve(import.meta.dirname, '../../apps/desktop/shared/launcher/rules/catalog.json');
  if (values['verify-dir']) {
    if (!values['assets-dir']) throw new Error('Provide --assets-dir with local release-manifest.json');
    const manifest = JSON.parse(readFileSync(join(values['assets-dir'], 'release-manifest.json'), 'utf8'));
    const result = verifyLocalAssets(manifest, values['verify-dir']);
    const localManifestBytes = readFileSync(join(values['assets-dir'], 'release-manifest.json'));
    const downloadedManifest = join(values['verify-dir'], 'release-manifest.json');
    assert.ok(readFileSync(downloadedManifest).equals(localManifestBytes), 'Downloaded release-manifest.json differs from local manifest');
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    for (const required of ['assets-dir', 'portable-zip', 'release-version', 'adapter-version', 'commit']) {
      if (!values[required]) throw new Error('Missing --' + required);
    }
    const result = prepareReleaseAssets({
      assetsDir: values['assets-dir'],
      portableZipPath: values['portable-zip'],
      releaseVersion: values['release-version'],
      adapterVersion: values['adapter-version'],
      commit: values.commit,
      repository: values.repository || undefined,
      catalogPath: values.catalog || defaultCatalog,
    });
    process.stdout.write(JSON.stringify({ ok: true, manifestPath: result.manifestPath, zipName: result.zipName, packages: result.manifest.packages.length }) + '\n');
  }
}
