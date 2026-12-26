import { loadStorageJson, saveStorageJson, reducedMotion, el } from './dom.js';
import { sidePanelIcon } from './icons.js';
import { motionTiming } from './theme.js';

const preferenceKey = 'rw_workbench_layout_v1';
const clamp = (value, min, max) => Math.max(min, Math.min(max, Math.round(value)));
const leftMin = 224;
const rightMin = 244;
const splitMin = 480;
const centerMin = 540;

// Keep preferred widths separate from the widths that fit this window. A
// temporary split screen should not rewrite a layout chosen on a wide display.
export function layoutFor(width, prefs = {}, { session = false, useful = false, overlay = false, manual = false } = {}) {
  const compact = width <= 780;
  const sidebar = !compact && !prefs.collapsed;
  const dockable = !compact && width >= centerMin + rightMin + (sidebar ? leftMin : 0);
  const dock = session && dockable && (overlay || manual || (prefs.context !== 'closed' && useful));
  const context = dock ? 'docked' : session && overlay ? 'overlay' : 'closed';
  const maxLeft = Math.min(480, width - (dock ? rightMin + centerMin : splitMin));
  const preferredLeft = Number.isFinite(prefs.left) ? prefs.left : clamp(width * .172, 232, 304);
  const left = clamp(preferredLeft, leftMin, compact ? 320 : maxLeft);
  const inset = sidebar ? left : 0;
  const maxRight = Math.min(520, width - inset - centerMin);
  const preferredRight = Number.isFinite(prefs.right) ? prefs.right : clamp(width * .186, 260, 340);
  const right = clamp(preferredRight, rightMin, maxRight);
  return { compact, sidebar, dockable, context, inset, left, right, maxLeft, maxRight };
}

function resizer(handle, side, get, resize) {
  const dir = side === 'left' ? 1 : -1;
  const min = dir > 0 ? leftMin : rightMin;
  const max = dir > 0 ? 'maxLeft' : 'maxRight';
  let drag, frame;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, width: get()[side] };
    handle.parentElement.dataset.resizing = side;
  });
  handle.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    drag.next = drag.width + (event.clientX - drag.x) * dir;
    if (frame == null) frame = requestAnimationFrame(() => {
      frame = null;
      if (drag) resize(side, drag.next, false);
    });
  });
  handle.addEventListener('lostpointercapture', event => {
    if (drag?.id !== event.pointerId) return;
    if (frame != null) cancelAnimationFrame(frame);
    frame = null;
    delete handle.parentElement.dataset.resizing;
    if (drag.next != null) resize(side, drag.next, true);
    drag = null;
  });
  handle.addEventListener('dblclick', () => resize(side, null, true));
  handle.addEventListener('keydown', event => {
    const step = event.shiftKey ? 48 : 12;
    const layout = get();
    const actions = { ArrowLeft: layout[side] - dir * step, ArrowRight: layout[side] + dir * step,
      Home: min, End: layout[max], Enter: null };
    if (!Object.hasOwn(actions, event.key)) return;
    event.preventDefault();
    resize(side, actions[event.key], true);
  });
  return layout => {
    const hidden = side === 'left' ? !layout.sidebar : layout.context !== 'docked';
    if (handle.hidden !== hidden) handle.hidden = hidden;
    if (handle.hidden) return;
    handle.setAttribute('aria-valuemin', min);
    handle.setAttribute('aria-valuemax', layout[max]);
    handle.setAttribute('aria-valuenow', layout[side]);
    handle.setAttribute('aria-valuetext', layout[side] + ' 像素');
  };
}

// Reflow the transcript once, even for a long session. On an explicit pane
// toggle, carry its reading edge and the composer together to the new position.
// Capture the displayed positions before cancelling a motion in progress.
function capturePanes(stage) {
  if (reducedMotion() || !stage.animate) return;
  const anchor = stage.querySelector('.composer-column, .launch-panel');
  const targets = [
    [anchor, stage.querySelector('.conversation-content')],
    [stage.querySelector('.chat-topbar-left')],
    [stage.querySelector('.chat-topbar-right')],
  ].filter(([element]) => element);
  const previous = targets.map(([element]) => element.getBoundingClientRect().left);
  for (const group of targets) {
    for (const node of group) node?.getAnimations().find(a => a.id === 'rw-pane')?.cancel();
  }
  return () => {
    const offsets = targets.map(([element], i) => previous[i] - element.getBoundingClientRect().left);
    const options = { id: 'rw-pane', ...motionTiming('page') };
    targets.forEach((group, i) => {
      if (Math.abs(offsets[i]) < .5) return;
      const frames = [{ translate: offsets[i] + 'px 0' }, { translate: '0px 0' }];
      for (const node of group) node?.animate(frames, options);
    });
  };
}

// Use the visual viewport when an on-screen keyboard resizes only the visible
// area. Do not reinterpret pinch zoom as a keyboard.
function bindViewport() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const root = document.documentElement;
  let frame;
  function update() {
    frame = null;
    const keyboard = Math.abs(viewport.scale - 1) < .01 && viewport.height < innerHeight - 1;
    if (keyboard) {
      root.style.setProperty('--window-height', Math.floor(viewport.height) + 'px');
      root.style.setProperty('--window-offset-top', Math.round(viewport.offsetTop) + 'px');
    } else {
      root.style.removeProperty('--window-height');
      root.style.removeProperty('--window-offset-top');
    }
  }
  function schedule() {
    frame ??= requestAnimationFrame(update);
  }
  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  update();
}

export function createWorkbenchLayout(root, onModeChange, onCloseOverlay) {
  const saved = loadStorageJson(preferenceKey, null);
  const prefs = {
    collapsed: saved?.collapsed === true,
    left: saved?.left, right: saved?.right,
    context: ['open', 'closed'].includes(saved?.context) ? saved.context : 'auto',
  };
  let width = root.clientWidth;
  let state = {};
  let current;
  let paneToggle = false;
  const left = root.querySelector('#sidebar-root');
  const stage = root.querySelector('.workbench-stage');
  // A direct jump from three panes to a phone can leave both old insets
  // in place until the observer runs. Avoid wrapping the transcript at 0px.
  stage.style.minWidth = `min(100%, ${splitMin}px)`;
  const right = root.querySelector('#diagnostics-root');
  const backdrop = root.querySelector('#context-scrim');
  backdrop.addEventListener('click', onCloseOverlay);
  const showSidebar = el('button', { type: 'button', class: 'btn-ghost icon-only show-sidebar',
    id: 'sidebar-expand-btn', title: '展开侧栏 (Ctrl / ⌘ B)', 'aria-label': '展开侧栏',
    'aria-controls': 'sidebar-root', onclick: () => collapse(false) }, sidePanelIcon(21));
  stage.prepend(showSidebar);

  const save = () => saveStorageJson(preferenceKey, prefs);
  function resize(side, value, persist) {
    const max = side === 'left' ? current.maxLeft : current.maxRight;
    prefs[side] = value == null ? undefined : clamp(value, side === 'left' ? leftMin : rightMin, max);
    apply();
    if (persist) save();
  }
  const syncLeft = resizer(root.querySelector('#sidebar-divider'), 'left', () => current, resize);
  const syncRight = resizer(root.querySelector('#context-divider'), 'right', () => current, resize);

  function apply() {
    const before = current;
    const next = layoutFor(width, prefs, state);
    const move = paneToggle && !next.compact && capturePanes(stage);
    paneToggle = false;
    const overlay = next.context === 'overlay';
    const list = next.compact && state.view === 'list';
    const hidden = state.settings || state.page;
    const block = overlay || hidden;
    if (!before || before.left !== next.left) root.style.setProperty('--sidebar-width', next.left + 'px');
    if (!before || before.right !== next.right) root.style.setProperty('--context-width', next.right + 'px');
    const mode = next.compact ? 'compact' : next.dockable ? 'wide' : 'split';
    const attributes = {
      layout: mode, sidebar: next.sidebar ? 'visible' : 'collapsed', view: state.view || 'list',
      context: next.context, workspace: state.settings ? 'settings' : 'sessions',
    };
    for (const [key, value] of Object.entries(attributes)) {
      if (root.dataset[key] !== value) root.dataset[key] = value;
    }
    left.toggleAttribute('inert', Boolean(block || !(list || next.sidebar)));
    stage.toggleAttribute('inert', Boolean(block || list));
    right.toggleAttribute('inert', Boolean(!state.page && (next.context === 'closed' || state.settings)));
    present(backdrop, overlay && !state.settings, null);
    if (!before || next.sidebar !== before.sidebar || next.left !== before.left || next.maxLeft !== before.maxLeft) syncLeft(next);
    if (!before || next.context !== before.context || next.right !== before.right || next.maxRight !== before.maxRight) syncRight(next);
    for (const divider of root.querySelectorAll('.pane-divider')) divider.toggleAttribute('inert', Boolean(block));
    showSidebar.toggleAttribute('hidden', next.sidebar || next.compact);
    current = next;
    if (move) move();
    return next;
  }

  function adjust() {
    const before = current;
    const next = apply();
    if (before.compact !== next.compact || before.context !== next.context ||
        before.sidebar !== next.sidebar || before.dockable !== next.dockable) onModeChange();
  }

  function collapse(value = !prefs.collapsed) {
    if (current.compact || value === prefs.collapsed) return;
    prefs.collapsed = value;
    paneToggle = true;
    save();
    adjust();
    (value ? showSidebar : left.querySelector('#sidebar-collapse-btn'))?.focus({ preventScroll: true });
  }

  apply();
  bindViewport();
  const observer = new ResizeObserver(entries => {
    const size = Math.floor(entries[0].contentRect.width);
    if (width === size || size <= 0) return;
    width = size;
    adjust();
  });
  observer.observe(root);
  return {
    get current() { return current; },
    get automatic() { return prefs.context !== 'closed'; },
    update(next) {
      state = next;
      return apply();
    },
    collapse,
    preferContext(open) {
      if (!current.dockable) return;
      prefs.context = open ? 'open' : 'closed';
      paneToggle = open !== (current.context === 'docked');
      save();
    },
  };
}

// Keep exiting surfaces mounted until the current animation finishes.
const transitions = new WeakMap();
export function present(node, visible, from = '20px 0', afterClose) {
  const previous = transitions.get(node);
  if (previous?.visible === visible || (!previous && node.hidden === !visible)) return;
  node.inert = !visible;
  node.hidden = false;
  if (reducedMotion() || !node.animate) {
    previous?.animation.cancel();
    transitions.delete(node);
    node.hidden = !visible;
    if (!visible) afterClose?.();
    return;
  }
  // Start at the displayed position, including a partially completed gesture.
  // Both directions ease out, even when a previous transition is interrupted.
  const fade = from === null;
  const offscreen = fade ? { opacity: 0 } : { translate: from, opacity: from.includes('100%') ? 1 : .35 };
  const resting = fade ? { opacity: 1 } : { translate: '0px 0px', opacity: 1 };
  const style = previous || !visible ? getComputedStyle(node) : null;
  const origin = style ? { ...(fade ? {} : { translate: style.translate }), opacity: style.opacity } : offscreen;
  previous?.animation.cancel();
  const animation = node.animate([origin, visible ? resting : offscreen], {
    id: fade ? 'rw-scrim' : 'rw-page', ...motionTiming(fade ? 'tier1-in' : 'page'),
  });
  transitions.set(node, { animation, visible });
  animation.onfinish = () => {
    transitions.delete(node);
    node.hidden = !visible;
    if (!visible) afterClose?.();
  };
}
