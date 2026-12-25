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
  function replace() {
    set(entry?.layer, { fromList: entry?.fromList });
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
    if (returning) {
      returning = false;
      return;
    }
    const ours = next?.owner === owner;
    if (ours && next.position < position && dismissTransient()) {
      returning = true;
      history.go(position - next.position);
      return;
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
  root.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' || !event.isPrimary || event.clientX > 28 ||
        event.target.closest('button, input, textarea, select, summary, [role="separator"], dialog, [popover]')) return;
    const page = target();
    if (!page || !page.contains(event.target)) return;
    drag = { page, id: event.pointerId, x: event.clientX, y: event.clientY,
      time: event.timeStamp, width: page.clientWidth, delta: 0 };
  });
  root.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.tracking) {
      if (Math.abs(dx) + Math.abs(dy) < 9) return;
      if (dx < Math.abs(dy) * 1.3 || target() !== drag.page) { drag = null; return; }
      root.setPointerCapture(drag.id);
      drag.tracking = true;
      drag.page.classList.add('is-dragging-back');
    }
    drag.delta = Math.max(0, Math.min(drag.width, dx));
    if (!reducedMotion()) drag.page.style.translate = drag.delta + 'px 0';
  });
  function finish(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const { page, delta, width, time, tracking } = drag;
    drag = null;
    if (!tracking) return;
    const accepted = event.type === 'pointerup' && target() === page &&
      (delta > width * .32 || (delta > 48 && delta / Math.max(1, event.timeStamp - time) > .55));
    page.classList.remove('is-dragging-back');
    page.style.translate = '';
    if (accepted) back();
  }
  root.addEventListener('pointerup', finish);
  root.addEventListener('pointercancel', finish);
  root.addEventListener('lostpointercapture', finish);
}
