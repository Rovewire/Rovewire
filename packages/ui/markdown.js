/**
 * Lightweight, streaming-safe Markdown & inline file-reference parser/renderer.
 *
 * Pure parsing functions (`formatFileReference`, `parseInlineTokens`,
 * `parseMarkdownBlocks`) have zero DOM dependency so they can be verified with
 * `node --test`. DOM rendering uses `createElement` + `textContent` only
 * (100% safe against XSS and never breaks on unclosed streaming code fences).
 */
import { copySourceSelection, el, reveal } from './dom.js';
import { copyIcon, checkIcon, closeIcon, downloadIcon, fileTypeIcon } from './icons.js';
import { attachmentDetails, attachmentKind } from './attachments.js';

const FILE_EXT_KINDS = {
  js: 'code', mjs: 'code', cjs: 'code', ts: 'code', tsx: 'code', jsx: 'code',
  rs: 'code', py: 'code', go: 'code', sh: 'code', bash: 'code', ps1: 'code',
  css: 'style', scss: 'style', html: 'markup', svg: 'markup', xml: 'markup',
  json: 'config', yml: 'config', yaml: 'config', toml: 'config', ini: 'config',
  md: 'doc', txt: 'doc', log: 'doc', csv: 'doc',
};

/**
 * Formats a raw file reference (file:// URL, [rovewire-ref:...], or path:line)
 * into `{ shortName, lineLabel, fullPath, fileKind }`.
 */
export function formatFileReference(rawPath, explicitLabel = '') {
  const input = String(rawPath || '').trim();
  if (!input) return null;

  let cleaned = input
    .replace(/^\[rovewire-ref:/i, '')
    .replace(/\]$/, '')
    .replace(/^file:\/\//i, '');

  // Strip optional leading query/fragment noise and extract line numbers.
  let lineLabel = '';
  const hashLine = /#L(\d+)(?:-L?(\d+))?$/i.exec(cleaned);
  if (hashLine) {
    lineLabel = hashLine[2] ? `${hashLine[1]}-${hashLine[2]}` : hashLine[1];
    cleaned = cleaned.slice(0, hashLine.index);
  } else {
    const colonLine = /:(\d+)(?::\d+)?(?:-(\d+))?$/.exec(cleaned);
    if (colonLine) {
      lineLabel = colonLine[2] ? `${colonLine[1]}-${colonLine[2]}` : colonLine[1];
      cleaned = cleaned.slice(0, colonLine.index);
    }
  }

  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep as-is if malformed URI percent sequence.
  }

  const normalized = cleaned.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  const basename = parts.length ? parts[parts.length - 1] : normalized;
  if (!basename) return null;

  const extMatch = /\.([a-z0-9]{1,10})$/i.exec(basename);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  const fileKind = FILE_EXT_KINDS[ext] || 'generic';

  // Prefer short filename over long paths even if label was a full path.
  let shortName = basename;
  if (explicitLabel && !/[\\/]/.test(explicitLabel) && !/^rovewire-ref:/i.test(explicitLabel)) {
    shortName = explicitLabel.replace(/:\d+(?:-\d+)?$/, '');
  }

  return {
    shortName,
    lineLabel,
    fullPath: normalized,
    fileKind,
  };
}

function isSafeHttpUrl(url) {
  return /^https?:\/\/\S+$/i.test(String(url || '').trim());
}

function isLikelyFileTarget(target) {
  const s = String(target || '').trim();
  if (/^file:\/\//i.test(s)) return true;
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s)) return false;
  return /(?:^|\/)[\w.-]+\.[a-z0-9]{1,10}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+)?)?$/i.test(s);
}

/**
 * Parses a single line/paragraph into inline tokens:
 * text | code | strong | em | del | link | file-ref
 */
export function parseInlineTokens(source) {
  return inline(typeof source === 'string' ? source : '', 0);
}

const escapable = /[\\`*~_[\]()!#>+|.\-]/;
const inlineStart = /[\\`*~[@]|https?:\/\/|\/(?:home|Users|mnt|workspace|opt|etc|var|tmp)\//gi;
const richParagraph = new RegExp(inlineStart.source + '|\n', 'i');

function closingMarker(text, delimiter, from) {
  let index = text.indexOf(delimiter, from);
  while (index > 0 && text[index - 1] === '\\') {
    let before = index - 1;
    while (before && text[before - 1] === '\\') before--;
    if ((index - before) % 2 === 0) break;
    index = text.indexOf(delimiter, index + 1);
  }
  return index;
}

function inline(text, depth) {
  if (!text) return [];
  if (depth >= 12) return [{ type: 'text', value: text }];
  // Skip entire runs of prose. Do not allocate a suffix or try every parser
  // at each character of a long reply. Each nested run owns its cursor.
  const marks = new RegExp(inlineStart);
  const tokens = [];
  let start = 0;
  let bracketEnd = -1;
  let invalidLink = -1;
  function pushText(value) {
    if (!value) return;
    const last = tokens.at(-1);
    if (last?.type === 'text') last.value += value;
    else tokens.push({ type: 'text', value });
  }
  function consume(index, end, token) {
    pushText(text.slice(start, index));
    if (typeof token === 'string') pushText(token);
    else tokens.push(token);
    start = marks.lastIndex = end;
  }

  let match;
  while ((match = marks.exec(text))) {
    const i = match.index;
    const mark = text[i];
    if (mark === '\\') {
      if (escapable.test(text[i + 1])) consume(i, i + 2, text[i + 1]);
    } else if (mark === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) consume(i, end + 1, { type: 'code', value: text.slice(i + 1, end) });
    } else if (mark === '[') {
      // One unsuccessful search covers all remaining unclosed brackets.
      if (bracketEnd <= i) {
        bracketEnd = closingMarker(text, ']', i + 1);
        if (bracketEnd < 0) bracketEnd = text.length;
      }
      if (bracketEnd === text.length || bracketEnd === i + 1) continue;
      if (text.startsWith('[rovewire-ref:', i)) {
        const ref = formatFileReference(text.slice(i + '[rovewire-ref:'.length, bracketEnd));
        if (ref) consume(i, bracketEnd + 1, { type: 'file-ref', ...ref });
      } else if (text[bracketEnd + 1] === '(' && invalidLink !== bracketEnd) {
        const target = /^\(([^)\s]+)\)/.exec(text.slice(bracketEnd + 1));
        if (!target || (!isSafeHttpUrl(target[1]) && !isLikelyFileTarget(target[1]))) {
          invalidLink = bracketEnd;
          continue;
        }
        const label = text.slice(i + 1, bracketEnd).replace(/\\([\[\]])/g, '$1');
        const end = bracketEnd + 1 + target[0].length;
        if (isSafeHttpUrl(target[1])) consume(i, end, { type: 'link', label, href: target[1] });
        else {
          const ref = formatFileReference(target[1], label);
          if (ref) consume(i, end, { type: 'file-ref', ...ref });
        }
      }
    } else if (mark === '*' || mark === '~') {
      const paired = text[i + 1] === mark;
      if (!paired && (mark === '~' || text[i + 1] === ' ')) continue;
      const delimiter = paired ? mark + mark : mark;
      const inner = i + delimiter.length;
      const end = closingMarker(text, delimiter, inner);
      if (end <= inner || (!paired && text[end - 1] === ' ')) continue;
      const type = mark === '~' ? 'del' : paired ? 'strong' : 'em';
      consume(i, end + delimiter.length, { type, children: inline(text.slice(inner, end), depth + 1) });
    } else if (mark === '@' || mark === '/') {
      if (i && !(mark === '@' ? /\s/ : /[\s(（【「:,]/).test(text[i - 1])) continue;
      const path = mark === '@'
        ? /^@((?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,10}(?::\d+(?:-\d+)?)?)/i.exec(text.slice(i))
        : /^(\/[^\s`'"()<>]+\.[a-z0-9]{1,10}(?::\d+(?::\d+)?(?:-\d+)?)?)/i.exec(text.slice(i));
      const ref = path && formatFileReference(path[1]);
      if (ref) consume(i, i + path[0].length, { type: 'file-ref', ...ref });
    } else if (!i || /[\s(（【「]/.test(text[i - 1])) {
      const bare = /^https?:\/\/[^\s<>()]+/i.exec(text.slice(i));
      if (!bare) continue;
      const url = bare[0].replace(/[.,;:!?。，；：！？]+$/, '');
      if (isSafeHttpUrl(url)) consume(i, i + url.length, { type: 'link', label: url, href: url });
    }
  }
  pushText(text.slice(start));
  return tokens;
}

function splitTableRow(line) {
  const value = line.trim();
  const cells = [];
  let start = value.startsWith('|') ? 1 : 0;
  for (let i = start; i < value.length; i++) {
    if (value[i] === '\\') i++;
    else if (value[i] === '`') {
      const end = value.indexOf('`', i + 1);
      if (end > i + 1) i = end;
    } else if (value[i] === '|') {
      cells.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (start < value.length || !cells.length) cells.push(value.slice(start).trim());
  return cells;
}

const maxTableCells = 12000;

function tableHeader(line, divider) {
  if (!line.includes('|') || !divider?.includes('-')) return;
  const separators = splitTableRow(divider);
  if (!separators.every(cell => /^:?-{3,}:?$/.test(cell))) return;
  const headers = splitTableRow(line);
  // An escaped pipe or a shell pipeline in inline code is not a column.
  if (headers.length === separators.length && headers[0] !== line.trim()) return headers;
}

/**
 * Streaming-safe block parser.
 * Never crashes or corrupts layout on unclosed fenced code blocks.
 */
export function parseMarkdownBlocks(source) {
  return parseBlocks(normalizeMarkdown(source), 0);
}

function normalizeMarkdown(source) {
  return typeof source === 'string' ? source.replace(/\r\n?/g, '\n') : '';
}

function parseBlocks(raw, depth, starts) {
  if (!raw.trim()) return [];
  // Very deep quotes should remain readable instead of exhausting the stack.
  if (depth >= 16) return [{ type: 'paragraph', text: raw }];

  const lines = raw.split('\n');
  const blocks = [];
  let idx = 0;
  let lineIndex = 0, offset = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (!trimmed) {
      idx += 1;
      continue;
    }
    if (starts) {
      while (lineIndex < idx) offset += lines[lineIndex++].length + 1;
      starts.push(offset);
    }

    // Fenced code block (``` or ~~~), tolerant of unclosed streaming fences
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2].trim().split(/\s+/, 1)[0];
      const codeLines = [];
      let closed = false;
      idx += 1;
      while (idx < lines.length) {
        const candidate = lines[idx].trim();
        if (
          candidate.length >= fenceLen &&
          candidate[0] === fenceChar &&
          /^(?:`+|~+)$/.test(candidate)
        ) {
          closed = true;
          idx += 1;
          break;
        }
        codeLines.push(lines[idx]);
        idx += 1;
      }
      blocks.push({ type: 'code', lang, code: codeLines.join('\n'), closed });
      continue;
    }

    // ATX Heading (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const body = headingMatch[2];
      let end = body.length;
      while (end && body[end - 1] === '#') end--;
      const text = end && /\s/.test(body[end - 1]) ? body.slice(0, end).trimEnd() : body;
      blocks.push({ type: 'heading', level: headingMatch[1].length, text });
      idx += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      idx += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (idx < lines.length && /^>\s?/.test(lines[idx].trim())) {
        quoteLines.push(lines[idx].trim().replace(/^>\s?/, ''));
        idx += 1;
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoteLines.join('\n'), depth + 1) });
      continue;
    }

    // GFM Table (header row + separator row)
    const headers = tableHeader(line, lines[idx + 1]);
    if (headers) {
      const start = idx;
      idx += 2;
      const rows = [];
      // Preserve the source if the table would drop extra cells or expand
      // many short rows into thousands of implied empty cells.
      let sourceOnly = headers.length > maxTableCells;
      while (idx < lines.length && lines[idx].trim() && lines[idx].includes('|')) {
        if (!sourceOnly) {
          const row = splitTableRow(lines[idx]);
          rows.push(row);
          sourceOnly = row.length > headers.length || headers.length * (rows.length + 1) > maxTableCells;
        }
        idx += 1;
      }
      if (sourceOnly) {
        blocks.push({ type: 'code', lang: 'markdown', code: lines.slice(start, idx).join('\n'), closed: true });
      } else {
        blocks.push({ type: 'table', headers, rows });
      }
      continue;
    }

    // Unordered or Ordered list
    const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const itemRe = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/;
      const items = [];
      while (idx < lines.length) {
        const m = itemRe.exec(lines[idx]);
        if (m) {
          items.push(m[1]);
          idx += 1;
        } else if (lines[idx].trim() && /^\s{2,}/.test(lines[idx]) && items.length > 0) {
          items[items.length - 1] += '\n' + lines[idx].trim();
          idx += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph (accumulates until blank line or next structural token)
    const paraLines = [line];
    idx += 1;
    while (idx < lines.length) {
      const next = lines[idx];
      const nextTrim = next.trim();
      if (
        !nextTrim ||
        /^(`{3,}|~{3,})/.test(nextTrim) ||
        /^#{1,6}\s+/.test(nextTrim) ||
        /^>\s?/.test(nextTrim) ||
        /^(?:---+|\*\*\*+|___+)$/.test(nextTrim) ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+\.\s+/.test(next) ||
        tableHeader(next, lines[idx + 1])
      ) {
        break;
      }
      paraLines.push(next);
      idx += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

function renderInlineNodes(tokens) {
  const nodes = [];
  for (const tok of tokens) {
    if (tok.type === 'text') {
      const lines = tok.value.split('\n');
      lines.forEach((part, idx) => {
        if (part) nodes.push(document.createTextNode(part));
        if (idx < lines.length - 1) nodes.push(document.createElement('br'));
      });
    } else if (tok.type === 'code') {
      nodes.push(el('code', { class: 'md-inline-code', text: tok.value }));
    } else if (tok.type === 'strong' || tok.type === 'em' || tok.type === 'del') {
      const nested = el(tok.type);
      for (const child of renderInlineNodes(tok.children)) nested.append(child);
      nodes.push(nested);
    } else if (tok.type === 'link') {
      nodes.push(
        el('a', {
          class: 'md-link',
          href: tok.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: tok.label,
        })
      );
    } else if (tok.type === 'file-ref') {
      const label = tok.lineLabel ? `${tok.shortName}:${tok.lineLabel}` : tok.shortName;
      const copyable = navigator.clipboard?.writeText && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(tok.fullPath);
      const caption = el('span', { class: 'md-file-ref-name', text: label });
      nodes.push(
        el(
          copyable ? 'button' : 'span',
          {
            class: 'md-file-ref',
            type: copyable ? 'button' : null,
            title: (copyable ? '复制路径 · ' : '') + tok.fullPath,
            'aria-label': copyable ? '复制路径 ' + label : null,
            onclick: copyable ? async () => {
              try {
                await navigator.clipboard.writeText(tok.fullPath);
                caption.textContent = '已复制路径';
              } catch {
                caption.textContent = '无法复制路径';
              }
              setTimeout(() => { caption.textContent = label; }, 1500);
            } : null,
          },
          fileTypeIcon(tok.fileKind, 12),
          caption
        )
      );
    }
  }
  return nodes;
}

const codeKeywords = new Set((
  'as async await break case class const continue def default do else enum export extends ' +
  'false False finally fn for from function if impl import in interface let match mod mut ' +
  'new None null pub raise return self static struct switch this throw true True try type ' +
  'typeof undefined use var while yield'
).split(' '));

// A bounded lexer for closed snippets. Large logs and open fences stay plain,
// with line-based layout containment instead of one element for every token.
function highlightCode(node, lang, code) {
  const slash = /^(?:jsx?|tsx?|javascript|typescript|rs|rust|go|json|c|cpp|java)$/i.test(lang);
  if (!slash && !/^(?:py|python|sh|bash|shell|toml|ya?ml)$/i.test(lang)) return false;
  const tokens = slash
    ? /\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`|\b\w+\b/g
    : /#[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b\w+\b/g;
  let start = 0;
  for (const token of code.matchAll(tokens)) {
    const value = token[0];
    const kind = codeKeywords.has(value) ? 'keyword' : /^["'`]/.test(value) ? 'string'
      : /^(?:\/\/|#)/.test(value) ? 'comment' : /^\d+$/.test(value) ? 'number' : null;
    if (!kind) continue;
    if (token.index > start) node.append(code.slice(start, token.index));
    node.append(el('span', { class: 'md-token-' + kind, text: value }));
    start = token.index + value.length;
  }
  if (start < code.length) node.append(code.slice(start));
  return true;
}

const linesPerChunk = 80;
const plainCodeLines = linesPerChunk * 2;

// The file preview and fenced snippets use the same bounded token palette.
// An unsupported language, a partial file or a long line stays a text node.
export function renderSnippet(code, language) {
  const node = el('code');
  if (!language || code.length > 8192 || !highlightCode(node, language, code)) {
    node.append(document.createTextNode(code));
  }
  return node;
}

function codeContent({ lang, code, closed }) {
  const lines = code.split('\n');
  if (lines.length <= plainCodeLines) return renderSnippet(code, closed && lang);
  const node = el('code');
  node.className = 'md-code-source';
  appendCodeChunks(node, lines);
  return node;
}

function appendCodeChunks(node, lines, start = 0) {
  for (let i = start; i < lines.length; i += linesPerChunk) {
    const end = Math.min(i + linesPerChunk, lines.length);
    const text = lines.slice(i, end).join('\n') + (end < lines.length ? '\n' : '');
    const chunk = el('span', { class: 'md-code-lines' }, document.createTextNode(text));
    chunk.style.setProperty('--line-count', end - i);
    node.append(chunk);
  }
}

function selected(node) {
  const selection = document.getSelection?.();
  return selection && !selection.isCollapsed && selection.containsNode(node, true);
}

// Preserve the text node under the user's selection, even if a code fence
// closes or crosses the threshold for highlighting or line-based chunks.
function patchOpenCode(code, previous, block) {
  if (previous.closed) return false;
  const chunked = code.classList.contains('md-code-source');
  if (!chunked && (block.closed || block.code.split('\n', plainCodeLines + 1).length > plainCodeLines) &&
      !selected(code)) return false;
  let tail = chunked ? code.children[code.children.length - 1] : code;
  if (!block.code.startsWith(previous.code)) {
    // A closing fence may arrive one character at a time. Remove just its
    // provisional line and the preceding newline, possibly in the prior chunk.
    if (!block.closed || !previous.code.startsWith(block.code)) return false;
    let drop = previous.code.length - block.code.length;
    if (chunked && drop >= tail.textContent.length) {
      drop -= tail.textContent.length;
      tail.remove();
      tail = code.children[code.children.length - 1];
    }
    tail.firstChild.deleteData(tail.textContent.length - drop, drop);
    if (chunked) tail.style.setProperty('--line-count', tail.textContent.split('\n').length);
    return true;
  }
  const delta = block.code.slice(previous.code.length);
  if (!delta) return true;
  if (!chunked) {
    tail.firstChild.appendData(delta);
    return true;
  }
  const current = tail.textContent;
  const lines = (current + delta).split('\n');
  const full = lines.length > linesPerChunk;
  const extra = full ? lines.slice(0, linesPerChunk).join('\n').slice(current.length) + '\n' : delta;
  tail.firstChild.appendData(extra);
  tail.style.setProperty('--line-count', Math.min(lines.length, linesPerChunk));
  if (full) appendCodeChunks(code, lines, linesPerChunk);
  return true;
}

function renderCodeBlock(block) {
  const pre = el('pre', { class: 'md-code-pre', oncopy: copySourceSelection }, codeContent(block));
  const copyBtn = el(
    'button',
    {
      class: 'btn-ghost md-copy-btn',
      type: 'button',
      title: '复制代码',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(pre.textContent);
          copyBtn.replaceChildren(checkIcon(12), el('span', { text: '已复制' }));
          copyBtn.classList.add('copied');
        } catch {
          copyBtn.replaceChildren(copyIcon(12), el('span', { text: '无法复制' }));
        }
        setTimeout(() => {
          copyBtn.replaceChildren(copyIcon(12), el('span', { text: '复制' }));
          copyBtn.classList.remove('copied');
        }, 1600);
      },
    },
    copyIcon(12),
    el('span', { text: '复制' })
  );

  return el(
    'div',
    { class: `md-code-block${block.closed ? '' : ' is-streaming'}` },
    el(
      'div',
      { class: 'md-code-head' },
      el('span', { class: 'md-code-lang', text: block.lang || 'text' }),
      copyBtn
    ),
    pre
  );
}

// Multi-pass line breaking is costly for long paragraphs in some WebViews.
export const shortProse = text => text.length <= 160;

// A single CJK run can contain an entire document. Appending to its last text
// node can reshape every preceding glyph. Keep completed sentences in separate
// inline formatting contexts, without inserting newlines into selection/copy.
const runSize = 2048;
function settleSentences(tail) {
  const text = tail.textContent;
  if (text.length <= runSize || selected(tail)) return;
  const boundary = /[。！？][」』”’]?(?=[\p{L}\p{N}「『“])/gu;
  let start = 0;
  const settled = [];
  while (start + runSize < text.length) {
    boundary.lastIndex = start + runSize - 1;
    if (!boundary.test(text)) break;
    settled.push(el('span', { class: 'md-run', text: text.slice(start, boundary.lastIndex) }));
    start = boundary.lastIndex;
  }
  if (!start) return;
  tail.before(...settled);
  tail.deleteData(0, start);
}

function inlineElement(tag, text, className) {
  const node = el(tag, { class: className });
  if (tag === 'p' && shortProse(text)) node.classList.add('short-prose');
  for (const part of renderInlineNodes(parseInlineTokens(text))) node.append(part);
  if (tag === 'p' && text.length > runSize && node.childNodes.length === 1 && node.firstChild.nodeType === 3) {
    settleSentences(node.firstChild);
  }
  return node;
}

function tableRow(row, headers, tag = 'td') {
  const tr = el('tr');
  for (const [i] of headers.entries()) tr.append(inlineElement(tag, row[i] || ''));
  return tr;
}

function renderBlock(block) {
  switch (block.type) {
    case 'heading':
      return inlineElement('h' + block.level, block.text, 'md-h md-h' + block.level);
    case 'paragraph':
      return inlineElement('p', block.text, 'md-p');
    case 'code':
      return renderCodeBlock(block);
    case 'hr':
      return el('hr', { class: 'md-hr' });
    case 'blockquote': {
      const quote = el('blockquote', { class: 'md-quote' });
      for (const child of block.blocks) quote.append(renderBlock(child));
      return quote;
    }
    case 'list': {
      const list = el(block.ordered ? 'ol' : 'ul', { class: 'md-list' });
      for (const text of block.items) list.append(inlineElement('li', text));
      return list;
    }
    case 'table': {
      const head = el('thead', {}, tableRow(block.headers, block.headers, 'th'));
      const body = el('tbody');
      for (const row of block.rows) body.append(tableRow(row, block.headers));
      return el('div', { class: 'md-table-wrap' }, el('table', { class: 'md-table' }, head, body));
    }
  }
}

export function renderMarkdown(source) {
  const frag = document.createDocumentFragment();
  for (const block of parseMarkdownBlocks(source)) frag.append(renderBlock(block));
  return frag;
}

// A trailing marker can change the meaning of earlier text in the same
// paragraph. Parse that paragraph, retaining equivalent nodes (including
// focused links and text ranges) and appending to growing text in place.
function patchRichParagraph(node, text) {
  const tokens = parseInlineTokens(text);
  const children = node.childNodes;
  // A late link or emphasis marker does not invalidate earlier settled runs.
  // Compare the parsed text so newly meaningful markup still wins.
  let keep = 0;
  const first = tokens[0];
  if (first?.type === 'text') {
    let offset = 0;
    while (children[keep]?.classList?.contains('md-run')) {
      const run = children[keep].textContent;
      if (!first.value.startsWith(run, offset)) break;
      offset += run.length;
      keep++;
    }
    if (offset) first.value = first.value.slice(offset);
  }
  const parts = renderInlineNodes(tokens);
  for (const [i, part] of parts.entries()) {
    const old = children[keep + i];
    if (!old) node.append(part);
    else if (old.isEqualNode(part)) continue;
    else if (old.nodeType === 3 && part.nodeType === 3) {
      const before = old.textContent, after = part.textContent;
      if (after.startsWith(before)) old.appendData(after.slice(before.length));
      else if (before.startsWith(after)) old.deleteData(after.length, before.length - after.length);
      else old.replaceWith(part);
    } else old.replaceWith(part);
  }
  while (children.length > keep + parts.length) children[children.length - 1].remove();
}

// Preserve scroll positions, selection and the copy affordance while the
// final fenced block, table, list or plain paragraph is still growing.
function patchBlock(node, previous, block) {
  if (previous.type !== block.type) return false;
  if (block.type === 'code' && previous.lang === block.lang) {
    if (previous.code === block.code && previous.closed === block.closed) return true;
    const pre = node.querySelector('pre');
    const code = pre.firstElementChild;
    if (!patchOpenCode(code, previous, block)) pre.replaceChildren(codeContent(block));
    node.classList.toggle('is-streaming', !block.closed);
    return true;
  }
  if (block.type === 'paragraph') {
    if (previous.text === block.text) return true;
    if (shortProse(previous.text) !== shortProse(block.text)) node.classList.toggle('short-prose', shortProse(block.text));
    const tail = node.childNodes[node.childNodes.length - 1];
    if (tail?.nodeType === 3 && block.text.startsWith(previous.text) && !richParagraph.test(block.text)) {
      tail.appendData(block.text.slice(previous.text.length));
      settleSentences(tail);
    } else patchRichParagraph(node, block.text);
    return true;
  }
  const table = block.type === 'table';
  const list = block.type === 'list' && block.ordered === previous.ordered;
  if (list || (table && JSON.stringify(previous.headers) === JSON.stringify(block.headers))) {
    const body = table ? node.querySelector('tbody') : node;
    const oldRows = table ? previous.rows : previous.items;
    const newRows = table ? block.rows : block.items;
    // Only the final row can change on an append. A corrected or replaced
    // prefix goes through the full reparse path below.
    let keep = Math.max(0, oldRows.length - 1);
    if (keep > newRows.length) return false;
    if (oldRows.length) {
      const same = table ? JSON.stringify(oldRows[keep]) === JSON.stringify(newRows[keep]) : oldRows[keep] === newRows[keep];
      if (same) keep++;
      else body.children[keep].remove();
    }
    for (let i = keep; i < newRows.length; i++) {
      body.append(table ? tableRow(newRows[i], block.headers) : inlineElement('li', newRows[i]));
    }
    return true;
  }
  return false;
}

// The transport publishes cumulative drafts. Keep the last block and one
// block of lookbehind: an unfinished separator can still turn a paragraph
// into a table or join a preceding paragraph. Never split an open fence.
export function createStreamingMarkdown(host) {
  let source = '';
  let tail = [];
  let offset = 0;
  return input => {
    const text = normalizeMarkdown(input);
    if (text === source) return false;
    if (!text.startsWith(source)) {
      host.replaceChildren();
      tail = [];
      offset = 0;
    }
    const starts = [];
    const blocks = parseBlocks(text.slice(offset), 0, starts);
    const next = [];
    for (const [i, block] of blocks.entries()) {
      const start = offset + starts[i];
      const end = i + 1 < starts.length ? offset + starts[i + 1] : text.length;
      const old = tail[i];
      let node = old?.node;
      if (!old || start !== old.start || old.block.type !== block.type ||
          (end !== old.end && !patchBlock(node, old.block, block))) {
        node = renderBlock(block);
        if (old) old.node.replaceWith(node);
        else host.append(node);
      }
      next.push({ start, end, block, node });
    }
    for (let i = next.length; i < tail.length; i++) tail[i].node.remove();
    source = text;
    tail = next.slice(-2);
    offset = tail[0]?.start ?? source.lastIndexOf('\n') + 1;
    return true;
  };
}

// Binary content arrives through the active transport, never through a URL in
// Markdown. Keep object URLs and decoded pixels local to a visible surface.
export async function imageCanvas(blob, name, signal, max = 2560) {
  const bitmap = await createImageBitmap(blob);
  try {
    signal.throwIfAborted();
    const ratio = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    const canvas = el('canvas', { role: 'img', 'aria-label': name,
      width: Math.max(1, Math.round(bitmap.width * ratio)), height: Math.max(1, Math.round(bitmap.height * ratio)) });
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

export function createMessageMedia(root, reader) {
  const surfaces = new Map();
  let expanded;
  const visible = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const surface = surfaces.get(target);
      if (!surface) continue;
      if (isIntersecting && target.isConnected) surface.show();
      else surface.release();
    }
  }, { rootMargin: '160px 0px' });

  // Virtual history pages and the composer can be replaced independently.
  new MutationObserver(records => {
    if (!surfaces.size && !expanded) return;
    if (!records.some(r => r.removedNodes.length)) return;
    for (const [node, surface] of surfaces) {
      if (node.isConnected) continue;
      visible.unobserve(node);
      surface.release();
      surfaces.delete(node);
    }
    if (expanded && !expanded.trigger.isConnected) expanded.dialog.close();
  }).observe(root, { childList: true, subtree: true });

  function surface(node, session, item, mode, onFailure, onVerified) {
    const poster = mode === 'thumb' && item.preview === 'video';
    let controller;
    let url;
    function release() {
      controller?.abort();
      controller = null;
      const player = node.querySelector('audio,video');
      if (player) {
        player.onerror = null;
        player.pause();
        player.removeAttribute('src');
        player.load();
      }
      if (url) URL.revokeObjectURL(url);
      url = null;
      node.replaceChildren();
    }

    async function show() {
      if (controller) return;
      controller = new AbortController();
      const { signal } = controller;
      const failed = () => {
        if (signal.aborted) return;
        release();
        onFailure();
      };
      try {
        const blob = await reader.read(session, item, signal);
        signal.throwIfAborted();
        onVerified?.(blob);
        if (item.preview === 'image') {
          const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
          if (attachmentKind(header).kind !== 'image') throw Error('Unsupported image');
          const max = mode === 'thumb' ? 260 : mode === 'full' ? 2560 : 1024;
          const canvas = await imageCanvas(blob, item.name, signal, max);
          signal.throwIfAborted();
          node.replaceChildren(canvas);
        } else if (item.preview === 'text') {
          const text = await blob.slice(0, 32768).text();
          signal.throwIfAborted();
          node.replaceChildren(el('pre', { text: text + (blob.size > 32768 ? '\n…（仅预览前 32 KiB）' : '') }));
        } else {
          const player = el(item.preview, { controls: !poster, playsinline: true, preload: 'metadata', 'aria-label': item.name });
          player.onerror = failed;
          if (poster) {
            player.muted = true;
            player.addEventListener('loadedmetadata', () => {
              if (!signal.aborted) player.currentTime = Math.min(0.1, player.duration / 2);
            }, { once: true });
          }
          url = URL.createObjectURL(blob);
          player.src = url;
          node.replaceChildren(player);
        }
      } catch {
        failed();
      }
    }

    return { show, release };
  }

  function saveOriginal(name, blob) {
    const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
    try {
      el('a', { href: url, download: name }).click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function openPreview(trigger, session, item) {
    // Keep the verified original only for the open lightbox. A canvas may
    // be downscaled, and a text preview contains only the first 32 KiB.
    let source;
    const content = el('div', { class: 'media-full', text: '正在读取…' });
    const download = reader.canRead(session, item) && el('button', {
      type: 'button', class: 'btn-ghost icon-only', 'aria-label': '下载原文件', title: '下载原文件', disabled: true,
      onclick: () => {
        if (source && dialog.open && trigger.isConnected && reader.canRead(session, item)) saveOriginal(item.name, source);
      },
    }, downloadIcon());
    const close = el('button', { type: 'button', class: 'btn-ghost icon-only', 'aria-label': '关闭预览',
      onclick: () => dialog.close() }, closeIcon(16));
    const dialog = el('dialog', { class: 'media-dialog', 'aria-label': item.name,
      onkeydown: e => e.stopPropagation(), onclick: e => { if (e.target === dialog) dialog.close(); } },
    el('header', {}, el('bdi', { text: item.name, title: item.name }), download, close), content);
    const view = surface(content, session, item, 'full', () => { content.textContent = '此附件暂时无法预览'; },
      blob => {
        if (!download || !dialog.open) return;
        source = blob;
        download.disabled = false;
      });
    dialog.addEventListener('close', () => {
      source = null;
      view.release();
      dialog.remove();
      if (expanded?.dialog === dialog) expanded = null;
    }, { once: true });
    document.body.append(dialog);
    expanded = { dialog, trigger };
    dialog.showModal();
    reveal(dialog, 'translateY(5px)', true);
    view.show();
  }

  function fileCard(session, item, compact, failed = false) {
    const info = el('span', { class: 'media-description' },
      el('bdi', { text: item.name }),
      el('small', { text: failed ? '暂时无法预览' : item.size || item.detail }));
    const card = el('div', { class: 'media-file', title: [item.name, item.detail].filter(Boolean).join(' · ') },
      fileTypeIcon(item.type, 18), info);
    if (item.unavailable || !item.resourceId) return card;
    const actions = el('div', { class: 'media-actions' });
    function action(label, run) {
      const button = el('button', { type: 'button', class: 'media-action', text: label,
        'aria-label': label + ' ' + item.name,
        onclick: async () => {
          try {
            const pending = run(button);
            if (pending) {
              button.disabled = true;
              await pending;
            }
          } catch {
            info.querySelector('small').textContent = label + '失败，请重试';
          } finally { button.disabled = false; }
        } });
      actions.append(button);
    }
    if (!failed && reader.canPreview(session, item)) {
      action('预览', button => openPreview(button, session, item));
    }
    if (!compact) {
      if (reader.canRead(session, item)) action('下载', async button => {
        const blob = await reader.read(session, item, new AbortController().signal);
        if (button.isConnected && reader.canRead(session, item)) saveOriginal(item.name, blob);
      });
      for (const { label, run } of reader.fileActions(session, item)) action(label, run);
    }
    if (actions.childElementCount) card.append(actions);
    return card;
  }

  function render(session, item, role) {
    const compact = role === 'composer';
    const thumb = role !== 'assistant';
    const playable = item.preview === 'video' || item.preview === 'audio';
    if ((!playable && item.preview !== 'image') || (thumb && item.preview === 'audio') ||
        !reader.canPreview(session, item)) return fileCard(session, item, compact);
    const content = el('span', { class: 'media-content' });
    const zoom = thumb || !playable;
    const node = el(zoom ? 'button' : 'div', {
      class: 'media-tile is-' + item.type + (thumb ? ' is-thumb' : ''),
      title: item.name, type: zoom ? 'button' : null,
      'aria-label': zoom ? '预览 ' + item.name : null,
      onclick: zoom ? () => openPreview(node, session, item) : null,
    }, content);
    const view = surface(content, session, item, thumb ? 'thumb' : 'inline', () => {
      if (node.isConnected) node.replaceWith(fileCard(session, item, compact, true));
    });
    surfaces.set(content, view);
    visible.observe(content);
    return node;
  }

  function row(session, store, media, role) {
    if (!media?.length) return null;
    return el('div', { class: 'msg-media-row' },
      ...media.map(m => render(session, attachmentDetails(m, store.inbox), role)));
  }

  return { render, row, close: () => expanded?.dialog.close() };
}
