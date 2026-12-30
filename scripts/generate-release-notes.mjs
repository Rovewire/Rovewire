import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { installerEntries } from './distribution/build-release-manifest.mjs';
import { installerInstructions, verifyInstallerNotes } from './distribution/installer-notes.mjs';

export const DEFAULT_REPOSITORY = 'Rovewire/Rovewire';

export function isReleaseTag(tag) {
  return /^(?:rovewire-)?v\d+\.\d+\.\d+(?:\.\d+\.\d+\.\d+)?$/.test(tag);
}

const categories = [
  ['feat', 'Features', '新功能'],
  ['fix', 'Bug fixes', '问题修复'],
  ['perf', 'Performance', '性能'],
  ['docs', 'Documentation', '文档'],
  ['other', 'Other changes', '其他变更'],
];

// Only publish fixed labels, commit IDs and PR numbers. Commit messages can
// contain machine paths, implementation details or arbitrary Markdown.
function groupCommits(commits) {
  const groups = new Map(categories.map(([type]) => [type, []]));
  for (const { hash, subject = '', body = '' } of commits) {
    assert.match(hash, /^[0-9a-f]{7,64}$/i, 'Invalid commit ID');
    const type = subject.trim().match(/^([a-z]+)(?:\([^)]*\))?!?:\s*/i)?.[1].toLowerCase();
    const pr = [subject, body].map(text => text.match(/(?:\(#(\d+)\)|Merge pull request #(\d+)\b)/)).find(Boolean);
    const entries = groups.get(type) ?? groups.get('other');
    entries.push({ hash: hash.slice(0, 7), prNumber: pr?.[1] ?? pr?.[2] });
  }
  return groups;
}

export function summarizeChanges({ commits, repository = DEFAULT_REPOSITORY, releaseVersion, prevTag }) {
  assert.match(repository, /^[\w.-]+\/[\w.-]+$/);
  if (prevTag) assert.ok(isReleaseTag(prevTag), 'Invalid previous release tag');
  const repo = 'https://github.com/' + repository;
  const history = prevTag ? `${repo}/compare/${prevTag}...v${releaseVersion}` : `${repo}/commits/v${releaseVersion}`;
  const groups = groupCommits(commits);
  const english = [];
  const chinese = [];
  const references = [];
  for (const [type, en, zh] of categories) {
    const entries = groups.get(type);
    if (!entries.length) continue;
    english.push(en + ' (' + entries.length + ')');
    chinese.push(zh + '（' + entries.length + '）');
    const links = entries.map(({ hash, prNumber }) => {
      const id = '`' + hash + '`';
      return prNumber ? `${id} [#${prNumber}](${repo}/pull/${prNumber})` : id;
    });
    references.push(`**${en} / ${zh}**\n\n` + links.join(' · '));
  }
  const count = commits.length;
  const details = references.join('\n\n');
  // For very large releases keep the complete counts and history link in
  // both languages instead of publishing a partial list of references.
  return {
    en: [english.join(' · '), `[View commit history](${history}) (${count})`].filter(Boolean).join('\n\n'),
    zh: [chinese.join(' · '), `[查看提交记录](${history})（共 ${count} 条）`].filter(Boolean).join('\n\n'),
    references: details && details.length <= 48000
      ? '<details>\n<summary>Commit references / 提交明细</summary>\n\n' + details + '\n\n</details>' : '',
  };
}

function readCommits(cwd, tag) {
  if (tag) assert.ok(isReleaseTag(tag), 'Invalid previous release tag');
  const range = tag ? 'refs/tags/' + tag + '..HEAD' : 'HEAD';
  const raw = execFileSync('git', ['log', '--format=%H%x09%s', range, '--'], {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
  });
  return raw.split(/\r?\n/).filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    return { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
  });
}

export async function collectCommits({
  prevTag, repository = DEFAULT_REPOSITORY, token = process.env.GITHUB_TOKEN, cwd = join(import.meta.dirname, '..'),
} = {}) {
  let tag = prevTag;
  if (!tag && token) {
    try {
      const res = await fetch('https://api.github.com/repos/' + repository + '/releases?per_page=30', {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'rovewire-release-notes' },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        const list = await res.json();
        const found = Array.isArray(list) && list.find(r => !r.draft && !r.prerelease && isReleaseTag(r.tag_name));
        if (found) tag = found.tag_name;
      }
    } catch { /* Fall back to git tags below. */ }
  }
  if (!tag) {
    tag = execFileSync('git', ['tag', '--list', '--sort=-version:refname'], { cwd, encoding: 'utf8' })
      .split(/\r?\n/).find(isReleaseTag);
  }
  return { prevTag: tag || null, commits: readCommits(cwd, tag) };
}

export function buildReleaseNotes({ manifest, commits, prevTag }) {
  const entries = installerEntries(manifest);
  const { repository, release_version: version } = manifest;
  const changes = summarizeChanges({ commits, repository, releaseVersion: version, prevTag });
  const copy = installerInstructions(entries);
  const notes = [copy.en, changes.en, copy.zh, changes.zh, changes.references].filter(Boolean).join('\n\n') + '\n';
  verifyInstallerNotes(entries, notes);
  return notes;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'metadata-dir': { type: 'string' },
    'prev-tag': { type: 'string' },
    'commits-json': { type: 'string' },
  } });
  const dir = values['metadata-dir'];
  if (!dir) throw new Error('Provide --metadata-dir with a local release-manifest.json');
  const manifest = JSON.parse(readFileSync(join(dir, 'release-manifest.json'), 'utf8'));
  const history = values['commits-json']
    ? { commits: JSON.parse(readFileSync(values['commits-json'], 'utf8')), prevTag: values['prev-tag'] }
    : await collectCommits({ prevTag: values['prev-tag'], repository: manifest.repository });
  writeFileSync(join(dir, 'release-notes.md'), buildReleaseNotes({ manifest, ...history }));
  console.log('Generated English and Simplified Chinese release notes for ' + manifest.release_version);
}
