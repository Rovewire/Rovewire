import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from './state.js';
import { createSidebarProjection, creationTarget, sidebarDevice } from './sidebar-model.js';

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
