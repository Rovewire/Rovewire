import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogPages } from './catalog-pages.js';
import { createCatalogOpen, createSessionRecovery, parseSessionLink, sessionPath } from './session-recovery.js';
import { createStore } from './state.js';

function fixture(readLink) {
  const store = createStore();
  const source = { host: 'pi', hostRef: 'pi:local', workspaceId: 'project' };
  const row = { ...source, nativeHandle: 'thread', mode: 'continue' };
  const session = { ...row, key: 'now', bindingId: 'now', sessionId: 'same' };
  const bound = { ...row, boundKey: session.key, sessionId: session.sessionId };
  const status = { instance: 'second', ready: true, agents: { pi: { hostRef: source.hostRef } },
    connections: { directories: [{ id: 'project', path: '/project' }] } };
  const page = (sessions, next) => ({
    hosts: { pi: { state: 'ready', hostRef: source.hostRef, next, hasMore: Boolean(next) } },
    workspaces: [{ ...source, path: '/project', canRead: true, canContinue: true }], sessions,
  });
  store.status = { ...status, instance: 'first' };
  store.narrowView = 'conversation';
  store.activeKey = 'old';
  store.sessions.set('old', { ...row, key: 'old' });
  store.drafts.old = '草稿';
  store.selectedFiles.old = ['file'];
  store.pendingRequests.old = { requestId: 'do-not-copy' };
  const calls = [], timers = new Set();
  const transport = {
    async getStatus() { return status; },
    async getCatalog() {
      calls.push('catalog');
      return page([{ ...(calls.includes('bind') ? bound : row) }]);
    },
    async bindSession() {
      calls.push('bind');
      throw Object.assign(Error('request_id=private'), { code: 'outcome_unknown', effect: 'unknown' });
    },
    async getSnapshot(key) {
      calls.push(['snapshot', key]);
      return { session: { ...session } };
    },
  };
  const pages = createCatalogPages({ store, transport, render() {}, commit(data) { store.catalog = data; } });
  const recovery = createSessionRecovery({
    store, transport, readLink, applyCatalog: pages.replace, invalidate: pages.invalidate, render() {},
    activate(session, view) {
      store.activeKey = session.key;
      store.sessions.set(session.key, session);
      store.narrowView = view;
    },
    schedule(fn) { timers.add(fn); return fn; }, cancel(fn) { timers.delete(fn); },
  });
  return { recovery, store, transport, calls, timers, row, bound, session, page, status };
}

test('Back to an evicted session restores only its text after the linked binding rotates', async () => {
  for (const scenario of ['writable', 'read', 'newer', 'restart']) {
    let link;
    const { store, recovery, transport, status, page, bound, session } = fixture(() => link);
    if (scenario !== 'restart') store.status = status;
    store.retireSnapshot('old', { evicted: true });
    const previous = { ...session, key: 'other', nativeHandle: 'other-thread' };
    store.activeKey = previous.key;
    store.sessions.set(previous.key, previous);
    store.drafts.other = '另一段文字';
    store.loadActivePointer = () => store.sessionPointer(previous);
    if (scenario === 'read') bound.mode = session.mode = 'read';
    if (scenario === 'newer') store.drafts.now = '新草稿';
    link = parseSessionLink(await sessionPath(bound, status.instance));
    transport.getCatalog = async () => page([{ ...bound }]);
    store.sseConnected = true;
    await recovery.navigate();
    assert.equal(store.activeKey, 'now', scenario);
    assert.equal(store.drafts.now, scenario === 'writable' ? '草稿' : scenario === 'newer' ? '新草稿' : undefined);
    assert.equal(store.drafts.other, '另一段文字');
    assert.equal(store.drafts.old, scenario === 'writable' ? undefined : '草稿');
    assert.deepEqual(store.selectedFiles, { old: ['file'] });
    assert.deepEqual(store.pendingRequests, { old: { requestId: 'do-not-copy' } });
  }
});

test('initial catalog recovery uses one bounded read and never multiplies a saved depth across agents', async t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let layout;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key === 'rw_sidebar_position_v1' ? JSON.stringify(layout) : null,
  } });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  });
  for (const [depth, workspace, multi, expected] of [
    [150, 118.25, false, 150], [650, 524, false, 256], [150, 118.25, true, undefined],
    [150, 0, false, undefined], ['150', 118, false, undefined], [undefined, 140, false, undefined],
  ]) {
    layout = { workspace, depth };
    const { recovery, store, transport, status, page, row } = fixture();
    if (multi) status.agents.other = { hostRef: 'second-host' };
    store.activeKey = null;
    store.messageCopies.set('old', [{ text: 'previous service' }]);
    const requests = [];
    transport.getCatalog = async options => { requests.push(options); return page([row]); };
    await recovery.open();
    assert.deepEqual(requests, [expected ? { limit: expected } : undefined]);
    assert.equal(store.messageCopies.size, 0);
    assert.equal(store.bindingReady, true);
  }
});

test('a lost or empty bind response recovers only the matching catalog session and unsent text', async () => {
  for (const result of ['unknown', 'empty', 'network']) {
    const { recovery, store, transport, calls, timers } = fixture();
    if (result !== 'unknown') transport.bindSession = async () => {
      calls.push('bind');
      if (result === 'network') throw TypeError('network failure');
      return {};
    };
    await recovery.open();
    await recovery.check();
    assert.deepEqual(calls, ['catalog', 'bind', 'catalog', ['snapshot', 'now']]);
    assert.equal(store.activeKey, 'now');
    assert.equal(store.bindingReady, true);
    assert.deepEqual(store.drafts, { now: '草稿' });
    assert.deepEqual(store.selectedFiles, { old: ['file'] });
    assert.deepEqual(store.pendingRequests, { old: { requestId: 'do-not-copy' } });
    assert.equal(timers.size, 0);
  }
});

test('a reconnect after an uncertain result can read a late catalog row without repeating the bind', async () => {
  const { recovery, store, transport, calls, row, bound, page } = fixture();
  let available = false;
  transport.getCatalog = async () => page([available ? bound : row]);
  await recovery.open();
  await recovery.check();
  assert.deepEqual(calls, ['bind']);
  assert.equal(store.activeKey, null);
  assert.match(store.notice.text, /草稿已保留/);
  assert.doesNotMatch(store.notice.text, /回执|编号|刷新|同步|request_id|private|lookup/);
  recovery.disconnect();
  available = true;
  await recovery.open();
  assert.deepEqual(calls, ['bind', ['snapshot', 'now']]);
  assert.equal(store.activeKey, 'now');
  assert.equal(store.notice, null);
});

test('a failed or mismatched readback cannot install a binding, move a draft or grant access', async () => {
  for (const reason of ['session', 'host', 'handle', 'key', 'binding', 'mode', 'workspace', 'missing', 'occupied', 'denied']) {
    const { recovery, store, transport, calls, timers, bound, session } = fixture();
    if (reason === 'session') session.sessionId = 'another';
    if (reason === 'host') session.hostRef = 'elsewhere';
    if (reason === 'handle') session.nativeHandle = 'other-thread';
    if (reason === 'key') session.key = 'another';
    if (reason === 'binding') session.bindingId = 'another';
    if (reason === 'mode') bound.mode = 'read';
    if (reason === 'workspace') session.workspaceId = 'other';
    if (reason === 'missing') delete bound.sessionId;
    if (reason === 'occupied') store.drafts.now = '已有草稿';
    if (reason === 'denied') transport.bindSession = async () => {
      calls.push('bind');
      throw Object.assign(Error('grant_denied: request_id=private'), { effect: 'none', code: 'grant_denied' });
    };
    await recovery.open();
    await recovery.check();
    assert.equal(calls.filter(call => call === 'bind').length, 1, reason);
    if (reason === 'denied' || reason === 'missing') assert.equal(calls.some(Array.isArray), false, reason);
    assert.equal(store.activeKey, null, reason);
    assert.equal(store.bindingReady, false, reason);
    assert.equal(store.drafts.old, '草稿', reason);
    assert.equal(timers.size, 0, reason);
    assert.doesNotMatch(store.notice.text, /回执|编号|刷新|同步|request_id|private|grant_denied/, reason);
  }
});

test('a late snapshot respects navigation, selection changes and revoked access', async () => {
  for (const reason of ['list', 'select', 'revoke']) {
    const { recovery, store, transport, session } = fixture();
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    transport.getSnapshot = () => { started.resolve(); return gate.promise; };
    const restoring = recovery.open();
    await started.promise;
    if (reason === 'list') store.narrowView = 'list';
    if (reason === 'select') {
      recovery.select();
      store.activeKey = 'manual';
    }
    if (reason === 'revoke') recovery.observeAccess({ connections: { directories: [] } });
    gate.resolve({ session });
    await restoring;
    if (reason === 'list') {
      assert.equal(store.activeKey, 'now');
      assert.equal(store.narrowView, 'list');
    } else {
      assert.equal(store.activeKey, reason === 'select' ? 'manual' : null);
      assert.deepEqual(store.drafts, { old: '草稿' });
    }
  }
});

test('a stale search page restarts once within its original budget and preserves the read ceiling', async () => {
  for (const repeated of [false, true]) {
    const { recovery, store, transport, page, session, row } = fixture();
    const pages = [], modes = [];
    transport.getCatalog = async request => {
      if (!request) return page([], 'sidebar');
      pages.push(request.page);
      if (request.page) return { hosts: { pi: { state: 'error', code: 'stale_cursor' } } };
      if (pages.length === 1) {
        const first = page([], 'old');
        first.workspaces[0].canContinue = false;
        return first;
      }
      return repeated ? page([], 'new') : page([row]);
    };
    transport.bindSession = async target => {
      modes.push(target.mode);
      return { session: { ...session, mode: target.mode } };
    };
    await recovery.open();
    assert.deepEqual(pages, repeated ? [undefined, 'old', undefined, 'new'] : [undefined, 'old', undefined]);
    assert.equal(store.catalog.hosts.pi.next, 'sidebar');
    assert.deepEqual(modes, repeated ? [] : ['read']);
    assert.equal(store.activeKey, repeated ? null : 'now');
  }
});

test('an explicit open reads back an uncertain bind once and leaves both the sidebar and its cursor intact', async () => {
  const { store, transport, page, row, bound, calls } = fixture();
  store.sseConnected = true;
  const original = store.catalog = page([row], 'sidebar');
  const controller = new AbortController();
  transport.getCatalog = async ({ host, workspace, page: token, signal, limit }) => {
    calls.push([host, workspace, token, limit, signal === controller.signal]);
    return page([bound], 'scoped-cursor');
  };
  const result = await createCatalogOpen(store, transport, row)(controller.signal);
  assert.deepEqual(calls, ['bind', ['pi', 'project', undefined, 50, true], ['snapshot', 'now']]);
  assert.equal(result.session.key, 'now');
  assert.equal(store.catalog, original);
  assert.equal(store.catalog.hosts.pi.next, 'sidebar');
  assert.equal(store.catalog.sessions[0].boundKey, undefined);
  assert.deepEqual(store.drafts, { old: '草稿' });
});

test('an explicit open never retries writes in the background or accepts a stale lookup', async () => {
  for (const reason of ['abort', 'selection', 'instance', 'denied', 'no-key', 'offline', 'unlisted', 'not-sent']) {
    const { store, transport, page, row, bound, calls } = fixture();
    store.sseConnected = reason !== 'offline';
    store.catalog = page([row]);
    const controller = new AbortController();
    if (reason === 'not-sent') transport.bindSession = async () => {
      calls.push('bind');
      throw Object.assign(Error('timeout'), { code: 'timeout', effect: 'none' });
    };
    transport.getCatalog = async () => {
      calls.push('catalog');
      if (reason === 'abort') controller.abort();
      if (reason === 'selection') store.selectionGen++;
      if (reason === 'instance') store.status = { ...store.status, instance: 'elsewhere' };
      if (reason === 'denied') store.catalog.workspaces[0].canRead = false;
      if (reason === 'unlisted') store.catalog.sessions = [];
      if (reason === 'no-key') return page([row], 'more');
      return page([bound]);
    };
    const open = createCatalogOpen(store, transport, row);
    await assert.rejects(open(controller.signal));
    assert.deepEqual(calls, ['offline', 'not-sent'].includes(reason) ? ['bind'] : ['bind', 'catalog'], reason);
    assert.equal(store.activeKey, 'old');
  }
});

test('a new catalog denial retires the explicit retry even before a status event arrives', async () => {
  const { store, transport, page, row, calls } = fixture();
  store.sseConnected = true;
  store.catalog = page([row]);
  transport.getCatalog = async () => ({ hosts: { pi: { state: 'error', code: 'grant_denied' } } });
  const open = createCatalogOpen(store, transport, row);
  await assert.rejects(open(), { code: 'grant_denied' });
  await assert.rejects(open(), { code: 'stale_binding' });
  assert.deepEqual(calls, ['bind']);
});
