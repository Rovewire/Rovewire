import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReleaseManifest, packageEntry, prepareReleaseAssets, verifyLocalAssets, writeSha256Sums } from './build-release-manifest.mjs';

const VERSION = '0.0.1.26.1224.1';

function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), 'rw-manifest-'));
  writeFileSync(join(dir, 'Rovewire-' + VERSION + '-windows-amd64.zip'), Buffer.from('zip-bytes'));
  writeFileSync(join(dir, 'CHANGELOG.md'), '# English\n');
  writeFileSync(join(dir, 'CHANGELOG.zh-CN.md'), '# 中文\n');
  return dir;
}

test('buildReleaseManifest and packageEntry produce spec fields and lowercase sha256', () => {
  const dir = fixtureDir();
  try {
    const zipPath = join(dir, 'Rovewire-' + VERSION + '-windows-amd64.zip');
    const entry = packageEntry({ filePath: zipPath, name: 'pkg.zip', kind: 'desktop-portable', version: VERSION, releaseTag: 'v' + VERSION, url: 'https://example.com/pkg.zip', extra: { bundled_adapters: { pi: VERSION } } });
    assert.equal(entry.size_bytes, 9);
    assert.equal(entry.sha256, createHash('sha256').update(Buffer.from('zip-bytes')).digest('hex'));
    assert.equal(entry.agent_id, null);
    assert.equal(entry.os, 'windows');
    assert.equal(entry.arch, 'amd64');
    assert.equal(entry.bundled_adapters.pi, VERSION);
    const manifest = buildReleaseManifest({ releaseVersion: VERSION, adapterVersion: VERSION, commit: 'c'.repeat(40), packages: [entry] });
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.repository, 'Rovewire/Rovewire');
    assert.equal(manifest.release_version, VERSION);
    assert.equal(manifest.adapter_version, VERSION);
    assert.equal(manifest.adapter_version, manifest.release_version);
    assert.deepEqual(Object.keys(manifest), ['schema_version', 'repository', 'release_version', 'adapter_version', 'commit', 'created_at', 'packages']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('prepareReleaseAssets writes manifest, SHA256SUMS.txt and verifies local assets with tamper detection', () => {
  const assetsDir = mkdtempSync(join(tmpdir(), 'rw-assets-'));
  const srcDir = mkdtempSync(join(tmpdir(), 'rw-src-'));
  try {
    const srcZip = join(srcDir, 'Rovewire-0.0.1-windows-x64.zip');
    writeFileSync(srcZip, Buffer.from('fake portable zip'));
    writeFileSync(join(assetsDir, 'CHANGELOG.md'), '# English notes\n');
    writeFileSync(join(assetsDir, 'CHANGELOG.zh-CN.md'), '## 新功能\n');
    const catalogPath = join(srcDir, 'catalog.json');
    const adapters = {};
    for (const id of ['codex', 'claude-code', 'antigravity', 'dsh', 'pi']) {
      adapters[id] = { artifacts: [{ url: 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v' + VERSION + '/' + id + '-windows-x64-v' + VERSION + '.zip' }] };
    }
    writeFileSync(catalogPath, JSON.stringify({ catalog_version: VERSION, adapters }));
    const result = prepareReleaseAssets({
      assetsDir, portableZipPath: srcZip, releaseVersion: VERSION, adapterVersion: VERSION,
      commit: 'a'.repeat(40), catalogPath, createdAt: '2026-12-24T00:00:00.000Z',
    });
    const m = result.manifest;
    assert.equal(m.adapter_version, VERSION);
    assert.equal(m.release_version, VERSION);
    assert.deepEqual(m.packages.map(p => p.kind), ['desktop-portable', 'checksums', 'changelog', 'changelog']);
    assert.equal(m.packages[0].name, 'Rovewire-' + VERSION + '-windows-amd64.zip');
    assert.equal(result.zipName, 'Rovewire-' + VERSION + '-windows-amd64.zip');
    assert.equal(m.packages[0].os, 'windows');
    assert.equal(m.packages[0].arch, 'amd64');
    assert.ok(m.packages[0].url.endsWith('/v' + VERSION + '/Rovewire-' + VERSION + '-windows-amd64.zip'));
    const bundled = Object.fromEntries(['codex', 'claude-code', 'antigravity', 'dsh', 'pi'].map(id => [id, VERSION]));
    assert.deepEqual(m.packages[0].bundled_adapters, bundled);
    const sums = readFileSync(join(assetsDir, 'SHA256SUMS.txt'), 'utf8');
    assert.ok(sums.includes('  Rovewire-' + VERSION + '-windows-amd64.zip\n'));
    assert.ok(sums.includes('  CHANGELOG.md\n'));
    assert.ok(!sums.includes('SHA256SUMS.txt'));
    assert.deepEqual(verifyLocalAssets(m, assetsDir), { ok: true, verified: 4 });
    // Verify-dir mode also validates copied files.
    const verifyDir = mkdtempSync(join(tmpdir(), 'rw-verify-'));
    try {
      for (const p of m.packages) writeFileSync(join(verifyDir, p.name), readFileSync(join(assetsDir, p.name)));
      assert.deepEqual(verifyLocalAssets(m, verifyDir), { ok: true, verified: 4 });
      writeFileSync(join(verifyDir, 'CHANGELOG.md'), 'tampered');
      assert.throws(() => verifyLocalAssets(m, verifyDir), /Size mismatch|SHA-256 mismatch/);
    } finally { rmSync(verifyDir, { recursive: true, force: true }); }
    writeFileSync(join(assetsDir, 'Rovewire-' + VERSION + '-windows-amd64.zip'), 'corrupted zip data');
    assert.throws(() => verifyLocalAssets(m, assetsDir), /SHA-256 mismatch|Size mismatch/);
  } finally {
    rmSync(assetsDir, { recursive: true, force: true });
    rmSync(srcDir, { recursive: true, force: true });
  }
});

test('writeSha256Sums excludes SHA256SUMS.txt itself', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-sums-'));
  try {
    const f = join(dir, 'a.txt');
    writeFileSync(f, 'a');
    const out = join(dir, 'SHA256SUMS.txt');
    writeSha256Sums([{ filePath: f, name: 'a.txt' }, { name: 'SHA256SUMS.txt', sha256: 'deadbeef' }], out);
    assert.equal(readFileSync(out, 'utf8'), createHash('sha256').update('a').digest('hex') + '  a.txt\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
