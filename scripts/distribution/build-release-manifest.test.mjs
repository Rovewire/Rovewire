import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReleaseNotes } from '../generate-release-notes.mjs';
import { buildReleaseManifest, verifyDraft, verifyLocalAssets } from './build-release-manifest.mjs';

import catalog from '../../apps/desktop/shared/launcher/rules/catalog.json' with { type: 'json' };

const version = catalog.catalog_version;
const name = `Rovewire-${version}-windows-amd64-setup.exe`;
const arm = name.replace('amd64', 'arm64');
const release = { releaseVersion: version, adapterVersion: version, commit: 'a'.repeat(40) };

function fixture(t) {
  const assetsDir = mkdtempSync(join(tmpdir(), 'rw-assets-'));
  t.after(() => rmSync(assetsDir, { recursive: true, force: true }));
  // Header stub only. Windows lifecycle verification uses a compiled installer.
  const bytes = Buffer.alloc(256);
  bytes.write('MZ');
  bytes.writeUInt32LE(128, 0x3c);
  bytes.write('PE\0\0', 128);
  const file = join(assetsDir, name);
  writeFileSync(file, bytes);
  writeFileSync(join(assetsDir, arm), Buffer.concat([bytes, Buffer.of(1)]));
  return { assetsDir, file, bytes, manifest: buildReleaseManifest({ assetsDir, ...release }) };
}

test('the internal manifest describes both versioned Windows installers', t => {
  const { assetsDir, bytes, manifest } = fixture(t);
  assert.equal(manifest.repository, 'Rovewire/Rovewire');
  assert.equal(manifest.release_version, version);
  assert.equal(manifest.adapter_version, version);
  assert.equal(manifest.commit, release.commit);
  assert.deepEqual(manifest.packages.slice(0,1), [{
    name, kind: 'desktop-installer', agent_id: null, os: 'windows', arch: 'amd64',
    version, release_tag: 'v' + version,
    url: `https://github.com/Rovewire/Rovewire/releases/download/v${version}/${name}`,
    bundled_adapters: Object.fromEntries(Object.keys(catalog.adapters).map(id => [id, version])),
    size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  }]);
  assert.deepEqual(verifyLocalAssets(manifest, assetsDir), { ok: true, verified: 2 });
  manifest.packages[0].bundled_adapters.dsh = '0.0.1';
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /version mismatch for dsh/);
  delete manifest.packages[0].bundled_adapters.dsh;
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /Missing required adapter dsh/);
  assert.throws(() => buildReleaseManifest({ assetsDir, ...release, releaseVersion: '0.0.1' }), /six-part/);
  assert.throws(() => buildReleaseManifest({ assetsDir, ...release, adapterVersion: version + '2' }), /must match/);
});

test('packaging rejects ZIP bytes, truncated files and invalid PE headers renamed as setup.exe', t => {
  const { assetsDir, file, bytes } = fixture(t);
  const badOffset = Buffer.from(bytes);
  badOffset.writeUInt32LE(0xffffffff, 0x3c);
  const badSignature = Buffer.from(bytes);
  badSignature.write('NO', 128);
  for (const invalid of [Buffer.from('PK\x03\x04'), bytes.subarray(0, 64), badOffset, badSignature]) {
    writeFileSync(file, invalid);
    assert.throws(() => buildReleaseManifest({ assetsDir, ...release }), /Windows PE/);
  }
});

test('local staging and downloaded assets reject extra files, wrong names, directories and mutations', t => {
  const { assetsDir, bytes, file, manifest } = fixture(t);
  const extra = join(assetsDir, 'SHA256SUMS.txt');
  writeFileSync(extra, 'unwanted');
  assert.throws(() => buildReleaseManifest({ assetsDir, ...release }), /exactly two release files/);
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /exactly two release files/);
  rmSync(extra);
  writeFileSync(file, bytes.subarray(0, -1));
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /size mismatch/);
  bytes[200] ^= 1;
  writeFileSync(file, bytes);
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /SHA-256 mismatch/);
  renameSync(file, extra);
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /exactly two release files/);
  rmSync(extra);
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /exactly two release files/);
  mkdirSync(file);
  assert.throws(() => verifyLocalAssets(manifest, assetsDir), /exactly two release files/);
});

test('draft verification fails closed on extra remote assets, tag changes, wrong notes and public releases', t => {
  const { manifest } = fixture(t);
  const notes = buildReleaseNotes({ manifest, commits: [] });
  const draft = { isDraft: true, targetCommitish: release.commit, tagName: 'v' + version, assets: [{ name: arm }, { name }], body: notes.replaceAll('\n', '\r\n') };
  verifyDraft(manifest, notes, draft);
  for (const change of [
    { assets: [] }, { assets: [{ name: 'wrong.exe' }] }, { assets: [{ name }, { name: 'archive.zip' }] },
    { body: 'Different body' }, { isDraft: false }, { tagName: 'v0.0.1' },
  ]) {
    assert.throws(() => verifyDraft(manifest, notes, { ...draft, ...change }));
  }
  const [english, chinese] = notes.split('## 简体中文');
  const [entry] = manifest.packages;
  for (const broken of [
    english, '## 简体中文' + chinese, notes.replace('English', '简体中文'),
    notes.replace(entry.url, 'wrong'), notes.replace(entry.sha256, '0'.repeat(64)),
    english + '## 简体中文' + chinese.replace(entry.url, 'wrong'),
    english + '## 简体中文' + chinese.replace(entry.sha256, '0'.repeat(64)),
    english + '## 简体中文' + chinese.replace('Rovewire ' + version, 'Rovewire 0.0.1'),
    notes.replace('index-arm64.json', 'wrong.json'), notes.replace(arm, 'wrong.exe'),
    notes.replace('index.json', 'wrong.json'), notes.replace('### 提交分类统计', ''),
    notes.replace('Unknown publisher', ''), notes.replace('未知发布者', ''),
    notes.replace('gh attestation verify', 'omitted'),
    english + '## 简体中文' + chinese.replace('--custom-trusted-root', '--invalid'),
    notes.replace('保持 Windows 系统保护开启', ''),
  ]) {
    assert.throws(() => verifyDraft(manifest, broken, { ...draft, body: broken }), /bilingual release notes/);
  }
  manifest.packages.push({ name: 'extra' });
  assert.throws(() => verifyDraft(manifest, notes, draft), /one installer/);
});

test('CLI verifies a draft using local checksums while only the installer travels to GitHub', t => {
  const { assetsDir, bytes } = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'rw-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const metadata = join(root, 'metadata');
  const verifyDir = join(root, 'download');
  const cli = (...args) => execFileSync(process.execPath, [
    join(import.meta.dirname, 'build-release-manifest.mjs'), '--metadata-dir', metadata, ...args,
  ], { encoding: 'utf8', stdio: 'pipe' });
  cli('--assets-dir', assetsDir, '--release-version', version, '--adapter-version', version, '--commit', release.commit);
  const input = join(root, 'commits.json');
  writeFileSync(input, '[]');
  execFileSync(process.execPath, [join(import.meta.dirname, '../generate-release-notes.mjs'),
    '--commits-json', input, '--metadata-dir', metadata]);
  assert.deepEqual(readdirSync(metadata).sort(), ['release-manifest.json', 'release-notes.md']);
  assert.deepEqual(readdirSync(assetsDir).sort(), [name, arm].sort());
  const body = readFileSync(join(metadata, 'release-notes.md'), 'utf8');
  assert.ok(body.includes(createHash('sha256').update(bytes).digest('hex')));
  const draft = join(root, 'draft.json');
  writeFileSync(draft, JSON.stringify({ isDraft: true, targetCommitish: release.commit, tagName: 'v' + version, assets: [{ name: arm }, { name }], body }));
  mkdirSync(verifyDir);
  writeFileSync(join(verifyDir, name), bytes);
  writeFileSync(join(verifyDir, arm), readFileSync(join(assetsDir, arm)));
  const verify = () => cli('--verify-dir', verifyDir, '--draft', draft);
  assert.deepEqual(JSON.parse(verify()), { ok: true, verified: 2 });
  const changed = { isDraft: true, targetCommitish: release.commit, tagName: 'v' + version, assets: [{ name: arm }, { name }], body: body.replace('离线接入', 'changed') };
  writeFileSync(draft, JSON.stringify(changed));
  assert.throws(verify, /Draft release notes differ/);
  writeFileSync(draft, JSON.stringify({ ...changed, body }));
  bytes[200] ^= 1;
  writeFileSync(join(verifyDir, name), bytes);
  assert.throws(verify, /SHA-256 mismatch/);
});
