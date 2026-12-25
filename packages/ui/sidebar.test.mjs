import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleRange } from './sidebar-list.js';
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
