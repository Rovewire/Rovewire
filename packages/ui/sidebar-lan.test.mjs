import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from './state.js';
import { createSidebarProjection, creationTarget, sidebarDevice } from './sidebar-model.js';
import { createSidebarView } from './sidebar-view.js';
import { useFakeDom } from './test-dom.mjs';

function pairedStore() {
  const store = createStore();
  const remote = { deviceId: 'other', deviceName: '书房电脑', offline: false };
  store.status = {
    ready: true, connections: {},
    lan: {
      local: { id: 'here', name: '办公电脑' },
      peer: { id: 'other', name: '书房电脑', state: 'connected', role: 'controller' },
    },
    agents: {
      pi: { label: 'Pi', connected: true, hostRef: 'first' },
      otherPi: { ...remote, label: 'Pi', connected: true, hostRef: 'second' },
    },
  };
  store.sseConnected = store.bindingReady = true;
  const local = { host: 'pi', hostRef: 'first', workspaceId: 'desk' };
  const peer = { ...remote, host: 'otherPi', hostRef: 'second', workspaceId: 'study' };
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
    assert.equal(sidebarDevice(item, store.status).offline, state !== 'connected');
    assert.equal(sidebarDevice(store.catalog.sessions[0], store.status).offline, false);
  }
  store.status.lan.peer.name = '新名称';
  assert.notEqual(project(store, 'recent'), previous);
  assert.equal(sidebarDevice(item, store.status).name, '新名称');
  store.status.lan.peer.id = 'replacement';
  assert.deepEqual(sidebarDevice(item, store.status), { remote: true, name: '书房电脑', offline: true });
  assert.equal(project(store, 'recent', null, 'peer').rows.length, 0);
  assert.deepEqual(sidebarDevice({}, {}), { remote: false, name: '本机', offline: false });
});

test('a cached create grant cannot reopen an offline workspace or Agent', () => {
  const store = pairedStore();
  const { groups, directories } = createSidebarProjection()(store, 'workspace', null, 'peer');
  const hosts = new Map([['otherPi', { host: 'otherPi', connected: true }]]);
  const target = () => creationTarget(groups[0], directories, hosts, 'pi');
  assert.deepEqual(target(), { host: 'otherPi', workspaceId: 'study' });
  hosts.get('otherPi').offline = true;
  assert.equal(target(), null);
  hosts.get('otherPi').offline = false;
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
  store.catalog.hosts = { pi: { hasMore: true, next: 'one' }, otherPi: { hasMore: true, next: 'two' } };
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
  assert.ok(find('[data-page-host="otherPi"]'));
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

test('a peer going offline revokes live actions in place and permits only available cached sessions', t => {
  const store = pairedStore();
  const opened = [], created = [];
  const { doc, render, find } = mountSidebar(t, store, {
    onCreateSession: (...args) => created.push(args),
    onSelectSession: (item, tab) => opened.push([item.boundKey, item.offline, tab]),
  });
  const remote = find('.session-row[data-host="otherPi"]');
  const more = remote.closest('.session-item').querySelector('.session-more');
  const create = () => find('.dir-device').closest('.dir-group').querySelector('.workspace-create');
  const menu = doc.getElementById('session-actions');
  const action = label => menu.querySelectorAll('button').find(button => button.textContent === label);
  create().click();
  assert.deepEqual(created, [['otherPi', 'study']]);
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
