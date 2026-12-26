import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogPages } from './catalog-pages.js';
import { createSessionRecovery } from './session-recovery.js';
import { retainsAccess } from './session-refresh.js';
import {
  addedWorkspaceKey, catalogSession, createStore, firstDraftKey, firstMessageTarget,
  getHostEntries, groupSessionsByWorkspace, hasRemoteWorkspaceAccess, hostLabel, isRemoteHost,
  launchTarget, resolveWorkspaceGroupKey, resolveWorkspaceName, restoreEvictedDraft, sessionDevice,
  watchCatalogSelection, workspaceChoices, workspaceParent,
} from './state.js';

const prefix = 'lan-0123456789abcdef-';
const host = prefix + 'pi';
const device = { deviceId: 'study', deviceName: '书房电脑', offline: false };
const scope = { ...device, host, hostRef: prefix + 'one', agentId: 'pi', workspaceId: 'local', shareId: 'project' };

function fixture() {
  const store = createStore();
  const peer = { id: 'study', name: '书房电脑', role: 'controller', state: 'connected',
    workspaces: [{ id: 'project', name: '客户端' }] };
  const agent = { ...device, host, hostRef: scope.hostRef, agentId: 'pi', label: 'Pi',
    shares: [{ workspaceId: 'local', shareId: 'project' }], connected: true };
  const local = { host: 'pi', hostRef: 'one', workspaceId: 'local', label: 'Pi', connected: true };
  const localWorkspace = { ...local, label: '客户端', canRead: true, canContinue: true, canCreate: true };
  const workspace = { ...scope, groupId: prefix + 'project', label: '客户端',
    canRead: true, canContinue: true, canCreate: true };
  const session = { ...scope, nativeHandle: 'native', key: prefix + 'old', mode: 'continue', title: '远端任务' };
  store.status = {
    instance: 'service', ready: true, agents: { pi: local, [host]: agent },
    connections: { directories: [] }, lan: { local: { id: 'office', name: '办公电脑' }, peer },
  };
  store.sseConnected = store.bindingReady = true;
  store.catalog = {
    hosts: { pi: { state: 'ready', hostRef: local.hostRef }, [host]: { state: 'ready', hostRef: scope.hostRef } },
    workspaces: [localWorkspace, workspace],
    sessions: [
      { ...local, nativeHandle: 'native', boundKey: 'old', title: '本地任务', mode: 'continue' },
      { ...session, boundKey: session.key, running: true },
    ],
  };
  const entries = () => getHostEntries(store.status, store.catalog);
  const entry = () => entries().find(item => item.host === host);
  const choice = () => workspaceChoices(store.catalog.workspaces).find(dir => dir.byHost.has(host));
  const project = (options = {}) => groupSessionsByWorkspace(store.catalog.sessions, store.catalog.workspaces,
    { status: store.status, drafts: store.drafts, ...options });
  return { store, agent, peer, workspace, localWorkspace, session, entries, entry, choice, project };
}

test('equal workspace IDs, labels, paths and native handles stay scoped to the device', () => {
  const { store, workspace, localWorkspace, project, choice, entry, entries } = fixture();
  const local = entries()[0];
  assert.ok(isRemoteHost(host));
  assert.ok(!isRemoteHost('lan-tools'));
  assert.equal(hostLabel(host), 'PI');
  assert.equal(entry().label, 'Pi');
  assert.equal(entry().agentId, 'pi');
  assert.equal(entry().deviceName, '书房电脑');
  assert.deepEqual(entry().shares, [{ workspaceId: 'local', shareId: 'project' }]);
  store.drafts[prefix + 'old'] = '草稿';
  for (const path of [undefined, '/projects/客户端']) {
    localWorkspace.path = workspace.path = path;
    const dirs = workspaceChoices(store.catalog.workspaces);
    const remote = choice();
    assert.equal(dirs.length, 2);
    assert.notEqual(dirs[0].key, remote.key);
    assert.equal(dirs[0].label, '客户端');
    assert.equal(remote.label, '客户端 · 书房电脑');
    assert.equal(remote.key, resolveWorkspaceGroupKey('local', host, store.catalog.workspaces).key);
    assert.equal(resolveWorkspaceName('local', host, store.catalog.workspaces), '客户端');
    assert.equal(launchTarget(remote, local).workspaceId, undefined);
    assert.equal(launchTarget(dirs[0], entry()).workspaceId, undefined);
    assert.equal(launchTarget(remote, entry()).workspaceId, 'local');
    assert.equal(workspaceParent(remote, store.catalog.workspaces), '');
    if (path) assert.equal(addedWorkspaceKey(path, store.catalog.workspaces), dirs[0].key);
    const { groups } = project();
    assert.equal(groups.length, 2);
    const group = groups.find(group => group.deviceId === 'study');
    assert.equal(group.groupKey, remote.key);
    assert.equal(group.name, '客户端');
    assert.equal(group.deviceName, '书房电脑');
    assert.equal(group.offline, false);
    assert.equal(group.items[0].hasDraft, true);
    assert.equal(group.items[0].shareId, 'project');
    assert.equal(groups.find(group => !group.deviceId).items[0].hasDraft, false);
  }
  assert.equal(project({ searchQuery: '书房电脑' }).counts.all, 1);
  assert.equal(project({ searchQuery: '本机' }).counts.all, 1);
  assert.equal(project({ searchQuery: 'Pi' }).counts.all, 2);
  assert.equal(resolveWorkspaceName('local', host, [localWorkspace]), '远端工作区');
});

test('one shared directory can map to different host-local IDs without combining unassigned sessions', () => {
  const { store, agent, workspace, project, entries, choice } = fixture();
  const second = prefix + 'codex';
  const another = { ...workspace, host: second, hostRef: prefix + 'two', agentId: 'codex', workspaceId: 'notes' };
  store.status.agents[second] = { ...agent, ...another, label: 'Codex',
    shares: [{ workspaceId: 'notes', shareId: 'project' }] };
  store.catalog.workspaces.push(another);
  store.catalog.sessions.push({ ...another, title: '远端审阅' },
    { ...scope, workspaceId: '', title: '远端未归档' }, { host: 'pi', title: '本机未归档' });
  const dir = choice();
  assert.equal(dir.byHost.size, 2);
  assert.equal(launchTarget(dir, entries().find(row => row.host === second)).workspaceId, 'notes');
  const { groups } = project();
  assert.equal(groups.find(group => group.groupKey === dir.key).items.length, 2);
  const general = groups.filter(group => group.isGeneral);
  assert.equal(general.length, 2);
  assert.notEqual(general[0].id, general[1].id);
  assert.equal(general.find(group => group.deviceId === 'study').items[0].title, '远端未归档');
});

test('first messages require the exact peer and live Agent share, independent of local directory grants', () => {
  const { store, entry, entries, workspace, peer, agent } = fixture();
  const original = entry();
  const target = () => firstMessageTarget(store, original, 'local');
  assert.equal(target().byHost.get(host), 'local');
  assert.equal(firstMessageTarget(store, entries()[0], 'local'), null);
  store.status.connections.directories.push({ id: 'local' });
  assert.equal(firstMessageTarget(store, entries()[0], 'local').byHost.get('pi'), 'local');
  assert.equal(hasRemoteWorkspaceAccess({ host, hostRef: scope.hostRef, workspaceId: 'local' }, store.status), true);
  assert.equal(hasRemoteWorkspaceAccess({ ...scope, host: 'pi' }, store.status), false);
  for (const field of ['deviceId', 'shareId', 'agentId', 'hostRef']) {
    const partial = { ...scope, [field]: undefined };
    assert.equal(hasRemoteWorkspaceAccess(partial, store.status, { allowOffline: true }), false, field);
  }
  for (const [row, name, value] of [
    [peer, 'id', 'replacement'], [peer, 'role', 'host'], [peer, 'workspaces', []],
    [agent, 'hostRef', prefix + 'other'], [agent, 'agentId', 'codex'], [agent, 'connected', false],
    [agent, 'offline', true], [agent, 'shares', []], [agent, 'shares', [...agent.shares, ...agent.shares]],
    [agent, 'shares', [{ workspaceId: 'different', shareId: 'project' }]],
    [workspace, 'shareId', 'other'], [workspace, 'agentId', 'codex'], [workspace, 'deviceId', 'office'],
    [workspace, 'offline', true], [workspace, 'canContinue', false], [workspace, 'canRead', false],
    [workspace, 'canCreate', false], [workspace, 'hostRef', 'one'],
  ]) {
    const saved = row[name];
    row[name] = value;
    assert.equal(target(), null, name);
    row[name] = saved;
  }
  peer.workspaces[0].id = agent.shares[0].shareId = workspace.shareId = 'replacement';
  assert.equal(target(), null, 'an outstanding send must not inherit a replacement grant');
  assert.ok(firstMessageTarget(store, entry(), 'local'));
  peer.workspaces = [];
  assert.equal(firstMessageTarget(store, entry(), 'local'), null);
  assert.ok(firstMessageTarget(store, entries()[0], 'local'));
});

test('all disconnected states preserve device labels, scoped drafts and cached order without granting writes', () => {
  const { store, session, peer, entry, entries, choice, project } = fixture();
  const key = firstDraftKey(store.status, entry());
  assert.notEqual(key, firstDraftKey(store.status, entries()[0]));
  assert.notEqual(key, firstDraftKey(store.status, { ...entry(), deviceId: 'another' }));
  store.initialDrafts.set(key, '第一条消息');
  store.drafts[session.key] = '上次编辑';
  const online = entry();
  for (const state of ['retrying', 'exhausted', 'paused', 'disconnected']) {
    peer.state = state;
    peer.name = '新书房';
    assert.equal(entry().connected, false);
    assert.equal(entry().offline, true);
    assert.equal(entry().deviceName, '新书房');
    assert.equal(store.initialDrafts.get(firstDraftKey(store.status, entry())), '第一条消息');
    assert.equal(firstMessageTarget(store, online, 'local'), null);
    assert.equal(launchTarget(choice(), entry()).workspaceId, undefined);
    assert.equal(hasRemoteWorkspaceAccess(session, store.status), false);
    assert.equal(hasRemoteWorkspaceAccess(session, store.status, { allowOffline: true }), true);
    const result = project();
    const group = result.groups.find(group => group.deviceId === 'study');
    assert.equal(group.deviceName, '新书房');
    assert.ok(group.offline && group.items[0].offline && group.items[0].isReadOnly);
    assert.equal(group.items[0].hasDraft, true);
    assert.equal(result.counts.running, 0);
  }
  peer.state = 'connected';
  assert.equal(project().counts.running, 1);
  assert.ok(firstMessageTarget(store, online, 'local'));
  assert.equal(sessionDevice(session, store.status).name, '新书房');
  peer.workspaces = [];
  assert.equal(hasRemoteWorkspaceAccess(session, store.status, { allowOffline: true }), false);
});

test('a host restart reopens a granted conversation once without probing its stale binding or losing its draft', async () => {
  const { store, agent, session } = fixture();
  agent.deviceInstance = session.deviceInstance = 'previous';
  store.activeKey = session.key;
  store.sessions.set(session.key, session);
  store.drafts[session.key] = 'unsent';
  const catalog = structuredClone(store.catalog);
  delete catalog.sessions[1].boundKey;
  const current = { ...session, deviceInstance: 'current', key: prefix + 'current' };
  const calls = [];
  const recovery = createSessionRecovery({
    store, render() {}, invalidate() {},
    applyCatalog(data) { store.catalog = data; },
    activate(entry) { store.activeKey = entry.key; store.sessions.set(entry.key, entry); },
    transport: {
      getStatus: async () => store.status,
      getCatalog: async () => catalog,
      getSnapshot: async key => { calls.push(key); throw new Error('stale'); },
      bindSession: async input => { calls.push(input.nativeHandle); return { session: current }; },
    },
  });
  await recovery.check();
  assert.deepEqual(calls, []);
  agent.deviceInstance = current.deviceInstance;
  await recovery.check();
  await recovery.check();
  assert.deepEqual(calls, ['native']);
  assert.equal(store.activeKey, current.key);
  assert.equal(store.drafts[current.key], 'unsent');
  assert.equal(store.sessionPointer(current).deviceInstance, agent.deviceInstance);
});

test('a stalled peer cannot block local startup or replace a new selection', async () => {
  const { store, localWorkspace } = fixture();
  const combined = store.catalog;
  store.catalog = null;
  store.bindingReady = false;
  store.status.connections.directories.push({ id: 'local' });
  const blocked = Promise.withResolvers();
  const local = { hosts: { pi: combined.hosts.pi }, workspaces: [localWorkspace], sessions: [combined.sessions[0]] };
  const transport = {
    getStatus: async () => store.status,
    getCatalog: async options => options?.localOnly ? local : blocked.promise,
  };
  const pages = createCatalogPages({ store, transport, commit: data => { store.catalog = data; }, render() {} });
  let refresh;
  const recovery = createSessionRecovery({
    store, transport, applyCatalog: pages.replace, render() {},
    refreshCatalog: () => refresh = pages.refresh(),
  });
  await recovery.check();
  assert.equal(store.bindingReady, true);
  assert.equal(store.catalog, local);
  assert.ok(refresh);
  store.activeKey = 'old';
  store.drafts.old = '本机草稿';
  blocked.resolve(combined);
  await refresh;
  assert.equal(store.catalog.sessions.length, 2);
  assert.equal(store.activeKey, 'old');
  assert.equal(store.drafts.old, '本机草稿');
});

test('a saved remote binding can reopen only on the original installation and share', () => {
  const { store, session, workspace, peer } = fixture();
  const pointer = store.sessionPointer(session);
  assert.equal(pointer.shareId, 'project');
  assert.equal(catalogSession(store.catalog, pointer).boundKey, session.key);
  assert.deepEqual(store.restoreBinding(pointer), { host, workspaceId: 'local', nativeHandle: 'native', mode: 'continue' });
  store.status.connections.directories = [{ id: 'local', offline: true }];
  workspace.canContinue = false;
  assert.equal(store.restoreBinding(pointer).mode, 'read');
  workspace.canRead = false;
  assert.equal(store.restoreBinding(pointer), null);
  workspace.canRead = true;
  for (const changes of [{ deviceId: 'replacement' }, { hostRef: 'other' }, { shareId: 'different' }, { agentId: 'another' }]) {
    assert.equal(store.restoreBinding({ ...pointer, ...changes }), null);
  }
  peer.state = 'paused';
  assert.equal(store.restoreBinding(pointer), null);
  peer.state = 'connected';
  store.status.connections.directories = [{ id: 'local' }];
  peer.workspaces = [];
  assert.equal(store.restoreBinding(pointer), null);
});

test('evicted drafts move only on an authorized rebind and survive an offline interval without local grants', () => {
  const { store, session, peer, workspace } = fixture();
  const next = { ...session, key: prefix + 'new' };
  store.sessions.set(session.key, session);
  store.saveDraft(session.key, '未发送的文本');
  store.selectedFiles[session.key] = ['old-file'];
  store.retireSnapshot(session.key, { evicted: true });
  const restore = (changes = {}) => restoreEvictedDraft(store, { ...next, ...changes });
  peer.state = 'disconnected';
  restore();
  peer.state = 'connected';
  workspace.canContinue = false;
  restore();
  workspace.canContinue = true;
  restore({ shareId: 'different' });
  restore({ host: 'pi', hostRef: 'one', deviceId: undefined, shareId: undefined });
  assert.equal(store.drafts[session.key], '未发送的文本');
  assert.equal(store.drafts[next.key], undefined);
  restore();
  assert.equal(store.drafts[session.key], undefined);
  assert.equal(store.drafts[next.key], '未发送的文本');
  assert.deepEqual(store.selectedFiles[session.key], ['old-file']);
  assert.equal(store.selectedFiles[next.key], undefined);
});

test('losing the peer during a stale binding recheck keeps the cached snapshot and directory', async () => {
  const { store, session, peer } = fixture();
  store.sessions.set(session.key, session);
  store.saveDraft(session.key, '草稿');
  const recheck = refresh => watchCatalogSelection(store).recheck(session.key, refresh);
  await recheck(async () => { peer.state = 'retrying'; });
  await recheck(async () => assert.fail('offline selections must not request a rebind'));
  assert.equal(store.sessions.get(session.key), session);
  assert.equal(store.drafts[session.key], '草稿');
  assert.equal(store.catalog.workspaces.length, 2);
  assert.equal(catalogSession(store.catalog, session).boundKey, session.key);
  peer.state = 'connected';
  await recheck(async () => { store.catalog = structuredClone(store.catalog); });
  assert.equal(store.sessions.has(session.key), false);
  assert.equal(catalogSession(store.catalog, session).boundKey, undefined);
  assert.equal(store.drafts[session.key], '草稿');
});

test('catalog and selection checks keep an offline share but reject revocation despite a same-ID local grant', () => {
  const { store, session, peer, agent, workspace } = fixture();
  store.status.connections.directories.push({ id: 'local' });
  const pages = createCatalogPages({ store, commit: value => { store.catalog = value; }, render() {} });
  const catalog = store.catalog;
  pages.replace(catalog);
  peer.state = 'disconnected';
  agent.offline = workspace.offline = true;
  agent.connected = workspace.canRead = workspace.canCreate = workspace.canContinue = false;
  const cached = catalog.sessions[1] = { ...scope, title: session.title, mode: 'read', offline: true };
  pages.checkAccess(store.status);
  assert.equal(store.catalog, catalog);
  assert.equal(retainsAccess(session, store.status), true);
  assert.equal(hasRemoteWorkspaceAccess(cached, store.status), false);
  assert.equal(workspaceChoices(catalog.workspaces)[1].offline, true);
  peer.workspaces = [];
  assert.equal(retainsAccess(session, store.status), false);
  pages.checkAccess(store.status);
  assert.deepEqual(store.catalog.sessions, [catalog.sessions[0]]);
  assert.deepEqual(store.catalog.workspaces, [catalog.workspaces[0]]);
  assert.deepEqual(Object.keys(store.catalog.hosts), ['pi']);
  assert.throws(() => pages.replace(catalog), /scope_changed/);
});

test('partial revocation preserves local and still shared rows, never the old page cursor', () => {
  const { store, peer, agent, workspace } = fixture();
  const catalog = store.catalog;
  store.status.connections.directories.push({ id: 'local' });
  peer.workspaces.push({ id: 'other', name: '资料' });
  agent.shares.push({ workspaceId: 'docs', shareId: 'other' });
  const ids = { workspaceId: 'docs', shareId: 'other' };
  catalog.workspaces.push({ ...workspace, ...ids });
  catalog.sessions.push({ ...catalog.sessions[1], ...ids, boundKey: prefix + 'docs' });
  Object.assign(catalog.hosts[host], { hasMore: true, next: 'old', count: 2 });
  const pages = createCatalogPages({ store, render() {} });
  peer.workspaces.shift();
  pages.checkAccess(store.status);
  assert.deepEqual(store.catalog.sessions, [catalog.sessions[0], catalog.sessions[2]]);
  assert.deepEqual(store.catalog.workspaces, [catalog.workspaces[0], catalog.workspaces[2]]);
  assert.equal(store.catalog.hosts[host].next, undefined);
  assert.equal(store.catalog.hosts[host].count, 1);
  store.status.connections.directories = [];
  pages.checkAccess(store.status);
  assert.equal(store.catalog, null, 'a concurrent local revocation still invalidates the list');
});
