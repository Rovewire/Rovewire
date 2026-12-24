import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export const AGENT_IDS = ['codex', 'claude-code', 'antigravity', 'dsh', 'pi'];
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

export function buildReleaseManifest({ repository = 'Rovewire/Rovewire', releaseVersion, adapterVersion, commit, createdAt = new Date().toISOString(), packages }) {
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
  let verified = 0;
  for (const entry of manifest.packages || []) {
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

function bundledFromCatalog(catalog) {
  const result = {};
  for (const id of AGENT_IDS) {
    const url = catalog.adapters && catalog.adapters[id] && catalog.adapters[id].artifacts && catalog.adapters[id].artifacts[0] && catalog.adapters[id].artifacts[0].url;
    const m = url && url.match(/-v([^/]+)\.zip$/);
    result[id] = (m ? m[1] : '') || catalog.catalog_version;
  }
  return result;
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
  mkdirSync(assetsDir, { recursive: true });
  const zipName = 'Rovewire-' + releaseVersion + '-windows-amd64.zip';
  const destZip = join(assetsDir, zipName);
  if (resolve(portableZipPath) !== resolve(destZip)) copyFileSync(portableZipPath, destZip);
  if (!bundledAdapters && catalogPath) bundledAdapters = bundledFromCatalog(JSON.parse(readFileSync(catalogPath, 'utf8')));
  const releaseUrl = name => 'https://github.com/' + repository + '/releases/download/' + releaseTag + '/' + name;
  const portable = packageEntry({
    filePath: destZip, name: zipName, kind: 'desktop-portable', os: 'windows', arch: 'amd64', version: releaseVersion,
    releaseTag, url: releaseUrl(zipName), extra: bundledAdapters ? { bundled_adapters: bundledAdapters } : {},
  });
  const changelogs = ['CHANGELOG.md', 'CHANGELOG.zh-CN.md'].map(name => packageEntry({
    filePath: join(assetsDir, name), name, kind: 'changelog', version: releaseVersion,
    releaseTag, url: releaseUrl(name),
  }));
  const payload = [portable, ...changelogs];
  const sumsPath = join(assetsDir, 'SHA256SUMS.txt');
  writeSha256Sums(payload, sumsPath);
  const sumsEntry = packageEntry({
    filePath: sumsPath, name: 'SHA256SUMS.txt', kind: 'checksums', version: releaseVersion,
    releaseTag, url: releaseUrl('SHA256SUMS.txt'),
  });
  const packages = [portable, sumsEntry, ...changelogs];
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
    if (existsSync(downloadedManifest)) assert.ok(readFileSync(downloadedManifest).equals(localManifestBytes), 'Downloaded release-manifest.json differs from local manifest');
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
