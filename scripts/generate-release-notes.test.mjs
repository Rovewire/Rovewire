import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildEnglishNotes,
  groupCommits,
  isReleaseTag,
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
  assert.ok(en.includes('### Features') && en.includes('### Bug Fixes') && en.includes('### Performance'));
  assert.ok(en.includes('### Documentation') && en.includes('### Other Changes'));
  assert.ok(en.includes('https://github.com/Rovewire/Rovewire/pull/12'));
  const featOnly = buildEnglishNotes({ commits: commits.slice(0, 1), releaseVersion: '1' });
  assert.ok(featOnly.includes('### Features') && !featOnly.includes('### Bug Fixes'));
  const bodyPr = buildEnglishNotes({ commits: [{ hash: '1234567', subject: 'fix: crash', body: 'Fixes crash (#99)' }], releaseVersion: '1' });
  assert.ok(bodyPr.includes('https://github.com/Rovewire/Rovewire/pull/99'));
});

test('CLI emits only the English body and changelog with hashes and links', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'commits.json');
  writeFileSync(input, JSON.stringify(commits));
  const out = join(dir, 'out');
  execFileSync(process.execPath, [join(import.meta.dirname, 'generate-release-notes.mjs'),
    '--release-version', '0.0.1.26.1225.1', '--commits-json', input, '--out-dir', out]);
  assert.deepEqual(readdirSync(out).sort(), ['CHANGELOG.md', 'release-notes.md']);
  for (const name of readdirSync(out)) {
    assert.equal(readFileSync(join(out, name), 'utf8'),
      'Platform: Windows AMD64 (x64)\n\n' + buildEnglishNotes({ commits }) + '\n');
  }
});
