import { el } from './dom.js';

// All headers and sessions use the same CSS track. Measure the resulting
// height instead of duplicating font, density and touch rules in JavaScript.
const eagerLimit = 80;

export function visibleRange(count, offset, height, rowSize) {
  if (count <= eagerLimit) return [0, count];
  const extra = Math.max(6, Math.ceil(height / rowSize / 2));
  const first = Math.min(count, Math.max(0, Math.floor(offset / rowSize) - extra));
  const last = Math.max(first, Math.min(count, Math.ceil((offset + height) / rowSize) + extra));
  return [first, last];
}

export function createSidebarList(scroller, label, renderRow) {
  const root = el('div', { class: 'sidebar-list', role: 'list', 'aria-label': label });
  const mounted = new Map();
  let rows = [];
  let version;
  let frame;
  let range;

  const indexOf = node => Number(node?.closest('.sidebar-entry')?.dataset.index ?? -1);
  const size = () => root.offsetHeight / rows.length || 34;

  function draw(force = false) {
    const [first, last] = rows.length <= eagerLimit ? [0, rows.length]
      : visibleRange(rows.length, scroller.scrollTop - root.offsetTop, scroller.clientHeight, size());
    if (!force && range && range[0] === first && range[1] === last) return;
    range = [first, last];

    // Keep keyboard focus alive even if the user scrolls with a wheel.
    const focused = document.activeElement;
    const index = root.contains(focused) ? indexOf(focused) : -1;
    const focusKey = mounted.get(index)?.key;
    const pinned = focusKey && force ? rows.findIndex(row => row.key === focusKey) : index;
    for (const [i, entry] of mounted) {
      if (force || (i !== pinned && (i < first || i >= last))) {
        entry.node.remove();
        mounted.delete(i);
      }
    }
    function mount(i) {
      if (mounted.has(i)) return;
      const row = rows[i];
      const node = el('div', {
        class: 'sidebar-entry', role: 'listitem', 'aria-posinset': i + 1, 'aria-setsize': rows.length,
        dataset: { index: i, depth: row.depth },
      }, renderRow(row));
      node.style.setProperty('--index', i);
      mounted.set(i, { node, key: row.key });
      const next = mounted.get(i + 1)?.node || (pinned > i ? mounted.get(pinned)?.node : null);
      if (next) next.before(node);
      else root.append(node);
    }
    if (pinned >= 0) mount(pinned);
    for (let i = last - 1; i >= first; i--) mount(i);

    if (force && pinned >= 0) {
      const selector = focused.matches('.session-more, .workspace-create') ? '.session-more, .workspace-create'
        : '.session-row, .dir-group-head';
      mounted.get(pinned)?.node.querySelector(selector)?.focus({ preventScroll: true });
    }
  }

  function schedule() {
    if (!frame && rows.length > eagerLimit) frame = requestAnimationFrame(() => {
      frame = null;
      draw();
    });
  }
  scroller.addEventListener('scroll', schedule, { passive: true });
  const observer = new ResizeObserver(schedule);
  observer.observe(scroller);
  observer.observe(root);

  function update(nextRows, nextVersion, scrollTop) {
    const changed = rows !== nextRows || version !== nextVersion;
    if (!changed && scrollTop == null) return;
    if (rows.length !== nextRows.length) root.style.setProperty('--rows', nextRows.length);
    rows = nextRows;
    version = nextVersion;
    if (scrollTop != null) scroller.scrollTop = scrollTop;
    draw(changed);
  }

  function focus(index) {
    if (!rows[index]) return;
    if (!mounted.has(index)) {
      scroller.scrollTop = root.offsetTop + size() * index;
      draw();
    }
    const button = mounted.get(index)?.node.querySelector('.session-row, .dir-group-head');
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest' });
    return button;
  }

  function find(key) {
    for (const [i, entry] of mounted) {
      if (entry.key === key) return { node: entry.node, row: rows[i] };
    }
  }

  return { root, update, focus, find, indexOf, get rows() { return rows; } };
}
