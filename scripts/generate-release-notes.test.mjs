import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEnglishNotes, formatReleaseBody, generateReleaseNotes, groupCommits } from './generate-release-notes.mjs';

const commits = [
  { hash: 'aaaaaaa1111111', subject: 'feat(desktop): add tray menu (#12)' },
  { hash: 'bbbbbbb2222222', subject: 'fix: handle reconnect on startup (#15)' },
  { hash: 'ccccccc3333333', subject: 'perf(gateway): speed up startup handshake' },
  { hash: 'ddddddd4444444', subject: 'docs: update user guide (#18)' },
  { hash: 'eeeeeee5555555', subject: 'chore(deps): bump lockfile (#20)' },
  { hash: 'fffffff6666666', subject: 'Merge pull request #25 from branch' },
  { hash: '123123123123', subject: 'refactor: tidy internals', body: 'Detail (#26)' },
];

test('groupCommits classifies Conventional Commits, omits empty groups and resolves PR links', () => {
  const grouped = groupCommits(commits);
  assert.deepEqual(Object.keys(grouped), ['Features', 'Bug Fixes', 'Performance', 'Documentation', 'Other Changes']);
  assert.equal(grouped.Features.length, 1);
  assert.equal(grouped.Features[0].prNumber, '12');
  assert.equal(grouped.Features[0].hash, 'aaaaaaa');
  assert.equal(grouped['Bug Fixes'][0].prNumber, '15');
  assert.equal(grouped['Other Changes'].length, 3);
  assert.equal(grouped['Other Changes'][2].prNumber, '26');
  assert.equal(grouped['Other Changes'][1].prNumber, '25');
  const en = buildEnglishNotes({ commits, releaseVersion: '0.0.1.26.1224.1' });
  assert.ok(en.includes('## Features') && en.includes('## Bug Fixes') && en.includes('## Performance'));
  assert.ok(en.includes('## Documentation') && en.includes('## Other Changes'));
  assert.ok(en.includes('https://github.com/Rovewire/Rovewire/pull/12'));
  const featOnly = buildEnglishNotes({ commits: commits.slice(0, 1), releaseVersion: '1' });
  assert.ok(featOnly.includes('## Features') && !featOnly.includes('## Bug Fixes'));
  const bodyPr = buildEnglishNotes({ commits: [{ hash: '1234567', subject: 'fix: crash', body: 'Fixes crash (#99)' }], releaseVersion: '1' });
  assert.ok(bodyPr.includes('https://github.com/Rovewire/Rovewire/pull/99'));
  const body = formatReleaseBody({ zhBody: '## 新功能\n\n- 测试', enBody: en });
  assert.ok(body.startsWith('## 中文更新说明\n\n'));
  assert.ok(body.includes('<details>\n<summary>English release notes (full commit list)</summary>'));
  assert.ok(body.endsWith('\n\n</details>\n'));
});

test('mocked GitHub Models 200 returns Chinese body and passes expected request fields', async () => {
  let called = 0;
  const fakeToken = 'fake-token-for-unit-test';
  const res = await generateReleaseNotes({
    commits,
    releaseVersion: '0.0.1.26.1224.1',
    token: fakeToken,
    warn: () => { throw new Error('warn should not be called'); },
    fetchImpl: async (url, init) => {
      called++;
      assert.equal(url, 'https://models.github.ai/inference/chat/completions');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Authorization, 'Bearer ' + fakeToken);
      assert.equal(init.headers['Content-Type'], 'application/json');
      assert.ok(init.signal instanceof AbortSignal);
      const payload = JSON.parse(init.body);
      assert.equal(payload.model, 'openai/gpt-4o-mini');
      assert.equal(payload.temperature, 0.2);
      assert.equal(payload.messages.length, 2);
      assert.ok(payload.messages[0].content.includes('新功能'));
      assert.ok(payload.messages[1].content.includes('add tray menu'));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '## 新功能\n\n- 新增托盘菜单 (#12)' } }] }) };
    },
  });
  assert.equal(called, 1);
  assert.equal(res.zhBody, '## 新功能\n\n- 新增托盘菜单 (#12)');
  assert.equal(res.source, 'model');
});

const failureCases = [
  ['HTTP 500', 'tok', async () => ({ ok: false, status: 500, json: async () => ({}) })],
  ['fetch throws', 'tok', async () => { throw new Error('network down'); }],
  ['empty content', 'tok', async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '  ' } }] }) })],
  ['json parse failure', 'tok', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } })],
];
for (const [label, token, fetchImpl] of failureCases) {
  test('non-blocking fallback on ' + label, async () => {
    const warnings = [];
    const res = await generateReleaseNotes({ commits, releaseVersion: '1.2.3.26.1224.1', token, fetchImpl, warn: m => warnings.push(m) });
    assert.equal(res.source, 'fallback');
    assert.ok(res.zhBody.includes('## 新功能'));
    assert.ok(res.zhBody.includes('## 问题修复'));
    assert.ok(res.zhBody.includes('## 其他改动'));
    assert.ok(res.zhBody.includes('add tray menu'));
    assert.ok(res.zhBody.includes('handle reconnect'));
    assert.equal(warnings.length, 1);
  });
}

test('missing token falls back immediately without calling fetch', async () => {
  let fetchCalled = false;
  const warnings = [];
  const res = await generateReleaseNotes({
    commits,
    releaseVersion: '1',
    token: '',
    fetchImpl: async () => { fetchCalled = true; },
    warn: m => warnings.push(m),
  });
  assert.equal(fetchCalled, false);
  assert.equal(res.source, 'fallback');
  assert.equal(warnings.length, 1);
});

test('CLI writes three files using --commits-json without network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-notes-'));
  try {
    const fixture = join(dir, 'commits.json');
    const outDir = join(dir, 'out');
    writeFileSync(fixture, JSON.stringify(commits));
    const script = fileURLToPath(new URL('./generate-release-notes.mjs', import.meta.url));
    execFileSync(process.execPath, [script, '--release-version', '0.0.1.26.1224.1', '--out-dir', outDir, '--commits-json', fixture], {
      env: { ...process.env, GITHUB_TOKEN: '' },
      encoding: 'utf8',
    });
    assert.ok(readFileSync(join(outDir, 'CHANGELOG.md'), 'utf8').startsWith('# Rovewire 0.0.1.26.1224.1\n'));
    assert.ok(readFileSync(join(outDir, 'CHANGELOG.zh-CN.md'), 'utf8').includes('## 新功能'));
    const releaseNotes = readFileSync(join(outDir, 'release-notes.md'), 'utf8');
    assert.ok(releaseNotes.startsWith('## 中文更新说明\n\n'));
    assert.ok(releaseNotes.includes('<summary>English release notes (full commit list)</summary>'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
