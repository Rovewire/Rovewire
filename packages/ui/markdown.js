/**
 * Lightweight, streaming-safe Markdown & inline file-reference parser/renderer.
 *
 * Pure parsing functions (`formatFileReference`, `parseInlineTokens`,
 * `parseMarkdownBlocks`) have zero DOM dependency so they can be verified with
 * `node --test`. DOM rendering uses `createElement` + `textContent` only
 * (100% safe against XSS and never breaks on unclosed streaming code fences).
 */
import { el } from './dom.js';
import { copyIcon, checkIcon, closeIcon, fileTypeIcon } from './icons.js';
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

// Binary content arrives through the active transport, never through a URL in
// Markdown. Keep object URLs and decoded pixels local to a visible surface.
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

  function surface(node, session, item, mode, onFailure) {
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
        if (item.preview === 'image') {
          const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
          if (attachmentKind(header).kind !== 'image') throw Error('Unsupported image');
          const bitmap = await createImageBitmap(blob);
          try {
            signal.throwIfAborted();
            const max = mode === 'thumb' ? 260 : mode === 'full' ? 2560 : 1024;
            const ratio = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
            const canvas = el('canvas', { role: 'img', 'aria-label': item.name,
              width: Math.max(1, Math.round(bitmap.width * ratio)), height: Math.max(1, Math.round(bitmap.height * ratio)) });
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            node.replaceChildren(canvas);
          } finally {
            bitmap.close();
          }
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

  function openPreview(trigger, session, item) {
    const content = el('div', { class: 'media-full', text: '正在读取…' });
    const close = el('button', { type: 'button', class: 'btn-ghost icon-only', 'aria-label': '关闭预览',
      onclick: () => dialog.close() }, closeIcon(16));
    const dialog = el('dialog', { class: 'media-dialog', 'aria-label': item.name,
      onkeydown: e => e.stopPropagation(), onclick: e => { if (e.target === dialog) dialog.close(); } },
    el('header', {}, el('bdi', { text: item.name }), close), content);
    const view = surface(content, session, item, 'full', () => { content.textContent = '此附件暂时无法预览'; });
    dialog.addEventListener('close', () => {
      view.release();
      dialog.remove();
      if (expanded?.dialog === dialog) expanded = null;
    }, { once: true });
    document.body.append(dialog);
    expanded = { dialog, trigger };
    dialog.showModal();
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
        if (!button.isConnected) return;
        const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
        const link = el('a', { href: url, download: item.name });
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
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
