import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_REPOSITORY = 'Rovewire/Rovewire';
export const DEFAULT_MODEL_URL = 'https://models.github.ai/inference/chat/completions';
export const PLATFORM_EN = 'Platform: Windows AMD64 (x64)';
export const PLATFORM_ZH = '适用平台：Windows AMD64（x64）';

const SYSTEM_PROMPT = [
  '你是 Rovewire 桌面应用的发布说明撰写助手。请把输入的英文 commit 与 PR 列表整理成面向终端用户的简体中文更新说明。',
  '要求：',
  '1. 使用 Markdown 三级标题，小节为「### 新功能」「### 问题修复」「### 改进与维护」（没有内容的小节可以省略）。',
  '2. 将琐碎的 chore、格式化、依赖微调或测试调整类提交合并为一条概括性说明，不要逐条罗列。',
  '3. 保留关键条目对应的 PR 编号引用（如 #123），不要编造输入列表中不存在的新功能或修复。',
  '4. 只输出 Markdown 正文，不要任何开场白、寒暄或额外解释。',
].join('\n');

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

export function buildFallbackChineseNotes(commits, repository = DEFAULT_REPOSITORY) {
  const grouped = groupCommits(commits);
  const sections = [
    ['### 新功能', grouped.Features],
    ['### 问题修复', grouped['Bug Fixes']],
    ['### 其他改动', [...grouped.Performance, ...grouped.Documentation, ...grouped['Other Changes']]],
  ];
  return sections.map(([heading, entries]) => {
    const lines = entries.map(e => formatLine(e, repository));
    return heading + '\n\n' + (lines.length ? lines.join('\n') : '- 无');
  }).join('\n\n');
}

export function buildReleaseSections({ enBody, zhBody, platformEn = PLATFORM_EN, platformZh = PLATFORM_ZH } = {}) {
  const enText = platformEn ? platformEn + '\n\n' + enBody : enBody;
  const zhText = platformZh ? platformZh + '\n\n' + zhBody : zhBody;
  return [
    { id: 'release-notes-en', label: 'English', heading: 'English release notes', body: enText },
    { id: 'release-notes-zh', label: '简体中文', heading: '简体中文更新说明', body: zhText },
  ];
}

export function formatReleaseBody({ zhBody, enBody, sections } = {}) {
  const list = sections || buildReleaseSections({ enBody, zhBody });
  if (!Array.isArray(list) || !list.length) throw new Error('formatReleaseBody requires at least one section');
  const indexLine = '**Languages / 语言：** ' + list.map(s => `[${s.label}](#${s.id})`).join(' · ');
  const blocks = list.map(s => {
    const headingLine = s.heading.startsWith('#') ? s.heading : '## ' + s.heading;
    return `<a id="${s.id}"></a>\n${headingLine}\n\n${String(s.body || '').trim()}`;
  });
  return indexLine + '\n\n' + blocks.join('\n\n') + '\n';
}

export async function generateReleaseNotes({
  commits,
  releaseVersion,
  repository = DEFAULT_REPOSITORY,
  token = process.env.GITHUB_TOKEN,
  fetchImpl = globalThis.fetch,
  model = process.env.RELEASE_NOTES_MODEL || 'openai/gpt-4o-mini',
  modelUrl = process.env.RELEASE_NOTES_MODEL_URL || DEFAULT_MODEL_URL,
  warn = console.warn,
}) {
  const enBody = buildEnglishNotes({ commits, releaseVersion, repository });
  const fallback = () => ({ zhBody: buildFallbackChineseNotes(commits, repository), enBody, source: 'fallback' });
  const safeWarn = err => {
    let message = String(err && err.message ? err.message : err);
    if (token) message = message.split(token).join('[redacted]');
    warn('Release notes model unavailable, falling back to rule-based Chinese notes: ' + message);
  };
  if (!token) {
    safeWarn('GITHUB_TOKEN is not set');
    return fallback();
  }
  try {
    const response = await fetchImpl(modelUrl, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: enBody },
        ],
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(60000),
    });
    const raw = response ? await response.text() : '';
    if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : 'unknown'));
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('GitHub Models returned non-JSON body: ' + raw.slice(0, 200));
    }
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('Empty model response content');
    return { zhBody: content.trim(), enBody, source: 'model' };
  } catch (error) {
    safeWarn(error);
    return fallback();
  }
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
  const { zhBody, enBody, source } = await generateReleaseNotes({ commits, releaseVersion });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'CHANGELOG.md'), '# Rovewire ' + releaseVersion + '\n\n' + enBody + '\n');
  writeFileSync(join(outDir, 'CHANGELOG.zh-CN.md'), zhBody + '\n');
  writeFileSync(join(outDir, 'release-notes.md'), formatReleaseBody({ zhBody, enBody }));
  process.stdout.write(JSON.stringify({ source, outDir }) + '\n');
}
