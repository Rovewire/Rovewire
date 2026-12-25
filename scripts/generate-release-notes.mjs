import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_REPOSITORY = 'Rovewire/Rovewire';
export function isReleaseTag(tag) {
  const name = String(tag || '').trim();
  if (!name || name.startsWith('adapter-')) return false;
  return /^v\d+\.\d+\.\d+(?:\.\d+\.\d+\.\d+)?$/.test(name) || /^rovewire-v\d+\.\d+\.\d+/.test(name);
}

function classifyType(type) {
  switch ((type || '').toLowerCase()) {
    case 'feat': return 'Features';
    case 'fix': return 'Bug Fixes';
    case 'perf': return 'Performance';
    case 'docs': return 'Documentation';
    default: return 'Other Changes';
  }
}

function extractPrNumber(subject, body) {
  for (const text of [subject || '', body || '']) {
    const m = text.match(/\(#(\d+)\)/);
    if (m) return m[1];
  }
  for (const text of [subject || '', body || '']) {
    const m = text.match(/Merge pull request #(\d+)/);
    if (m) return m[1];
  }
  return null;
}

function formatLine(entry, repository) {
  let line = '- ' + entry.description;
  if (entry.hash) line += ' (`' + entry.hash + '`)';
  if (entry.prNumber) line += ' ([#' + entry.prNumber + '](' + 'https://github.com/' + repository + '/pull/' + entry.prNumber + '))';
  return line;
}

export function groupCommits(commits = []) {
  const groups = {
    'Features': [],
    'Bug Fixes': [],
    'Performance': [],
    'Documentation': [],
    'Other Changes': [],
  };
  for (const commit of commits) {
    const subject = (commit.subject || '').trim();
    const m = subject.match(/^([A-Za-z]+)(?:\([^)]*\))?(!)?:\s*(.+)$/);
    const group = m ? classifyType(m[1]) : 'Other Changes';
    let description = m ? m[3].trim() : subject;
    const prNumber = extractPrNumber(commit.subject, commit.body);
    description = description.replace(/\s*\(#\d+\)\s*$/, '');
    const hash = String(commit.hash || '').slice(0, 7);
    groups[group].push({ description, hash, prNumber });
  }
  return groups;
}

export function buildEnglishNotes({ commits, releaseVersion, repository = DEFAULT_REPOSITORY }) {
  void releaseVersion;
  const grouped = groupCommits(commits);
  const repo = repository || DEFAULT_REPOSITORY;
  const sections = [];
  for (const heading of ['Features', 'Bug Fixes', 'Performance', 'Documentation', 'Other Changes']) {
    const entries = grouped[heading];
    if (!entries.length) continue;
    sections.push('### ' + heading + '\n\n' + entries.map(e => formatLine(e, repo)).join('\n'));
  }
  return sections.length ? sections.join('\n\n') : '_No changes since the previous release._';
}

export async function collectCommits({ prevTag, repository = DEFAULT_REPOSITORY, token = process.env.GITHUB_TOKEN } = {}) {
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
    try {
      const tags = execFileSync('git', ['tag', '--list', '--sort=-version:refname'], { encoding: 'utf8' })
        .split(/\r?\n/).map(t => t.trim()).filter(isReleaseTag);
      tag = tags[0];
    } catch { /* No local tags available. */ }
  }
  const range = tag ? tag + '..HEAD' : 'HEAD';
  const limit = tag ? '200' : '100';
  const raw = execFileSync('git', ['log', range, '-n', limit, '--format=%H%x09%s'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const commits = raw.split(/\r?\n/).filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    return tab < 0 ? { hash: line, subject: line } : { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
  });
  return { prevTag: tag || null, commits };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'release-version': { type: 'string' },
    'out-dir': { type: 'string' },
    'prev-tag': { type: 'string' },
    'commits-json': { type: 'string' },
  } });
  if (!values['release-version'] || !values['out-dir']) {
    throw new Error('Provide --release-version and --out-dir');
  }
  const releaseVersion = values['release-version'];
  const outDir = values['out-dir'];
  const commits = values['commits-json']
    ? JSON.parse(readFileSync(values['commits-json'], 'utf8'))
    : (await collectCommits({ prevTag: values['prev-tag'] })).commits;
  const enBody = buildEnglishNotes({ commits, releaseVersion });
  mkdirSync(outDir, { recursive: true });
  const notes = 'Platform: Windows AMD64 (x64)\n\n' + enBody + '\n';
  writeFileSync(join(outDir, 'CHANGELOG.md'), notes);
  writeFileSync(join(outDir, 'release-notes.md'), notes);
  console.log('Generated English release notes for ' + values['release-version']);
}
