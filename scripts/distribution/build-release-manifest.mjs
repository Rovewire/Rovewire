import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import catalog from '../../apps/desktop/shared/launcher/rules/catalog.json' with { type: 'json' };
import { bundledAgentIds, catalogAgentIds } from './adapter-catalog.mjs';
import { verifyInstallerNotes } from './installer-notes.mjs';
import { SIX_PART_VERSION } from './verify-adapter-pairing.mjs';

const releaseUrl = (repository, tag, name) => `https://github.com/${repository}/releases/download/${tag}/${name}`;

const arches = ['amd64', 'arm64'];
function installerName(version, arch) {
  assert.match(version, SIX_PART_VERSION, 'Expected a six-part release version');
  return `Rovewire-${version}-windows-${arch}-setup.exe`;
}

function checkInventory(dir, version) {
  const files = readdirSync(dir, { withFileTypes: true });
  assert(files.length === arches.length && files.every(file => file.isFile()) &&
    arches.every(arch => files.some(file => file.name === installerName(version, arch))),
    'Expected exactly two release files, AMD64 and ARM64');
}

function inspectInstaller(dir, name) {
  const data = readFileSync(join(dir, name));
  const pe = data.length < 64 ? 0 : data.readUInt32LE(0x3c);
  assert(data.toString('latin1', 0, 2) === 'MZ' && pe >= 64 && pe + 24 <= data.length &&
    data.readUInt32LE(pe) === 0x4550, 'Expected a Windows PE installer');
  return { size_bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

export function buildReleaseManifest({
  assetsDir, releaseVersion, adapterVersion, commit, repository = 'Rovewire/Rovewire',
}) {
  checkInventory(assetsDir, releaseVersion);
  assert.equal(adapterVersion, releaseVersion, 'Desktop and Adapter versions must match');
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.equal(catalog.catalog_version, adapterVersion, 'Pinned catalog version mismatch');
  const ids = catalogAgentIds(catalog, adapterVersion);
  const tag = 'v' + releaseVersion;
  return {
    schema_version: 1,
    repository,
    release_version: releaseVersion,
    adapter_version: adapterVersion,
    commit,
    created_at: new Date().toISOString(),
    packages: arches.map(arch => {
      const name = installerName(releaseVersion, arch);
      return {
        name, kind: 'desktop-installer', agent_id: null, os: 'windows', arch,
        version: releaseVersion, release_tag: tag, url: releaseUrl(repository, tag, name),
        bundled_adapters: Object.fromEntries(ids.map(id => [id, adapterVersion])),
        ...inspectInstaller(assetsDir, name),
      };
    }),
  };
}

// Only the local workflow manifest is trusted. The public release has no sidecars.
export function installerEntries(manifest) {
  assert.equal(manifest.adapter_version, manifest.release_version);
  assert.deepEqual(manifest.packages.map(pkg => pkg.arch), arches, 'Expected one installer per architecture');
  for (const entry of manifest.packages) {
    assert.equal(entry.os, 'windows');
    assert.equal(entry.kind, 'desktop-installer');
    assert.equal(entry.version, manifest.release_version);
    assert.equal(entry.name, installerName(manifest.release_version, entry.arch));
    assert.equal(entry.release_tag, 'v' + manifest.release_version);
    assert.equal(entry.url, releaseUrl(manifest.repository, entry.release_tag, entry.name));
    for (const id of bundledAgentIds(entry.bundled_adapters)) {
      assert.equal(entry.bundled_adapters[id], manifest.adapter_version, 'Adapter version mismatch for ' + id);
    }
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  }
  return manifest.packages;
}

export function verifyLocalAssets(manifest, dir) {
  checkInventory(dir, manifest.release_version);
  for (const entry of installerEntries(manifest)) {
    const actual = inspectInstaller(dir, entry.name);
    assert.equal(actual.size_bytes, entry.size_bytes, 'Installer size mismatch');
    assert.equal(actual.sha256, entry.sha256, 'Installer SHA-256 mismatch');
  }
  return { ok: true, verified: arches.length };
}

export function verifyDraft(manifest, notes, draft) {
  const entries = installerEntries(manifest);
  assert.equal(draft.isDraft, true, 'Expected an unpublished draft');
  assert.equal(draft.targetCommitish, manifest.commit, 'Wrong draft target');
  assert.equal(draft.tagName, entries[0].release_tag);
  assert.deepEqual(draft.assets.map(asset => asset.name).sort(), entries.map(entry => entry.name).sort(), 'Unexpected draft assets');
  verifyInstallerNotes(entries, notes);
  const normalize = text => text.replaceAll('\r\n', '\n').trimEnd();
  assert.ok(normalize(draft.body) === normalize(notes), 'Draft release notes differ');
}

if (import.meta.main) {
  const str = { type: 'string' };
  const { values } = parseArgs({ options: {
    'metadata-dir': str, 'assets-dir': str, 'release-version': str, 'adapter-version': str,
    commit: str, repository: str, 'verify-dir': str, draft: str,
  } });
  const dir = values['metadata-dir'];
  if (values.draft && !values['verify-dir']) throw new Error('Provide --verify-dir with --draft');
  if (!dir || Boolean(values['assets-dir']) === Boolean(values['verify-dir'])) {
    throw new Error('Provide --metadata-dir and either --assets-dir or --verify-dir');
  }
  const manifestPath = join(dir, 'release-manifest.json');
  if (values['verify-dir']) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (values.draft) {
      verifyDraft(manifest, readFileSync(join(dir, 'release-notes.md'), 'utf8'),
        JSON.parse(readFileSync(values.draft, 'utf8')));
    }
    console.log(JSON.stringify(verifyLocalAssets(manifest, values['verify-dir'])));
  } else {
    const manifest = buildReleaseManifest({
      assetsDir: values['assets-dir'], releaseVersion: values['release-version'],
      adapterVersion: values['adapter-version'], commit: values.commit, repository: values.repository,
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(installerEntries(manifest)));
  }
}
