import assert from 'node:assert/strict';
import test from 'node:test';
import { createSidebarList, visibleRange } from './sidebar-list.js';
import { createSidebarView } from './sidebar-view.js';
import { createSessionLauncher } from './session-launcher.js';
import { useFakeDom } from './test-dom.mjs';
import { agentIcon, agentMark } from './icons.js';
import {
  SIDEBAR_GROUPS, createSidebarProjection, creationTarget, flattenGroups, loadSidebarFolds, saveSidebarFolds,
} from './sidebar-model.js';
import { createStore, workspaceChoices } from './state.js';

function catalogStore() {
  const store = createStore();
  store.status = {
    connections: {},
    agents: { pi: { label: 'Pi', connected: true }, codex: { label: 'Codex', connected: true } },
  };
  const directory = (host, workspaceId, path, canCreate = true) => ({ host, workspaceId, path, canCreate });
  const entry = (host, workspaceId, title, key) => ({ host, workspaceId, title, nativeHandle: key, boundKey: key });
  store.catalog = {
    workspaces: [
      directory('pi', 'shared', '/project/client'),
      directory('codex', 'first', '/project/client', false),
      directory('codex', 'shared', '/project/server'),
      directory('pi', 'empty', '/project/empty'),
    ],
    sessions: [
      entry('pi', 'shared', '客户端版本', 'client-pi'),
      entry('codex', 'first', '客户端测试', 'client-codex'),
      entry('codex', 'shared', '服务端', 'server-codex'),
      entry('pi', '', '临时对话', 'loose-pi'),
    ],
  };
  return store;
}

test('all sidebar organizations keep every session, scoped directory and unassigned conversation', () => {
  const store = catalogStore();
  const project = createSidebarProjection();
  const allKeys = new Set();
  for (const { value } of SIDEBAR_GROUPS) {
    const { groups } = project(store, value);
    const rows = flattenGroups(groups, new Set());
    const entries = rows.filter(row => row.item);
    assert.deepEqual(entries.map(row => row.item.boundKey).sort(),
      ['client-codex', 'client-pi', 'loose-pi', 'server-codex']);
    assert.equal(entries.find(row => row.item.boundKey === 'server-codex').item.dirName, 'server');
    assert.ok(rows.some(row => row.group?.name === 'empty'));
    assert.ok(rows.some(row => row.group?.isGeneral));
    for (const { group } of rows.filter(row => row.group)) {
      assert.ok(!allKeys.has(group.id), 'each mode, host and workspace needs an independent disclosure');
      allKeys.add(group.id);
    }
    const collapsed = flattenGroups(groups, new Set([groups[0].id]));
    assert.ok(!collapsed.some(row => groups[0].items.includes(row.item)));
    assert.ok(collapsed.some(row => row.item));
  }
});

test('nested create controls respect host grants and never open another installation or directory', () => {
  const store = catalogStore();
  const project = createSidebarProjection();
  const directories = new Map(workspaceChoices(store.catalog.workspaces).map(d => [d.key, d]));
  const hosts = new Map(Object.entries(store.status.agents).map(([host, status]) => [host, { host, ...status }]));
  for (const mode of ['workspace-agent', 'agent-workspace']) {
    const rows = flattenGroups(project(store, mode).groups, new Set());
    const workspace = (host, key) => rows.find(row => row.group?.host === host && row.group.groupKey === key).group;
    const client = 'path:/project/client';
    const codex = workspace('codex', client);
    const pi = workspace('pi', client);
    assert.equal(creationTarget(codex, directories, hosts, 'pi'), null);
    assert.equal(creationTarget(pi, directories, hosts, 'codex', 'codex'), null);
    assert.deepEqual(creationTarget(pi, directories, hosts, 'codex'), { host: 'pi', workspaceId: 'shared' });
    hosts.get('pi').connected = false;
    assert.equal(creationTarget(pi, directories, hosts, 'codex'), null);
    hosts.get('pi').connected = true;
  }
});

test('status projections skip text-only deltas and react to pending, drafts, pagination and filters', () => {
  const store = catalogStore();
  const project = createSidebarProjection();
  const key = store.activeKey = 'client-pi';
  const session = { key, host: 'pi', running: true, drafts: [], summary: { count: 0 } };
  store.sessions.set(key, session);
  const first = project(store, 'workspace');
  assert.equal(first.counts.running, 1);
  session.drafts.push({ text: '继续生成' });
  assert.equal(project(store, 'workspace'), first);
  session.summary.count = 1;
  store.drafts[key] = '草稿';
  const second = project(store, 'workspace');
  assert.equal(second.counts.awaiting, 1);
  assert.equal(second.groups[0].items[0].hasDraft, true);
  store.catalog.sessions.push({ title: '追加会话', workspaceId: 'first', host: 'codex', nativeHandle: 'paged' });
  assert.equal(project(store, 'workspace').counts.all, 5);
  store.hostFilter = 'codex';
  store.statusFilter = 'awaiting';
  assert.equal(project(store, 'workspace').groups.length, 0);
  assert.equal(project(store, 'workspace', '客户端').counts.all, 2);
  assert.equal(project(store, 'workspace', '/project/server').counts.all, 1);
});

test('collapsed groups persist without copying local paths, host names or session identifiers', t => {
  const store = catalogStore();
  const saved = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { setItem: (k, v) => saved.set(k, v), getItem: k => saved.get(k) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const groups = createSidebarProjection()(store, 'agent-workspace').groups;
  const ids = new Set([groups[0].id, groups[0].children[0].id]);
  saveSidebarFolds(ids);
  assert.doesNotMatch([...saved.values()].join(''), /project|client|codex|server/);
  assert.deepEqual(new Set(loadSidebarFolds()), ids);
});

test('virtual windows keep the whole viewport mounted at each density and clamp outside list bounds', () => {
  const count = 1500;
  for (const rowSize of [28, 32, 36, 44, 51.5]) {
    for (const offset of [-10000, -100, 0, 360, 8801, count * rowSize - 450, count * rowSize + 1000]) {
      const [first, last] = visibleRange(count, offset, 450, rowSize);
      assert.ok(first >= 0 && first <= last && last <= count);
      assert.ok(last - first <= 36);
      assert.ok(first <= Math.max(0, Math.floor(offset / rowSize)));
      assert.ok(last >= Math.min(count, Math.ceil((offset + 450) / rowSize)));
    }
  }
});

test('list anchors follow new activity, density changes and restored positions across window sizes', t => {
  const { root, doc } = useFakeDom(t);
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
  };
  const list = createSidebarList(root, '会话', () => doc.createElement('button'));
  root.append(list.root);
  const rows = Array.from({ length: 16 }, (_, key) => ({ key: String(key) }));
  const measure = track => {
    list.root.offsetHeight = list.rows.length * track;
    resize([{ target: list.root, contentRect: { height: list.root.offsetHeight } }]);
  };
  list.update(rows);
  measure(32);
  root.scrollTop = 6.5 * 32;
  const prioritized = [rows[15], ...rows.slice(0, 15)];
  list.update(prioritized);
  assert.equal(list.position, 7.5, 'new activity above the viewport should not move the visible row');
  assert.equal(list.rows[Math.floor(list.position)].key, '6');
  measure(44);
  assert.equal(root.scrollTop, 7.5 * 44);
  const saved = list.position;
  list.update(rows, null, 0);
  measure(28);
  list.update(prioritized, null, saved);
  assert.equal(root.scrollTop, 7.5 * 28);
});

test('shrinking rows preserves the reading position even when layout clamps a long list before resize', t => {
  const { root, doc } = useFakeDom(t);
  let resize, frame;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
  };
  const previous = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
  t.after(() => {
    if (previous) globalThis.requestAnimationFrame = previous;
    else delete globalThis.requestAnimationFrame;
  });
  const list = createSidebarList(root, '会话', () => doc.createElement('button'));
  root.append(list.root);
  root.clientHeight = 400;
  list.root.offsetTop = 30;
  let top = 0;
  const bottom = () => root.scrollHeight - root.clientHeight;
  Object.defineProperty(root, 'scrollTop', {
    get() { return top = Math.min(top, bottom()); },
    set(value) { top = Math.min(value, bottom()); },
  });
  const rows = Array.from({ length: 200 }, (_, i) => ({ key: String(i) }));
  const layout = track => {
    list.root.offsetHeight = rows.length * track;
    root.scrollHeight = list.root.offsetTop + list.root.offsetHeight + 12;
  };
  const notify = () => {
    resize([{ target: list.root, contentRect: { height: list.root.offsetHeight } }]);
    frame();
  };
  const scroll = value => {
    root.scrollTop = value;
    root.dispatchEvent({ type: 'scroll' });
    frame();
  };
  layout(43);
  list.update(rows, 1, 0, 'workspace');
  notify();
  scroll(bottom());
  layout(36);
  notify();
  assert.equal(root.scrollTop, bottom());
  assert.ok(list.find('199'));

  // A clamped scroll event and virtual draw may precede the resize callback.
  layout(74);
  list.update(rows, 1, 174.5 + list.root.offsetTop / 74, 'recent');
  notify();
  layout(58);
  scroll(root.scrollTop);
  assert.equal(root.scrollTop, bottom());
  notify();
  assert.equal(root.scrollTop, list.root.offsetTop + 174.5 * 58);
  assert.ok(list.find('174'));
  scroll(list.root.offsetTop + 25.25 * 58);
  layout(64);
  notify();
  assert.equal(root.scrollTop, list.root.offsetTop + 25.25 * 64);
});

test('revealing a retained selection reuses measurements until a notice moves the list', t => {
  const { root, doc } = useFakeDom(t);
  let resize;
  const observed = new Set();
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(node) { observed.add(node); }
  };
  let reads = 0;
  Object.defineProperty(root, 'clientHeight', { get() { reads++; return 120; } });
  const notice = doc.createElement('div');
  const list = createSidebarList(root, '会话', () => doc.createElement('button'), notice);
  root.append(notice, list.root);
  const rows = Array.from({ length: 20 }, (_, i) => ({ key: String(i) }));
  list.root.offsetHeight = rows.length * 34;
  list.update(rows);
  list.reveal(2);
  list.update([...rows]);
  list.reveal(2);
  assert.equal(reads, 1);
  assert.equal(root.scrollTop, 0);
  assert.ok(observed.has(notice));
  list.root.offsetTop = 120;
  resize([{ target: notice, contentRect: { height: 120 } }]);
  list.reveal(2);
  assert.equal(root.scrollTop, 145);
});

test('scroll bursts save once, then flush the current unfiltered position before hiding or changing scope', t => {
  const { root } = useFakeDom(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => null,
    setItem(key, data) { if (key === 'rw_sidebar_position_v1') saved.push(JSON.parse(data).workspace); },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  let hide;
  window.addEventListener = (name, fn) => { if (name === 'pagehide') hide = fn; };
  const store = catalogStore();
  const sidebar = createSidebarView(root, {});
  const scroll = root.querySelector('.sidebar-scroll');
  scroll.clientHeight = 90;
  sidebar.render(store);
  const list = root.querySelector('.sidebar-list');
  list.offsetHeight = list.children.length * 32;
  function move(row) {
    scroll.scrollTop = row * 32;
    scroll.dispatchEvent({ type: 'scroll' });
    scroll.dispatchEvent({ type: 'scrollend' });
  }
  for (const row of [1, 1.5, 2, 2.25]) move(row);
  assert.deepEqual(saved, []);
  t.mock.timers.tick(200);
  assert.deepEqual(saved, [2.25]);
  move(3);
  hide();
  move(4);
  store.hostFilter = 'pi';
  sidebar.render(store);
  assert.deepEqual(saved, [2.25, 3, 4]);
  move(1);
  t.mock.timers.tick(200);
  assert.deepEqual(saved, [2.25, 3, 4]);
  store.hostFilter = '';
  sidebar.render(store);
  assert.equal(scroll.scrollTop, 4 * 32);
});

test('a delayed startup binding preserves the restored scroll, then a search selection reveals its row', t => {
  const { root } = useFakeDom(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key === 'rw_sidebar_position_v1' ? JSON.stringify({ workspace: 118.25 }) : null,
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const store = catalogStore();
  store.status.ready = store.sseConnected = true;
  store.bindingReady = false;
  store.status.connections = null;
  const source = store.catalog.sessions[0];
  const sessions = store.catalog.sessions = Array.from({ length: 200 }, (_, i) => ({
    ...source, title: '会话 ' + i, nativeHandle: 'n' + i, boundKey: 'key-' + i, lastActivity: 200 - i,
  }));
  store.loadActivePointer = () => store.sessionPointer({ ...sessions[0], key: 'previous-binding' });
  const sidebar = createSidebarView(root, {});
  const scroll = root.querySelector('.sidebar-scroll');
  scroll.clientHeight = 320;
  root.querySelector('.sidebar-list').offsetHeight = 201 * 32;
  sidebar.render(store);
  assert.equal(scroll.scrollTop, 118.25 * 32);
  function activate(item) {
    store.bindingReady = true;
    store.activeKey = item.boundKey;
    store.sessions.set(item.boundKey, { ...item, key: item.boundKey });
    sidebar.render(store);
  }
  activate(sessions[0]);
  assert.equal(scroll.scrollTop, 118.25 * 32);
  activate(sessions[190]);
  assert.equal(scroll.scrollTop, 191 * 32 - (320 - 32) / 2);
  assert.match(root.querySelector('.session-row.is-active').textContent, /会话 190/);
});

test('same-title Pi sessions share a brand but keep distinct labels and installation numbers', t => {
  const { root } = useFakeDom(t);
  const store = catalogStore();
  store.status.agents.pi2 = { label: 'Pi 2', connected: true };
  store.catalog.workspaces.push({ ...store.catalog.workspaces[0], host: 'pi2' });
  const first = store.catalog.sessions[0];
  store.catalog.sessions = [first, { ...first, host: 'pi2', nativeHandle: 'second', boundKey: 'second' }];
  createSidebarView(root, {}).render(store);
  const primary = root.querySelector('.session-row[data-host="pi"]');
  const second = root.querySelector('.session-row[data-host="pi2"]');
  assert.equal(primary.querySelector('.session-row-title').textContent, second.querySelector('.session-row-title').textContent);
  const svg = second.querySelector('.session-agent-slot svg');
  assert.equal(svg.getAttribute('data-agent'), 'pi');
  assert.equal(svg.getAttribute('aria-label'), 'Pi 2');
  assert.equal(svg.getAttribute('role'), 'img');
  assert.equal(svg.getAttribute('width'), '16');
  assert.equal(svg.querySelector('path').getAttribute('d'), primary.querySelector('.session-agent-slot path').getAttribute('d'));
  assert.equal(primary.querySelector('.rw-agent-number'), null);
  const number = second.querySelector('.rw-agent-number');
  assert.equal(number.textContent, '2');
  assert.equal(number.getAttribute('aria-hidden'), 'true');
});

test('labels adjacent to Pi 2 icons need no repeated ordinal and unknown hosts retain their initials', t => {
  useFakeDom(t);
  const named = agentIcon('Pi 2');
  assert.equal(named.getAttribute('data-agent'), 'pi');
  assert.equal(named.getAttribute('aria-hidden'), 'true');
  assert.equal(named.querySelector('title').textContent, 'Pi 2');
  assert.equal(named.querySelector('.rw-agent-number'), null);
  for (const label of ['Pi 3', 'Pi2', 'Pi 2 Lab', 'Research 2']) {
    const icon = agentIcon(label, 16, { announce: true });
    assert.equal(icon.getAttribute('data-agent'), null);
    assert.equal(icon.querySelector('text').textContent, agentMark(label).initials);
  }
});

test('the filter only references a panel while its controls exist', t => {
  const { root } = useFakeDom(t);
  const store = catalogStore();
  const sidebar = createSidebarView(root, {});
  for (const open of [false, true, true, false]) {
    store.filterPopoverOpen = open;
    sidebar.render(store);
    const button = root.querySelector('#sidebar-filter-btn');
    assert.equal(button.getAttribute('aria-expanded'), String(open));
    assert.equal(button.getAttribute('aria-controls'), open ? 'sidebar-filter' : null);
    assert.equal(root.querySelectorAll('#sidebar-filter').length, Number(open));
  }
});

test('the footer provides direct and quick settings without exposing device or account placeholders', t => {
  const { root } = useFakeDom(t);
  const store = catalogStore();
  store.sseConnected = true;
  const calls = [];
  const sidebar = createSidebarView(root, { onToggleSettings: event => calls.push(event.currentTarget.id) });
  sidebar.render(store);
  const row = root.querySelector('.settings-access');
  const primary = row.querySelector('#settings-btn');
  assert.equal(primary.textContent, '设置');
  assert.equal(row.querySelector('#quick-settings-btn').getAttribute('aria-controls'), 'quick-settings');
  primary.click();
  assert.deepEqual(calls, ['settings-btn']);
  for (const source of ['Windows', '本机 · linux', '远端 · macOS']) {
    store.catalog.environment = source;
    sidebar.render(store);
    assert.equal(root.querySelector('.settings-access'), row);
    assert.equal(row.textContent, '设置');
    assert.equal(root.querySelector('.sidebar-status').textContent, '');
    assert.doesNotMatch(root.querySelector('.sidebar-footer').textContent, /Windows|linux|macOS|账户|登录/);
  }
  store.sseConnected = false;
  sidebar.render(store);
  assert.equal(row.querySelector('[role="status"]').textContent, '正在重连');
  store.sseConnected = true;
  sidebar.render(store);
  assert.equal(row.textContent, '设置');
  assert.equal(row.querySelector('#settings-btn'), primary);
  store.status.gateway = { state: 'error' };
  sidebar.render(store);
  assert.equal(row.querySelector('[role="status"]').textContent, '服务异常');
});

test('sidebar controls group new and search actions while offline status stays readable without management links', t => {
  const { root } = useFakeDom(t);
  const store = catalogStore();
  store.sseConnected = true;
  const sidebar = createSidebarView(root, { onConnections() {} });
  sidebar.render(store);
  assert.ok(root.querySelector('.sidebar-commands #new-session-btn'));
  assert.ok(root.querySelector('.sidebar-commands #search-btn'));
  assert.equal(root.querySelector('#sidebar-agents-btn'), null);
  assert.equal(root.querySelector('button.sidebar-status'), null);
  store.status.agents.pi.connected = false;
  sidebar.render(store);
  assert.equal(root.querySelector('.sidebar-status').textContent, '');
  assert.equal(root.querySelector('.sidebar-notice').textContent, 'Pi 离线');
  store.catalog.hosts = { pi: { state: 'offline' }, codex: { state: 'ready' } };
  sidebar.render(store);
  assert.equal(root.querySelectorAll('.sidebar-notice').length, 1);
  assert.equal(root.querySelector('.sidebar-notice').textContent, 'Pi 离线');
  store.status.agents.pi.connected = true;
  store.catalog.hosts.pi.state = 'ready';
  sidebar.render(store);
  assert.equal(root.querySelector('.sidebar-notice'), null);
});

test('first run offers available setup actions and restores controls when sessions appear', t => {
  const { root } = useFakeDom(t);
  const calls = [];
  const sidebar = createSidebarView(root, {
    onConnections: opener => calls.push(opener.id),
    onToggleDiagnostics: page => calls.push(page),
    onRefresh: () => calls.push('refresh'),
    onNewSession: () => calls.push('new'),
  });
  const store = catalogStore();
  store.status = { workbench: { state: 'ready' }, gateway: { state: 'ready' }, agents: {}, connections: {} };
  store.catalog = { hosts: {}, sessions: [], workspaces: [] };
  sidebar.render(store);
  const start = root.querySelector('#new-session-btn');
  const refresh = root.querySelector('#reload-sessions-btn');
  const search = root.querySelector('#search-btn');
  assert.match(start.textContent, /连接 Agent/);
  assert.equal(start.getAttribute('aria-controls'), 'settings-root');
  assert.ok(!start.disabled && search.hidden && !refresh.hidden);
  assert.ok(root.querySelector('.sidebar-collection').hidden);
  start.click();
  delete store.status.connections;
  sidebar.render(store);
  assert.match(root.querySelector('.sidebar-empty').textContent, /连接 Agent/);
  assert.equal(start.getAttribute('aria-controls'), 'diagnostics-root');
  start.click();
  refresh.click();
  store.status.gateway.state = 'error';
  sidebar.render(store);
  assert.ok(refresh.hidden);
  assert.equal(root.querySelector('.sidebar-empty').textContent, '本机服务不可用，请查看连接诊断。');
  store.status.gateway.state = 'starting';
  sidebar.render(store);
  assert.equal(root.querySelector('.sidebar-empty').textContent, '正在连接本机服务…');
  sidebar.render(catalogStore());
  assert.ok(!search.hidden && refresh.hidden && !root.querySelector('.sidebar-collection').hidden);
  start.click();
  assert.deepEqual(calls, ['new-session-btn', 'overview', 'refresh', 'new']);
});

test('a large live catalog bounds mounted rows while keyboard navigation can reach both ends', t => {
  const { root, doc } = useFakeDom(t);
  const store = catalogStore();
  store.status.ready = store.sseConnected = true;
  store.status.connections = null;
  const source = store.catalog.sessions[0];
  store.catalog.sessions = Array.from({ length: 1500 }, (_, i) => ({
    ...source, title: '测试 ' + i, boundKey: 'key-' + i, nativeHandle: 'handle-' + i, lastActivity: 1500 - i,
  }));
  const calls = [];
  const sidebar = createSidebarView(root, { onSelectSession: item => calls.push(item.boundKey) });
  const scroller = root.querySelector('.sidebar-scroll');
  scroller.clientHeight = 440;
  sidebar.render(store);
  const first = root.querySelector('.session-row');
  assert.ok(root.querySelectorAll('.session-row').length < 40);
  first.focus();
  scroller.dispatchEvent({ type: 'keydown', key: 'End', target: first });
  assert.match(doc.activeElement.textContent, /测试 1499/);
  doc.activeElement.click();
  assert.deepEqual(calls, ['key-1499']);
  assert.ok(root.querySelectorAll('.session-row').length < 40);
  scroller.dispatchEvent({ type: 'keydown', key: 'Home', target: doc.activeElement });
  assert.ok(doc.activeElement.matches('.dir-group-head'));
});

test('catalog refreshes retain focused rows and replace their state, permissions and action targets', t => {
  const { root, doc } = useFakeDom(t);
  const store = catalogStore();
  store.status.ready = store.sseConnected = store.bindingReady = true;
  const first = store.catalog.sessions[0];
  first.hostRef = store.status.agents.pi.hostRef = 'installation';
  store.catalog.sessions = [first];
  store.activeKey = first.boundKey;
  const opened = [];
  const sidebar = createSidebarView(root, { onSelectSession: (item, tab) => opened.push([item.boundKey, tab]) });
  sidebar.render(store);
  const row = root.querySelector('.session-row');
  const more = root.querySelector('.session-more');
  row.focus();
  store.selectingSession = true;
  sidebar.render(store);
  assert.ok(row.isConnected);
  assert.equal(doc.activeElement, row);
  store.selectingSession = false;
  store.activeKey = null;
  store.drafts.rebound = 'draft';
  store.catalog = { ...store.catalog, sessions: [{ ...first, title: '新名称', boundKey: 'rebound', pendingCount: 3 }] };
  sidebar.render(store);
  assert.ok(row.isConnected && more.isConnected);
  assert.equal(row.getAttribute('aria-current'), null);
  assert.match(row.textContent, /新名称待处理3/);
  assert.match(more.getAttribute('aria-label'), /新名称/);
  assert.equal(row.querySelector('.session-draft').getAttribute('aria-label'), '有未发送草稿');
  assert.ok(row.querySelector('.session-draft svg'));
  assert.equal(row.querySelectorAll('.status-dot').length, 1);
  row.click();
  more.click();
  const menu = doc.getElementById('session-actions');
  store.status.agents.pi.connected = false;
  sidebar.render(store);
  assert.ok(row.disabled);
  assert.ok(menu.querySelectorAll('button').every(button => button.disabled));
  row.click();
  store.status.agents.pi.connected = true;
  store.status.agents.pi.hostRef = 'replaced';
  sidebar.render(store);
  assert.ok(row.disabled);
  assert.ok(menu.querySelectorAll('button').every(button => button.disabled));
  store.status.agents.pi.hostRef = first.hostRef;
  sidebar.render(store);
  menu.querySelectorAll('button').find(button => button.textContent === '会话详情').click();
  assert.deepEqual(opened, [['rebound', undefined], ['rebound', 'activity']]);
});

test('wheel scrolling reuses departing rows while the focused session remains pinned', t => {
  const { root, doc } = useFakeDom(t);
  const store = catalogStore();
  store.status.ready = store.sseConnected = store.bindingReady = true;
  const source = store.catalog.sessions[0];
  store.catalog.sessions = Array.from({ length: 200 }, (_, i) => ({
    ...source, title: '会话 ' + i, nativeHandle: 'n' + i, boundKey: 'key-' + i, lastActivity: 200 - i,
  }));
  let frame;
  const previous = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
  t.after(() => {
    if (previous) globalThis.requestAnimationFrame = previous;
    else delete globalThis.requestAnimationFrame;
  });
  const calls = [];
  const sidebar = createSidebarView(root, { onSelectSession: item => calls.push(item.boundKey) });
  const scroll = root.querySelector('.sidebar-scroll');
  scroll.clientHeight = 440;
  sidebar.render(store);
  const old = new Set(root.querySelectorAll('.session-row'));
  const first = root.querySelector('.session-row');
  first.focus();
  scroll.scrollTop = 42 * 34;
  scroll.dispatchEvent({ type: 'scroll' });
  frame();
  assert.equal(doc.activeElement, first);
  assert.equal(first.querySelector('.session-row-title').textContent, '会话 0');
  const entries = root.querySelectorAll('.sidebar-entry');
  const indices = entries.map(node => Number(node.dataset.index));
  assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
  const reused = entries.slice(1).filter(entry => old.has(entry.querySelector('.session-row')));
  assert.ok(reused.length >= 10);
  const entry = reused[0];
  const i = Number(entry.dataset.index);
  assert.equal(entry.getAttribute('aria-posinset'), String(i + 1));
  assert.equal(entry.querySelector('.session-row-title').textContent, '会话 ' + (i - 1));
  first.click();
  entry.querySelector('.session-row').click();
  assert.deepEqual(calls, ['key-0', 'key-' + (i - 1)]);
});

test('text-only streams retain visible nodes and focus while collapsed groups unmount and reload current state', t => {
  const { root, doc } = useFakeDom(t);
  const store = catalogStore();
  store.status.ready = store.sseConnected = true;
  const key = store.activeKey = 'client-pi';
  store.sessions.set(key, { key, host: 'pi', running: true, drafts: [] });
  const sidebar = createSidebarView(root, {
    onToggleGroup: id => {
      if (store.collapsedGroups.has(id)) store.collapsedGroups.delete(id);
      else store.collapsedGroups.add(id);
    },
  });
  sidebar.render(store);
  const current = root.querySelector('.session-row.is-active');
  const group = root.querySelector('.dir-group-head');
  current.focus();
  store.sessions.set(key, { ...store.sessions.get(key), drafts: [{ text: '新的回复' }] });
  sidebar.render(store);
  assert.equal(root.querySelector('.session-row.is-active'), current);
  assert.equal(doc.activeElement, current);
  group.focus();
  group.click();
  assert.equal(root.querySelector('.session-row.is-active'), null);
  assert.equal(doc.activeElement.getAttribute('aria-expanded'), 'false');
  store.sessions.get(key).summary = { count: 2 };
  sidebar.render(store);
  assert.ok(root.querySelector('.dir-group-head .status-dot.is-warn'));
  doc.activeElement.click();
  assert.match(root.querySelector('.session-row.is-active').textContent, /待处理2/);
});

test('the launcher mounts choices only while open and sends the selected host-local workspace ID', t => {
  const { root, doc } = useFakeDom(t);
  const store = catalogStore();
  store.status.ready = store.sseConnected = true;
  store.newWorkspaceKey = 'path:/project/client';
  const calls = [];
  const launcher = createSessionLauncher({ onCreateSession: (...args) => calls.push(args) });
  root.append(launcher.root);
  launcher.render(store);
  const picker = root.querySelector('.launch-folder .workspace-picker');
  const trigger = picker.querySelector('.workspace-trigger');
  assert.equal(root.querySelectorAll('.workspace-option').length, 0);
  trigger.click();
  assert.equal(picker.querySelectorAll('.workspace-option').length, 3);
  const search = picker.querySelector('.workspace-search input');
  assert.notEqual(doc.activeElement, search, 'touch selection must not open the keyboard');
  search.value = 'server';
  search.dispatchEvent({ type: 'input' });
  search.dispatchEvent({ type: 'keydown', isComposing: true, key: 'Enter' });
  assert.equal(store.newWorkspaceKey, 'path:/project/client');
  search.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(store.newWorkspaceKey, 'path:/project/server');
  assert.equal(picker.querySelectorAll('.workspace-option').length, 0);
  const host = root.querySelector('.launch-host[data-host="codex"]');
  host.focus();
  launcher.render(store);
  assert.equal(doc.activeElement, root.querySelector('.launch-host[data-host="codex"]'));
  host.click();
  assert.deepEqual(calls, [['codex', 'shared']]);
});

test('touch Agent selection keeps the first-message drafts separate and never submits IME confirmation', t => {
  const { root, doc } = useFakeDom(t);
  const store = catalogStore();
  store.sseConnected = store.status.ready = store.bindingReady = true;
  store.status.agents.pi.hostRef = 'pi-installation';
  store.status.agents.codex.hostRef = 'codex-installation';
  store.catalog.workspaces[1].canCreate = true;
  store.newWorkspaceKey = 'path:/project/client';
  const calls = [];
  const launcher = createSessionLauncher({ onPickWorkspace: (...args) => calls.push(args) }, { startPage: true });
  root.append(launcher.root);
  launcher.render(store);
  const agent = root.querySelector('.start-controls .workspace-trigger[aria-label="Agent"]');
  const popup = agent.parentElement.querySelector('.workspace-options');
  const input = root.querySelector('.start-input');
  function type(value) {
    input.value = value;
    input.dispatchEvent({ type: 'input' });
  }
  type('给 Pi 的消息');
  input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true });
  input.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229 });
  assert.deepEqual(calls, []);
  agent.click();
  popup.querySelectorAll('.workspace-option')[1].click();
  assert.equal(doc.activeElement, agent);
  assert.equal(input.value, '');
  type('给 Codex 的消息');
  input.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.deepEqual(calls, [['codex', '给 Codex 的消息', 'first']]);
  agent.click();
  popup.querySelectorAll('.workspace-option')[0].click();
  assert.equal(input.value, '给 Pi 的消息');
});
