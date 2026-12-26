import { el, svgEl } from './dom.js';
import { chevronIcon, closeIcon, fileTypeIcon, refreshIcon, searchIcon } from './icons.js';
import { visibleRange } from './sidebar-list.js';

let treeId = 0;
const base = path => path.slice(path.lastIndexOf('/') + 1);
const dirname = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const directory = (path, query = '') => ({ path, query, kind: 'directory', children: new Map(), cursors: new Set() });

function validPath(path) {
  return typeof path === 'string' && !/[\0\\]|^[a-z]:\//i.test(path) &&
    path.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function queryError(query) {
  if (query.length > 256) return '筛选内容不能超过 256 个字符';
  if (/^(?:\/|[a-z]:)/i.test(query)) return '请使用工作区内的相对路径';
  if (query.split('/').includes('..')) return '路径不能包含上级目录 ..';
  if (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd<>:"|?*]/u.test(query)) return '请去掉不支持的路径字符';
}

// File types are a visual hint only. No path here selects a preview handler.
export function workspaceFileIcon(name) {
  const ext = name.includes('.') && name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (/^(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/.test(ext)) return fileTypeIcon('image', 16);
  if (/^(mp4|mov|webm|mkv)$/.test(ext)) return fileTypeIcon('video', 16);
  if (/^(wav|mp3|m4a|flac|ogg)$/.test(ext)) return fileTypeIcon('audio', 16);
  let path, type;
  if (/^(jsonc?|jsonl|yaml|yml|toml)$/.test(ext)) {
    type = 'data';
    path = 'M7 2.5H6a2 2 0 0 0-2 2v3.3Q4 10 1.8 10Q4 10 4 12.2v3.3a2 2 0 0 0 2 2h1M13 2.5h1a2 2 0 0 1 2 2v3.3q0 2.2 2.2 2.2Q16 10 16 12.2v3.3a2 2 0 0 1-2 2h-1';
  } else if (/^([cm]?[jt]sx?|py|rs|go|java|h|c|cpp|cs|sh|ps1|s?css|html?|vue|rb|php)$/.test(ext)) {
    type = 'code';
    path = 'M5 5.6 1.5 10 5 14.4M15 5.6l3.5 4.4-3.5 4.4M12 3 8 17';
  } else if (/^(md|mdx|markdown)$/.test(ext)) {
    type = 'markdown';
    path = 'M2.5 15V5l4 6 4-6v10M15.5 5v10m-2.7-3 2.7 3 2.7-3';
  } else return fileTypeIcon('generic', 16);
  return svgEl('svg', { viewBox: '0 0 20 20', width: 16, height: 16, class: 'rw-icon tree-' + type,
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true' }, svgEl('path', { d: path }));
}

function notice(folder) {
  if (folder.loading) return { text: '正在读取…' };
  if (folder.error) return folder.error;
  if (folder.next) return { text: '加载更多', action: 'more' };
  if (folder.partial) return { text: folder.query ? '仅搜索了部分文件，请缩小范围' : '仅显示部分内容' };
  if (!folder.children.size) return { text: folder.query ? '没有匹配的文件' : '空文件夹' };
}

function flatten(root) {
  const rows = [];
  // A path search may match both a directory and its descendants. Prefer
  // the nested row while its parent is open, and the flat hit otherwise.
  const nested = new Set();
  function collect(folder) {
    for (const child of folder.children.values()) {
      if (nested.has(child.path)) continue;
      nested.add(child.path);
      if (child.open) collect(child);
    }
  }
  if (root.query) for (const item of root.children.values()) if (item.open) collect(item);
  function visit(folder, depth, parent) {
    const extra = notice(folder);
    const hits = folder.query && nested.size
      ? Array.from(folder.children.values()).filter(item => !nested.has(item.path)) : null;
    const total = (hits?.length ?? folder.children.size) + Number(Boolean(extra));
    let position = 0;
    for (const item of hits ?? folder.children.values()) {
      const index = rows.length;
      rows.push({ item, depth, parent, position: ++position, total });
      if (item.open) visit(item, depth + 1, index);
    }
    if (extra) rows.push({ folder, depth, parent, ...extra, position: total, total });
  }
  visit(root, 0, -1);
  return rows;
}

export function createWorkspaceTree({ read, onOpen }) {
  const id = 'workspace-tree-' + ++treeId;
  const input = el('input', { type: 'search', placeholder: '筛选文件…', 'aria-label': '筛选文件',
    'aria-controls': id, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off' });
  const clear = el('button', { type: 'button', class: 'btn-ghost icon-only tiny', title: '清除筛选',
    'aria-label': '清除筛选', hidden: true, onclick: resetFilter }, closeIcon(14));
  const reload = el('button', { type: 'button', class: 'btn-ghost icon-only compact', title: '刷新',
    'aria-label': '刷新', onclick: refresh }, refreshIcon(17));
  const canvas = el('div', { class: 'workspace-tree-rows', role: 'presentation' });
  const tree = el('div', { id, class: 'workspace-tree-scroll', role: 'tree', tabindex: '0' }, canvas);
  const status = el('span', { class: 'sr-only', role: 'status' });
  const element = el('div', { class: 'workspace-tree' },
    el('div', { class: 'workspace-tree-toolbar' },
      el('div', { class: 'workspace-tree-filter' }, el('label', {}, searchIcon(16), input), clear), reload), tree, status);

  let root, search, selected, rows = [], cursor = 0, saved;
  let disposed = false, composing = false, delay, frame, range, paused;
  const requests = new Map();
  const mounted = new Map();
  const current = () => search ?? root;
  const track = () => (rows.length && canvas.offsetHeight / rows.length) || (search ? 46 : 30);

  function mount(row, index) {
    const { item, depth } = row;
    const node = el('div', { class: 'workspace-tree-row', role: 'treeitem', id: id + '-' + index,
      'aria-level': depth + 1,
      onclick() {
        if (disposed || mounted.get(index) !== node || (!item && !row.action)) return;
        move(index);
        tree.focus({ preventScroll: true });
        activate(rows[index]);
      } });
    node.style.top = `calc(${index} * var(--tree-track))`;
    node.style.setProperty('--tree-depth', depth);
    if (item) {
      const name = base(item.path);
      const folder = item.kind === 'directory';
      node.title = item.path;
      node.setAttribute('aria-label', search ? item.path : name);
      node.append(folder ? chevronIcon(14) : workspaceFileIcon(name),
        el('span', { class: 'workspace-tree-label' },
          el('bdi', { text: name }),
          search && el('span', { class: 'workspace-tree-path' }, el('bdi', { text: dirname(item.path) || './' }))));
    } else {
      node.classList.add('workspace-tree-notice');
      node.textContent = row.text;
      if (!row.action) node.setAttribute('aria-disabled', 'true');
    }
    return node;
  }

  // Mount a viewport of fixed-height rows and keep the ARIA cursor present
  // when the user scrolls by touch or wheel without moving keyboard focus.
  function draw(scrolled = false) {
    if (disposed) return;
    const [first, last] = visibleRange(rows.length, tree.scrollTop, tree.clientHeight || 480, track());
    if (scrolled && range?.first === first && range.last === last) return;
    range = { first, last };
    for (const [index, node] of mounted) {
      if (index !== cursor && (index < first || index >= last)) {
        node.remove();
        mounted.delete(index);
      }
    }
    function show(index, before) {
      const row = rows[index];
      if (!row) return;
      let node = mounted.get(index);
      if (!node) {
        node = mount(row, index);
        if (before) before.before(node);
        else canvas.append(node);
        mounted.set(index, node);
      }
      node.classList.toggle('is-current', index === cursor);
      node.setAttribute('aria-posinset', row.position);
      node.setAttribute('aria-setsize', row.total);
      if (row.item?.kind === 'directory') node.setAttribute('aria-expanded', String(Boolean(row.item.open)));
      if (row.item?.kind === 'file') node.setAttribute('aria-selected', String(selected === row.item.path));
      return node;
    }
    let next = cursor >= last ? show(cursor) : null;
    for (let index = last - 1; index >= first; index--) next = show(index, next);
    if (cursor < first) show(cursor, next);
    if (rows[cursor]) tree.setAttribute('aria-activedescendant', id + '-' + cursor);
    else tree.removeAttribute('aria-activedescendant');
  }

  function schedule() {
    if (frame == null && !disposed) frame = requestAnimationFrame(() => { frame = null; draw(true); });
  }
  const observer = new ResizeObserver(schedule);
  observer.observe(tree);
  observer.observe(canvas);
  tree.addEventListener('scroll', schedule, { passive: true });

  function position() {
    const size = track();
    const top = tree.scrollTop;
    const first = Math.floor(top / size);
    const focused = document.activeElement === tree && cursor * size >= top - 1 &&
      (cursor + 1) * size <= top + tree.clientHeight + 1;
    return { top, offset: top - first * size, anchor: rows[first]?.item?.path,
      index: cursor, path: rows[cursor]?.item?.path, focused };
  }

  function render(restore) {
    if (disposed) return;
    const previous = rows[cursor]?.item, oldRows = rows;
    rows = flatten(current());
    const path = restore ? restore.path : previous?.path;
    const keep = path ? rows.findIndex(row => row.item?.path === path) : -1;
    cursor = Math.max(0, Math.min(keep >= 0 ? keep : restore?.index ?? cursor, rows.length - 1));
    tree.classList.toggle('is-filtered', Boolean(search));
    tree.setAttribute('aria-busy', String(Boolean(current().loading)));
    canvas.style.height = `calc(${rows.length} * var(--tree-track))`;
    for (const [i, node] of mounted) {
      if (rows[i]?.item && oldRows[i]?.item === rows[i].item && oldRows[i].depth === rows[i].depth) continue;
      node.remove();
      mounted.delete(i);
    }
    if (restore) {
      const first = restore.anchor ? rows.findIndex(row => row.item?.path === restore.anchor) : -1;
      const top = first >= 0 ? first * track() + restore.offset : restore.top;
      if (tree.scrollTop !== top) tree.scrollTop = top;
      if (keep >= 0 && restore.focused && document.activeElement === tree) return move(cursor);
    }
    draw();
  }

  function move(index) {
    if (!rows[index]) return;
    cursor = index;
    const size = track(), top = index * size, height = tree.clientHeight || 480;
    if (top < tree.scrollTop) tree.scrollTop = top;
    else if (top + size > tree.scrollTop + height) tree.scrollTop = top + size - height;
    draw();
  }

  function cancel(owner) {
    for (const [controller, { mode }] of requests) {
      if (!owner || owner === mode) {
        controller.abort();
        requests.delete(controller);
      }
    }
  }

  function revoke() {
    cancel();
    clearTimeout(delay);
    delay = null;
    saved = search = selected = null;
    input.value = '';
    input.removeAttribute('aria-invalid');
    clear.hidden = true;
    root = directory('');
    root.error = { text: '工作区暂不可用' };
    status.textContent = root.error.text;
    render({ top: 0, index: 0 });
  }

  async function load(folder, mode, cursorToken) {
    if (disposed || paused || folder.loading) return;
    const controller = new AbortController();
    requests.set(controller, { folder, mode, cursorToken });
    folder.loading = true;
    folder.error = null;
    if (current() === mode) render();
    const request = folder.query ? { action: 'search', query: folder.query }
      : { action: 'list', path: folder.path, ...(cursorToken && { cursor: cursorToken }) };
    try {
      const result = await read(request, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.entries)) throw Error();
      const entries = cursorToken ? folder.children : new Map();
      for (const entry of result.entries) {
        if (!validPath(entry?.path) || !['file', 'directory'].includes(entry.kind) ||
            (!folder.query && dirname(entry.path) !== folder.path) || entries.has(entry.path)) continue;
        const hit = mode.query && mode.children.get(entry.path);
        const child = hit?.kind === entry.kind ? hit :
          entry.kind === 'directory' ? directory(entry.path) : { path: entry.path, kind: 'file' };
        entries.set(entry.path, child);
      }
      folder.children = entries;
      if (!cursorToken) folder.cursors.clear();
      const next = typeof result.next === 'string' && result.next;
      folder.next = !folder.query && next && !folder.cursors.has(next) ? next : null;
      if (folder.next) folder.cursors.add(next);
      folder.partial = Boolean((cursorToken && folder.partial) || result.partial || (next && !folder.next));
      folder.loaded = true;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (['grant_denied', 'stale_binding', 'workspace_unavailable'].includes(error?.code)) return revoke();
      if (error?.code === 'stale_cursor' && cursorToken) {
        folder.loading = false;
        return load(folder, mode);
      }
      if (error?.code === 'not_found') folder.children.clear();
      folder.error = { text: error?.code === 'not_found' ? '目录已移除' :
        error?.code === 'invalid_request' ? '暂不支持此操作' : '读取失败，重试',
        action: ['not_found', 'invalid_request'].includes(error?.code) ? null : 'retry' };
    } finally {
      requests.delete(controller);
    }
    folder.loading = false;
    if (current() === mode) {
      status.textContent = folder.error?.text ?? (folder.query ? '找到 ' + folder.children.size + ' 项' : '');
      // A folder above the reader may have finished opening after the user
      // moved on. Anchor what they see now, not where the request started.
      render(rows.length > 1 ? position() : null);
    }
  }

  function activate({ item, folder, action }) {
    if (item?.kind === 'file') {
      select(item.path);
      onOpen(item.path);
    } else if (item) {
      item.open = !item.open;
      if (item.open && !item.loaded && !item.loading) load(item, current());
      else render();
    } else if (action) load(folder, current(), folder.next);
  }

  function searchNow() {
    clearTimeout(delay);
    delay = null;
    if (!search || search.invalid) return;
    search.loading = false;
    return load(search, search);
  }

  function filter() {
    if (disposed || !root || composing) return;
    const query = input.value.trim().replaceAll('\\', '/');
    clear.hidden = !input.value;
    if (query === (search?.query ?? '')) return;
    clearTimeout(delay);
    delay = null;
    if (search) cancel(search);
    else saved = position();
    search = query ? directory('', query) : null;
    const error = queryError(query);
    status.textContent = error || '';
    if (error) {
      input.setAttribute('aria-invalid', 'true');
      search.invalid = true;
      search.error = { text: error };
      return render({ top: 0, index: 0 });
    }
    input.removeAttribute('aria-invalid');
    if (!search) return render(saved);
    search.loading = true;
    render({ top: 0, index: 0 });
    delay = setTimeout(searchNow, 160);
  }

  function resetFilter() {
    input.value = '';
    filter();
    input.focus({ preventScroll: true });
  }

  async function refresh() {
    if (disposed || !root || composing || search?.invalid) return;
    if (delay != null) return searchNow();
    if (current().loading || current().refreshing) return;
    const expanded = new Set(rows.filter(row => row.item?.open).map(row => row.item.path));
    const prior = position();
    cancel(current());
    const fresh = directory('', search?.query);
    if (search) search = fresh;
    else root = fresh;
    fresh.refreshing = true;
    // Revisit only folders the user had expanded, sequentially. Never fetch
    // additional pages, or open a path which the new listing no longer grants.
    const queue = [fresh];
    for (const folder of queue) {
      if (paused || current() !== fresh) break;
      if (folder !== fresh && (folder.loading || folder.loaded || !rows.some(row => row.item === folder))) continue;
      folder.open = true;
      await load(folder, fresh);
      for (const child of folder.children.values()) {
        if (child.kind === 'directory' && expanded.has(child.path)) queue.push(child);
      }
    }
    fresh.refreshing = false;
    if (current() === fresh && !tree.scrollTop && !cursor) {
      render(prior);
    }
  }

  input.addEventListener('compositionstart', () => {
    composing = true;
    clearTimeout(delay);
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    filter();
    if (delay != null) {
      clearTimeout(delay);
      delay = setTimeout(searchNow, 160);
    }
  });
  input.addEventListener('input', event => { if (!event.isComposing) filter(); });
  input.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' && input.value) {
      event.preventDefault();
      resetFilter();
    } else if (event.key === 'ArrowDown' || event.key === 'Enter') {
      event.preventDefault();
      if (delay != null) return searchNow();
      if (search?.loading || search?.invalid) return;
      if (search && event.key === 'Enter' && rows[0]?.item?.kind === 'file') activate(rows[0]);
      else { move(0); tree.focus({ preventScroll: true }); }
    }
  });
  tree.addEventListener('keydown', event => {
    if (!rows.length || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const row = rows[cursor];
    const folder = row.item?.kind === 'directory';
    switch (event.key) {
      case 'ArrowDown': move(cursor + 1); break;
      case 'ArrowUp': move(cursor - 1); break;
      case 'Home': move(0); break;
      case 'End': move(rows.length - 1); break;
      case 'ArrowRight':
        if (folder && !row.item.open) activate(row);
        else if (rows[cursor + 1]?.parent === cursor) move(cursor + 1);
        break;
      case 'ArrowLeft':
        if (folder && row.item.open) activate(row);
        else move(row.parent);
        break;
      case 'Enter': case ' ': activate(row); break;
      case 'Escape': if (!search) return; resetFilter(); break;
      default: return;
    }
    event.preventDefault();
  });

  function select(path) {
    if (disposed || selected === path) return;
    selected = path;
    draw();
  }

  function pause() {
    if (disposed || paused) return;
    paused = [...requests.values()];
    if (delay != null && search) paused.push({ folder: search, mode: search });
    clearTimeout(delay);
    delay = null;
    for (const { folder } of paused) folder.loading = false;
    cancel();
  }

  function open(label) {
    if (disposed) return;
    tree.setAttribute('aria-label', label || '工作区文件');
    if (paused) {
      const interrupted = paused;
      paused = null;
      for (const { folder, mode, cursorToken } of interrupted) {
        if (mode === root || mode === search) void load(folder, mode, cursorToken);
      }
    }
    if (root) return;
    root = directory('');
    return load(root, root);
  }

  function destroy() {
    disposed = true;
    clearTimeout(delay);
    if (frame != null) cancelAnimationFrame(frame);
    observer.disconnect();
    cancel();
    mounted.clear();
    canvas.replaceChildren();
    input.value = status.textContent = '';
    rows = [];
    paused = saved = root = search = selected = null;
    element.replaceChildren();
  }

  return { element, open, pause, destroy, select,
    // A last click on the already open file is not a navigation in progress.
    browsing() {
      return element.contains(document.activeElement) && (document.activeElement !== tree ||
        !selected || rows[cursor]?.item?.path !== selected);
    },
    focus() { if (!disposed) tree.focus({ preventScroll: true }); },
    focusSearch() { if (!disposed) { input.focus({ preventScroll: true }); input.select(); } } };
}
