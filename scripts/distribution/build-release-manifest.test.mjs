import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReleaseManifest, packageEntry, prepareReleaseAssets, verifyLocalAssets, writeSha256Sums } from './build-release-manifest.mjs';

function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), 'rw-manifest-'));
  writeFileSync(join(dir, 'Rovewire-0.0.1.26.1224.1-windows-x64.zip'), Buffer.from('zip-bytes'));
  writeFileSync(join(dir, 'CHANGELOG.md'), '# English\n');
  writeFileSync(join(dir, 'CHANGELOG.zh-CN.md'), '# 中文\n');
  return dir;
}

test('buildReleaseManifest and packageEntry produce spec fields and lowercase sha256', () => {
  const dir = fixtureDir();
  try {
    const zipPath = join(dir, 'Rovewire-0.0.1.26.1224.1-windows-x64.zip');
    const entry = packageEntry({ filePath: zipPath, name: 'pkg.zip', kind: 'desktop-portable', version: '0.0.1.26.1224.1', releaseTag: 'v0.0.1.26.1224.1', url: 'https://example.com/pkg.zip', extra: { bundled_adapters: { pi: '26.1224.1' } } });
    assert.equal(entry.size_bytes, 9);
    assert.equal(entry.sha256, createHash('sha256').update(Buffer.from('zip-bytes')).digest('hex'));
    assert.equal(entry.agent_id, null);
    assert.equal(entry.bundled_adapters.pi, '26.1224.1');
    const manifest = buildReleaseManifest({ releaseVersion: '0.0.1.26.1224.1', adapterVersion: '26.1224.1', commit: 'c'.repeat(40), packages: [entry] });
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.repository, 'Rovewire/Rovewire');
    assert.equal(manifest.adapter_version, '26.1224.1');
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
      adapters[id] = { artifacts: [{ url: 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v26.1224.1/' + id + '-windows-x64-v26.1224.1.zip' }] };
    }
    writeFileSync(catalogPath, JSON.stringify({ catalog_version: '26.1224.1', adapters }));
    const result = prepareReleaseAssets({
      assetsDir, portableZipPath: srcZip, releaseVersion: '0.0.1.26.1224.1', adapterVersion: '26.1224.1',
      commit: 'a'.repeat(40), catalogPath, createdAt: '2026-12-24T00:00:00.000Z',
    });
    const m = result.manifest;
    assert.equal(m.adapter_version, '26.1224.1');
    assert.equal(m.release_version, '0.0.1.26.1224.1');
    assert.deepEqual(m.packages.map(p => p.kind), ['desktop-portable', 'checksums', 'changelog', 'changelog']);
    assert.deepEqual(m.packages[0].bundled_adapters, { codex: '26.1224.1', 'claude-code': '26.1224.1', antigravity: '26.1224.1', dsh: '26.1224.1', pi: '26.1224.1' });
    const sums = readFileSync(join(assetsDir, 'SHA256SUMS.txt'), 'utf8');
    assert.ok(sums.includes('  Rovewire-0.0.1.26.1224.1-windows-x64.zip\n'));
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
    writeFileSync(join(assetsDir, 'Rovewire-0.0.1.26.1224.1-windows-x64.zip'), 'corrupted zip data');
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
