import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, SESSION_CACHE_LIMIT, STORAGE_KEYS, watchCatalogSelection } from './state.js';
import { createHttpTransport } from './transport.js';

function fixture() {
  const store = createStore();
  const old = { host: 'pi', hostRef: 'pi:local', workspaceId: 'project', nativeHandle: 'native',
    mode: 'continue', key: 'old', persisted: true };
  const active = { ...old, nativeHandle: 'other', key: 'active' };
  const catalog = () => ({
    hosts: { pi: { hostRef: old.hostRef, state: 'ready' } },
    workspaces: [{ host: 'pi', hostRef: old.hostRef, workspaceId: 'project', canRead: true, canContinue: true }],
    sessions: [old, active].map(({ key, ...row }) => ({ ...row, boundKey: key })),
  });
  store.status = { instance: 'instance', agents: { pi: { hostRef: old.hostRef, connected: true } },
    connections: { directories: [{ id: 'project' }] } };
  store.catalog = catalog();
  store.bindingReady = store.sseConnected = true;
  store.activeKey = active.key;
  for (const item of [old, active]) {
    store.sessions.set(item.key, item);
    for (const cache of [store.modelCatalog, store.permissionsCatalog, store.commandCache]) cache.set(item.key, {});
    store.changesCache.set(item.key + ':diff', {});
  }
  store.drafts.old = 'unsent';
  store.selectedFiles.old = ['old-resource'];
  store.pendingRequests.old = { requestId: 'unsettled' };
  return { store, old, active, catalog };
}

test('only a stale snapshot response identifies a binding to retire', async t => {
  const transport = createHttpTransport();
  let code;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code }, { status: 422 }));
  for (code of ['timeout', 'not_found', 'outcome_unknown', 'stale_revision', 'grant_denied', 'stale_binding']) {
    await assert.rejects(transport.getSnapshot('old'), err => err.code === code &&
      err.staleSnapshotKey === (code === 'stale_binding' ? 'old' : undefined));
  }
  await assert.rejects(transport.bindSession({ host: 'pi', workspaceId: 'project', nativeHandle: 'native' }),
    err => err.code === 'stale_binding' && !err.staleSnapshotKey);
});

test('a retired snapshot refreshes the catalog once and transfers only draft text on the next explicit open', async () => {
  const { store, old, active, catalog } = fixture();
  let reads = 0;
  await watchCatalogSelection(store).recheck(old.key, async () => {
    reads++;
    store.catalog = catalog();
  });
  assert.equal(reads, 1);
  assert.equal(store.activeKey, active.key);
  assert.equal(store.catalog.sessions[0].boundKey, undefined);
  assert.equal(store.catalog.sessions[1].boundKey, active.key);
  for (const cache of [store.sessions, store.modelCatalog, store.permissionsCatalog, store.commandCache]) {
    assert.deepEqual([...cache.keys()], [active.key]);
  }
  assert.deepEqual([...store.changesCache.keys()], ['active:diff']);
  assert.equal(store.drafts.old, 'unsent');
  store.selectionGen++;
  watchCatalogSelection(store).restoreDraft({ ...old, key: 'new' });
  assert.deepEqual(store.drafts, { new: 'unsent' });
  assert.deepEqual(store.selectedFiles, { old: ['old-resource'] });
  assert.deepEqual(store.pendingRequests, { old: { requestId: 'unsettled' } });
});

test('fresh workspace and row permissions cap the next open, including a rotated binding ID', async () => {
  for (const source of ['workspace', 'row', 'original']) {
    const { store, old, catalog } = fixture();
    if (source === 'original') old.mode = 'read';
    await watchCatalogSelection(store).recheck('old', async () => {
      store.catalog = catalog();
      store.catalog.sessions[0].boundKey = 'rotated';
      if (source === 'workspace') store.catalog.workspaces[0].canContinue = false;
      else store.catalog.sessions[0].mode = source === 'row' ? 'read' : 'continue';
    });
    assert.equal(store.catalog.sessions[0].mode, 'read', source);
    assert.equal(store.catalog.sessions[0].boundKey, 'rotated');
    watchCatalogSelection(store).restoreDraft({ ...old, key: 'rotated', mode: 'continue' });
    assert.deepEqual(store.drafts, { old: 'unsent' });
  }
});

test('stale rows without a confirmed readable workspace cannot be selected for rebind', async () => {
  for (const reason of ['error', 'revoked', 'offline', 'replacement', 'missing-handle']) {
    const { store, catalog } = fixture();
    await watchCatalogSelection(store).recheck('old', async () => {
      if (reason === 'error') return void (store.catalogError = true);
      store.catalog = catalog();
      if (reason === 'revoked') store.catalog.workspaces[0].canRead = false;
      if (reason === 'offline') store.status.connections.directories[0].offline = true;
      if (reason === 'replacement') store.status.agents.pi.hostRef = 'pi:other';
      if (reason === 'missing-handle') delete store.catalog.sessions[0].nativeHandle;
    });
    assert.equal(store.catalog.sessions.some(row => row.boundKey === 'old' || row.nativeHandle === 'native'), false, reason);
    assert.equal(store.sessions.has('active'), true);
    assert.deepEqual(store.drafts, { old: 'unsent' });
  }
});

test('late snapshot and catalog results cannot retire a newer selection, connection or replacement snapshot', async () => {
  for (const stage of ['before', 'during']) for (const cause of ['selection', 'instance', 'snapshot', 'active']) {
    const { store, old, catalog } = fixture();
    const selection = watchCatalogSelection(store);
    function advance() {
      if (cause === 'selection') store.selectionGen++;
      if (cause === 'instance') store.status.instance = 'other';
      if (cause === 'snapshot') store.sessions.set('old', { ...old, generation: 2 });
      if (cause === 'active') store.activeKey = 'old';
    }
    if (stage === 'before') advance();
    await selection.recheck('old', async () => {
      assert.equal(stage, 'during');
      store.catalog = catalog();
      advance();
    });
    assert.equal(store.sessions.has('old'), true, cause);
    assert.equal(store.catalog.sessions[0].boundKey, 'old');
    assert.equal(store.evictedDrafts.size, 0);
  }
});

test('a recovered draft cannot replace another draft, command or file selection or cross host identity', async () => {
  for (const cause of ['newer', 'pending', 'file', 'host', 'workspace', 'other-session', 'late']) {
    const { store, old, catalog } = fixture();
    await watchCatalogSelection(store).recheck('old', async () => { store.catalog = catalog(); });
    const next = watchCatalogSelection(store);
    const session = { ...old, key: 'new' };
    if (cause === 'newer') store.drafts.new = 'newer';
    if (cause === 'pending') store.pendingRequests.new = { requestId: 'new-pending' };
    if (cause === 'file') store.selectedFiles.new = ['new-resource'];
    if (cause === 'host') session.hostRef = 'pi:replacement';
    if (cause === 'workspace') session.workspaceId = 'another';
    if (cause === 'other-session') session.nativeHandle = 'other';
    if (cause === 'late') store.selectionGen++;
    next.restoreDraft(session);
    assert.equal(store.drafts.old, 'unsent', cause);
    assert.equal(store.drafts.new, cause === 'newer' ? 'newer' : undefined);
  }
});

test('a title change during a stale read preserves the refreshed title and rechecks the same native identity', async () => {
  for (const changed of ['title', 'host', 'workspace', 'session']) {
    const { store, old, catalog } = fixture();
    const selection = watchCatalogSelection(store);
    store.catalog = catalog();
    const row = store.catalog.sessions[0];
    row.title = 'Changed in original client';
    if (changed === 'host') row.hostRef = 'another';
    if (changed === 'workspace') row.workspaceId = 'another';
    if (changed === 'session') row.nativeHandle = 'another';
    let reads = 0;
    await selection.recheck(old.key, async () => {
      reads++;
      store.catalog = { ...catalog(), sessions: [{ ...row, title: 'Latest title' }] };
    });
    assert.equal(reads, changed === 'title' ? 1 : 0, changed);
    if (reads) {
      assert.equal(store.catalog.sessions[0].boundKey, undefined);
      assert.equal(store.catalog.sessions[0].title, 'Latest title');
    } else {
      assert.equal(store.sessions.get('old'), old);
    }
  }
});

test('discarding a snapshot retires only its history, message copies and expanded event state', async () => {
  const { store, catalog } = fixture();
  const maps = [store.expandedGroups, store.expandedSteps, store.expandedChanges, store.expandedChangeFiles];
  store.loadingHistory = { key: 'old' };
  store.messageCopies.set('old', ['previous']);
  store.outgoing.set('old', { acceptedScope: 'previous' });
  for (const map of maps) {
    map.set('old:1', true);
    map.set('older:1', true);
  }
  await watchCatalogSelection(store).recheck('old', async () => { store.catalog = catalog(); });
  assert.equal(store.loadingHistory, null);
  assert.equal(store.messageCopies.size + store.outgoing.size, 0);
  for (const map of maps) assert.deepEqual([...map.keys()], ['older:1']);
});

test('only normal cache eviction preserves a bounded hint to the previous editable draft', () => {
  for (const reason of ['evicted', 'access', 'read', 'instance']) {
    const { store, old } = fixture();
    if (reason === 'read') old.mode = 'read';
    store.retireSnapshot('old', { evicted: reason !== 'access' });
    if (reason === 'instance') store.status.instance = 'new-service';
    watchCatalogSelection(store).restoreDraft({ ...old, key: 'new', mode: 'continue' });
    assert.deepEqual(store.drafts, reason === 'evicted' ? { new: 'unsent' } : { old: 'unsent' });
    assert.deepEqual(store.selectedFiles, { old: ['old-resource'] });
    assert.deepEqual(store.pendingRequests, { old: { requestId: 'unsettled' } });
  }
  const { store, old } = fixture();
  for (let i = 0; i <= SESSION_CACHE_LIMIT; i++) {
    const key = 'key' + i;
    store.sessions.set(key, { ...old, key, nativeHandle: 'handle' + i });
    store.drafts[key] = 'draft' + i;
    store.retireSnapshot(key, { evicted: true });
  }
  assert.equal(store.evictedDrafts.size, SESSION_CACHE_LIMIT);
  assert.equal([...store.evictedDrafts.values()].includes('key0'), false);
  assert.equal(store.drafts.key0, 'draft0');
});

test('a later write in another tab wins over recovery without dirtying that binding', t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const disk = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => disk.get(key) ?? null,
    setItem: (key, value) => disk.set(key, value),
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  });
  for (const cause of ['draft', 'request', 'attachment', 'new-source', 'removed-source']) {
    disk.clear();
    const { store, old } = fixture();
    store.flushDrafts();
    store.retireSnapshot('old', { evicted: true });
    const change = (key, data) => disk.set(key, JSON.stringify(data));
    if (cause === 'draft') change(STORAGE_KEYS.DRAFTS, { old: 'unsent', new: 'another tab' });
    if (cause === 'request') change(STORAGE_KEYS.PENDING_REQ, { new: { requestId: 'another request' } });
    if (cause === 'attachment') change(STORAGE_KEYS.SELECTED_FILES, { new: ['another resource'] });
    if (cause === 'new-source') change(STORAGE_KEYS.DRAFTS, { old: 'more recent' });
    if (cause === 'removed-source') change(STORAGE_KEYS.DRAFTS, {});
    const expected = new Map(disk);
    watchCatalogSelection(store).restoreDraft({ ...old, key: 'new' });
    assert.equal(store.drafts.new, cause === 'draft' ? 'another tab' : undefined, cause);
    assert.equal(store.drafts.old, 'unsent', cause);
    assert.equal(store.selectedFiles.new, undefined);
    assert.equal(store.pendingRequests.new, undefined);
    store.flushDrafts();
    assert.deepEqual(disk, expected, cause);
    change(STORAGE_KEYS.DRAFTS, { new: 'final edit' });
    store.saveDraft('active', 'unchanged');
    assert.deepEqual(JSON.parse(disk.get(STORAGE_KEYS.DRAFTS)), { new: 'final edit', active: 'unchanged' });
  }
});
