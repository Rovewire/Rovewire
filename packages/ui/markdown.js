/**
 * Lightweight, streaming-safe Markdown & inline file-reference parser/renderer.
 *
 * Pure parsing functions (`formatFileReference`, `parseInlineTokens`,
 * `parseMarkdownBlocks`) have zero DOM dependency so they can be verified with
 * `node --test`. DOM rendering uses `createElement` + `textContent` only
 * (100% safe against XSS and never breaks on unclosed streaming code fences).
 */
import { el } from './dom.js';
import { copyIcon, checkIcon, fileTypeIcon } from './icons.js';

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
  const text = typeof source === 'string' ? source : '';
  if (!text) return [];

  const tokens = [];
  let i = 0;

  const pushText = (chunk) => {
    if (!chunk) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') last.value += chunk;
    else tokens.push({ type: 'text', value: chunk });
  };

  while (i < text.length) {
    const rest = text.slice(i);

    // 1. Internal [rovewire-ref:...] marker -> clean inline file pill
    const rwRef = /^\[rovewire-ref:([^\]]+)\]/.exec(rest);
    if (rwRef) {
      const ref = formatFileReference(rwRef[1]);
      if (ref) {
        tokens.push({ type: 'file-ref', ...ref });
        i += rwRef[0].length;
        continue;
      }
    }

    // 2. Inline code `...`
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1) {
        const inner = text.slice(i + 1, close);
        tokens.push({ type: 'code', value: inner });
        i = close + 1;
        continue;
      }
    }

    // 3. Markdown link [label](target)
    if (text[i] === '[') {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest);
      if (linkMatch) {
        const [, label, target] = linkMatch;
        if (isSafeHttpUrl(target)) {
          tokens.push({ type: 'link', label, href: target });
          i += linkMatch[0].length;
          continue;
        }
        if (isLikelyFileTarget(target)) {
          const ref = formatFileReference(target, label);
          if (ref) {
            tokens.push({ type: 'file-ref', ...ref });
            i += linkMatch[0].length;
            continue;
          }
        }
      }
    }

    // 4. Bold **...**
    if (rest.startsWith('**')) {
      const close = text.indexOf('**', i + 2);
      if (close > i + 2) {
        tokens.push({ type: 'strong', children: parseInlineTokens(text.slice(i + 2, close)) });
        i = close + 2;
        continue;
      }
    }

    // 5. Strikethrough ~~...~~
    if (rest.startsWith('~~')) {
      const close = text.indexOf('~~', i + 2);
      if (close > i + 2) {
        tokens.push({ type: 'del', children: parseInlineTokens(text.slice(i + 2, close)) });
        i = close + 2;
        continue;
      }
    }

    // 6. Italic *...* (single asterisk, not followed by space)
    if (text[i] === '*' && text[i + 1] && text[i + 1] !== '*' && text[i + 1] !== ' ') {
      const close = text.indexOf('*', i + 1);
      if (close > i + 1 && text[close - 1] !== ' ') {
        tokens.push({ type: 'em', children: parseInlineTokens(text.slice(i + 1, close)) });
        i = close + 1;
        continue;
      }
    }

    // 7. Bare http(s) URL
    const bareUrl = /^https?:\/\/[^\s<>()]+/.exec(rest);
    if (bareUrl && (i === 0 || /[\s(（【「]/.test(text[i - 1]))) {
      const url = bareUrl[0].replace(/[.,;:!?。，；：！？]+$/, '');
      tokens.push({ type: 'link', label: url, href: url });
      i += url.length;
      continue;
    }

    // 8. Explicit workspace @path/file.ext(:line) mention
    const atFile = /^@((?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,10}(?::\d+(?:-\d+)?)?)/i.exec(rest);
    if (atFile && (i === 0 || /\s/.test(text[i - 1]))) {
      const ref = formatFileReference(atFile[1]);
      if (ref) {
        tokens.push({ type: 'file-ref', ...ref });
        i += atFile[0].length;
        continue;
      }
    }

    // 9. Absolute unix file path with extension (/home/.../foo.ts:42)
    const absFile = /^(\/(?:home|Users|mnt|workspace|opt|etc|var|tmp)\/[^\s`'"()<>]+\.[a-z0-9]{1,10}(?::\d+(?::\d+)?(?:-\d+)?)?)/i.exec(rest);
    if (absFile && (i === 0 || /[\s(（【「:,]/.test(text[i - 1]))) {
      const ref = formatFileReference(absFile[1]);
      if (ref) {
        tokens.push({ type: 'file-ref', ...ref });
        i += absFile[0].length;
        continue;
      }
    }

    pushText(text[i]);
    i += 1;
  }

  return tokens;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 1 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/**
 * Streaming-safe block parser.
 * Never crashes or corrupts layout on unclosed fenced code blocks.
 */
export function parseMarkdownBlocks(source) {
  const raw = typeof source === 'string' ? source.replace(/\r\n?/g, '\n') : '';
  if (!raw.trim()) return [];

  const lines = raw.split('\n');
  const blocks = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (!trimmed) {
      idx += 1;
      continue;
    }

    // Fenced code block (``` or ~~~), tolerant of unclosed streaming fences
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || '';
      const codeLines = [];
      let closed = false;
      idx += 1;
      while (idx < lines.length) {
        const candidate = lines[idx].trim();
        if (
          candidate.length >= fenceLen &&
          candidate[0] === fenceChar &&
          new RegExp(`^\\${fenceChar}{${fenceLen},}\\s*$`).test(candidate)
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
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({ type: 'heading', level: headingMatch[1].length, text: headingMatch[2] });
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
      blocks.push({ type: 'blockquote', blocks: parseMarkdownBlocks(quoteLines.join('\n')) });
      continue;
    }

    // GFM Table (header row + separator row)
    if (line.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) {
      const headers = splitTableRow(line);
      idx += 2;
      const rows = [];
      while (idx < lines.length && lines[idx].trim() && lines[idx].includes('|')) {
        rows.push(splitTableRow(lines[idx]));
        idx += 1;
      }
      blocks.push({ type: 'table', headers, rows });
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
        (next.includes('|') && idx + 1 < lines.length && isTableSeparator(lines[idx + 1]))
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
    } else if (tok.type === 'strong') {
      nodes.push(el('strong', {}, ...renderInlineNodes(tok.children)));
    } else if (tok.type === 'em') {
      nodes.push(el('em', {}, ...renderInlineNodes(tok.children)));
    } else if (tok.type === 'del') {
      nodes.push(el('del', {}, ...renderInlineNodes(tok.children)));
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
      nodes.push(
        el(
          'span',
          {
            class: 'md-file-ref',
            title: tok.lineLabel ? `${tok.fullPath}:${tok.lineLabel}` : tok.fullPath,
          },
          fileTypeIcon(tok.fileKind, 12),
          el('span', { class: 'md-file-ref-name', text: label })
        )
      );
    }
  }
  return nodes;
}

function renderCodeBlock(block) {
  const copyBtn = el(
    'button',
    {
      class: 'btn-ghost md-copy-btn',
      type: 'button',
      title: '复制代码',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(block.code);
          copyBtn.replaceChildren(checkIcon(12), el('span', { text: '已复制' }));
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.replaceChildren(copyIcon(12), el('span', { text: '复制' }));
            copyBtn.classList.remove('copied');
          }, 1600);
        } catch {
          // Clipboard permission denied in non-secure context; ignore silently.
        }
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
    el('pre', { class: 'md-code-pre' }, el('code', { text: block.code }))
  );
}

function renderBlocks(blocks) {
  const nodes = [];
  for (const b of blocks) {
    if (b.type === 'heading') {
      const tag = `h${Math.min(6, Math.max(1, b.level))}`;
      nodes.push(el(tag, { class: `md-h md-h${b.level}` }, ...renderInlineNodes(parseInlineTokens(b.text))));
    } else if (b.type === 'paragraph') {
      nodes.push(el('p', { class: 'md-p' }, ...renderInlineNodes(parseInlineTokens(b.text))));
    } else if (b.type === 'code') {
      nodes.push(renderCodeBlock(b));
    } else if (b.type === 'hr') {
      nodes.push(el('hr', { class: 'md-hr' }));
    } else if (b.type === 'blockquote') {
      nodes.push(el('blockquote', { class: 'md-quote' }, ...renderBlocks(b.blocks)));
    } else if (b.type === 'list') {
      const tag = b.ordered ? 'ol' : 'ul';
      nodes.push(
        el(
          tag,
          { class: 'md-list' },
          ...b.items.map((item) => el('li', {}, ...renderInlineNodes(parseInlineTokens(item))))
        )
      );
    } else if (b.type === 'table') {
      nodes.push(
        el(
          'div',
          { class: 'md-table-wrap' },
          el(
            'table',
            { class: 'md-table' },
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                ...b.headers.map((h) => el('th', {}, ...renderInlineNodes(parseInlineTokens(h))))
              )
            ),
            el(
              'tbody',
              {},
              ...b.rows.map((r) =>
                el(
                  'tr',
                  {},
                  ...b.headers.map((_, ci) =>
                    el('td', {}, ...renderInlineNodes(parseInlineTokens(r[ci] || '')))
                  )
                )
              )
            )
          )
        )
      );
    }
  }
  return nodes;
}

export function renderMarkdown(source) {
  const frag = document.createDocumentFragment();
  const blocks = parseMarkdownBlocks(source);
  for (const node of renderBlocks(blocks)) frag.append(node);
  return frag;
}
