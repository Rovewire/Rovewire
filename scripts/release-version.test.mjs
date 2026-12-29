import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveVersions } from './release-version.mjs';

test('Asia/Shanghai date boundary converts late UTC to next calendar day', () => {
  const r = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T16:30:00Z') });
  assert.equal(r.yy, '26');
  assert.equal(r.mmdd, '1225');
  assert.equal(r.releaseVersion, '0.0.1.26.1225.1');
  assert.equal(r.adapterVersion, '0.0.1.26.1225.1');
  assert.equal(r.adapterVersion, r.releaseVersion);
  assert.equal(r.n, 1);
});

test('sequence number takes max existing N and resets across days and years', () => {
  const now = new Date('2026-12-24T04:00:00Z');
  const tags = [
    'v0.0.1.26.1224.1',
    'refs/tags/rovewire-v0.0.1.26.1224.5',
    'refs/tags/v0.0.1.26.1224.3^{}',
    'refs/tags/adapter-pi-v26.1224.2',
    'refs/tags/v0.0.1.26.1223.99',
  ];
  const r = deriveVersions({ baseVersion: '0.0.1', now, remoteTags: tags });
  assert.equal(r.n, 6);
  assert.equal(r.releaseVersion, '0.0.1.26.1224.6');
  assert.equal(r.adapterVersion, '0.0.1.26.1224.6');
  // Six tags matching the same date suffix still increment by max N, never tag count.
  const many = Array.from({ length: 7 }, (_, i) => `refs/tags/v0.0.1.26.1224.${i === 0 ? 1 : 1}`);
  assert.equal(deriveVersions({ baseVersion: '0.0.1', now, remoteTags: many }).n, 2);
  const nextDay = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T16:00:00Z'), remoteTags: tags });
  assert.equal(nextDay.releaseVersion, '0.0.1.26.1225.1');
  const newYear = deriveVersions({ baseVersion: '1.2.3', now: new Date('2026-12-31T16:00:00Z'), remoteTags: tags });
  assert.equal(newYear.releaseVersion, '1.2.3.27.0101.1');
  assert.equal(newYear.adapterVersion, '1.2.3.27.0101.1');
  assert.equal(newYear.mmdd, '0101');
});

test('accepts git ls-remote stdout string and deduplicates peeled tags', () => {
  const stdout = [
    'abc123\trefs/tags/v0.0.1.26.1224.1',
    'def456\trefs/tags/v0.0.1.26.1224.4',
    'abc123\trefs/tags/v0.0.1.26.1224.4^{}',
    '999999\trefs/tags/adapter-index-v1',
  ].join('\n');
  const r = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T08:00:00Z'), remoteTags: stdout });
  assert.equal(r.n, 5);
  assert.equal(r.releaseVersion, '0.0.1.26.1224.5');
  assert.equal(r.adapterVersion, '0.0.1.26.1224.5');
});

test('CLI writes release_version and adapter_version to github output file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-version-'));
  try {
    const out = join(dir, 'out.txt');
    const tags = join(dir, 'tags.txt');
    writeFileSync(tags, 'refs/tags/v0.0.1.26.1224.2\n');
    writeFileSync(out, 'existing=1\n');
    execFileSync(process.execPath, [
      fileURLToPath(new URL('./release-version.mjs', import.meta.url)),
      '--base-version', '0.0.1',
      '--tags-file', tags, '--now', '2026-12-24T08:00:00Z', '--github-output', out,
    ], { encoding: 'utf8' });
    const text = readFileSync(out, 'utf8');
    assert.ok(text.startsWith('existing=1\n'));
    assert.ok(text.includes('release_version=0.0.1.26.1224.3\n'));
    assert.ok(text.includes('adapter_version=0.0.1.26.1224.3\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('paired Adapter version is authoritative across calendar boundaries', () => {
  const now = new Date('2026-12-24T16:30:00Z');
  const r = deriveVersions({ baseVersion: '0.0.1', now, pairedVersion: '0.0.1.26.1224.1', remoteTags: ['refs/tags/v0.0.1.26.1224.1'] });
  assert.equal(r.releaseVersion, '0.0.1.26.1224.1');
  assert.equal(r.adapterVersion, r.releaseVersion);
  assert.equal(r.yy, '26');
  assert.equal(r.mmdd, '1224');
  assert.equal(r.n, 1);
  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', now, pairedVersion: '0.0.1.26.1224' }));
  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', now, pairedVersion: '0.0.10.26.1224.1' }));
  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', now, pairedVersion: '1.0.0.26.1224.1' }));
});

test('CLI accepts --paired-version and keeps the paired release version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-version-paired-'));
  try {
    const out = join(dir, 'out.txt');
    const tags = join(dir, 'tags.txt');
    writeFileSync(tags, 'refs/tags/v0.0.1.26.1224.1\n');
    const stdout = execFileSync(process.execPath, [
      fileURLToPath(new URL('./release-version.mjs', import.meta.url)),
      '--base-version', '0.0.1',
      '--paired-version', '0.0.1.26.1224.1', '--tags-file', tags, '--now', '2026-12-24T16:30:00Z', '--github-output', out,
    ], { encoding: 'utf8' });
    assert.equal(JSON.parse(stdout).releaseVersion, '0.0.1.26.1224.1');
    const text = readFileSync(out, 'utf8');
    assert.ok(text.includes('release_version=0.0.1.26.1224.1\n'));
    assert.ok(text.includes('adapter_version=0.0.1.26.1224.1\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI defaults to the configured base and preserves the pinned release across dates', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-configured-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const json = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
  const { base_version: base } = json('release.config.json');
  const { catalog_version: version } = json('apps/desktop/shared/launcher/rules/catalog.json');
  const lock = json('apps/desktop/shared/adapter-assets.lock.json');
  assert.equal(version.split('.').slice(0, 3).join('.'), base);
  assert.equal(lock.tag, 'v' + version);
  assert.equal(lock.asset, `rovewire-integration-v${version}.zip`);

  const tags = join(dir, 'tags.txt');
  writeFileSync(tags, `refs/tags/v${base}.27.0101.4\n`);
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [
    join(import.meta.dirname, 'release-version.mjs'), '--tags-file', tags, '--now', '2026-12-31T16:00:00Z', ...args,
  ], { encoding: 'utf8', stdio: 'pipe' }));
  assert.equal(run().releaseVersion, base + '.27.0101.5');
  const paired = run('--paired-version', version);
  assert.equal(paired.releaseVersion, version);
  assert.equal(paired.adapterVersion, version);
  const other = version.replace(/^\d+/, major => major === '0' ? '1' : '0');
  assert.throws(() => run('--paired-version', other), /must start with base_version/);
});
