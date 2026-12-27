import { el, reveal } from './dom.js';
import { backIcon, checkIcon, copyIcon, filesIcon, refreshIcon, wrapTextIcon } from './icons.js';
import { imageCanvas, renderMarkdown, renderSnippet } from './markdown.js';
import { size as fileSize } from './attachments.js';
import { retainsAccess } from './session-refresh.js';
import { gatewayReady } from './state.js';
import { panelButton } from './work-panel.js';
import { present } from './workbench-layout.js';
import { createWorkspaceTree, workspaceFileIcon } from './workspace-tree.js';

const base = path => path.slice(path.lastIndexOf('/') + 1);
const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
const markdown = /\.(?:markdown|md|mdown)$/i;

// A file picker capability or an attachment grant does not authorize browsing.
// The service publishes this separately for each connected installation.
export function workspaceScope(store) {
  const session = store.sessions.get(store.activeKey);
  const status = store.status;
  if (!session?.key || !session.hostRef || !session.workspaceId || !session.sessionId ||
      session.bindingId !== session.key || !['read', 'continue'].includes(session.mode) ||
      !store.bindingReady || !store.sseConnected || !status?.instance || !gatewayReady(status) ||
      store.selectingSession || !retainsAccess(session, status)) return;
  const host = (status.agents ?? status.hosts)?.[session.host];
  if (!host?.connected || host.hostRef !== session.hostRef) return;
  const mount = store.catalog?.workspaces?.find(row => row.host === session.host &&
    row.hostRef === session.hostRef && row.workspaceId === session.workspaceId);
  if (mount?.canBrowseFiles !== true || mount.canRead !== true) return;
  const directory = !session.deviceId && status.connections?.directories?.find(row => row.id === session.workspaceId);
  if (directory?.path && mount.path !== directory.path) return;
  const { key, sessionId, hostRef, workspaceId } = session;
  return {
    key: JSON.stringify([status.instance, key, sessionId, hostRef, workspaceId, mount.path]),
    label: mount.label || '工作区', target: { key, sessionId, hostRef, workspaceId },
  };
}

// The shortest unique parent suffix keeps tabs compact in multi-package
// workspaces. Use ./ for the workspace root and never imply a system path.
function fileTabDetails(paths) {
  const parents = paths.map(path => path.split('/').slice(0, -1));
  const hints = paths.map(() => '');
  let peers = [...paths.keys()];
  while (peers.length) {
    const counts = new Map();
    for (const i of peers) {
      const name = parents[i].pop();
      const hint = name ? name + (hints[i] && '/' + hints[i]) : './' + hints[i];
      hints[i] = hint;
      counts.set(hint, (counts.get(hint) || 0) + 1);
    }
    peers = peers.filter(i => !hints[i].startsWith('./') && counts.get(hints[i]) > 1);
  }
  return hints;
}

export function workspaceFilesProvider(transport) {
  return {
    id: 'files', label: '文件', icon: filesIcon,
    tabDetails: fileTabDetails,
    resolve: store => transport.sessionReady && workspaceScope(store),
    describe: path => path ? { title: path, label: base(path), icon: () => workspaceFileIcon(path) }
      : { label: '打开文件', icon: filesIcon },
    create(scope, { open, invalidate }) {
      async function read(input, signal) {
        try {
          return await transport.readWorkspace(scope.target, input, signal);
        } catch (error) {
          if (!signal.aborted && ['grant_denied', 'stale_binding', 'workspace_unavailable'].includes(error.code)) {
            invalidate('工作区暂不可用，请检查目录或访问权限');
          }
          throw error;
        }
      }
      return createWorkspaceView({ label: scope.label, read, open });
    },
  };
}

function message(title, detail, icon) {
  return el('div', { class: 'workspace-message', role: 'status' }, icon,
    el('strong', { text: title }), detail && el('span', { text: detail }));
}

function sourceText(content, file) {
  // Bound the gutter and leave long sources in one selectable text node.
  const count = content.split('\n', 5001).length;
  const numbers = el('span', { class: 'source-numbers', 'aria-hidden': 'true',
    text: count > 5000 ? '' : Array.from({ length: count }, (_, index) => index + 1).join('\n') });
  const ext = !file.truncated && count <= 160 && /\.([a-z]+)$/i.exec(file.path)?.[1];
  return el('pre', { class: 'preview-source' }, numbers, renderSnippet(content, ext && ext.replace(/^[cm]([jt]s)$/i, '$1')));
}

export function previewFormat(file) {
  if (file?.kind === 'image' && imageTypes.includes(file.mime) && typeof file.content === 'string' &&
      file.size <= 2 * 1024 * 1024 && file.content.length <= 2796204) return 'image';
  if (file?.kind !== 'text' || typeof file.content !== 'string' || file.content.length > 128 * 1024) return 'unavailable';
  // Avoid parsing unbounded or partial documents. HTML and SVG are text only.
  if (markdown.test(file.path) && !file.truncated && file.content.length <= 49152 &&
      file.content.split('\n', 1201).length <= 1200) return 'markdown';
  return 'source';
}

function createWorkspaceView({ label, read, open }) {
  let request, current, tab, file, narrow = false, treeHidden = false, picking = false, disposed = false;
  let feedback, needsPreview = false, mode = 'rendered';
  const tree = createWorkspaceTree({ read, onOpen: open });
  const preview = el('div', { class: 'workspace-preview', role: 'region', tabindex: '0', 'aria-label': '文件预览' });
  const area = el('div', { class: 'workspace-area' }, preview, tree.element);
  const path = el('div', { class: 'preview-path', tabindex: '-1',
    // Native ellipsis can keep the scrolled part of a path invisible.
    onscroll: () => path.classList.toggle('is-panned', path.scrollLeft < 0),
  });
  const back = panelButton('返回文件树', backIcon(19), showTree);
  const copy = panelButton('复制相对路径', copyIcon(16), copyPath);
  const reload = panelButton('重新读取文件', refreshIcon(16), () => load(true));
  const wrap = panelButton('自动换行', wrapTextIcon(), () => {
    tab.wrap = mode !== 'wrapped';
    syncTextMode(true);
  }, { 'aria-pressed': 'false' });
  const format = el('button', { class: 'btn-ghost compact workspace-format', type: 'button',
    onclick() {
      if (!file) return;
      savePosition();
      tab.source = !tab.source;
      showText();
    },
  });
  const toggle = panelButton('文件树', filesIcon(19), () => {
    treeHidden = !treeHidden;
    layout();
  }, { id: 'workspace-tree-btn' });
  const toolbar = el('div', { class: 'workspace-bar' }, back, path, format, wrap, copy, reload, toggle);
  const element = el('section', { class: 'workspace-view', 'aria-label': '工作区文件' }, toolbar, area);
  const observer = new ResizeObserver(([entry]) => {
    if (!entry.contentRect.width || disposed) return;
    const single = entry.contentRect.width < 530;
    if (single === narrow) return;
    const fromTree = tree.element.contains(document.activeElement);
    if (single) picking = tree.browsing() || (picking && document.activeElement !== preview);
    narrow = single;
    layout();
    if (fromTree && tree.element.inert) preview.focus({ preventScroll: true });
  });
  observer.observe(element);

  async function copyPath() {
    const target = current;
    if (!target) return;
    let copied = false;
    try { await navigator.clipboard.writeText(target); copied = true; } catch { /* Show feedback locally. */ }
    if (disposed || target !== current) return;
    clearTimeout(feedback);
    copy.title = copied ? '已复制' : '未能复制路径';
    copy.setAttribute('aria-label', copy.title);
    if (copied) copy.replaceChildren(checkIcon(16));
    else {
      const selection = window.getSelection();
      path.focus({ preventScroll: true });
      selection?.selectAllChildren(path);
    }
    feedback = setTimeout(resetCopy, 1400);
  }

  function resetCopy() {
    if (feedback == null) return;
    clearTimeout(feedback);
    feedback = undefined;
    copy.title = '复制相对路径';
    copy.setAttribute('aria-label', copy.title);
    copy.replaceChildren(copyIcon(16));
  }

  function showPath(resource) {
    const title = resource || label;
    if (path.title === title && path.tabIndex === (resource ? 0 : -1)) return;
    const parts = resource ? resource.split('/') : [label];
    const name = parts.pop();
    // The scroll box starts at the file end. Keep each segment isolated
    // and the separators in path order, even for mixed writing directions.
    const route = el('span', { dir: 'ltr' });
    if (parts.length) route.append(el('span', { class: 'workspace-prefix' },
      ...parts.flatMap(part => [el('bdi', { text: part }), '/'])));
    route.append(el('bdi', { dir: 'ltr', text: name }));
    path.title = title;
    path.tabIndex = resource ? 0 : -1;
    path.classList.remove('is-panned');
    path.replaceChildren(route);
    path.scrollLeft = 0;
  }

  function layout(animate = false) {
    const treeOnly = narrow && (picking || !current);
    const shown = treeOnly || (!narrow && (!treeHidden || !current));
    // Keep the user's tree immediately behind the file while swiping back.
    // Neither pane can receive focus while covered or on its way out.
    tree.element.hidden = !narrow && !shown;
    tree.element.inert = !shown;
    const returning = preview.inert || preview.hidden;
    present(preview, !treeOnly, narrow && animate ? '100% 0' : false);
    back.hidden = !narrow || treeOnly;
    format.hidden = treeOnly || file?.format !== 'markdown';
    reload.hidden = copy.hidden = !current || treeOnly;
    toggle.hidden = !current || narrow;
    toggle.setAttribute('aria-pressed', String(shown));
    toggle.title = shown ? '隐藏文件树' : '显示文件树';
    // Resolve the single-pane width before measuring the wrapped document.
    // The tree still occupies part of the row in the previous layout.
    element.dataset.single = String(narrow);
    syncTextMode(!treeOnly && !returning && Boolean(file));
    showPath(treeOnly ? null : current);
    if (treeOnly) return;
    if (needsPreview) void load();
    else if (returning && file) restorePosition();
  }

  function showTree() {
    savePosition();
    picking = true;
    treeHidden = false;
    layout(true);
    tree.focus();
  }

  function savePosition() {
    if (tab && file && !preview.hidden && !preview.inert) {
      const top = preview.scrollTop;
      const extent = top && preview.scrollHeight - preview.clientHeight;
      tab[mode] = { top, left: preview.scrollLeft, fraction: extent > 0 ? top / extent : 0 };
    }
  }

  function restorePosition() {
    const offset = tab[mode];
    // Keep each mode's own coordinates. Only the first switch between
    // wrapped and numbered source needs an estimate of the reading point.
    const other = mode === 'wrapped' ? tab.raw : mode === 'raw' ? tab.wrapped : null;
    preview.scrollTop = offset?.top ??
      (other?.fraction ? other.fraction * (preview.scrollHeight - preview.clientHeight) : 0);
    preview.scrollLeft = offset?.left || 0;
  }

  function syncTextMode(preserve = false) {
    const source = file?.content && (file.format === 'source' || tab.source);
    wrap.hidden = !source || preview.hidden || preview.inert;
    const wrapped = tab?.wrap ?? narrow;
    const next = !source ? 'rendered' : wrapped ? 'wrapped' : 'raw';
    if (mode === next) return;
    if (preserve) savePosition();
    mode = next;
    preview.classList.toggle('is-wrapped', mode === 'wrapped');
    wrap.setAttribute('aria-pressed', String(mode === 'wrapped'));
    if (preserve) restorePosition();
  }

  function showContent(node) {
    preview.replaceChildren(node);
    // A read can finish after Back. A hidden scroll box has no extent yet.
    if (preview.hidden || preview.inert) return;
    restorePosition();
    reveal(node, 'translateY(3px)', true);
  }

  function showText() {
    const canRender = file.format === 'markdown';
    const source = !canRender || tab.source;
    syncTextMode();
    format.hidden = !canRender || preview.hidden || preview.inert;
    format.textContent = source ? '预览' : '查看源码';
    const text = file.content.replace(/\r\n?/g, '\n');
    const body = !text ? message('空文件') : source ? sourceText(text, file)
      : el('article', { class: 'md-body workspace-markdown' }, renderMarkdown(text));
    showContent(file.truncated ? el('div', { class: 'truncated-preview' },
      el('div', { class: 'preview-note', text: '显示前 128 KiB，共 ' + fileSize(file.size) }), body) : body);
  }

  async function load(refresh = false) {
    if (!current || disposed) return;
    needsPreview = false;
    if (refresh) savePosition();
    request?.abort();
    const { signal } = request = new AbortController();
    file = undefined;
    format.hidden = wrap.hidden = true;
    preview.setAttribute('aria-busy', 'true');
    preview.replaceChildren(message('正在读取…'));
    try {
      const result = await read({ action: 'preview', path: current }, signal);
      if (signal.aborted) return;
      if (result?.path !== current || !Number.isSafeInteger(result.size) || result.size < 0) throw Error();
      const type = previewFormat(result);
      if (type === 'image') {
        const bytes = Uint8Array.from(atob(result.content), c => c.charCodeAt(0));
        if (bytes.length !== result.size) throw Error();
        const canvas = await imageCanvas(new Blob([bytes], { type: result.mime }), base(current), signal);
        if (signal.aborted) return;
        showContent(el('div', { class: 'workspace-image' }, canvas));
      } else if (type === 'unavailable') {
        showContent(message(result.kind === 'large' ? '文件过大，无法预览' : '此文件不支持预览', fileSize(result.size)));
      } else {
        file = { ...result, format: type };
        showText();
      }
    } catch (error) {
      if (signal.aborted) return;
      const reason = error.code === 'not_found' ? '文件已移动或移除'
        : error.code === 'preview_unavailable' ? '此文件无法预览' : '暂时无法读取文件';
      showContent(message(reason, null, workspaceFileIcon(current)));
    } finally {
      if (!signal.aborted) preview.removeAttribute('aria-busy');
    }
  }

  function select(resource, state) {
    if (disposed) return;
    const changed = state !== tab;
    const fromTree = tree.element.contains(document.activeElement);
    if (changed) {
      savePosition();
      request?.abort();
      resetCopy();
      file = undefined;
      tab = state;
      current = resource;
      needsPreview = Boolean(current);
      tree.select(resource);
    }
    picking = !current || (changed && tab.picking === true);
    tab.picking = false;
    layout(fromTree);
    void tree.open(label + ' 文件');
    if (!current) {
      preview.removeAttribute('aria-busy');
      preview.replaceChildren(message('打开文件', '从工作区目录树中选择文件', filesIcon(34)));
    }
    if (current && fromTree && tree.element.inert) preview.focus({ preventScroll: true });
  }

  function suspend() {
    savePosition();
    if (tab) tab.picking = picking && narrow;
    request?.abort();
    tree.pause();
    tab = file = current = undefined;
    needsPreview = false;
    resetCopy();
  }

  function destroy() {
    disposed = true;
    suspend();
    observer.disconnect();
    tree.destroy();
    preview.replaceChildren();
    element.remove();
  }

  return {
    element, select, suspend, destroy,
    gesturePage: () => narrow && current && !picking ? preview : null,
    back() {
      if (!narrow || !current || picking) return false;
      showTree();
      return true;
    },
    focusSearch() {
      showTree();
      tree.focusSearch();
    },
  };
}
