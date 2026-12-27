import { el } from './dom.js';

// A list has one uniform track per view. Measure the resulting height instead
// of duplicating font, density and touch rules in JavaScript.
const eagerLimit = 80;

export function visibleRange(count, offset, height, rowSize) {
  if (count <= eagerLimit) return [0, count];
  const extra = Math.max(6, Math.ceil(height / rowSize / 2));
  const first = Math.min(count, Math.max(0, Math.floor(offset / rowSize) - extra));
  const last = Math.max(first, Math.min(count, Math.ceil((offset + height) / rowSize) + extra));
  return [first, last];
}

// Headers return a node. Session rows can return { element, update } so the
// list can retain a button while its binding, state or title changes.
export function createSidebarList(scroller, label, renderRow, prefix) {
  const root = el('div', { class: 'sidebar-list', role: 'list', 'aria-label': label });
  const mounted = new Map();
  let rows = [];
  let version;
  let frame;
  let range;
  let measuredTrack;
  let anchor;
  let viewport;

  const indexOf = node => Number(node?.closest('.sidebar-entry')?.dataset.index ?? -1);
  const size = () => (rows.length && root.offsetHeight / rows.length) || 34;
  function measure() {
    if (viewport) return viewport;
    const top = scroller.scrollTop;
    const offset = top - root.offsetTop;
    const height = scroller.clientHeight;
    const track = size();
    // The browser can clamp scrollTop and fire scroll before delivering a
    // resize. Only remember positions measured with the previous row size.
    if (height && measuredTrack && Math.abs(track - measuredTrack) <= .1) {
      anchor = { offset, bottom: top > 0 && Math.abs(scroller.scrollHeight - height - top) <= 1 };
    }
    return viewport = { offset, height, track };
  }

  function draw(force = false) {
    const box = rows.length > eagerLimit && measure();
    const [first, last] = box ? visibleRange(rows.length, box.offset, box.height, box.track) : [0, rows.length];
    if (!force && range && range[0] === first && range[1] === last) return;
    range = [first, last];

    // Keep keyboard focus alive even if the user scrolls with a wheel.
    const focused = document.activeElement;
    const index = root.contains(focused) ? indexOf(focused) : -1;
    const focusKey = mounted.get(index)?.key;
    const pinned = focusKey && force ? rows.findIndex(row => row.key === focusKey) : index;
    // Only reuse departing session rows within this scroll frame. No cache
    // of offscreen names, menus or listeners survives the draw.
    const spares = new Map();
    for (const [i, entry] of mounted) {
      if (i === pinned || (i >= first && i < last)) {
        if (!force) continue;
        if (entry.key === rows[i].key && entry.update?.(rows[i])) {
          if (entry.node.getAttribute('aria-setsize') !== String(rows.length)) {
            entry.node.setAttribute('aria-setsize', rows.length);
          }
          continue;
        }
      } else if (!force && entry.update && rows[i].item) {
        const host = rows[i].item.host;
        if (!spares.has(host)) spares.set(host, []);
        spares.get(host).push(entry);
      }
      entry.node.remove();
      mounted.delete(i);
    }
    function mount(i) {
      if (mounted.has(i)) return;
      const row = rows[i];
      let entry = row.item && spares.get(row.item.host)?.pop();
      if (!entry?.update(row)) {
        const view = renderRow(row);
        const node = el('div', {
          class: 'sidebar-entry', role: 'listitem', 'aria-setsize': rows.length, dataset: { depth: row.depth },
        }, view.element || view);
        entry = { node, update: view.update };
      }
      const { node } = entry;
      node.dataset.index = String(i);
      node.setAttribute('aria-posinset', i + 1);
      // Keep the track responsive, but don't inherit a new custom property
      // through every icon, control and label whenever a row is recycled.
      node.style.top = `calc(${i} * var(--row-size))`;
      entry.key = row.key;
      mounted.set(i, entry);
      const next = mounted.get(i + 1)?.node || (pinned > i ? mounted.get(pinned)?.node : null);
      if (next) next.before(node);
      else if (i < first && mounted.has(first)) mounted.get(first).node.before(node);
      else root.append(node);
    }
    if (pinned >= last) mount(pinned);
    for (let i = last - 1; i >= first; i--) mount(i);
    if (pinned >= 0 && pinned < first) mount(pinned);

    if (force && pinned >= 0 && !root.contains(focused)) {
      const selector = focused.matches('.session-more, .workspace-create') ? '.session-more, .workspace-create'
        : '.session-row, .dir-group-head';
      mounted.get(pinned)?.node.querySelector(selector)?.focus({ preventScroll: true });
    }
  }

  function schedule() {
    viewport = null;
    if (!frame && rows.length > eagerLimit) frame = requestAnimationFrame(() => {
      frame = null;
      draw();
    });
  }
  scroller.addEventListener('scroll', () => {
    schedule();
    if (rows.length && rows.length <= eagerLimit) measure();
  }, { passive: true });
  const observer = new ResizeObserver(entries => {
    const height = entries.find(entry => entry.target === root)?.contentRect.height;
    if (height && rows.length) {
      const track = height / rows.length;
      // Density changes and compact touch targets resize every row. Keep the
      // same row at the same fractional offset instead of keeping raw pixels.
      if (measuredTrack && Math.abs(track - measuredTrack) > .1) {
        const offset = anchor?.offset ?? scroller.scrollTop - root.offsetTop;
        if (anchor?.bottom) scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
        else if (offset > 0) scroller.scrollTop = root.offsetTop + offset * track / measuredTrack;
        anchor = null;
      }
      measuredTrack = track;
    }
    schedule();
  });
  observer.observe(scroller);
  observer.observe(root);
  // A notice can move the list without resizing its rows or the scroll box.
  if (prefix) observer.observe(prefix);

  function update(nextRows, nextVersion, position, view) {
    const switching = view && root.dataset.view !== view;
    if (switching) {
      // The caller saved the old position using the old track. Do not apply
      // a second density correction when the new layout's resize arrives.
      root.dataset.view = view;
      measuredTrack = null;
      viewport = null;
      position ??= 0;
    }
    const changed = switching || rows !== nextRows || version !== nextVersion;
    if (!changed && position == null) return;
    if (position != null || rows.length !== nextRows.length) anchor = null;
    let anchoredTop;
    if (position == null && rows !== nextRows && rows.length &&
        rows.some((row, i) => row.key !== nextRows[i]?.key) && scroller.scrollTop > 0) {
      const track = size();
      const first = Math.floor((scroller.scrollTop - root.offsetTop) / track);
      const key = rows[first]?.key;
      // A newly running session can move an entire directory above the user.
      if (first > 0 && key && key !== nextRows[first]?.key) {
        const next = nextRows.findIndex(row => row.key === key);
        if (next >= 0) anchoredTop = scroller.scrollTop + (next - first) * track;
      }
    }
    const hadRows = rows.length > 0;
    if (rows.length !== nextRows.length) {
      viewport = null;
      root.style.height = `calc(${nextRows.length} * var(--row-size))`;
    }
    rows = nextRows;
    version = nextVersion;
    if (!rows.length) measuredTrack = null;
    if (position != null && (position || hadRows)) {
      viewport = null;
      if (position) measuredTrack = size();
      scroller.scrollTop = position ? position * measuredTrack : 0;
    } else if (anchoredTop != null) {
      viewport = null;
      anchor = null;
      scroller.scrollTop = anchoredTop;
    }
    draw(changed);
  }

  // A result chosen in search can be outside the mounted window. Scroll
  // only on selection, without taking keyboard focus from the conversation.
  function reveal(index) {
    if (!rows[index]) return;
    const { height, track, offset: start } = measure();
    const offset = index * track - start;
    if (height && (offset < 0 || offset + track > height)) {
      viewport = null;
      scroller.scrollTop = Math.max(0, root.offsetTop + index * track - (height - track) / 2);
      draw();
    }
    return mounted.get(index)?.node;
  }

  function focus(index) {
    if (!rows[index]) return;
    if (!mounted.has(index)) {
      viewport = null;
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

  return {
    root, update, focus, find, indexOf, reveal,
    get rows() { return rows; },
    get position() { return scroller.scrollTop / size(); },
  };
}
