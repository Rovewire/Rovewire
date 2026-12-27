import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, getHostEntries, sessionDevice } from './state.js';
import {
  createSidebarProjection, creationTarget, getSidebarGrouping, setSidebarGrouping,
  sidebarCatalogDepth, sidebarPositionKey, sidebarViewKey,
} from './sidebar-model.js';
import { createSidebarView } from './sidebar-view.js';
import { createCatalogOpen } from './session-recovery.js';
import { useFakeDom } from './test-dom.mjs';

const peerHost = 'lan-0123456789abcdef-pi';

function pairedStore() {
  const store = createStore();
  const remote = { deviceId: 'other', deviceName: '书房电脑', offline: false, agentId: 'pi',
    host: peerHost, hostRef: 'lan-0123456789abcdef-second' };
  store.status = {
    ready: true, connections: {},
    lan: {
      local: { id: 'here', name: '办公电脑' },
      peer: { id: 'other', name: '书房电脑', state: 'connected', role: 'controller',
        workspaces: [{ id: 'shared', name: 'client' }] },
    },
    agents: {
      pi: { label: 'Pi', connected: true, hostRef: 'first' },
      [peerHost]: { ...remote, label: 'Pi', connected: true, shares: [{ workspaceId: 'study', shareId: 'shared' }] },
    },
  };
  store.sseConnected = store.bindingReady = true;
  const local = { host: 'pi', hostRef: 'first', workspaceId: 'desk' };
  const peer = { ...remote, workspaceId: 'study', shareId: 'shared' };
  store.catalog = {
    workspaces: [
      { ...local, path: '/desk/client', canCreate: true },
      { ...peer, path: '/study/client', canCreate: true },
    ],
    sessions: [
      { ...local, title: '整理需求', boundKey: 'a', lastActivity: 32, mode: 'read' },
      { ...peer, title: '修复问题', boundKey: 'b', lastActivity: 32, running: true },
      { ...local, title: '更新文档', boundKey: 'c', lastActivity: 20, pendingCount: 2 },
      { ...peer, title: '验证结果', boundKey: 'd', lastActivity: 50, catalogState: 'idle' },
    ],
  };
  return store;
}

test('recents merge workspaces by effective activity, independent of task priority and old inactive snapshots', () => {
  const store = pairedStore();
  const project = createSidebarProjection();
  const keys = () => project(store, 'recent').rows.map(row => row.item.boundKey);
  store.sessions.set('d', { key: 'd', lastActivity: 1 });
  assert.deepEqual(keys(), ['d', 'a', 'b', 'c']);
  store.activeKey = 'c';
  const active = { key: 'c', lastActivity: 60, running: true };
  store.sessions.set('c', active);
  assert.deepEqual(keys(), ['c', 'd', 'a', 'b']);
  active.lastActivity = 32;
  assert.deepEqual(keys(), ['d', 'a', 'b', 'c']);
  store.catalog.sessions.push(
    { host: 'pi', boundKey: 'e', lastActivity: -1 },
    { host: 'pi', boundKey: 'f', lastActivity: 'invalid', running: true },
    { host: 'pi', boundKey: 'g', lastActivity: 45 },
  );
  assert.deepEqual(keys(), ['d', 'g', 'a', 'b', 'c', 'e', 'f']);
  assert.equal(project(store, 'recent').rows[1].workspace, '通用会话');
  assert.equal(store.catalog.sessions.at(-2).lastActivity, 'invalid');
});

test('device scope precedes counts and filters, including search, unassigned sessions and empty directories', () => {
  const store = pairedStore();
  store.catalog.sessions.push({ host: 'pi', deviceId: 'here', boundKey: 'loose' });
  store.catalog.workspaces.push({ host: 'pi', workspaceId: 'box', path: '/desk/empty', canCreate: true });
  const project = createSidebarProjection();
  const local = project(store, 'workspace', null, 'local');
  assert.deepEqual(local.counts, { all: 3, running: 0, awaiting: 1 });
  assert.ok(local.groups.some(group => group.name === 'empty'));
  assert.ok(local.groups.some(group => group.isGeneral));
  store.statusFilter = 'running';
  const remote = project(store, 'recent', null, 'peer');
  assert.deepEqual(remote.counts, { all: 2, running: 1, awaiting: 0 });
  assert.deepEqual(remote.rows.map(row => row.item.boundKey), ['b']);
  assert.equal(remote.directories.size, 1);
  store.hostFilter = 'pi';
  assert.equal(project(store, 'workspace', '结果', 'local').counts.all, 0);
  assert.equal(project(store, 'workspace', '结果', 'peer').counts.all, 1);
});

test('live device status invalidates projections without scanning the catalog on text-only updates', () => {
  const store = pairedStore();
  const project = createSidebarProjection();
  const item = store.catalog.sessions[1];
  let reads = 0;
  store.catalog.sessions = new Proxy(store.catalog.sessions, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  store.sessions.set('b', { key: 'b', rows: [] });
  let previous = project(store, 'recent');
  reads = 0;
  store.sessions.get('b').rows.push({ kind: 'text', text: '增量' });
  assert.equal(project(store, 'recent'), previous);
  assert.equal(reads, 0);
  for (const state of ['retrying', 'exhausted', 'paused', 'disconnected', 'connected']) {
    store.status.lan.peer.state = state;
    const current = project(store, 'recent');
    assert.notEqual(current, previous);
    previous = current;
    assert.equal(sessionDevice(item, store.status).offline, state !== 'connected');
    assert.equal(sessionDevice(store.catalog.sessions[0], store.status).offline, false);
  }
  store.status.lan.peer.name = '新名称';
  assert.notEqual(project(store, 'recent'), previous);
  assert.equal(sessionDevice(item, store.status).name, '新名称');
  store.status.lan.peer.id = 'replacement';
  assert.deepEqual(sessionDevice(item, store.status), { remote: true, name: '书房电脑', offline: true });
  assert.equal(project(store, 'recent', null, 'peer').rows.length, 0);
  assert.deepEqual(sessionDevice({}, {}), { remote: false, name: '本机', offline: false });
});

test('a cached create grant cannot reopen an offline workspace or Agent', () => {
  const store = pairedStore();
  const { groups, directories } = createSidebarProjection()(store, 'workspace', null, 'peer');
  const hosts = new Map(getHostEntries(store.status).map(host => [host.host, host]));
  const target = () => creationTarget(groups[0], directories, hosts, 'pi');
  assert.deepEqual(target(), { host: peerHost, workspaceId: 'study' });
  hosts.get(peerHost).offline = true;
  assert.equal(target(), null);
  hosts.get(peerHost).offline = false;
  directories.get(groups[0].groupKey).offline = true;
  assert.equal(target(), null);
});

function mountSidebar(t, store, callbacks = {}) {
  const { root, doc } = useFakeDom(t);
  const sidebar = createSidebarView(root, {
    onFilterChange(filter) {
      Object.assign(store, filter, { filterPopoverOpen: false });
      sidebar.render(store);
    },
    onToggleGroup(id) {
      if (store.collapsedGroups.has(id)) store.collapsedGroups.delete(id);
      else store.collapsedGroups.add(id);
    },
    ...callbacks,
  });
  const render = () => sidebar.render(store);
  render();
  const dialog = doc.getElementById('session-search');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.dispatchEvent({ type: 'close' }); };
  return { root, doc, dialog, render, find: selector => root.querySelector(selector) };
}

test('the device picker scopes status counts, search, pagination and a conflicting Agent selection', t => {
  const store = pairedStore();
  store.catalog.hosts = { pi: { hasMore: true, next: 'one' }, [peerHost]: { hasMore: true, next: 'two' } };
  store.filterPopoverOpen = true;
  store.hostFilter = 'pi';
  const { root, dialog, render, find } = mountSidebar(t, store);
  const option = find('[data-device-filter="peer"]');
  assert.equal(option.textContent, '书房电脑');
  option.click();
  assert.equal(store.hostFilter, '');
  assert.equal(root.querySelectorAll('.dir-group-head').length, 1);
  assert.equal(find('.dir-device').textContent, '· 书房电脑');
  assert.equal(find('.activity-shortcuts').textContent, '运行中 1');
  assert.ok(find(`[data-page-host="${peerHost}"]`));
  assert.equal(find('[data-page-host="pi"]'), null);
  find('#search-btn').click();
  assert.equal(dialog.querySelectorAll('.session-row').length, 2);
  assert.match(dialog.querySelector('.search-summary').textContent, /书房电脑.*2 个会话/);
  assert.equal(dialog.querySelector('.search-folder .dir-device').textContent, '· 书房电脑');
  assert.equal(dialog.querySelector('[data-page-host="pi"]'), null);
  const input = dialog.querySelector('input');
  input.value = '修复';
  input.dispatchEvent({ type: 'input' });
  assert.equal(dialog.querySelectorAll('.session-row').length, 1);
  store.status.lan.peer.name = '书房新名称';
  render();
  assert.equal(find('.dir-device').textContent, '· 书房新名称');
  assert.match(dialog.querySelector('.search-summary').textContent, /书房新名称.*1 个会话/);
  dialog.close();
  find('.active-host-filter').click();
  assert.equal(root.querySelectorAll('.dir-group-head').length, 2);
  assert.equal(root.querySelectorAll('.dir-device').length, 1);
  assert.doesNotMatch(root.textContent, /在线/);
  store.filterPopoverOpen = true;
  render();
  find('[data-device-filter="local"]').click();
  assert.equal(find('.dir-device'), null);
  assert.equal(root.querySelectorAll('.session-row').length, 2);
  delete store.status.lan;
  store.filterPopoverOpen = true;
  render();
  assert.equal(find('[data-device-filter]'), null);
  assert.equal(find('.active-host-filter'), null);
});

test('removing or replacing a peer clears its Agent filter in both views but going offline keeps it', t => {
  const store = pairedStore();
  store.filterPopoverOpen = true;
  const { root, find, render } = mountSidebar(t, store);
  find('[data-device-filter="peer"]').click();
  store.filterPopoverOpen = true;
  render();
  find(`[data-host-filter="${peerHost}"]`).click();
  find('[data-sidebar-view="recent"]').click();
  store.status.lan.peer.state = 'retrying';
  render();
  assert.equal(store.hostFilter, peerHost);
  assert.equal(root.querySelectorAll('.active-host-filter').length, 2);

  const peer = store.status.lan.peer;
  delete store.status.lan.peer;
  delete store.status.agents[peerHost];
  store.catalog.sessions = store.catalog.sessions.filter(row => !row.deviceId);
  store.catalog.workspaces = store.catalog.workspaces.filter(row => !row.deviceId);
  render();
  assert.equal(store.hostFilter, '');
  assert.equal(find('.active-host-filter'), null);
  for (const view of ['recent', 'workspace']) {
    find(`[data-sidebar-view="${view}"]`).click();
    assert.equal(root.querySelectorAll('.session-row[data-host="pi"]').length, 2);
  }

  store.hostFilter = 'pi';
  store.status.lan.peer = peer;
  render();
  assert.equal(store.hostFilter, 'pi');
  store.hostFilter = peerHost;
  store.status.lan.peer = { ...peer, id: 'another' };
  render();
  assert.equal(store.hostFilter, '');
  store.hostFilter = 'pi';
  delete store.status.lan.peer;
  render();
  assert.equal(store.hostFilter, 'pi');
});

test('filter focus and scrolling follow the same option and section as devices appear or disappear', t => {
  const store = pairedStore();
  store.filterPopoverOpen = true;
  const { doc, find, render } = mountSidebar(t, store);
  const peer = store.status.lan.peer;
  find('[data-device-filter="peer"]').focus();
  delete store.status.lan.peer;
  render();
  assert.equal(doc.activeElement.id, 'sidebar-filter-btn');

  const local = () => find('[data-host-filter="pi"]');
  local().focus();
  local().closest('.filter-options').scrollTop = 46;
  store.status.lan.peer = peer;
  render();
  assert.ok(doc.activeElement === local());
  assert.equal(local().closest('.filter-options').scrollTop, 46);
  assert.equal(find('[data-grouping]').closest('.filter-options').scrollTop, 0);

  find('[data-host-filter=""]').focus();
  delete store.status.lan.peer;
  render();
  assert.ok(doc.activeElement === find('[data-host-filter=""]'));
  find('#refresh-catalog-btn').focus();
  store.status.lan.peer = peer;
  render();
  assert.equal(doc.activeElement.id, 'refresh-catalog-btn');
  find('[data-device-filter="peer"]').focus();
  store.status.lan.peer = { ...peer, id: 'replacement' };
  render();
  assert.equal(doc.activeElement.id, 'sidebar-filter-btn');
});

test('paging, loading and retry identify the device for same-name Agents in both views and search', t => {
  const store = pairedStore();
  store.catalog.hosts = { pi: { hasMore: true, next: 'local' }, [peerHost]: { hasMore: true, next: 'remote' } };
  const requests = [];
  const { root, dialog, find, render } = mountSidebar(t, store, {
    onLoadMore: (...args) => requests.push(args),
    onRefresh: () => requests.push('refresh'),
  });
  const page = (area, host) => area.querySelector(`[data-page-host="${host}"]`);
  for (const view of ['workspace', 'recent']) {
    find(`[data-sidebar-view="${view}"]`).click();
    assert.match(page(root, 'pi').textContent, /本机/);
    assert.match(page(root, peerHost).textContent, /书房电脑/);
  }
  page(root, 'pi').click();
  find('#search-btn').click();
  page(dialog, peerHost).click();
  store.catalogPages = new Map([[peerHost, 'loading']]);
  render();
  assert.match(page(dialog, peerHost).textContent, /正在加载.*书房电脑/);
  page(dialog, peerHost).click();
  store.catalogPages.set(peerHost, 'error');
  store.catalog.hosts.pi.state = 'error';
  store.status.lan.peer.name = '工作室' + '长名称'.repeat(20);
  render();
  for (const area of [root, dialog]) {
    assert.match(page(area, 'pi').textContent, /重试加载.*本机/);
    const retry = page(area, peerHost);
    assert.match(retry.textContent, /重试.*工作室/);
    assert.ok(retry.getAttribute('aria-label').includes(store.status.lan.peer.name));
    assert.doesNotMatch(retry.textContent, /lan-|remote/);
  }
  page(dialog, 'pi').click();
  page(dialog, peerHost).click();
  assert.deepEqual(requests, [['pi', 'local'], [peerHost, 'remote'], 'refresh', [peerHost, 'remote']]);
});

test('a peer going offline revokes live actions in place and permits only available cached sessions', t => {
  const store = pairedStore();
  store.catalog.sessions[1].lastActivity = 60;
  const opened = [], created = [];
  const { doc, render, find } = mountSidebar(t, store, {
    onCreateSession: (...args) => created.push(args),
    onSelectSession: (item, tab) => opened.push([item.boundKey, item.offline, tab]),
  });
  const remote = find(`.session-row[data-host="${peerHost}"]`);
  const more = remote.closest('.session-item').querySelector('.session-more');
  const create = () => find('.dir-device').closest('.dir-group').querySelector('.workspace-create');
  const menu = doc.getElementById('session-actions');
  const action = label => menu.querySelectorAll('button').find(button => button.textContent === label);
  create().click();
  assert.deepEqual(created, [[peerHost, 'study']]);
  more.click();
  assert.equal(action('文件收发箱').disabled, false);
  const staleCreate = action('在此目录新建会话');
  store.status.lan.peer.state = 'retrying';
  render();
  assert.ok(remote.isConnected && more.isConnected && menu.popoverOpen);
  assert.ok(remote.disabled && remote.classList.contains('is-offline'));
  assert.ok(create().disabled);
  assert.ok(menu.querySelectorAll('button').every(button => button.disabled));
  assert.equal(action('在此目录新建会话'), undefined);
  remote.click();
  assert.deepEqual(opened, []);
  store.sessions.set('b', { ...store.catalog.sessions[1], key: 'b', rows: [] });
  render();
  assert.equal(remote.disabled, false);
  assert.ok(action('文件收发箱').disabled);
  action('查看只读快照').click();
  remote.click();
  assert.deepEqual(opened, [['b', true, undefined], ['b', true, undefined]]);
  staleCreate.click();
  assert.equal(created.length, 1);
  assert.equal(store.catalog.sessions[1].offline, false);
  store.sessions.delete('b');
  render();
  assert.ok(remote.disabled);
  store.status.lan.peer.state = 'connected';
  render();
  assert.ok(remote.isConnected && !remote.disabled && !remote.classList.contains('is-offline'));
  assert.ok(!create().disabled);
  remote.click();
  assert.deepEqual(opened.at(-1), ['b', false, undefined]);
});

function preferences(t, initial = {}) {
  const saved = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  return saved;
}

test('recents keep time, task, draft, device and accessible avatar together while workspace folds stay independent', t => {
  const saved = preferences(t);
  const store = pairedStore();
  store.drafts.b = '未发送';
  store.status.agents[peerHost].label = 'Codex';
  const { root, doc, find, render } = mountSidebar(t, store);
  const recent = find('[data-sidebar-view="recent"]');
  const workspace = find('[data-sidebar-view="workspace"]');
  assert.equal(workspace.getAttribute('aria-pressed'), 'true');
  find('.dir-device').closest('.dir-group-head').click();
  assert.equal(find(`.session-row[data-host="${peerHost}"]`), null);
  find('.sidebar-views').dispatchEvent({ type: 'keydown', target: workspace, key: 'ArrowRight' });
  assert.equal(doc.activeElement, recent);
  assert.equal(recent.getAttribute('aria-pressed'), 'true');
  assert.equal(JSON.parse(saved.get(sidebarViewKey)), 'recent');
  assert.equal(find('.sidebar-list').dataset.view, 'recent');
  assert.equal(find('.dir-group'), null);
  const titles = () => root.querySelectorAll('.session-row-title').map(node => node.textContent);
  assert.deepEqual(titles(), ['验证结果', '整理需求', '修复问题', '更新文档']);
  const running = find('.session-signals .is-running').closest('.session-row');
  const avatar = running.querySelector('.session-agent-slot svg');
  assert.equal(avatar.getAttribute('aria-label'), 'Codex');
  assert.equal(avatar.getAttribute('width'), '30');
  assert.ok(avatar.querySelector('path'));
  assert.match(running.querySelector('.session-location').textContent, /^书房电脑 \/ client/);
  assert.equal(running.querySelector('.session-time').dataset.time, '32');
  assert.ok(running.querySelector('.session-signals .session-draft'));
  assert.match(find('.session-row[data-host="pi"] .session-location').textContent, /^本机 \/ client/);
  assert.equal(find('.session-signals .trailing-count').textContent, '2');
  delete store.drafts.b;
  store.status.lan.peer.name = '新名称';
  render();
  assert.ok(running.isConnected && avatar.isConnected);
  assert.match(running.querySelector('.session-location').textContent, /^新名称 \/ /);
  assert.equal(running.querySelector('.session-draft'), null);
  find('#search-btn').click();
  const results = doc.getElementById('session-search');
  assert.ok(results.querySelector('.search-folder'));
  assert.equal(results.querySelector('.session-location'), null);
  results.close();
  workspace.click();
  assert.equal(find('.sidebar-list').dataset.view, 'workspace');
  assert.equal(find('.dir-device').closest('.dir-group-head').getAttribute('aria-expanded'), 'false');
  assert.equal(find('.session-location'), null);
  assert.equal(find('.session-agent-slot svg').getAttribute('width'), '16');
});

test('the view preference cannot replace a nested grouping and its links back to the right directory', t => {
  const saved = preferences(t);
  const store = pairedStore();
  const calls = [];
  const { find, render } = mountSidebar(t, store, { onCreateSession: (...args) => calls.push(args) });
  window.dispatchEvent = () => {};
  const previous = getSidebarGrouping();
  try {
    setSidebarGrouping('agent-workspace');
    render();
    assert.equal(find('.dir-device').closest('.sidebar-entry').dataset.depth, '1');
    find('[data-sidebar-view="recent"]').click();
    find('[data-sidebar-view="workspace"]').click();
    assert.equal(getSidebarGrouping(), 'agent-workspace');
    assert.equal(JSON.parse(saved.get('rw_sidebar_grouping_v1')), 'agent-workspace');
    find('.dir-device').closest('.dir-group').querySelector('.workspace-create').click();
    assert.deepEqual(calls, [[peerHost, 'study']]);
    find('[data-sidebar-view="recent"]').click();
    store.filterPopoverOpen = true;
    render();
    find('[data-grouping="workspace-agent"]').click();
    assert.equal(find('.sidebar-list').dataset.view, 'workspace');
    assert.equal(find('.dir-device').closest('.sidebar-entry').dataset.depth, '0');
    assert.equal(getSidebarGrouping(), 'workspace-agent');
  } finally {
    setSidebarGrouping(previous);
  }
});

test('a large recent list restores a separate fractional position, pins focus and recycles rows across scrolls', t => {
  const saved = preferences(t, { [sidebarViewKey]: 'recent', [sidebarPositionKey]: { recent: 40.5, depth: 150 } });
  assert.equal(sidebarCatalogDepth(), 150);
  const store = pairedStore();
  const source = store.catalog.sessions[0];
  const sessions = store.catalog.sessions = Array.from({ length: 1500 }, (_, i) => ({
    ...source, mode: 'continue', title: '会话 ' + i, boundKey: 'key-' + i, lastActivity: 1500 - i,
  }));
  const calls = [];
  let frame;
  const previous = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
  t.after(() => {
    if (previous) globalThis.requestAnimationFrame = previous;
    else delete globalThis.requestAnimationFrame;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, doc, find, render } = mountSidebar(t, store, { onSelectSession: item => calls.push(item.boundKey) });
  const scroll = find('.sidebar-scroll');
  const list = find('.sidebar-list');
  scroll.clientHeight = 440;
  Object.defineProperty(list, 'offsetHeight', {
    get() { return Number(list.style.height.match(/\d+/)[0]) * (list.dataset.view === 'recent' ? 56 : 32); },
  });
  const move = offset => {
    scroll.scrollTop = offset;
    scroll.dispatchEvent({ type: 'scroll' });
    frame();
  };
  move(51.5 * 56);
  const old = new Set(root.querySelectorAll('.session-row'));
  assert.ok(old.size < 30);
  const first = find('.session-row');
  first.focus();
  move(121 * 56);
  assert.equal(doc.activeElement, first);
  const recycled = root.querySelectorAll('.session-row').filter(row => row !== first && old.has(row));
  assert.ok(recycled.length >= 10);
  const row = recycled[0];
  row.click();
  assert.deepEqual(calls, ['key-' + row.closest('.sidebar-entry').dataset.index]);
  scroll.dispatchEvent({ type: 'keydown', key: 'End', target: row });
  assert.match(doc.activeElement.textContent, /会话 1499/);
  scroll.dispatchEvent({ type: 'keydown', key: 'Home', target: doc.activeElement });
  assert.match(doc.activeElement.textContent, /会话 0/);
  move(70.25 * 56);
  find('[data-sidebar-view="workspace"]').click();
  assert.equal(scroll.scrollTop, 0);
  move(120.5 * 32);
  find('[data-sidebar-view="recent"]').click();
  assert.equal(scroll.scrollTop, 70.25 * 56);
  assert.equal(JSON.parse(saved.get(sidebarPositionKey)).workspace, 120.5);
  assert.doesNotMatch([...saved.values()].join(''), /key-|lan-|study|书房电脑/);
  store.catalog.sessions = [{ ...sessions[300], lastActivity: 2000 }, ...sessions.filter((_, i) => i !== 300)];
  render();
  assert.equal(scroll.scrollTop, 71.25 * 56);
  assert.ok(root.querySelectorAll('.session-row').length < 30);
  find('[data-sidebar-view="workspace"]').click();
  assert.equal(scroll.scrollTop, 120.5 * 32);
});

test('a long Pi title, menu, draft and task leave the recent timestamp intact across refreshes', t => {
  preferences(t, { [sidebarViewKey]: 'recent' });
  let now = Date.UTC(2026, 0, 2, 12);
  t.mock.method(Date, 'now', () => now);
  const store = pairedStore();
  const session = store.catalog.sessions[1];
  const timestamp = now - 180000;
  session.lastActivity = String(timestamp);
  session.title = '检查项目变更'.repeat(100);
  store.activeKey = session.boundKey;
  const snapshot = { ...session, key: session.boundKey, lastActivity: 'unknown' };
  store.sessions.set(snapshot.key, snapshot);
  store.drafts[snapshot.key] = '下一轮';
  const { find, doc, render } = mountSidebar(t, store);
  const row = find('.session-row');
  const time = row.querySelector('.session-time');
  assert.equal(row.querySelector('.session-row-title').textContent, session.title);
  assert.equal(time.textContent, '3m');
  assert.equal(time.dataset.time, String(timestamp));
  assert.equal(time.parentNode, row);
  assert.ok(row.querySelector('.session-signals .is-running'));
  assert.ok(row.querySelector('.session-signals .session-draft'));
  row.focus();
  row.closest('.session-item').querySelector('.session-more').click();
  assert.equal(doc.getElementById('session-actions').popoverOpen, true);
  now += 60000;
  render();
  assert.equal(time.textContent, '4m');
  snapshot.lastActivity = now;
  snapshot.summary = { count: 2 };
  render();
  assert.equal(row.querySelector('.session-time'), time);
  assert.equal(time.textContent, '刚刚');
  assert.equal(row.querySelector('.session-signals .trailing-count').textContent, '2');
  store.status.lan.peer.state = 'retrying';
  render();
  assert.equal(time.textContent, '刚刚');
  assert.equal(row.querySelector('.session-signals .session-readonly-tag').textContent, '离线');
});

test('when catalog time is absent only the matching snapshot supplies a time, without reviving a stale task', t => {
  preferences(t, { [sidebarViewKey]: 'recent' });
  const store = pairedStore();
  const session = store.catalog.sessions[3];
  session.lastActivity = 0;
  const snapshot = { ...session, key: session.boundKey, running: true, lastActivity: Date.now() };
  store.sessions.set(snapshot.key, snapshot);
  const { find, render } = mountSidebar(t, store);
  assert.equal(find('.session-row-title').textContent, session.title);
  assert.equal(find('.session-row').querySelector('.session-time').textContent, '刚刚');
  assert.equal(find('.session-row').querySelector('.is-running'), null);
  store.catalog.sessions = [{ ...session, shareId: 'other' }];
  render();
  assert.equal(find('.session-time'), null);
  assert.equal(find('.session-row').disabled, true);
});

test('keyboard and pointer menus follow the same recent session through reordering and return focus on Escape', t => {
  preferences(t, { [sidebarViewKey]: 'recent' });
  const store = pairedStore();
  const calls = [];
  const { doc, find, render } = mountSidebar(t, store, {
    onSelectSession: (item, tab) => calls.push([item.boundKey, tab]),
  });
  const menu = doc.getElementById('session-actions');
  const row = find('.session-row');
  row.focus();
  row.closest('.session-item').dispatchEvent({ type: 'keydown', target: row, key: 'F10', shiftKey: true });
  assert.ok(menu.popoverOpen);
  menu.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(doc.activeElement, row);
  row.closest('.session-item').dispatchEvent({ type: 'contextmenu', target: row, clientX: 62, clientY: 140 });
  assert.equal(menu.style.left, '62px');
  store.catalog.sessions = store.catalog.sessions.map(item => item.boundKey === 'd' ? { ...item, lastActivity: 5 } : item);
  render();
  assert.ok(menu.popoverOpen);
  assert.match(find('.session-more[aria-expanded="true"]').getAttribute('aria-label'), /验证结果/);
  menu.querySelectorAll('button').find(button => button.textContent === '会话详情').click();
  assert.deepEqual(calls, [['d', 'activity']]);
});

test('search Enter skips unavailable rows and opens the first cached peer snapshot read-only', t => {
  const store = pairedStore();
  store.catalog.sessions[1].lastActivity = 60;
  store.status.lan.peer.state = 'paused';
  store.sessions.set('d', { ...store.catalog.sessions[3], key: 'd', rows: [] });
  store.filterPopoverOpen = true;
  const calls = [];
  const { dialog, find } = mountSidebar(t, store, {
    onSelectSession: item => calls.push([item.boundKey, item.offline]),
  });
  find('[data-device-filter="peer"]').click();
  find('#search-btn').click();
  const input = dialog.querySelector('input');
  assert.ok(dialog.querySelector('.session-row').disabled);
  dialog.dispatchEvent({ type: 'keydown', target: input, key: 'Enter', isComposing: true });
  assert.deepEqual(calls, []);
  dialog.dispatchEvent({ type: 'keydown', target: input, key: 'Enter' });
  assert.deepEqual(calls, [['d', true]]);
  assert.equal(dialog.open, false);
});

test('revoking a share invalidates open menus and its cached binding before another grant can reuse the workspace', async t => {
  const store = pairedStore();
  const item = store.catalog.sessions[1];
  const snapshot = { ...item, key: item.boundKey, rows: [] };
  store.sessions.set(snapshot.key, snapshot);
  store.drafts[snapshot.key] = '未发消息';
  store.catalog.sessions = [item];
  const opened = [];
  const { doc, render, find } = mountSidebar(t, store, {
    onCreateSession: () => assert.fail('the old menu cannot create under a replacement grant'),
    onSelectSession: row => opened.push(createCatalogOpen(store, {}, row)),
  });
  const menu = doc.getElementById('session-actions');
  const plus = find('.dir-device').closest('.dir-group').querySelector('.workspace-create');
  find('.session-more').click();
  const create = menu.querySelectorAll('button').find(button => button.textContent === '在此目录新建会话');
  store.status.lan.peer.workspaces = [];
  plus.click();
  create.click();
  store.status.lan.peer.workspaces = [{ id: item.shareId, name: '客户端' }];
  store.status.lan.peer.state = 'paused';
  render();
  find('.session-row').click();
  assert.equal((await opened[0]()).session, snapshot, 'the real open path needs no network transport');
  find('.session-more').click();
  assert.equal(menu.popoverOpen, true);
  store.status.lan.peer.workspaces[0].id = 'replacement';
  store.status.agents[peerHost].shares[0].shareId = 'replacement';
  store.catalog.workspaces[1].shareId = 'replacement';
  store.catalog.sessions = [{ ...item, shareId: 'replacement' }];
  render();
  assert.equal(menu.popoverOpen, false);
  assert.equal(find('.session-row').disabled, true);
  assert.equal(find('.session-draft'), null);
  assert.equal(store.drafts[snapshot.key], '未发消息');
  await assert.rejects(opened[0], /快照/);
  store.sessions.set(snapshot.key, { ...snapshot, shareId: 'replacement' });
  render();
  assert.equal(find('.session-row').disabled, false);
});

test('offline catalog rows without handles stay distinct and cannot open a guessed binding', t => {
  const store = pairedStore();
  store.status.lan.peer.state = 'disconnected';
  store.catalog.sessions = store.catalog.sessions.filter(item => item.host === peerHost)
    .map(({ boundKey, ...item }) => ({ ...item, offline: true, mode: 'read' }));
  const { doc, root, render } = mountSidebar(t, store, {
    onSelectSession: () => assert.fail('a title is not an addressable session'),
  });
  const items = root.querySelectorAll('.session-item');
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.ok(item.querySelector('.session-row').disabled);
    item.querySelector('.session-row').click();
  }
  items[1].querySelector('.session-more').click();
  store.catalog = { ...store.catalog };
  render();
  assert.ok(doc.getElementById('session-actions').querySelectorAll('button').every(button => button.disabled));
  assert.equal(items[1].querySelector('.session-more').getAttribute('aria-expanded'), 'true');
  assert.ok(items[1].isConnected);
});
