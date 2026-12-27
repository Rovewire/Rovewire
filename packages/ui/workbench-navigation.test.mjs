import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindBackGesture } from './workbench-navigation.js';
import { createWorkbench } from './workbench.js';
import { useFakeDom } from './test-dom.mjs';

function testWorkbench(t, dismissTransient = () => false, width = 390) {
  const { root, doc } = useFakeDom(t);
  root.clientWidth = width;
  function add(selector, parent = root) {
    const node = doc.createElement(selector.endsWith('-btn') ? 'button' : 'div');
    if (selector.startsWith('.')) node.className = selector.slice(1);
    else node.id = selector;
    parent.append(node);
    return node;
  }
  for (const id of ['settings-root', 'diagnostics-root', 'context-scrim', 'sidebar-divider', 'context-divider']) add(id);
  const sidebar = add('sidebar-root');
  const newSession = add('new-session-btn', sidebar);
  const chat = add('conversation-root', add('.workbench-stage'));
  const more = add('chat-more-btn', chat);
  add('work-panel-btn', chat);
  add('chat-tools-btn', chat);
  add('work-panel-root').hidden = true;
  const icon = () => doc.createElement('svg');
  const tool = {
    id: 'files', label: '文件', icon, resolve: () => ({ key: 'project' }),
    describe: () => ({ label: '目录', icon }),
    create: () => ({ element: doc.createElement('section'), select() {}, destroy() {} }),
  };
  const entries = [];
  let cursor = 0;
  const history = {
    replaceState(state) { entries[cursor] = state; },
    pushState(state) { entries[++cursor] = state; },
    go(delta) {
      cursor += delta;
      doc.dispatchEvent({ type: 'popstate', state: entries[cursor] });
    },
  };
  for (const [name, value] of Object.entries({ history, location: { href: 'https://example.test/' } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  window.addEventListener = doc.addEventListener.bind(doc);
  const store = {
    narrowView: 'conversation', mainTab: 'chat', activeKey: 'a', settingsOpen: false,
    sessions: new Map([['a', { key: 'a', rows: [] }]]),
    saveActivePointer() {},
  };
  const discovery = [];
  const workbench = createWorkbench({
    root, store, providers: [tool], settings: {}, diagnostics: { render() {} }, render: () => workbench.sync(),
    closeMenus() {}, visibility() {}, dismissTransient, conversation: {},
    updateTasks({ visible }) { discovery.push(visible); },
    leaveSelection() { store.selectingSession = false; },
  });
  workbench.sync();
  return { root, doc, workbench, store, sidebar, more, newSession, history, discovery, entries };
}

test('automatic task discovery follows the space left by a manually resized sidebar', t => {
  const { root, discovery } = testWorkbench(t, undefined, 1200);
  const divider = root.querySelector('#sidebar-divider');
  assert.equal(discovery.at(-1), true);
  divider.dispatchEvent({ type: 'keydown', key: 'End', preventDefault() {} });
  assert.equal(discovery.at(-1), false);
  divider.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {} });
  assert.equal(discovery.at(-1), true);
});

test('a narrow window starts polling only when the user opens the summary', t => {
  const { discovery, workbench } = testWorkbench(t, undefined, 1024);
  assert.equal(discovery.at(-1), false);
  workbench.showDetails('activity');
  assert.equal(discovery.at(-1), true);
  workbench.closeDiagnostics();
  assert.equal(discovery.at(-1), false);
});

test('Back from a maximized tool saves the split view without overwriting the conversation entry', t => {
  const { history, workbench, root, entries } = testWorkbench(t, undefined, 1440);
  workbench.toggleWork();
  root.querySelector('#work-expand-btn').click();
  assert.equal(root.dataset.work, 'page');
  history.go(-1);
  assert.equal(root.dataset.work, 'docked');
  assert.deepEqual(entries.map(x => x.rw.screen.work), [false, true]);
  root.querySelector('#work-close-btn').click();
  assert.equal(root.dataset.work, 'closed');
  history.go(1);
  assert.equal(root.dataset.work, 'docked');
  history.go(-1);
  assert.equal(root.dataset.work, 'closed');
});

test('closing a tool or inspection while both are visible never reopens the dismissed sibling', t => {
  const { history, workbench, store, root } = testWorkbench(t, undefined, 1440);
  workbench.toggleWork();
  workbench.selectMainTab('session');
  history.go(-1);
  assert.equal(store.mainTab, 'chat');
  assert.equal(root.dataset.work, 'docked');
  workbench.selectMainTab('session');
  root.querySelector('#work-close-btn').click();
  assert.equal(root.dataset.work, 'closed');
  assert.equal(store.mainTab, 'session');
  workbench.back();
  assert.equal(store.mainTab, 'chat');
  assert.equal(root.dataset.work, 'closed');
  workbench.selectMainTab('session');
  workbench.toggleWork();
  history.go(-1);
  assert.equal(root.dataset.work, 'closed');
  assert.equal(store.mainTab, 'session');
  history.go(-1);
  assert.equal(store.mainTab, 'chat');
  assert.equal(root.dataset.work, 'closed');
});

test('returning to the current session closes inspection without losing file tabs or Forward', t => {
  const { workbench, history, root, store, entries } = testWorkbench(t, undefined, 1440);
  workbench.selectMainTab('session');
  workbench.showCurrent();
  assert.equal(store.mainTab, 'chat');
  history.go(1);
  assert.equal(store.mainTab, 'session');
  workbench.toggleWork();
  const tab = root.querySelector('[role="tab"]');
  assert.ok(tab);
  workbench.showCurrent();
  assert.equal(store.mainTab, 'chat');
  assert.equal(root.dataset.work, 'docked');
  assert.equal(root.querySelector('[role="tab"]'), tab);
  assert.equal(entries.at(-1).rw.layer, 'work');
  history.go(-1);
  assert.equal(root.dataset.work, 'closed');
  assert.equal(store.mainTab, 'chat');
});

test('returning from the compact list pushes just one chat entry', t => {
  const { root, workbench, entries } = testWorkbench(t);
  workbench.showList();
  workbench.showCurrent();
  workbench.showCurrent();
  assert.deepEqual(entries.map(entry => entry.rw.screen.view), ['list', 'conversation']);
  workbench.showList();
  assert.equal(root.dataset.view, 'list');
});

test('Escape dismisses menus before a docked summary and returns to the summary button', t => {
  let menu = true;
  const { root, doc, workbench } = testWorkbench(t, () => menu, 1440);
  workbench.showDetails('activity');
  assert.equal(workbench.back(), true);
  assert.equal(root.dataset.context, 'docked');
  menu = false;
  assert.equal(workbench.back(), true);
  assert.equal(root.dataset.context, 'closed');
  assert.equal(doc.activeElement, root.querySelector('#chat-tools-btn'));
  assert.equal(workbench.back(), false);
});

test('compact conversations discover tasks only when the overview is opened', t => {
  const { workbench, discovery } = testWorkbench(t, () => false);
  assert.equal(discovery.at(-1), false);
  workbench.showDetails('activity');
  assert.equal(discovery.at(-1), true);
  workbench.closeDiagnostics();
  assert.equal(discovery.at(-1), false);
});

test('Back within a session cancels a pending search selection before restoring the conversation', t => {
  let menu = true;
  const { doc, workbench, store, more, history } = testWorkbench(t, () => menu);
  workbench.selectMainTab('session');
  store.selectingSession = true;
  workbench.resetPanels();
  workbench.sync();
  history.go(-1);
  assert.equal(store.mainTab, 'session');
  assert.equal(store.selectingSession, true);
  menu = false;
  history.go(-1);
  assert.equal(store.mainTab, 'chat');
  assert.equal(store.selectingSession, false);
  assert.equal(doc.activeElement, more);
});

test('settings remembers the invoking button when pointer activation leaves focus elsewhere', t => {
  const { doc, workbench, store, more, newSession } = testWorkbench(t);
  newSession.focus();
  workbench.openSettings(more);
  assert.equal(store.settingsOpen, true);
  workbench.backSettings();
  assert.equal(store.settingsOpen, false);
  assert.equal(doc.activeElement, more);
});

test('compact return focuses the active row after rendering or the new session control if absent', async t => {
  const { doc, workbench, store, sidebar, more, newSession } = testWorkbench(t);
  more.focus();
  workbench.showList();
  const row = doc.createElement('button');
  row.className = 'session-row';
  row.setAttribute('aria-current', 'true');
  sidebar.append(row);
  await Promise.resolve();
  assert.equal(doc.activeElement, row);
  store.narrowView = 'conversation';
  workbench.sync();
  more.focus();
  row.remove();
  store.narrowView = 'list';
  workbench.sync();
  await Promise.resolve();
  assert.equal(doc.activeElement, newSession);
});

test('compact focus restoration respects a newer choice of keyboard target', async t => {
  const { doc, workbench, sidebar, more } = testWorkbench(t);
  const filter = doc.createElement('button');
  sidebar.append(filter);
  more.focus();
  workbench.showList();
  filter.focus();
  await Promise.resolve();
  assert.equal(doc.activeElement, filter);
});

function gesture() {
  const listeners = new Map();
  const root = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    setPointerCapture(id) { this.captured = id; },
  };
  const page = {
    contains: () => true, classList: { add() {}, remove() {} }, matches: () => false,
    getAnimations: () => [], getBoundingClientRect: () => ({ left: 0 }), clientWidth: 390, style: {},
  };
  const scroller = {
    closest: () => null,
    addEventListener(type, listener, options) {
      assert.equal(type, 'touchmove');
      assert.equal(options.passive, false);
      this.move = listener;
    },
    removeEventListener(type, listener) {
      assert.equal(type, 'touchmove');
      assert.equal(this.move, listener);
      delete this.move;
    },
  };
  let backs = 0;
  bindBackGesture(root, () => page, () => backs++);
  const dispatch = (type, x, y = 210, target = scroller, isPrimary = true) => listeners.get(type)({
    type, target, pointerType: 'touch', pointerId: isPrimary ? 7 : 8, isPrimary,
    clientX: x, clientY: y, timeStamp: type === 'pointerdown' ? 1 : 361,
  });
  return { root, page, scroller, dispatch, get backs() { return backs; } };
}

test('Back suppresses a fling only while tracking a single horizontal touch', () => {
  const g = gesture();
  let prevented = 0;
  const move = (length, cancelable = true) => g.scroller.move({
    touches: { length }, cancelable, preventDefault() { prevented++; },
  });
  g.dispatch('pointerdown', 9);
  move(1);
  g.dispatch('pointermove', 195);
  move(1, false);
  move(2);
  assert.equal(prevented, 0);
  move(1);
  assert.equal(prevented, 1);
  g.dispatch('pointerdown', 285, 220, g.scroller, false);
  assert.equal(g.scroller.move, undefined);
  assert.equal(g.page.style.translate, '');
  g.dispatch('pointerup', 195);
  assert.equal(g.backs, 0);
});

test('transfer of implicit capture from a child scroller must not cancel the edge gesture', () => {
  const g = gesture();
  g.dispatch('pointerdown', 9);
  g.dispatch('pointermove', 29);
  assert.equal(g.root.captured, 7);
  g.dispatch('lostpointercapture', 58);
  g.dispatch('pointermove', 198);
  assert.equal(g.page.style.translate, '189px 0');
  g.dispatch('pointerup', 198);
  assert.equal(g.scroller.move, undefined);
  g.dispatch('lostpointercapture', 198, 210, g.root);
  assert.equal(g.page.style.translate, '');
  assert.equal(g.backs, 1);
});

test('panning back to the start of wide source never takes over the same touch for navigation', () => {
  const g = gesture();
  g.page.scrollLeft = 64;
  g.dispatch('pointerdown', 9);
  g.page.scrollLeft = 0;
  g.dispatch('pointermove', 180);
  g.dispatch('pointerup', 180);
  assert.equal(g.root.captured, undefined);
  assert.equal(g.backs, 0);
  g.dispatch('pointerdown', 9);
  g.dispatch('pointermove', 180);
  g.dispatch('pointerup', 180);
  assert.equal(g.backs, 1);
});

test('shell cancellation, short drags, scrolling and touches outside the edge never navigate', () => {
  for (const kind of ['pointercancel', 'lostpointercapture', 'short', 'vertical', 'outside', 'control']) {
    const g = gesture();
    const x = kind === 'short' ? 50 : 198;
    const target = kind === 'control' ? { closest: () => ({}) } : undefined;
    g.dispatch('pointerdown', kind === 'outside' ? 100 : 9, 210, target);
    if (kind === 'vertical') g.dispatch('pointermove', 12, 280);
    g.dispatch('pointermove', x);
    if (kind.endsWith('cancel') || kind.endsWith('capture')) g.dispatch(kind, x, 210, g.root);
    g.dispatch('pointerup', x);
    assert.equal(g.scroller.move, undefined, kind);
    assert.ok(!g.page.style.translate, kind);
    assert.equal(g.backs, 0, kind);
  }
});
