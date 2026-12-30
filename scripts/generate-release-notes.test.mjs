import { AGENT_IDS } from './distribution/adapter-catalog.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReleaseNotes,
  collectCommits,
  DEFAULT_REPOSITORY,
  isReleaseTag,
  summarizeChanges,
} from './generate-release-notes.mjs';

const commits = [
  { hash: 'aaaaaaa1111111', subject: 'feat(desktop): add tray menu (#12)' },
  { hash: 'bbbbbbb2222222', subject: 'fix: handle reconnect on startup (#15)' },
  { hash: 'ccccccc3333333', subject: 'perf(gateway): speed up startup handshake' },
  { hash: 'ddddddd4444444', subject: 'docs: update user guide (#18)' },
  { hash: 'eeeeeee5555555', subject: 'chore(deps): bump lockfile (#20)' },
  { hash: 'fffffff6666666', subject: 'Merge pull request #25 from branch' },
  { hash: '123123123123', subject: 'refactor: tidy internals', body: 'Detail (#26)' },
];

test('isReleaseTag matches desktop release tags and excludes adapter tags', () => {
  assert.equal(isReleaseTag('v0.0.1.26.1224.1'), true);
  assert.equal(isReleaseTag('v0.0.1'), true);
  assert.equal(isReleaseTag('rovewire-v0.0.1.26.1224.1'), true);
  assert.equal(isReleaseTag('adapter-pi-v26.1224.1'), false);
  assert.equal(isReleaseTag('adapter-index-v1'), false);
  assert.equal(isReleaseTag('adapters-v26.1224.1'), false);
  assert.equal(isReleaseTag(''), false);
});

function installerManifest(version) {
  const name = `Rovewire-${version}-windows-amd64-setup.exe`;
  const repository = 'Rovewire/Rovewire';
  const url = `https://github.com/${repository}/releases/download/v${version}/${name}`;
  const sha256 = 'cd'.repeat(32);
  return {
    repository, release_version: version, adapter_version: version,
    packages: ['amd64','arm64'].map(arch => ({ name: name.replace('amd64', arch), arch, os:'windows',
      kind: 'desktop-installer', version, release_tag: 'v' + version, url: url.replace('amd64', arch), sha256,
      bundled_adapters: Object.fromEntries(AGENT_IDS.map(id => [id, version])) })),
  };
}

test('Windows notes identify the unsigned installer and use the official release for both checks', () => {
  for (const version of ['0.0.2.26.1229.1', '1.2.3.27.0101.2']) {
    const manifest = installerManifest(version);
    const { name, sha256 } = manifest.packages[0];
    const notes = buildReleaseNotes({ manifest, commits: [] });
    const [en, zh] = notes.split('\n\n## 简体中文\n\n');
    assert.match(en, /Unknown publisher/);
    assert.match(en, /no Authenticode publisher signature/);
    assert.match(en, /Download only from/);
    assert.match(en, /Adapter updates still require a signed index/);
    assert.match(en, /Keep Windows protections enabled/);
    assert.match(en, /Do not run/);
    assert.match(zh, /未知发布者/);
    assert.match(zh, /未使用 Authenticode 进行发布者签名/);
    assert.match(zh, /请仅从/);
    assert.match(zh, /适配器更新仍须验证索引签名/);
    assert.match(zh, /保持 Windows 系统保护开启/);
    assert.match(zh, /请勿运行/);
    for (const section of [en, zh]) {
      for (const instruction of [
        'Authenticode', `https://github.com/Rovewire/Rovewire/releases/tag/v${version}`,
        `(Get-FileHash -LiteralPath '${name}' -Algorithm SHA256).Hash -eq '${sha256}'`,
        `gh attestation download '${name}' -R Rovewire/Rovewire`,
        'gh attestation trusted-root > trusted-root.jsonl',
        `gh attestation verify '${name}' -R Rovewire/Rovewire --bundle 'sha256-${sha256}.jsonl' --custom-trusted-root trusted-root.jsonl`,
      ]) assert.ok(section.includes(instruction), instruction);
    }
    manifest.repository = 'example/mirror';
    for (const entry of manifest.packages) entry.url = entry.url.replace('Rovewire/Rovewire', manifest.repository);
    assert.throws(() => buildReleaseNotes({ manifest, commits: [] }), /official/);
  }
});

test('CLI writes a bilingual body with the same installer, SHA-256, upgrade and offline guidance', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = '0.0.1.26.1225.1';
  const manifest = installerManifest(version);
  const [{ name, url, sha256 }] = manifest.packages;
  const input = join(dir, 'commits.json');
  writeFileSync(input, JSON.stringify(commits));
  writeFileSync(join(dir, 'release-manifest.json'), JSON.stringify(manifest));
  execFileSync(process.execPath, [join(import.meta.dirname, 'generate-release-notes.mjs'),
    '--commits-json', input, '--metadata-dir', dir]);
  assert.deepEqual(readdirSync(dir).sort(), ['commits.json', 'release-manifest.json', 'release-notes.md']);
  const notes = readFileSync(join(dir, 'release-notes.md'), 'utf8');
  assert.ok(notes.includes(`[Download ${name}](${url})`));
  assert.ok(notes.includes('select the extracted folder containing the original Rovewire.exe'));
  assert.ok(notes.includes('SHA-256 `' + sha256 + '`'));
  assert.match(notes, /## English[\s\S]*## 简体中文[\s\S]*离线接入/);
  for (const section of notes.split('\n\n## 简体中文\n\n')) {
    for (const item of [url, name, sha256, 'Windows x64', 'Windows ARM64', 'Rovewire.exe', 'index.json', 'index-arm64.json',
      'Rovewire-Adapter/releases/tag/v' + version]) assert.ok(section.includes(item), item);
  }
  assert.ok(notes.includes('`aaaaaaa`') && notes.includes('/pull/12'));
  assert.doesNotMatch(notes, /add tray menu|tidy internals/);
  assert.doesNotMatch(notes, /SHA256SUMS|CHANGELOG\.md|release-manifest|\.zip/);
  manifest.packages[0].sha256 = 'incomplete';
  assert.throws(() => buildReleaseNotes({ manifest, commits }));
});

test('summaries include every change group and safe references without publishing raw messages', () => {
  const releaseVersion = '0.0.2.26.1229.1';
  const prevTag = 'v0.0.1.26.1225.1';
  const history = [
    { hash: 'abcdef1234567890', subject: 'feat(core): private work item (#123)' },
    { hash: '1111111222222222', subject: 'fix(ui)!: ' + tmpdir() + ' (#124)' },
    { hash: '2222222333333333', subject: 'perf: [internal](file:///hidden)' },
    { hash: '3333333444444444', subject: 'docs: example', body: 'Detail (#126)' },
    { hash: '4444444555555555', subject: 'Merge pull request #129 from topic' },
    { hash: '5555555666666666', subject: '' },
  ];
  const { en, zh, references } = summarizeChanges({ commits: history, releaseVersion, prevTag });
  assert.match(en, /Features \(1\).*Bug fixes \(1\).*Performance \(1\).*Documentation \(1\).*Other changes \(2\)/);
  assert.match(zh, /新功能（1）.*问题修复（1）.*性能（1）.*文档（1）.*其他变更（2）/);
  for (const text of [en, zh]) assert.ok(text.includes(`/compare/${prevTag}...v${releaseVersion}`));
  for (const n of [123, 124, 126, 129]) assert.ok(references.includes(`https://github.com/${DEFAULT_REPOSITORY}/pull/${n}`));
  assert.ok(references.includes('`abcdef1`'));
  assert.ok(references.includes('`5555555`'));
  const text = en + zh + references;
  assert.doesNotMatch(text, /private work item|file:|Detail|from topic/);
  assert.ok(!text.includes(tmpdir()));
  const first = summarizeChanges({ releaseVersion, commits: history.slice(0, 1) });
  assert.ok(first.en.includes('/commits/v' + releaseVersion));
  assert.doesNotMatch(first.en, /Bug fixes/);
  assert.throws(() => summarizeChanges({ releaseVersion, commits: [{ hash: '<script>', subject: 'test' }] }));
  assert.throws(() => summarizeChanges({ releaseVersion, commits: [], prevTag: prevTag + '/wrong' }));
});

test('large releases retain full bilingual totals and a history link without partial references', () => {
  const commits = Array.from({ length: 5000 }, (_, i) => ({ hash: i.toString(16).padStart(7, '0'), subject: 'fix: a' }));
  const changes = summarizeChanges({ commits, releaseVersion: '0.0.2.26.1229.1' });
  assert.match(changes.en, /Bug fixes \(5000\)/);
  assert.match(changes.zh, /问题修复（5000）/);
  assert.ok(changes.en.includes('/commits/v') && changes.zh.includes('/commits/v'));
  assert.equal(changes.references, '');
});

test('collects the complete tagged and first-release history and fails on a missing baseline', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'notes-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8', stdio: 'pipe' });
  git(['init', '--quiet', '--initial-branch=main']);
  // Create the entire local history in one process, with no user identity or remote.
  git(['fast-import', '--quiet'], Array.from({ length: 206 }, (_, i) => {
    const message = 'fix: change ' + i;
    return `commit refs/heads/main\ncommitter Fixture <test@example.invalid> ${1700000000 + i} +0000\ndata ${message.length}\n${message}\n\n`;
  }).join(''));
  const collect = async prevTag => (await collectCommits({ cwd, prevTag, token: '' })).commits;
  const first = await collect();
  assert.equal(first.length, 206);
  assert.equal(first.at(-1).subject, 'fix: change 0');
  const tag = 'v0.0.1.26.1224.1';
  git(['update-ref', 'refs/tags/' + tag, 'HEAD~205']);
  const range = await collect(tag);
  assert.equal(range.length, 205);
  assert.equal(range[0].subject, 'fix: change 205');
  assert.equal(range.at(-1).subject, 'fix: change 1');
  await assert.rejects(collect('v0.0.1.26.1224.9'));
});
