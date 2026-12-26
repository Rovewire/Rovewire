import { reducedMotion } from './dom.js';

// Browser entries contain navigation only. The URL remains the sole authority
// for recovering sessions, and a page reload never restores an open dialog.
export function createLayerHistory({ capture, restore, followLink, dismissTransient }) {
  const owner = crypto.randomUUID();
  let position = 0;
  let entry;
  let href = location.href;
  let returning = false;

  function set(layer = '', { push = false, url = location.href, fromList = false } = {}) {
    if (push) position++;
    entry = { owner, position, layer, screen: capture(), fromList };
    history[push ? 'pushState' : 'replaceState']({ rw: entry }, '', url);
    href = location.href;
  }
  function enter(layer) {
    set(layer, { push: entry?.layer !== layer });
  }
  function replace(layer = entry?.layer) {
    // During popstate the browser already points to the preceding entry.
    // A menu or a maximized tool can consume Back and change our screen.
    // Save that change only once we are back at the entry that owned it.
    if (returning) {
      if (entry) entry = { ...entry, layer };
      return;
    }
    set(layer, { fromList: entry?.fromList });
  }
  function link(url, push, fromList = false) {
    set(push ? '' : entry?.layer, { push, url, fromList: fromList || (!push && entry?.fromList) });
  }
  function back(layer, count = 1) {
    if (entry?.layer !== layer || position < count) return false;
    history.go(-count);
    return true;
  }

  window.addEventListener('popstate', event => {
    const next = event.state?.rw;
    const ours = next?.owner === owner;
    if (returning) {
      returning = false;
      if (ours && next.position === position && location.href === href) {
        replace();
        return;
      }
    }
    if (ours && next.position < position) {
      returning = true;
      if (dismissTransient()) {
        history.go(position - next.position);
        return;
      }
      returning = false;
    }
    const sameUrl = location.href === href;
    href = location.href;
    position = ours ? next.position : 0;
    entry = ours ? next : null;
    if (ours && sameUrl) restore(next.screen);
    else followLink(ours ? next.screen : null);
  });
  set();
  return { enter, replace, back, link, get entry() { return entry; } };
}

// Limit the custom back gesture to the start edge of a drill-in page.
// Vertical scrolling and controls retain their native pointer behavior.
export function bindBackGesture(root, target, back) {
  let drag;
  // A native fling can consume the next tap even when the page did not
  // scroll. Listen only on the starting element for the life of this edge
  // touch, and only cancel native motion after choosing horizontal Back.
  function preventFling(event) {
    if (drag?.tracking && event.cancelable && event.touches.length === 1) event.preventDefault();
  }
  function release() {
    drag.source.removeEventListener('touchmove', preventFling);
    drag = null;
  }
  root.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch') return;
    if (drag) end(false);
    if (!event.isPrimary || event.clientX > 28 ||
        event.target.closest('input, textarea, select, summary, [contenteditable], [role="separator"], dialog, [popover], .md-code-pre, .md-table-wrap')) return;
    const page = target();
    if (!page || !page.contains(event.target) || page.scrollLeft > 0) return;
    drag = { page, source: event.target, id: event.pointerId, x: event.clientX, y: event.clientY,
      time: event.timeStamp, width: page.clientWidth, delta: 0 };
    drag.source.addEventListener('touchmove', preventFling, { passive: false });
  });
  root.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.tracking) {
      if (Math.abs(dx) + Math.abs(dy) < 9) return;
      if (dx < Math.abs(dy) * 1.3 || target() !== drag.page) return release();
      root.setPointerCapture(drag.id);
      drag.tracking = true;
      drag.origin = drag.page.getBoundingClientRect().left;
      drag.page.classList.add('is-dragging-back');
      drag.page.getAnimations().find(animation => animation.id === 'rw-page')?.finish();
      const underneath = drag.page.matches('.workbench-stage') ? '.sidebar'
        : drag.page.matches('.settings-detail-pane') ? '.settings-nav' : null;
      if (underneath && !reducedMotion()) {
        const previous = root.querySelector(underneath);
        drag.under = { previous, left: previous.getBoundingClientRect().left };
        previous.classList.add('is-revealing');
      }
    }
    drag.delta = Math.max(0, Math.min(drag.width, drag.origin + dx));
    if (!reducedMotion()) {
      drag.page.style.translate = drag.delta + 'px 0';
      if (drag.under) {
        const { previous, left } = drag.under;
        previous.style.translate = left * (1 - drag.delta / drag.width) + 'px 0';
      }
    }
  });
  function end(completed, now) {
    const { page, delta, width, time, tracking, under } = drag;
    release();
    if (!tracking) return;
    const accepted = completed && target() === page &&
      (delta > width * .32 || (delta > 48 && delta / Math.max(1, now - time) > .55));
    page.classList.remove('is-dragging-back');
    page.style.translate = '';
    if (under) {
      under.previous.classList.remove('is-revealing');
      under.previous.style.translate = '';
    }
    if (accepted) back();
  }
  function finish(event) {
    if (drag && event.pointerId === drag.id) end(event.type === 'pointerup', event.timeStamp);
  }
  root.addEventListener('pointerup', finish);
  root.addEventListener('pointercancel', finish);
  // Transferring implicit touch capture from the inner scroller to the
  // shell also bubbles a loss event. Only the shell's own loss ends a drag.
  root.addEventListener('lostpointercapture', event => {
    if (event.target === root) finish(event);
  });
}
