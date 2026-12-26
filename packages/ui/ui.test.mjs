import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachmentAccept, attachmentDetails, attachmentKind, attachmentPolicy, attachmentProblem,
  checkAttachments, createMediaReader, preflightFiles,
} from './attachments.js';
import { useFakeDom } from './test-dom.mjs';
import { createConversationView } from './conversation-view.js';
import {
  canForkSession, canReleaseSession, externalLockedCopy, featureEnabled, occupancyHint, occupancyLabels,
  occupancyNotice, occupancyRetryNotice, reconcileHistory, sendMode, sendModes,
} from './session-stream.js';
import { agentKind, agentMark } from './icons.js';
import { diagnosticsView } from './diagnostics-drawer.js';
import { workspaceRequest } from './session-launcher.js';
import { createCatalogOpen, createSessionRecovery, parseSessionLink, sessionPath } from './session-recovery.js';
import { createHttpTransport } from './transport.js';
import {
  formatFileReference,
  parseInlineTokens,
  parseMarkdownBlocks,
} from './markdown.js';
import {
  buildTimelineSegments,
  buildTurnIndex,
  extractLiveDrafts,
  formatToolArguments,
  formatToolError,
  historyPages,
  partitionTimelineRows,
} from './timeline-model.js';
import {
  activeSessionHint,
  addedWorkspaceKey,
  canListSessionModels,
  canSelectSessionModel,
  canSetSessionEffort,
  canSwitchSessionModel,
  createStore,
  emptyConversationText,
  firstDraftKey,
  firstMessageTarget,
  forkOriginLabel,
  forkOriginOf,
  getHostEntries,
  getSessionStatus,
  hasUserEcho,
  groupSessionsByWorkspace,
  launchTarget,
  modelGrants,
  modelPickerState,
  nextTurnSettings,
  sameModel,
  sessionTitle,
  workspaceChoices,
  workspaceParent,
  resolveModelDisplay,
  resolveSessionModel,
  resolveWorkspaceGroupKey,
  resolveWorkspaceName,
} from './state.js';

const uiDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(uiDir, '../../apps/web');

function recoveryFixture(mode = 'continue', readLink) {
  const store = createStore();
  const original = { host: 'agent', hostRef: 'agent:local', nativeHandle: 'native', workspaceId: 'local',
    key: 'before', mode, generation: 35 };
  const entry = { ...original, mode: 'continue' };
  const catalog = { hosts: { agent: { hostRef: original.hostRef, state: 'ready' } }, sessions: [entry] };
  const status = { ready: true, instance: 'new' };
  store.status = { ready: true, instance: 'original' };
  store.activeKey = original.key;
  store.sessions.set(original.key, original);
  store.drafts.before = 'unsent text';
  store.pendingRequests.before = { requestId: 'unsettled' };
  store.selectedFiles.before = ['previous-resource'];
  const calls = [], timers = new Set();
  const transport = {
    async getStatus() { calls.push('status'); return { ...status }; },
    async getCatalog() { calls.push('catalog'); return catalog; },
    async getSnapshot(key) { calls.push(['snapshot', key]); return { session: original }; },
    async bindSession(target) {
      calls.push(['bind', target]);
      return { session: { ...original, mode: target.mode, key: 'after', generation: 1 } };
    },
  };
  const recovery = createSessionRecovery({
    store, transport, readLink,
    applyCatalog(data) { store.catalog = data; },
    activate(session, view) {
      store.activeKey = session.key;
      store.sessions.set(session.key, session);
      store.narrowView = view;
    },
    render() {}, invalidate() {},
    schedule(fn) { timers.add(fn); return fn; },
    cancel(token) { timers.delete(token); },
  });
  return { store, original, status, catalog, transport, timers, calls, recovery };
}

test('manual open retries keep their bind receipt, while fresh selections and recovery start new requests', async t => {
  const { store, original, catalog } = recoveryFixture();
  store.sseConnected = true;
  store.catalog = { ...catalog, workspaces: [{ ...original, canRead: true, canContinue: true }] };
  const transport = createHttpTransport();
  const requests = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path.startsWith('/api/catalog?')) {
      assert.equal(options.method, 'GET');
      reads++;
      return Response.json(store.catalog);
    }
    assert.equal(path, '/api/sessions/bind');
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) return Response.json({ code: 'outcome_unknown', effect: 'unknown' }, { status: 409 });
    return Response.json({ session: original });
  });
  const open = createCatalogOpen(store, transport, original);
  await assert.rejects(open(), { code: 'outcome_unknown' });
  assert.equal(reads, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual((await open()).session, original);
  await createCatalogOpen(store, transport, original)();
  await transport.bindSession(original);
  assert.deepEqual(requests[0], requests[1]);
  assert.ok(requests.every(r => r.requestId));
  assert.equal(new Set(requests.map(r => r.requestId)).size, 3);
  assert.equal(reads, 1);
});

test('an open retry cannot follow a changed grant, catalog entry or service instance', async () => {
  for (const update of [
    store => { store.catalog.workspaces[0].canContinue = false; },
    store => { store.catalog.workspaces[0].canRead = false; },
    store => { store.catalog.sessions[0].mode = 'read'; },
    store => { store.catalog.sessions[0].hostRef = 'other'; },
    store => { store.catalog.sessions.length = 0; },
    store => { store.status.instance = 'other'; },
    store => { store.status.connections = { directories: [] }; },
  ]) {
    const { store, original, catalog, transport } = recoveryFixture();
    store.catalog = { ...catalog, workspaces: [{ ...original }] };
    let calls = 0;
    transport.bindSession = async () => { calls++; throw Error('timeout'); };
    const open = createCatalogOpen(store, transport, catalog.sessions[0]);
    await assert.rejects(open(), /timeout/);
    update(store);
    await assert.rejects(open(), /重新选择/);
    assert.equal(calls, 1);
  }
});

test('a catalog selection verifies the returned host, session identity and access ceiling', async () => {
  const { store, original, transport } = recoveryFixture();
  const bound = { ...original, boundKey: original.key };
  transport.getSnapshot = async () => ({ session: { ...original, key: 'unrelated' } });
  await assert.rejects(createCatalogOpen(store, transport, bound)(), /会话身份/);
  transport.bindSession = async () => ({ session: original });
  for (const patch of [{ hostRef: 'other' }, { nativeHandle: 'other' }, { mode: 'read' }]) {
    await assert.rejects(createCatalogOpen(store, transport, { ...original, ...patch })(), /会话身份/);
  }
});

test('recovery and another selection retire only the old open retry', () => {
  for (const action of ['disconnect', 'select']) {
    const { store, recovery } = recoveryFixture();
    store.notice = { kind: 'warn', retry() {} };
    recovery[action]();
    assert.equal(store.notice, null);
    const other = { kind: 'warn', text: 'unconfirmed submission' };
    store.notice = other;
    recovery[action]();
    assert.equal(store.notice, other);
  }
});

test('a restarted workbench waits for readiness and rebinds only the original native session', async () => {
  const { recovery, status, transport, store, calls, timers } = recoveryFixture();
  recovery.disconnect();
  status.ready = false;
  await recovery.open();
  assert.deepEqual(calls, ['status']);
  assert.equal(store.bindingReady, false);
  assert.equal(store.sessions.size, 0);
  assert.equal(timers.size, 1);
  status.ready = true;
  const getCatalog = transport.getCatalog;
  transport.getCatalog = async () => { throw Object.assign(Error(), { status: 503 }); };
  await recovery.check();
  assert.equal(timers.size, 1);
  transport.getCatalog = getCatalog;
  await [...timers][0]();
  assert.deepEqual(calls, ['status', 'status', 'status', 'catalog', ['bind', {
    host: 'agent', workspaceId: 'local', nativeHandle: 'native', mode: 'continue',
  }]]);
  assert.equal(timers.size, 0);
  assert.equal(store.activeKey, 'after');
  assert.equal(store.catalog.sessions[0].boundKey, 'after');
  assert.equal(store.bindingReady, true);
  assert.equal(store.narrowView, 'list');
  assert.deepEqual(store.drafts, { after: 'unsent text' });
  assert.deepEqual(store.pendingRequests, { before: { requestId: 'unsettled' } });
  assert.deepEqual(store.selectedFiles, { before: ['previous-resource'] });
});

function pagedFixture(mode = 'continue', readLink) {
  const fixture = recoveryFixture(mode, readLink);
  const { catalog, original, transport } = fixture;
  const [target] = catalog.sessions;
  const workspace = {host: original.host, hostRef: original.hostRef, workspaceId: original.workspaceId,
    canRead: true, canContinue: true};
  catalog.workspaces = [workspace];
  catalog.sessions = Array.from({length: 50}, (_, i) => ({...target, nativeHandle: 'earlier-' + i}));
  Object.assign(catalog.hosts.agent, {hasMore: true, next: 'all-50'});
  const page = (sessions, next) => ({
    hosts: {agent: {hostRef: original.hostRef, state: 'ready', hasMore: Boolean(next), next}},
    workspaces: [{...workspace}], sessions,
  });
  const requests = [];
  transport.getCatalog = async options => {
    if (!options) return catalog;
    requests.push(options);
    return options.page ? page([target]) : page(catalog.sessions.slice(0, 50), 'local-50');
  };
  return {...fixture, requests, target, page};
}

test('session links scope messages without exposing handles, paths, titles or transient bindings', async () => {
  const session = { host: 'pi', workspaceId: 'project-a', hostRef: 'private:host', nativeHandle: 'private/path',
    key: 'secret-binding', title: 'private title' };
  const path = await sessionPath(session, 'first');
  assert.match(path, /^#\/workspaces\/project-a\/hosts\/pi\/sessions\/[\w-]{22}$/);
  assert.doesNotMatch(path, /private|secret/);
  assert.equal(await sessionPath({ ...session, key: 'new-binding' }, 'restart'), path);
  assert.notEqual(await sessionPath({ ...session, hostRef: 'other' }, 'first'), path);
  assert.notEqual(await sessionPath({ ...session, workspaceId: 'project-b' }, 'first'), path);
  assert.doesNotMatch(await sessionPath({ ...session, workspaceId: 'private/path' }), /private/);
  const transient = { ...session, persisted: false };
  assert.notEqual(await sessionPath(transient, 'first'), await sessionPath(transient, 'restart'));
  assert.deepEqual(parseSessionLink(path + '/messages/18446744073709551615'), {
    path, workspace: 'project-a', host: 'pi', cursor: '18446744073709551615',
  });
  for (const suffix of ['/messages/2.5', '/messages/-2', '/messages/1/extra', '/messages/1?mode=continue', '/%2f']) {
    assert.equal(parseSessionLink(path + suffix).invalid, true);
  }
  assert.equal(parseSessionLink(''), null);
});

test('a direct link resolves the authorized catalog entry, preserving independent drafts and resources', async () => {
  let link;
  const { original, catalog, store, recovery, calls, transport } = pagedFixture('continue', () => link);
  const requested = { ...original, key: 'another', boundKey: 'another', nativeHandle: 'other-handle' };
  catalog.sessions.push(requested);
  link = parseSessionLink(await sessionPath(requested, 'new') + '/messages/13');
  store.drafts.another = 'second draft';
  transport.getSnapshot = async key => {
    calls.push(['snapshot', key]);
    return { session: { ...requested } };
  };
  await recovery.open();
  assert.equal(store.activeKey, 'another');
  assert.equal(store.narrowView, 'conversation');
  assert.deepEqual(calls, ['status', ['snapshot', 'another']]);
  assert.deepEqual(store.drafts, { before: 'unsent text', another: 'second draft' });
  assert.deepEqual(store.selectedFiles, { before: ['previous-resource'] });
  assert.deepEqual(store.pendingRequests, { before: { requestId: 'unsettled' } });
});

test('history can restore the list across different session links without reopening a conversation', async () => {
  let link;
  const { original, catalog, store, recovery, transport, status } = pagedFixture('continue', () => link);
  const target = { ...original, key: 'other', boundKey: 'other', nativeHandle: 'other-handle' };
  catalog.sessions.push(target);
  link = parseSessionLink(await sessionPath(target, status.instance));
  transport.getSnapshot = async () => ({ session: target });
  store.sseConnected = true;
  store.narrowView = 'list';
  await recovery.navigate('list');
  assert.equal(store.activeKey, target.key);
  assert.equal(store.narrowView, 'list');
  const next = recovery.navigate('list');
  store.narrowView = 'conversation';
  await next;
  assert.equal(store.narrowView, 'conversation');
  store.narrowView = 'list';
  await recovery.navigate();
  assert.equal(store.narrowView, 'conversation');
});

test('reconnecting from the list does not reopen the conversation behind a matching link', async () => {
  let link;
  const { original, catalog, status, store, recovery } = pagedFixture('continue', () => link);
  status.instance = store.status.instance;
  catalog.sessions.push(original);
  link = parseSessionLink(await sessionPath(original, status.instance));
  store.narrowView = 'list';
  recovery.disconnect();
  await recovery.open();
  assert.equal(store.bindingReady, true);
  assert.equal(store.activeKey, original.key);
  assert.equal(store.narrowView, 'list');
});

test('the first message promotes a session while preserving its instance-local link', async () => {
  let link;
  const { original, catalog, store, transport, recovery, status } = pagedFixture('continue', () => link);
  const session = { ...original, key: 'live', sessionId: 'live-id', nativeHandle: 'new-session' };
  link = parseSessionLink(await sessionPath({ ...session, persisted: false }, status.instance));
  catalog.sessions.push({ ...session, boundKey: session.key });
  transport.getSnapshot = async key => {
    assert.equal(key, session.key);
    return { session };
  };
  await recovery.open();
  assert.equal(store.activeKey, session.key);
  status.instance = 'another-instance';
  await recovery.open();
  assert.equal(store.activeKey, null);
});

test('a link to an older catalog entry respects the workspace ceiling and leaves the sidebar cursor alone', async () => {
  let link;
  const { catalog, target, store, recovery, requests, calls, transport } = pagedFixture('continue', () => link);
  target.nativeHandle = 'old-thread';
  catalog.workspaces[0].canContinue = false;
  link = parseSessionLink(await sessionPath(target, 'new'));
  transport.bindSession = async input => {
    calls.push(['bind', input]);
    return { session: { ...target, key: 'after', mode: input.mode } };
  };
  await recovery.open();
  assert.equal(requests.length, 2);
  assert.equal(catalog.hosts.agent.next, 'all-50');
  assert.equal(store.activeKey, 'after');
  assert.equal(calls.at(-1)[1].mode, 'read');
  assert.equal(store.drafts.before, 'unsent text');
  assert.equal(store.drafts.after, undefined);
});

test('a saved pointer cannot make a revoked workspace readable through a link', async () => {
  let link;
  const { catalog, original, store, recovery, calls } = pagedFixture('continue', () => link);
  link = parseSessionLink(await sessionPath(original, 'original'));
  catalog.workspaces[0].canRead = false;
  await recovery.open();
  assert.equal(store.activeKey, null);
  assert.equal(store.drafts.before, 'unsent text');
  assert.deepEqual(calls, ['status']);
});

test('foreign, malformed and unauthorized links fail closed instead of reopening a recent session', async () => {
  for (const reason of ['invalid', 'workspace', 'host', 'unreadable', 'missing']) {
    let link;
    const { catalog, store, target, calls, recovery } = pagedFixture('continue', () => link);
    const entry = { ...target, nativeHandle: 'other', boundKey: 'second' };
    catalog.sessions.push(entry);
    catalog.hosts.agent.hasMore = false;
    link = parseSessionLink(await sessionPath(entry, 'new'));
    if (reason === 'invalid') link = parseSessionLink('#/sessions/malformed');
    if (reason === 'workspace') catalog.workspaces[0].workspaceId = 'elsewhere';
    if (reason === 'host') catalog.hosts.agent.hostRef = 'different';
    if (reason === 'unreadable') catalog.workspaces[0].canRead = false;
    if (reason === 'missing') catalog.sessions.pop();
    await recovery.open();
    assert.equal(store.activeKey, null);
    assert.equal(store.bindingReady, false);
    assert.equal(store.notice.kind, 'warn');
    assert.equal(store.drafts.before, 'unsent text');
    assert.deepEqual(calls, ['status']);
  }
});

test('the 51st session keeps continuation access after a restart without consuming the sidebar cursor', async () => {
  const { store, recovery, requests, calls, catalog } = pagedFixture();
  await recovery.open();
  assert.equal(store.sessions.get('after')?.mode, 'continue');
  assert.deepEqual(requests.map(({host, workspace, page}) => [host, workspace, page]),
    [['agent', 'local', undefined], ['agent', 'local', 'local-50']]);
  assert.deepEqual(calls.at(-1), ['bind', {host: 'agent', workspaceId: 'local', nativeHandle: 'native', mode: 'continue'}]);
  assert.equal(catalog.hosts.agent.next, 'all-50');
  assert.equal(catalog.sessions.length, 51);
  assert.equal(catalog.sessions.at(-1).boundKey, 'after');
  assert.equal(store.drafts.after, 'unsent text');
  assert.deepEqual(store.pendingRequests, {before: {requestId: 'unsettled'}});
});

test('paged recovery honors both the saved ceiling and a stricter current entry or workspace', async () => {
  for (const mode of ['read', 'legacy', 'entry', 'workspace', 'changed']) {
    const { original, catalog, calls, store, transport, target, requests, recovery } = pagedFixture();
    if (mode === 'read') original.mode = 'read';
    if (mode === 'legacy') delete original.mode;
    if (mode === 'entry') target.mode = 'read';
    if (mode === 'workspace') catalog.workspaces[0].canContinue = false;
    if (mode === 'changed') {
      const getCatalog = transport.getCatalog;
      transport.getCatalog = async options => {
        const data = await getCatalog(options);
        if (options && !options.page) data.workspaces[0].canContinue = false;
        return data;
      };
    }
    await recovery.open();
    assert.equal(calls.at(-1)[1].mode, 'read');
    assert.equal(store.sessions.get('after').mode, 'read');
    if (mode === 'read' || mode === 'legacy') assert.equal(requests.length, 0);
  }
});

test('a scoped search rejects missing sessions, changed installations and inaccessible or incomplete pages', async () => {
  for (const scenario of ['removed', 'denied', 'replaced', 'wrong-workspace', 'foreign-handle',
    'entry-host', 'error', 'offline', 'incomplete', 'missing-cursor', 'repeated-cursor', 'large']) {
    const { transport, calls, catalog, target, recovery, timers, store, page } = pagedFixture();
    if (scenario === 'denied') catalog.workspaces[0].canRead = false;
    let reads = 0;
    transport.getCatalog = async options => {
      if (!options) return catalog;
      if (++reads > 8) throw Error('Exceeded lookup budget');
      if (scenario === 'error') throw Object.assign(Error(), {status: 503});
      if (scenario === 'incomplete') return {};
      if (scenario === 'large') return page([], String(reads));
      if (scenario === 'repeated-cursor') return page([], 'repeat');
      const data = page(scenario === 'removed' ? [] : [target]);
      if (scenario === 'offline') data.hosts.agent.state = 'error';
      if (scenario === 'missing-cursor') {
        data.sessions = [];
        data.hosts.agent.hasMore = true;
      }
      if (scenario === 'replaced') data.hosts.agent.hostRef = 'agent:other';
      if (scenario === 'wrong-workspace') data.workspaces[0].workspaceId = 'other';
      if (scenario === 'foreign-handle') target.workspaceId = 'other';
      if (scenario === 'entry-host') target.hostRef = 'agent:other';
      return data;
    };
    await recovery.open();
    assert.equal(reads, ({denied: 0, 'repeated-cursor': 2, large: 8})[scenario] ?? 1, scenario);
    assert.deepEqual(calls, ['status'], scenario);
    assert.equal(store.activeKey, null, scenario);
    assert.equal(store.notice.kind, 'warn', scenario);
    assert.equal(store.drafts.before, 'unsent text', scenario);
    assert.equal(timers.size, 0, scenario);
  }
});

test('an expired catalog lookup preserves the continuation pointer and unsent draft', async t => {
  const { original, recovery, store, timers, requests, calls } = pagedFixture();
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const lookup = recovery.open();
  controller.abort();
  await lookup;
  assert.equal(requests.length, 0);
  assert.deepEqual(calls, ['status']);
  assert.equal(store.drafts.before, 'unsent text');
  assert.equal(original.mode, 'continue');
  assert.equal(timers.size, 0);
});

test('switching sessions while loading an older page prevents a late bind or draft migration', async () => {
  const { recovery, store, transport, catalog, calls, page, target } = pagedFixture();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  transport.getCatalog = async options => {
    if (!options) return catalog;
    started.resolve();
    return pending.promise;
  };
  const loading = recovery.open();
  await started.promise;
  recovery.select();
  store.activeKey = 'new-selection';
  pending.resolve(page([target]));
  await loading;
  assert.deepEqual(calls, ['status']);
  assert.equal(store.activeKey, 'new-selection');
  assert.deepEqual(store.drafts, {before: 'unsent text'});
  assert.equal(catalog.sessions.length, 50);
});

test('a status read started before a grant change cannot restore the previous installation', async () => {
  const { recovery, store, transport } = recoveryFixture();
  store.sseConnected = store.bindingReady = true;
  const stale = { ...store.status, agents: { agent: { hostRef: 'agent:local' } } };
  const first = Promise.withResolvers(), next = Promise.withResolvers();
  const current = { agent: { hostRef: 'agent:replacement' } };
  let reads = 0;
  transport.getStatus = () => ++reads === 1 ? first.promise : next.promise;
  const pending = recovery.check();
  const connections = { directories: [{ id: 'local' }] };
  recovery.observeAccess({ connections });
  recovery.observeAccess({ instance: 'original', agents: current, ready: false });
  assert.equal(store.status.agents, current);
  assert.equal(store.status.connections, connections);
  assert.equal(store.status.ready, true);
  first.resolve(stale);
  await pending;
  assert.equal(reads, 2);
  assert.equal(store.status.agents, current);
  assert.equal(store.status.connections, connections);
  const confirmed = { ...stale, agents: current, connections };
  next.resolve(confirmed);
  await next.promise;
  assert.equal(store.status, confirmed);
});

test('revoking a grant during a rebind leaves the text at its original key', async () => {
  for (const event of [{ agents: {} }, { connections: { directories: [] } }]) {
    const { recovery, store, original, transport } = recoveryFixture();
    const bind = Promise.withResolvers(), request = Promise.withResolvers();
    transport.bindSession = () => { request.resolve(); return bind.promise; };
    const pending = recovery.open();
    await request.promise;
    recovery.observeAccess(event);
    bind.resolve({ session: { ...original, key: 'after' } });
    await pending;
    assert.equal(store.bindingReady, false);
    assert.equal(store.activeKey, null);
    assert.deepEqual(store.drafts, { before: 'unsent text' });
    assert.ok(!store.sessions.has('after'));
  }
});

test('a transient disconnect reuses a live binding and recovers an evicted binding without gaining access', async () => {
  const { recovery, status, store, transport, calls } = recoveryFixture('read');
  status.instance = 'original';
  await recovery.open();
  assert.deepEqual(calls, ['status', 'catalog', ['snapshot', 'before']]);
  assert.equal(store.activeKey, 'before');
  transport.getSnapshot = async () => { throw Object.assign(Error(), { code: 'stale_binding' }); };
  await recovery.open();
  assert.equal(calls.at(-1)[1].mode, 'read');
  assert.equal(store.sessions.get('after').mode, 'read');
  assert.equal(store.drafts.after, 'unsent text');
});

test('a failed restart can recover on refresh, with a reset generation and a stricter catalog permission', async () => {
  const { recovery, status, store, transport, catalog, original, calls } = recoveryFixture();
  status.ready = false;
  status.startupFailed = true;
  await recovery.open();
  assert.equal(store.notice.kind, 'warn');
  status.ready = true;
  status.startupFailed = false;
  catalog.sessions[0].mode = 'read';
  transport.bindSession = async target => {
    assert.equal(target.mode, 'read');
    assert.equal(store.sessions.has(original.key), false);
    return { session: { ...original, mode: 'read', generation: 1 } };
  };
  await recovery.check();
  assert.equal(store.activeKey, 'before');
  assert.equal(store.sessions.get('before').generation, 1);
  assert.equal(store.notice, null);
  assert.equal(store.drafts.before, 'unsent text');
  await recovery.check();
  assert.deepEqual(calls, ['status', 'status', 'catalog', 'status']);
});

test('recovery rejects a missing workspace, an unexpected binding or an access upgrade and retains local text', async () => {
  for (const change of [
    ({ catalog }) => { catalog.sessions[0].workspaceId = 'other'; },
    ({ catalog }) => { catalog.hosts.agent.hostRef = 'another:installation'; },
    ({ transport, original }) => { transport.bindSession = async () => ({ session: { ...original, nativeHandle: 'other' } }); },
    ({ transport, original }) => { transport.bindSession = async () => ({ session: { ...original, mode: 'continue' } }); },
    ({ transport }) => { transport.bindSession = async () => { throw Object.assign(Error(), { status: 503 }); }; },
    ({ status }) => { status.ready = false; status.startupFailed = true; },
  ]) {
    const fixture = recoveryFixture('read');
    change(fixture);
    const { store, timers, recovery, calls } = fixture;
    await recovery.open();
    assert.equal(store.activeKey, null);
    assert.equal(store.notice.kind, 'warn');
    assert.equal(store.bindingReady, false);
    assert.deepEqual(store.drafts, { before: 'unsent text' });
    assert.equal(timers.size, 0);
    assert.ok(!calls.some(c => c[0] === 'bind'));
  }
});

test('an automatic binding cannot merge drafts or pending operations into an occupied key', async () => {
  const { recovery, store } = recoveryFixture();
  store.drafts.after = 'other text';
  await recovery.open();
  assert.equal(store.activeKey, null);
  assert.equal(store.bindingReady, false);
  assert.deepEqual(store.drafts, { before: 'unsent text', after: 'other text' });
  assert.deepEqual(store.pendingRequests, { before: { requestId: 'unsettled' } });
});

test('a late automatic binding cannot switch the selected session or copy a draft after a second disconnect', async () => {
  for (const action of ['select', 'disconnect']) {
    const { recovery, transport, store, original } = recoveryFixture();
    const started = Promise.withResolvers();
    const result = Promise.withResolvers();
    transport.bindSession = () => { started.resolve(); return result.promise; };
    const restoring = recovery.open();
    await started.promise;
    recovery[action]();
    store.activeKey = 'manual';
    store.drafts.manual = 'another draft';
    result.resolve({ session: { ...original, key: 'after' } });
    await restoring;
    assert.equal(store.activeKey, 'manual');
    assert.deepEqual(store.drafts, { before: 'unsent text', manual: 'another draft' });
  }
});

test('an SSE hello never replays subscriptions from a previous client, even with a delayed response', async (t) => {
  let events;
  const pending = Promise.withResolvers();
  const calls = [];
  const original = globalThis.EventSource;
  t.after(() => {
    if (original) globalThis.EventSource = original;
    else delete globalThis.EventSource;
  });
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this; }
  };
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const owner = options.headers['X-Rovewire-Client'];
    calls.push([owner, path, JSON.parse(options.body)]);
    if (owner === 'first') await pending.promise;
    return Response.json({});
  });
  const transport = createHttpTransport();
  transport.connectEvents();
  const hello = id => events.dispatchEvent(new MessageEvent('hello', { data: JSON.stringify({ id, revision: 3 }) }));
  hello('first');
  const sending = transport.subscribe('old');
  await Promise.resolve();
  events.onerror();
  hello('second');
  await Promise.resolve();
  assert.equal(calls.length, 1);
  await transport.subscribe('current');
  pending.resolve();
  await sending;
  await transport.subscribe('current');
  assert.deepEqual(calls, [
    ['first', '/api/subscriptions', { binding_id: 'old', visible: true }],
    ['second', '/api/subscriptions', { binding_id: 'current', visible: true }],
  ]);
});

const manifest = (content, transfer_bytes = 8388608) => ({
  operations: { 'message.submit': { enabled: true, modes: ['start', 'queue', 'steer'] } },
  content, limits: { transfer_bytes },
});
const image = bytes => ({ kind: 'image', media_type: 'image/png', bytes });

test('file operations expose local validation but not native exceptions, paths or network errors', async () => {
  const error = Object.assign(Error('Failed to fetch /private/example.png'), { code: 'invalid_request' });
  assert.match(attachmentProblem(error, 'read'), /读取/);
  assert.match(attachmentProblem(error, 'upload'), /添加/);
  assert.match(attachmentProblem(error, 'save'), /另存/);
  for (const step of ['read', 'upload', 'save']) assert.doesNotMatch(attachmentProblem(error, step), /fetch|private|example/);
  await assert.rejects(preflightFiles([{ size: 8388609 }]), e =>
    e.code === 'payload_too_large' && attachmentProblem(e) === '单文件不能超过 8 MiB');
});

test('DSH preflight uses R3 transfer limits and shares the batch budget with checked images', async () => {
  const png = new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), new Uint8Array(32760)], 'screen.dat');
  const content = ['text', 'image'];
  const session = { attachmentPolicy: attachmentPolicy(manifest(content)) };
  const larger = new File([png, 'x'], 'screen.png');
  await preflightFiles([png, larger], session);
  await preflightFiles([png], session, [image(8388608), image(8388608 - png.size)]);
  await assert.rejects(preflightFiles([larger], session, [image(8388608), image(8388608 - png.size)]), /16 MiB/);
  await assert.rejects(preflightFiles([png, larger], session, Array(7).fill(image(1))), /8 个/);
  await assert.rejects(preflightFiles([png, new File(['text'], 'fake.png', { type: 'image/png' })], session), /PNG/);
  session.attachmentPolicy = attachmentPolicy(manifest(content, 32768));
  await preflightFiles([png], session);
  await assert.rejects(preflightFiles([larger], session), /32 KiB/);
});

test('attachment presentation distinguishes wire kind from media and hides unavailable records', () => {
  const file = { kind: 'file', name: 'walk.webm', resource_id: 'r', bytes: '1024', media_type: 'application/octet-stream' };
  const ref = { type: 'file', resourceId: 'r', availability: 'available' };
  const video = attachmentDetails(ref, [file]);
  assert.equal(video.name, 'walk.webm');
  assert.equal(video.type, 'video');
  assert.equal(video.detail, '视频文件 · 1 KiB');
  assert.equal(file.kind, 'file');
  assert.equal(attachmentDetails({ ...ref, name: 'folder/note.txt' }).preview, 'text');
  assert.equal(attachmentDetails({ ...ref, name: 'song.ogg' }).type, 'audio');
  assert.equal(attachmentDetails({ ...ref, name: 'x.svg' }).preview, null);
  assert.equal(attachmentDetails({ ...ref, name: 'scan.bin', media_type: 'image/png' }).preview, 'image');
  assert.equal(attachmentDetails({ ...ref, type: 'image' }, [file]).name, '图片');
  assert.equal(attachmentDetails({ ...ref, availability: undefined }, [file]).resourceId, undefined);
  for (const availability of ['restricted', 'not_recorded', 'unknown']) {
    const item = attachmentDetails({ ...ref, availability, name: 'private', url: 'https://invalid.test' }, [file]);
    assert.equal(item.unavailable, true);
    assert.equal(item.resourceId, undefined);
    assert.doesNotMatch(JSON.stringify(item), /private|invalid|walk/);
  }
  assert.equal(attachmentAccept({ attachmentPolicy: { images: true } }), 'image/png,image/jpeg,image/gif,image/webp');
  assert.equal(attachmentAccept({ attachmentPolicy: { images: true, files: true } }), '');
});

test('typed attachments remain in assistant block order without duplicating flat media', () => {
  const image = { kind: 'image', resource_id: 'i', availability: 'available' };
  const { segments } = buildTimelineSegments([
    { kind: 'user', cursor: '1', text: 'show', media: [image] },
    { kind: 'assistant', cursor: '2', media: [image], blocks: [
      { kind: 'text', text: 'before' }, image, { kind: 'text', text: 'after' },
      { kind: 'video', resource_id: 'v', availability: 'available' },
    ] },
  ]);
  assert.deepEqual(segments.map(s => [s.type, s.text, s.media?.[0]?.kind]), [
    ['user', 'show', 'image'], ['assistant', 'before', undefined], ['assistant', '', 'image'],
    ['assistant', 'after', undefined], ['assistant', '', 'video'],
  ]);
});

test('media reads use the R3 session target and validate every chunk and the full content', async () => {
  const data = Buffer.alloc(262145, 113);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const session = { key: 'k', sessionId: 's', bindingId: 'b', features: ['resource.read'] };
  const item = attachmentDetails({ type: 'file', resourceId: 'r', availability: 'available',
    name: 'report.txt', bytes: data.length, sha256 });
  const http = createHttpTransport();
  const reader = createMediaReader(http);
  const calls = [];
  const signal = new AbortController().signal;
  http.exchange = async request => {
    const { body, target } = request;
    assert.equal(request.op, 'resource.read');
    assert.equal(body.expected_sha256, sha256);
    assert.deepEqual(target, { binding_id: 'b', session_id: 's' });
    assert.equal(body.resource_id, 'r');
    calls.push([body.offset, body.max_bytes]);
    const end = Number(body.offset) + body.max_bytes;
    return { data: data.subarray(Number(body.offset), end).toString('base64'), offset: body.offset,
      next_offset: String(end), sha256, eof: end === data.length };
  };
  assert.equal(reader.canRead({ ...session, features: [] }, item), false);
  assert.equal(reader.canRead(session, { ...item, sha256: undefined }), false);
  assert.equal(reader.canRead(session, { ...item, bytes: 8388609 }), false);
  assert.equal(reader.canRead(session, { ...item, unavailable: true }), false);
  const blob = await reader.read(session, item, signal);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), data);
  assert.deepEqual(calls, [['0', 262144], ['262144', 1]]);
  const valid = { offset: '0', next_offset: '1', data: 'YQ==', sha256, eof: true };
  for (const corrupt of [{ offset: '1' }, { next_offset: '0' }, { data: '', next_offset: '0', eof: false },
    { sha256: 'wrong' }, { eof: 'true' }, {}]) {
    http.exchange = async () => ({ ...valid, ...corrupt });
    await assert.rejects(reader.read(session, item, signal), /附件/);
  }
  http.exchange = async () => ({ ...valid, next_offset: '1' });
  await assert.rejects(reader.read(session, { ...item, bytes: 1 }, signal), /校验失败/);
});

test('verified local media is bounded and native file actions receive scoped IDs only', async () => {
  const data = Buffer.from('local');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const meta = { kind: 'file', name: 'clip.mp4', resource_id: 'local', sha256, bytes: data.length, availability: 'available' };
  const session = { key: 'k', viewId: 'v' };
  const item = attachmentDetails(meta);
  const calls = [];
  const transport = { canFileAction: op => op === 'showInFolder', showInFolder: ref => calls.push(ref) };
  const reader = createMediaReader(transport);
  const signal = new AbortController().signal;
  assert.equal(reader.canRead(session, item), false);
  reader.remember(meta, data);
  data[0] = 33;
  assert.equal(await (await reader.read(session, item, signal)).text(), 'local');
  assert.equal(reader.canRead(session, { ...item, sha256: 'wrong' }), false);
  assert.equal(reader.canPreview(session, item), false);
  transport.mediaPlayback = true;
  assert.equal(reader.canPreview(session, item), true);
  const actions = reader.fileActions(session, item);
  assert.deepEqual(actions.map(a => a.label), ['在文件夹中显示']);
  actions[0].run();
  assert.deepEqual(calls, [{ sessionKey: 'k', viewId: 'v', resourceId: 'local' }]);
  transport.canFileAction = () => false;
  assert.throws(actions[0].run, /不可用/);
  assert.equal(reader.fileActions(session, { ...item, unavailable: true }).length, 0);
  for (let i = 0; i < 8; i++) reader.remember({ ...meta, resource_id: 'another-' + i }, data);
  assert.equal(reader.canRead(session, item), false);
  reader.clear();
  assert.equal(reader.canRead(session, { ...item, resourceId: 'another-7' }), false);
});

test('concurrent media tiles share work within a view and stop after the last consumer leaves', async () => {
  const signals = [];
  const reader = createMediaReader({
    canReadMedia: () => true,
    readMedia: ({ signal }) => new Promise((resolve, reject) => {
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const a = new AbortController(), b = new AbortController();
  const get = (viewId, signal) => reader.read({ key: 'k', viewId }, { resourceId: 'r' }, signal);
  const requests = [get('1', a.signal), get('1', b.signal), get('2', b.signal), get('3', b.signal), get('4', b.signal)];
  const finished = Promise.allSettled(requests);
  assert.equal(signals.length, 3);
  a.abort();
  assert.equal(signals[0].aborted, false);
  b.abort();
  assert.equal(signals[0].aborted, true);
  assert.ok((await finished).every(r => r.status === 'rejected' && r.reason.name === 'AbortError'));
  assert.equal(signals.length, 3);
});

test('render pages keep a leading fragment and every question with its steps and final answer', () => {
  const segments = [{ type: 'assistant', text: 'a prior page' }];
  for (let i = 0; i < 37; i++) {
    segments.push({ type: 'user', id: String(i) }, { type: 'process-group' }, { type: 'assistant', text: String(i) });
  }
  const pages = historyPages(segments);
  assert.deepEqual(pages.map(p => [p.first, p.count]), [[0, 12], [12, 12], [24, 12], [36, 1]]);
  assert.deepEqual(pages.flatMap(p => segments.slice(p.start, p.end)), segments);
  for (const page of pages) {
    assert.equal(segments[page.end - 1].text, String(page.first + page.count - 1));
    if (page.first) assert.equal(segments[page.start].id, String(page.first));
  }
});

test('explicitly expanded history survives overlapping snapshots but never joins distinct views', () => {
  const old = { key: 'key', viewId: 'v', sessionId: 's', epoch: 'e', mode: 'continue', expandedHistory: true,
    hasMore: true, cut: '23', next: '20', rows: ['20', '21', '22', '23'].map(cursor => ({ cursor })) };
  const fresh = { ...old, expandedHistory: false, cut: '24', next: '22',
    rows: [{ cursor: '22', text: 'revised' }, { cursor: '23' }, { cursor: '24' }] };
  const next = structuredClone(fresh);
  reconcileHistory(old, next);
  assert.deepEqual(next.rows.map(r => r.cursor), ['20', '21', '22', '23', '24']);
  assert.equal(next.rows[2].text, 'revised');
  assert.equal(next.next, '20');
  for (const change of [{ key: 'other' }, { sessionId: 'other' }, { viewId: 'v2' }, { epoch: 'e2' },
    { mode: 'read' }, { next: '30' }, { cut: '22' }, { hasMore: false }, { next: 'bad' }, { next: '15' }]) {
    const divergent = { ...fresh, ...change };
    reconcileHistory(old, divergent);
    assert.deepEqual(divergent, { ...fresh, ...change });
  }
});

test('unchanged media rows retain their playback state without hiding edits or a changed view', () => {
  const snapshot = { key: 'key', sessionId: 'id', viewId: 'v', epoch: 'epoch', cut: '42', mode: 'continue',
    rows: [{ cursor: '41', media: [{ type: 'file', availability: 'available' }] }] };
  const sync = structuredClone(snapshot);
  reconcileHistory(snapshot, sync);
  assert.equal(sync.rows, snapshot.rows);
  for (const change of [{ mode: 'read' }, { viewId: 'other' }, { epoch: 'restart' },
    { rows: [{ cursor: '41', media: [{ type: 'file', availability: 'restricted' }] }] }]) {
    const next = { ...structuredClone(snapshot), ...change };
    const rows = next.rows;
    reconcileHistory(snapshot, next);
    assert.equal(next.rows, rows);
  }
});

test('image detection distinguishes common screen captures from ordinary binary files', () => {
  for (const [content, type] of [
    [Uint8Array.of(255, 216, 255), 'image/jpeg'],
    [Buffer.from('GIF89a'), 'image/gif'],
    [Buffer.from('GIF87a'), 'image/gif'],
    [Buffer.from('RIFF1234WEBP'), 'image/webp'],
  ]) assert.deepEqual(attachmentKind(content), { kind: 'image', media_type: type });
  assert.deepEqual(attachmentKind(Buffer.from('RIFF1234WAVE')), { kind: 'file', media_type: 'application/octet-stream' });
});

test('Pi checks total and per-item limits and only accepts attachments on start', () => {
  const content = ['text', 'image', 'file'];
  const file = { kind: 'file', media_type: 'application/octet-stream', bytes: '8388608' };
  const session = { attachmentPolicy: attachmentPolicy(manifest(content)) };
  checkAttachments(session, [image(8388608), file]);
  assert.throws(() => checkAttachments(session, [image(8388608), file, file]), /16 MiB/);
  assert.throws(() => checkAttachments({ ...session, running: true }, [file]), /等待/);
  assert.throws(() => checkAttachments({ ...session, mode: 'read' }, [file]), /不支持附件/);
  assert.throws(() => checkAttachments(session, [image(8388609)]), /8 MiB/);
  assert.throws(() => checkAttachments(session, Array(9).fill(image(10))), /8 个/);
  session.attachmentPolicy = attachmentPolicy(manifest(content, 2048));
  assert.throws(() => checkAttachments(session, [image(2049)]), /2 KiB/);
  assert.equal(attachmentPolicy(manifest(['text'])), null);
  assert.equal(attachmentPolicy(manifest(content, 0)), null);
  const disabled = manifest(content);
  disabled.operations['message.submit'].enabled = false;
  assert.equal(attachmentPolicy(disabled), null);
});

test('streaming markdown parses headings, lists, tables, and unclosed code fences safely', () => {
  const input = [
    '# 升级摘要',
    '',
    '这是包含 **加粗**、`行内代码` 与 [安全链接](https://example.com) 的正文。',
    '',
    '| 宿主 | 模型切换 | 状态 |',
    '|---|---|---|',
    '| Pi | 会话级 | 就绪 |',
    '| DSH | 全局默认提示 | 就绪 |',
    '',
    '- 列表项 A',
    '- 列表项 B',
    '',
    '```ts',
    'export function streamingIncomplete() {',
    '  return 42;',
  ].join('\n');

  const blocks = parseMarkdownBlocks(input);
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].type, 'paragraph');
  assert.equal(blocks[2].type, 'table');
  assert.deepEqual(blocks[2].headers, ['宿主', '模型切换', '状态']);
  assert.equal(blocks[2].rows.length, 2);
  assert.equal(blocks[3].type, 'list');
  assert.equal(blocks[3].items.length, 2);
  assert.equal(blocks[4].type, 'code');
  assert.equal(blocks[4].lang, 'ts');
  assert.equal(blocks[4].closed, false);
  assert.match(blocks[4].code, /return 42;/);
});

test('inline markdown rejects javascript: URLs and formats file references cleanly', () => {
  const ref1 = formatFileReference('[rovewire-ref:/workspace/Rovewire/apps/web/app.js:42]');
  assert.equal(ref1.shortName, 'app.js');
  assert.equal(ref1.lineLabel, '42');
  assert.equal(ref1.fileKind, 'code');

  const ref2 = formatFileReference('file:///workspace/Rovewire/docs/design/host-session-r3.md#L10-L25');
  assert.equal(ref2.shortName, 'host-session-r3.md');
  assert.equal(ref2.lineLabel, '10-25');
  assert.equal(ref2.fileKind, 'doc');

  const tokens = parseInlineTokens(
    '查看 [rovewire-ref:/workspace/Rovewire/packages/ui/transport.js:18] 与 [危险](javascript:alert(1)) 以及 @packages/ui/style.css:9'
  );
  const fileRefs = tokens.filter((t) => t.type === 'file-ref');
  assert.equal(fileRefs.length, 2);
  assert.equal(fileRefs[0].shortName, 'transport.js');
  assert.equal(fileRefs[0].lineLabel, '18');
  assert.equal(fileRefs[1].shortName, 'style.css');
  assert.equal(fileRefs[1].lineLabel, '9');
  assert.equal(tokens.some((t) => t.type === 'link' && /javascript:/i.test(t.href)), false);
});

test('extractLiveDrafts eliminates literal null/undefined and carries liveTools cleanly', () => {
  const waiting = extractLiveDrafts([{ kind: 'agent', text: null }, { kind: 'agent', text: undefined }], true);
  assert.equal(waiting.visible, true);
  assert.equal(waiting.waitingForFirstChunk, true);
  assert.equal(waiting.text, '');

  const streaming = extractLiveDrafts(
    [{ kind: 'agent', text: '返回值可能为 null，需判空。' }],
    true,
    [{ call_id: 'c-live', name: 'edit', phase: 'tool_execution_start', status: 'running' }]
  );
  assert.equal(streaming.waitingForFirstChunk, false);
  assert.equal(streaming.text, '返回值可能为 null，需判空。');
  assert.equal(streaming.liveTools.length, 1);
  assert.equal(streaming.liveTools[0].callId, 'c-live');

  const idleEmpty = extractLiveDrafts([], false);
  assert.equal(idleEmpty.visible, false);
});

test('the turn index pairs each prompt with public prose until the next prompt', () => {
  const { segments } = buildTimelineSegments([
    { kind: 'assistant', cursor: '1', text: 'previous page' },
    { kind: 'user', cursor: '2', text: '  repeat\nthis ' },
    { kind: 'assistant', cursor: '3', text: 'First', reasoning: 'internal', reasoningState: 'available' },
    { kind: 'tool', cursor: '4', name: 'read', output: 'tool result', availability: 'available' },
    { kind: 'gap', cursor: '5', code: 'adaptation_incomplete' },
    { kind: 'assistant', cursor: '6', text: 'part two' },
    { kind: 'user', cursor: '7', text: 'repeat this' },
    { kind: 'user', cursor: '8', text: 'next' },
    { kind: 'assistant', cursor: '9', text: 'latest' },
  ]);
  assert.deepEqual(buildTurnIndex(segments), [
    { id: 'user:2', cursor: '2', prompt: 'repeat this', reply: 'First part two' },
    { id: 'user:7', cursor: '7', prompt: 'repeat this', reply: '' },
    { id: 'user:8', cursor: '8', prompt: 'next', reply: 'latest' },
  ]);
});

test('the turn index handles media, interrupted turns and bounded Unicode excerpts', () => {
  const { segments } = buildTimelineSegments([
    { kind: 'user', cursor: '1', media: [{ type: 'image' }] },
    { kind: 'assistant', cursor: '2', media: [{ type: 'file' }] },
    { kind: 'user', cursor: '3', text: 'x'.repeat(179) + '𠮷野' },
    { kind: 'turn', cursor: '4', turnId: 'stopped', status: 'interrupted' },
    { kind: 'user', cursor: '5', text: 'go' },
    { kind: 'assistant', cursor: '6', text: 'a'.repeat(200) },
  ]);
  assert.deepEqual(buildTurnIndex(segments), [
    { id: 'user:1', cursor: '1', prompt: '附件消息', reply: '附件回复' },
    { id: 'user:3', cursor: '3', prompt: 'x'.repeat(179) + '…', reply: '本轮已中断。' },
    { id: 'user:5', cursor: '5', prompt: 'go', reply: 'a'.repeat(180) + '…' },
  ]);
  assert.deepEqual(buildTurnIndex([]), []);
});

test('partitionTimelineRows isolates adaptation_incomplete gaps out of normal chat flow', () => {
  const rows = [
    { kind: 'user', cursor: '1', text: '你好' },
    { kind: 'gap', cursor: '2', code: 'adaptation_incomplete' },
    { kind: 'assistant', cursor: '3', text: '你好，我在。' },
    { kind: 'gap', cursor: '4', code: 'adaptation_incomplete' },
  ];
  const { visibleRows, diagnosticsGaps } = partitionTimelineRows(rows);
  assert.equal(visibleRows.length, 2);
  assert.equal(diagnosticsGaps.length, 2);
  assert.equal(diagnosticsGaps[0].code, 'adaptation_incomplete');
});

test('buildTimelineSegments handles R3 three-state tools, DSH JSON args, Pi diff details, workspace.changes, reasoningState, and liveTools dedup', () => {
  const rows = [
    { kind: 'user', cursor: '1', text: '执行命令并修改文件' },
    {
      kind: 'tool',
      cursor: '2',
      callId: 'call-dsh-1',
      name: 'bash',
      status: 'completed',
      argumentsState: 'available',
      arguments: '{"command":"printf R3_OK"}',
      availability: 'available',
      output: 'R3_OK',
      durationMs: 42,
    },
    {
      kind: 'tool',
      cursor: '3',
      callId: 'call-pi-edit',
      name: 'edit',
      status: 'completed',
      argumentsState: 'available',
      arguments: { path: 'demo.txt', oldText: 'A', newText: 'B' },
      availability: 'available',
      output: 'Edited demo.txt',
      details: { diff: '-1 A\n+1 B', firstChangedLine: 1 },
      durationMs: 15,
    },
    {
      kind: 'tool',
      cursor: '4',
      callId: 'call-restricted',
      name: 'read',
      status: 'completed',
      argumentsState: 'restricted',
      availability: 'restricted',
      output: '',
      restricted: true,
    },
    {
      kind: 'tool',
      cursor: '5',
      callId: 'call-unrecorded',
      name: 'ls',
      status: 'completed',
      argumentsState: 'not_recorded',
      availability: 'not_recorded',
      output: '',
    },
    {
      kind: 'tool',
      cursor: '6',
      callId: 'call-err',
      name: 'bash',
      status: 'failed',
      argumentsState: 'available',
      arguments: '{"command":"false"}',
      availability: 'available',
      output: '',
      error: { name: 'ShellError', code: 'E_EXIT', reason: 'exit code 1' },
    },
    {
      kind: 'event',
      cursor: '7',
      eventKey: 'workspace.changes',
      value: { seq: 41, turn: 1, lifetime: 'session' },
    },
    {
      kind: 'assistant',
      cursor: '8',
      text: '已完成操作。',
      reasoning: '',
      reasoningState: 'restricted',
    },
  ];

  const liveTools = [
    { call_id: 'call-pi-edit', name: 'edit', phase: 'tool_execution_end', status: 'completed', duration_ms: 15 },
    { call_id: 'call-running-live', name: 'grep', phase: 'tool_execution_start', status: 'running' },
  ];

  const { segments, unmatchedLiveTools } = buildTimelineSegments(rows, [], { isRunning: true, liveTools });

  assert.equal(segments[0].type, 'user');
  assert.equal(segments[1].type, 'process-group');
  const steps = segments[1].steps;
  assert.equal(steps.length, 5);

  // DSH bash JSON parsed & expandable
  assert.equal(steps[0].hasDetail, true);
  assert.equal(steps[0].commandLine, 'printf R3_OK');
  assert.match(steps[0].argsFormatted, /"command": "printf R3_OK"/);
  assert.equal(steps[0].output, 'R3_OK');

  // Pi edit object args + diff details
  assert.equal(steps[1].hasDetail, true);
  assert.equal(steps[1].piDetails.firstChangedLine, 1);
  assert.match(steps[1].piDetails.diff, /\+1 B/);

  // Restricted -> static, no fake expand
  assert.equal(steps[2].hasDetail, false);
  assert.equal(steps[2].restricted, true);
  assert.equal(steps[2].restrictedReason, '详情受限');

  // Not recorded -> static, no fake expand
  assert.equal(steps[3].hasDetail, false);
  assert.equal(steps[3].restricted, false);
  assert.equal(steps[3].restrictedReason, '未记录详情');

  // DSH error object formatted
  assert.equal(steps[4].hasDetail, true);
  assert.equal(steps[4].errorText, '[E_EXIT] ShellError: exit code 1');

  // workspace.changes promoted to dedicated file-changes segment
  assert.equal(segments[2].type, 'file-changes');
  assert.equal(segments[2].seq, 41);

  // Restricted reasoning step -> static, not treated as error, precedes formal prose
  assert.equal(segments[3].type, 'process-group');
  assert.equal(segments[3].steps[0].kind, 'thinking');
  assert.equal(segments[3].steps[0].hasDetail, false);
  assert.equal(segments[3].steps[0].restricted, true);

  // Formal prose never collapsed or reordered
  assert.equal(segments[4].type, 'assistant');
  assert.equal(segments[4].text, '已完成操作。');

  // liveTools deduplicated against persisted rows by call_id
  assert.equal(unmatchedLiveTools.length, 1);
  assert.equal(unmatchedLiveTools[0].callId, 'call-running-live');

  // Standalone formatters sanity
  assert.equal(formatToolArguments({ path: '/tmp/a.txt' }).targetPath, '/tmp/a.txt');
  assert.equal(formatToolError({ code: 'E1', name: 'Err', reason: 'boom' }), '[E1] Err: boom');
});

test('workspace names remain scoped to the active host while its catalog reloads', () => {
  const other = { host: 'antigravity', workspaceId: 'local', label: 'local · Antigravity' };
  const shared = { workspaceId: 'local', name: 'Shared project' };
  const current = { host: 'claude-code', workspaceId: 'local', label: 'local · Claude Code' };
  assert.equal(resolveWorkspaceName('local', current.host, [other]), 'local');
  assert.equal(resolveWorkspaceName('local', current.host, [other, shared]), 'Shared project');
  assert.equal(resolveWorkspaceName('local', current.host, [other, shared, current]), current.label);
  assert.equal(resolveWorkspaceName('local', other.host, [current, other]), other.label);
});

test('workspace grouping keys by normalized full path, disambiguates colliding basenames, and avoids UUIDs', () => {
  const workspaces = [
    { host: 'dsh', workspaceId: 'ws-a', path: '/work/frontend/app/' },
    { host: 'pi', workspaceId: 'ws-a-pi', path: '/work/frontend/app' },
    { host: 'dsh', workspaceId: 'ws-b', path: '/work/backend/app' },
    { host: 'pi', workspaceId: 'ws-c', path: '/work/docs/handbook' },
  ];

  const keyA1 = resolveWorkspaceGroupKey('ws-a', 'dsh', workspaces);
  const keyA2 = resolveWorkspaceGroupKey('ws-a-pi', 'pi', workspaces);
  const keyB = resolveWorkspaceGroupKey('ws-b', 'dsh', workspaces);
  assert.equal(keyA1.key, keyA2.key); // Same normalized full path merges across hosts
  assert.notEqual(keyA1.key, keyB.key); // Different full paths with same basename NEVER merge

  const sessions = [
    { host: 'dsh', workspaceId: 'ws-a', nativeHandle: 'h1', title: '前端任务', mode: 'continue', running: false, lastActivity: 3000 },
    { host: 'pi', workspaceId: 'ws-a-pi', nativeHandle: 'h2', title: '前端 Pi', mode: 'continue', running: false, lastActivity: 2000 },
    { host: 'dsh', workspaceId: 'ws-b', nativeHandle: 'h3', title: '后端任务', mode: 'continue', running: false, lastActivity: 2500 },
    { host: 'pi', workspaceId: 'ws-c', nativeHandle: 'h4', title: '文档任务', mode: 'read', catalogState: 'busy', lastActivity: 1500 },
    { host: 'pi2', workspaceId: '', nativeHandle: 'h5', title: '孤立会话', mode: 'continue', running: true, lastActivity: 4000 },
  ];

  const { groups, counts } = groupSessionsByWorkspace(sessions, workspaces);
  assert.equal(counts.all, 5);
  assert.equal(groups.length, 4); // frontend/app, backend/app, handbook, general

  const frontendGrp = groups.find((g) => g.fullPath === '/work/frontend/app');
  const backendGrp = groups.find((g) => g.fullPath === '/work/backend/app');
  const handbookGrp = groups.find((g) => g.fullPath === '/work/docs/handbook');
  const generalGrp = groups.find((g) => g.isGeneral);

  assert.equal(frontendGrp.items.length, 2);
  assert.equal(frontendGrp.name, 'app (frontend)');
  assert.equal(backendGrp.items.length, 1);
  assert.equal(backendGrp.name, 'app (backend)');
  assert.equal(handbookGrp.name, 'handbook'); // No collision -> clean basename
  assert.equal(handbookGrp.items[0].externalLabel, '外部运行中');
  assert.equal(generalGrp.name, '通用会话');

  // Fallback when no path field exists (never shows raw UUID)
  assert.equal(resolveWorkspaceName('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'dsh', []), '本地工作区');
  assert.equal(
    resolveWorkspaceName('9a8c3b12-4d5e-4f6a-8b9c-0123456789ab', 'dsh', [
      { host: 'dsh', workspaceId: '9a8c3b12-4d5e-4f6a-8b9c-0123456789ab', label: 'DSH / Rovewire' },
    ]),
    'Rovewire'
  );
});

test('global search finds a host by its display label and retains scoped drafts', () => {
  const status = { hosts: { home: { label: 'Office Pi' }, local: { label: 'Studio' } } };
  const sessions = ['home', 'local'].map(host => ({
    host, workspaceId: 'shared', nativeHandle: 'same', title: 'Shared title', boundKey: host,
  }));
  const { groups, counts } = groupSessionsByWorkspace(sessions, [], {
    searchQuery: '  office PI ', status, drafts: { home: 'a draft' },
  });
  assert.equal(counts.all, 1);
  assert.equal(groups[0].items[0].host, 'home');
  assert.equal(groups[0].items[0].hasDraft, true);
  assert.equal(groupSessionsByWorkspace(sessions, [], { searchQuery: 'missing', status }).groups.length, 0);
  assert.equal(sessions[0].hasDraft, undefined);
});

test('pending summaries count before the host discloses interaction details', () => {
  const result = getSessionStatus({}, { summary: { count: 3 }, pending: [], pendingKinds: [], mode: 'read' });
  assert.equal(result.awaiting, true);
  assert.equal(result.pendingCount, 3);
  assert.equal(result.isReadOnly, true);
  assert.equal(result.running, false);
});

test('empty conversations keep pending, disconnected and read-only states distinct from idle', () => {
  const store = { sseConnected: true, bindingReady: true, pendingRequests: {}, status: { hosts: { a: { connected: true } } } };
  const session = { key: 'k', host: 'a', mode: 'continue', controls: { can_submit: true } };
  assert.match(emptyConversationText(session, store), /已就绪/);
  assert.match(emptyConversationText({ ...session, mode: 'read' }, store), /只读/);
  assert.match(emptyConversationText({ ...session, summary: { count: 1 } }, store), /待处理/);
  assert.match(emptyConversationText(session, { ...store, bindingReady: false }), /恢复连接/);
  const pending = emptyConversationText(session, { ...store, pendingRequests: { k: {} } });
  assert.match(pending, /正在发送/);
  assert.doesNotMatch(pending, /回执|同步|刷新/);
  assert.match(emptyConversationText({ ...session, controls: { can_submit: false } }, store), /无法发送/);
});

test('sidebar activity follows the active stream and the refreshed inactive catalog independently', () => {
  const boundSessions = new Map([
    ['active', { running: true, summary: { count: 1 }, pending: [] }],
    ['other', { running: true, pending: [{}] }],
    ['temporary', { running: true, pending: [] }],
  ]);
  const rows = [
    { host: 'local', boundKey: 'active', catalogState: 'idle', running: false },
    { host: 'office', boundKey: 'other', catalogState: 'idle', running: false, pendingCount: 0 },
    { host: 'local', boundKey: 'temporary', ephemeral: true },
  ];
  const options = { boundSessions, activeKey: 'active' };
  const { counts, groups } = groupSessionsByWorkspace(rows, [], { ...options, statusFilter: 'running' });
  assert.deepEqual(counts, { all: 3, running: 2, awaiting: 1 });
  assert.deepEqual(groups[0].items.map(item => item.boundKey), ['active', 'temporary']);
  const refreshed = groupSessionsByWorkspace(rows, [], { ...options, hostFilter: 'office' });
  assert.deepEqual(refreshed.counts, { all: 1, running: 0, awaiting: 0 });
});

test('known host labels reuse existing marks without collapsing numbered installations', () => {
  assert.equal(agentKind('DeepSeek Harness'), 'dsh');
  assert.equal(agentKind('DEEPSEEK'), 'dsh');
  assert.equal(agentKind('Claude Code'), 'claude-code');
  assert.equal(agentKind('Pi'), 'pi');
  assert.equal(agentKind('Pi 2'), null);
  assert.equal(agentKind('Research Tool'), null);
});

test('host and protocol tabs always share the main stage, independent of host count', () => {
  for (const hosts of [{}, { a: {} }, { a: {}, b: {} }]) {
    for (const diagnosticsTab of ['overview', 'session']) {
      const view = diagnosticsView({ activeKey: 'bound', diagnosticsTab, status: { hosts }, catalog: { hosts } });
      assert.equal(view.layout, 'page');
      assert.deepEqual(view.tabs, ['overview', 'session']);
    }
  }
});

test('summary and attachment inbox use independent surfaces as the inbox grows', () => {
  for (const length of [0, 6, 7, 100]) {
    for (const diagnosticsTab of ['activity', 'files']) {
      const view = diagnosticsView({ activeKey: 'bound', diagnosticsTab, inbox: Array(length).fill({}) });
      assert.equal(view.layout, diagnosticsTab === 'activity' ? 'rail' : 'page');
      assert.deepEqual(view.tabs, [diagnosticsTab]);
    }
  }
});

test('settings and workbench entry points do not expose the conversation rail', () => {
  for (const state of [{ activeKey: 'bound', settingsOpen: true }, { activeKey: null }]) {
    for (const diagnosticsTab of ['overview', 'session', 'activity', 'files']) {
      const view = diagnosticsView({ ...state, diagnosticsTab });
      assert.equal(view.layout, 'page');
      assert.deepEqual(view.tabs, diagnosticsTab === 'files' ? ['files'] : ['overview', 'session']);
    }
  }
});

test('host marks distinguish dynamic labels and numbered installations without a registry', () => {
  const marks = ['Claude Code', 'Antigravity', 'Pi', 'Pi 2', 'DSH', 'My-host'].map(agentMark);
  assert.deepEqual(marks.map(mark => mark.initials), ['CC', 'A', 'P', 'P2', 'D', 'MH']);
  assert.deepEqual(agentMark('  CLAUDE  code '), marks[0]);
  assert.notEqual(agentMark('My-hub').hue, marks.at(-1).hue);
  assert.ok(marks.every(mark => Number.isInteger(mark.hue) && mark.hue >= 0 && mark.hue < 360));
});

test('host marks keep Unicode initials intact and fall back for missing names', () => {
  assert.equal(agentMark('星河 2').initials, '星2');
  assert.equal(agentMark('𐐀 host').initials, '𐐀H');
  assert.equal(agentMark('ßeta code').initials, 'SC');
  assert.equal(agentMark('  --- ').initials, '');
  assert.equal(agentMark().initials, '');
});

test('first-message drafts follow an agent installation within the current service instance', () => {
  const host = { host: 'pi', hostRef: 'pi-local' };
  const status = { instance: 'primary' };
  const key = firstDraftKey(status, host);
  assert.equal(firstDraftKey(status, { ...host, label: 'Pi' }), key);
  assert.notEqual(firstDraftKey(status, { ...host, host: 'pi2' }), key);
  assert.notEqual(firstDraftKey(status, { ...host, hostRef: 'replacement' }), key);
  assert.notEqual(firstDraftKey({ instance: 'secondary' }, host), key);
});

test('a first message requires one live grant for the selected agent and directory', () => {
  const host = { host: 'pi', hostRef: 'pi-local', connected: true };
  const workspace = { ...host, workspaceId: 'notes', groupId: 'notes', label: 'Notes', canCreate: true };
  const status = { ready: true, agents: { pi: host }, connections: { directories: [{ id: 'notes' }] } };
  const store = { status, catalog: { workspaces: [workspace] }, sseConnected: true, bindingReady: true };
  const target = options => firstMessageTarget({ ...store, ...options }, host, 'notes');
  assert.equal(target().byHost.get('pi'), 'notes');
  assert.equal(target({ status: { ...status, connections: undefined } }).byHost.get('pi'), 'notes');
  for (const patch of [{ sseConnected: false }, { bindingReady: false }, { catalogError: true }]) {
    assert.equal(target(patch), null);
  }
  for (const directories of [[], [{ id: 'other' }], [{ id: 'notes', offline: true }]]) {
    assert.equal(target({ status: { ...status, connections: { directories } } }), null);
  }
  for (const patch of [{ hostRef: 'replacement' }, { connected: false }]) {
    assert.equal(target({ status: { ...status, agents: { pi: { ...host, ...patch } } } }), null);
  }
  for (const patch of [{ hostRef: 'other' }, { canCreate: false }, { canRead: false }, { canContinue: false }]) {
    assert.equal(target({ catalog: { workspaces: [{ ...workspace, ...patch }] } }), null);
  }
  assert.equal(target({ catalog: { workspaces: [workspace, { ...workspace, hostRef: 'old' }] } }), null);
});

test('getHostEntries dynamically enumerates hosts without hardcoding dsh/pi/pi2', () => {
  const hosts = getHostEntries({
    hosts: {
      claude: { host: 'claude', label: 'Claude Code', connected: true, status: 'connected' },
      codex: { host: 'codex', label: 'Codex', connected: false, status: 'offline' },
    },
  });
  assert.equal(hosts.length, 2);
  assert.equal(hosts[0].host, 'claude');
  assert.equal(hosts[0].label, 'Claude Code');
  assert.equal(hosts[0].connected, true);
  assert.equal(hosts[1].host, 'codex');
  assert.equal(hosts[1].connected, false);
});

test('session counters respect the search and host across status changes', () => {
  const items = [
    { host: 'a', title: 'Build API', running: true },
    { host: 'a', title: 'Build UI', pendingCount: 1, awaiting: true },
    { host: 'b', title: 'Build CLI', running: true },
    { host: 'a', title: 'Release', running: true },
  ];
  for (const statusFilter of ['all', 'awaiting', 'running']) {
    const { counts, groups } = groupSessionsByWorkspace(items, [], {
      hostFilter: 'a', searchQuery: 'build', statusFilter,
    });
    assert.deepEqual(counts, { all: 2, awaiting: 1, running: 1 });
    assert.equal(groups.flatMap((g) => g.items).length, counts[statusFilter]);
  }
});

test('adding an existing workspace never grants creation on a typo', () => {
  assert.deepEqual(workspaceRequest('  /team/client files  '), { path: '/team/client files', create: false });
  for (const path of ['', '   ', '/', 'relative/child', './app', '/app\n/subfolder']) {
    assert.equal(workspaceRequest(path), null);
  }
});

test('a new workspace requires one folder name and an absolute parent', () => {
  assert.deepEqual(workspaceRequest('/team/', 'client files'), { path: '/team/client files', create: true });
  assert.deepEqual(workspaceRequest('/', 'app'), { path: '/app', create: true });
  const drive = 'Q:' + '\\';
  assert.deepEqual(workspaceRequest(drive + 'team\\', 'work'), { path: drive + 'team\\work', create: true });
  assert.equal(workspaceRequest('relative', 'app'), null);
  for (const name of ['', ' ', '.', '..', '../escape', 'a/b', 'a\\b', 'folder\nchild']) {
    assert.equal(workspaceRequest('/team', name), null);
  }
});

test('workspace selection follows only a unique directory in the refreshed catalog', () => {
  const one = { host: 'pi', workspaceId: 'one', path: '/team/app', groupId: 'shared', canCreate: true };
  const other = { ...one, host: 'dsh', workspaceId: 'two' };
  const sameName = { ...one, workspaceId: 'three', path: '/other/app', groupId: 'other' };
  assert.equal(addedWorkspaceKey('/team/app/', [one, other, sameName]), 'group:shared');
  assert.equal(addedWorkspaceKey('/team/app', [sameName]), null);
  assert.equal(addedWorkspaceKey('/team/app', [one, { ...other, groupId: 'different' }]), null);
  assert.equal(addedWorkspaceKey('/team/app', []), null);
});

test('the quick parent choice requires an explicit path and a matching create grant', () => {
  const entry = { host: 'pi', workspaceId: 'one', path: '/team/app', canCreate: true };
  const [directory] = workspaceChoices([entry]);
  assert.equal(workspaceParent(directory, [entry]), entry.path);
  for (const stale of [
    { ...entry, canCreate: false },
    { ...entry, host: 'dsh' },
    { ...entry, workspaceId: 'two' },
    { ...entry, path: '/other/app' },
    { ...entry, path: undefined, label: entry.path },
  ]) {
    assert.equal(workspaceParent(directory, [stale]), '');
  }
  assert.equal(workspaceParent(undefined, [entry]), '');
  const ambiguous = [entry, { ...entry, workspaceId: 'two' }];
  assert.equal(workspaceParent(workspaceChoices(ambiguous)[0], ambiguous), '');
});

test('session launch resolves the selected directory for each connected host', () => {
  const [shared, limited] = workspaceChoices([
    { host: 'a', workspaceId: 'a1', path: '/team/build', canCreate: true },
    { host: 'b', workspaceId: 'b1', path: '/team/build/', canCreate: true },
    { host: 'a', workspaceId: 'a2', path: '/local/build', canCreate: true },
  ]);
  const a = { host: 'a', workspaceId: 'default-a', connected: true };
  const b = { host: 'b', workspaceId: 'default-b', connected: true };
  assert.notEqual(shared.label, limited.label);
  assert.equal(launchTarget(shared, a).workspaceId, 'a1');
  assert.equal(launchTarget(shared, b).workspaceId, 'b1');
  assert.equal(launchTarget(limited, a).workspaceId, 'a2');
  assert.equal(launchTarget(limited, b).workspaceId, undefined);
  assert.equal(launchTarget(shared, { ...a, connected: false }).workspaceId, undefined);
});

test('session launch rejects missing, ambiguous and non-creatable targets even with a host default', () => {
  const host = { host: 'a', workspaceId: 'default-a', connected: true };
  const entry = { host: 'a', workspaceId: 'a1', label: 'Work' };
  for (const catalog of [
    undefined, [], [entry], [{ ...entry, canCreate: false }], [{ ...entry, workspaceId: '', canCreate: true }],
    [{ ...entry, canCreate: true }, { ...entry, workspaceId: 'a2', canCreate: true }],
  ]) {
    const [directory] = workspaceChoices(catalog);
    const target = launchTarget(directory, host);
    assert.equal(target.workspaceId, undefined);
    assert.ok(target.reason);
  }
});

test('empty sessions use the same display and search title without changing the native title', () => {
  const row = { host: 'dsh', title: '', boundKey: 'bound', nativeHandle: 'native' };
  const snapshot = { host: row.host, key: row.boundKey, title: '  ' };
  const result = groupSessionsByWorkspace([row], [], {
    boundSessions: new Map([[row.boundKey, snapshot]]), searchQuery: '新会话',
  });
  assert.equal(result.totalFiltered, 1);
  const [item] = result.groups[0].items;
  assert.equal(item.displayTitle, sessionTitle(snapshot));
  assert.equal(item.displayTitle, '新会话');
  assert.equal(item.title, '');
  assert.equal(row.title, '');
});

test('untitled sessions get the same short label in navigation, search and the active header', () => {
  const workspaces = [
    { host: 'dsh', workspaceId: 'a', path: '/team/workspace' },
    { host: 'dsh', workspaceId: 'alias', path: '/team/workspace/' },
    { host: 'dsh', workspaceId: 'b', path: '/local/workspace' },
    { host: 'pi', workspaceId: 'a', path: '/team/workspace' },
  ];
  const row = Object.freeze({ host: 'dsh', workspaceId: 'a', title: '', boundKey: 'a1', sessionId: 'session-31ab', lastActivity: 0 });
  const rows = [
    row,
    { ...row, workspaceId: 'alias', title: '  ', boundKey: 'a2', sessionId: 'session-7cde', running: true },
    { ...row, workspaceId: 'b', boundKey: 'b', sessionId: 'session-1234' },
    { ...row, host: 'pi', boundKey: 'pi', title: '新会话', sessionId: 'session-1235' },
    { ...row, boundKey: 'named', title: 'Work', sessionId: 'session-1236' },
  ];
  const session = { ...row, key: 'a1', title: '新会话' };
  const boundSessions = new Map([[session.key, session]]);
  const catalog = { sessions: rows, workspaces };
  const items = filters => groupSessionsByWorkspace(rows, workspaces, { boundSessions, ...filters })
    .groups.flatMap(group => group.items);
  const all = items({});
  assert.deepEqual(all.filter(item => item.displayHint).map(item => item.displayHint), ['#7cde', '#31ab']);
  assert.equal(activeSessionHint(session, { catalog, sessions: boundSessions }), '#31ab');
  assert.equal(items({ statusFilter: 'running' })[0].displayHint, '#7cde');
  const [result] = items({ searchQuery: '#31AB' });
  assert.equal(result.boundKey, 'a1');
  assert.equal(result.displayTitle, '新会话');
  assert.equal(result.displayHint, '#31ab');
  assert.deepEqual(items({ searchQuery: '新会话 #31ab' }), [result]);
  assert.equal(result.title, '');
  assert.equal(row.displayHint, undefined);
  assert.equal(session.title, '新会话');
  boundSessions.set('a2', { ...rows[1], key: 'a2', title: 'Renamed' });
  assert.equal(activeSessionHint(session, { catalog, sessions: boundSessions }), '');
  assert.ok(items({}).every(item => !item.displayHint));
});

test('missing or colliding session suffixes stay distinct without revealing handles', () => {
  const row = { host: 'dsh', workspaceId: 'shared', title: '' };
  const sessions = [
    { ...row, nativeHandle: 'private-b', sessionId: 'first-aaaa' },
    { ...row, nativeHandle: 'private-c', sessionId: 'second-AAAA' },
    { ...row, nativeHandle: 'private-a' },
  ];
  const labels = rows => Object.fromEntries(groupSessionsByWorkspace(rows, []).groups[0].items
    .map(item => [item.nativeHandle, item.displayHint]));
  for (const subset of [sessions.slice(0, 2), sessions]) {
    const hints = labels(subset);
    assert.equal(new Set(Object.values(hints)).size, subset.length);
    assert.ok(Object.values(hints).every(value => /^#[a-z0-9]+$/i.test(value) && !value.includes('private')));
    assert.deepEqual(labels([...subset].reverse()), hints);
  }
  const bound = { ...row, nativeHandle: 'private-d', boundKey: 'd', sessionId: 'session-1fbb' };
  const mixed = [...sessions, bound];
  assert.equal(labels(mixed)['private-d'], '#1fbb');
  const current = { ...bound, key: 'd' };
  const store = { catalog: { sessions: [bound], workspaces: [] }, sessions: new Map([['d', current]]) };
  assert.equal(activeSessionHint(current, store), '');
  store.catalog.sessions.push(...sessions);
  assert.equal(activeSessionHint(current, store), '#1fbb');
  assert.equal(activeSessionHint({ ...row, nativeHandle: 'private-b' }, store), labels(mixed)['private-b']);
});

test('numeric session IDs cannot collide with generated display numbers in a large catalog', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ host: 'dsh', workspaceId: 'a', nativeHandle: 'item-' + i }));
  rows.push({ host: 'dsh', workspaceId: 'a', sessionId: 'session-1000' });
  const { groups } = groupSessionsByWorkspace(rows, []);
  assert.equal(new Set(groups[0].items.map(row => row.displayHint)).size, rows.length);
});

test('a blank catalog title can use only its matching bound session', () => {
  const row = { host: 'pi', title: ' ', boundKey: 'bound' };
  const snapshot = { host: row.host, key: row.boundKey, title: '  Triage  ' };
  assert.equal(sessionTitle(row, snapshot), 'Triage');
  assert.equal(sessionTitle({ ...row, title: 'Pinned' }, snapshot), 'Pinned');
  assert.equal(sessionTitle(row, { ...snapshot, host: 'dsh' }), '新会话');
  assert.equal(sessionTitle(row, { ...snapshot, key: 'other' }), '新会话');
  assert.equal(sessionTitle({ host: 'pi' }, { host: 'pi', title: 'Other' }), '新会话');
});

test('model grants distinguish an unsupported operation from a disabled or missing grant', () => {
  const model = { provider: 'rw-local', model_id: 'local-model', efforts: ['low'] };
  const session = {
    mode: 'continue', model, features: ['model.list', 'model.select'],
    capabilities: { operations: { 'reasoning.select': { enabled: false, reason: 'unsupported_capability' } } },
  };
  assert.deepEqual(modelGrants(session), { list: true, select: true, reasoning: false });
  const picker = modelPickerState(session, [model]);
  assert.equal(picker.offersLevels(model), false);
  assert.equal(picker.hasLevels, false);
  assert.match(picker.effortNote, /不支持/);
  assert.match(modelPickerState({ ...session, capabilities: {} }, [model]).effortNote, /未开放/);
  assert.equal(modelPickerState({ ...session, running: true }, [model]).effortNote, '');
});

test('next-turn selections never relabel the observed model or another provider with the same model ID', () => {
  const active = { provider_id: 'one', model_id: 'base', name: 'Currently running', efforts: ['low'] };
  const next = { provider_id: 'two', model_id: 'base', name: 'Next model', efforts: ['high'] };
  const model = { provider_id: next.provider_id, model_id: next.model_id };
  const session = {
    mode: 'continue', model: active, thinkingLevel: 'low', features: ['model.list', 'reasoning.select'],
    pendingSettings: { model, effort: 'high', presetId: 'read-only', modeId: 'plan' },
  };
  const picker = modelPickerState(session, [active, next]);
  assert.equal(picker.current, next);
  assert.deepEqual(picker.available, [next]);
  assert.deepEqual(picker.pending, session.pendingSettings);
  assert.equal(picker.canSwitch, false);
  assert.equal(picker.offersLevels(next), true);
  assert.equal(resolveModelDisplay(session, { models: [active, next] }).current, active);
  const partial = resolveModelDisplay(session, { models: [next] });
  assert.equal(partial.current, null);
  assert.equal(partial.provider, 'one');
  assert.equal(partial.name, 'base');
  delete session.pendingSettings;
  assert.equal(modelPickerState(session, [active, next]).current, active);
});

test('a notice, read-only binding or incomplete next-turn identity cannot grant a reasoning target', () => {
  const model = { provider_id: 'one', model_id: 'base', efforts: ['low'] };
  const session = { mode: 'continue', model, notice: '待下次发送生效' };
  for (const other of [null, {}, { model_id: 'next' }, { provider_id: 'two' },
    { model_id: [], provider_id: 'two' }, { model_id: '  ', provider_id: 'two' }]) {
    const pendingSettings = { model: other, effort: 'high', presetId: false, modeId: {} };
    const settings = nextTurnSettings({ ...session, pendingSettings });
    assert.ok(Object.values(settings).every(value => value === undefined));
    assert.equal(modelPickerState({ ...session, pendingSettings }, [model]).current, model);
  }
  const read = nextTurnSettings({ mode: 'read', pendingSettings: { model, effort: 'low', presetId: 'full' } });
  assert.ok(Object.values(read).every(value => value === undefined));
});

test('reasoning choices depend on the individual available model and its advertised levels', () => {
  const model = { provider: 'rw-local', model_id: 'local-model', efforts: [] };
  const other = { ...model, model_id: 'other', efforts: ['off', 'high'] };
  const session = { mode: 'continue', model, features: ['model.list', 'model.select', 'reasoning.select'] };
  const picker = modelPickerState(session, [model, other]);
  assert.equal(picker.hasLevels, true);
  assert.equal(picker.offersLevels(model), false);
  assert.equal(picker.offersLevels(other), true);
  assert.equal(picker.offersLevels({ ...other, available: false }), false);
  assert.equal(picker.offersLevels({ ...other, efforts: undefined }), false);
  assert.match(picker.effortNote, /当前模型未提供/);
  assert.equal(modelPickerState({ ...session, model: other }, [model, other]).effortNote, '');
  assert.deepEqual(modelGrants({ ...session, running: true }), modelGrants(session));
});

test('reasoning-only access stays on the provider and model confirmed by the session', () => {
  const models = ['first', 'second'].map(provider => ({ provider, model_id: 'shared', efforts: ['low', 'high'] }));
  const session = {
    mode: 'continue', model: { provider_id: 'second', model_id: 'shared' },
    features: ['model.list', 'reasoning.select'],
  };
  const picker = modelPickerState(session, models);
  assert.equal(picker.current, models[1]);
  assert.equal(picker.canSwitch, false);
  assert.equal(picker.hasLevels, true);
  assert.deepEqual(picker.available, [models[1]]);
  assert.equal(sameModel(session.model, models[0]), false);
  assert.equal(sameModel(undefined, undefined), false);
  assert.equal(modelPickerState({ ...session, model: null }, models).hasLevels, false);
});

test('model and reasoning menus require independent grants and an idle, writable session', () => {
  const models = [{ provider: 'p', model_id: 'x', efforts: ['low'] }];
  const session = { mode: 'continue', features: ['model.list', 'model.select', 'reasoning.select'] };
  assert.equal(modelPickerState(session, models).hasLevels, true);
  assert.equal(modelPickerState(session, models).canSwitch, true);
  for (const override of [{ mode: 'read' }, { running: true }, { features: ['model.select'] }]) {
    const picker = modelPickerState({ ...session, ...override }, models);
    assert.equal(picker.canSwitch, false);
    assert.equal(picker.canSetEffort, false);
  }
  const disabled = { operations: { 'reasoning.select': { enabled: false } } };
  const picker = modelPickerState({ ...session, capabilities: disabled }, models);
  assert.equal(picker.canSwitch, true);
  assert.equal(picker.hasLevels, false);
  assert.equal(modelPickerState(session, [{ ...models[0], available: false }]).hasLevels, false);
});

test('resolveSessionModel prefers authoritative R3 session.model and never guesses first model', () => {
  const unknown = resolveSessionModel({ rows: [], model: null }, { models: [{ model_id: 'guess-me' }] }, {});
  assert.equal(unknown, null);

  const fromSnapshot = resolveSessionModel(
    { rows: [], model: { provider: 'rw-local', model_id: 'demo-model', source: 'effective' } },
    { models: [{ provider: 'other', model_id: 'other-model' }] },
    {}
  );
  assert.equal(fromSnapshot.modelId, 'demo-model');
  assert.equal(fromSnapshot.source, 'effective');
});

test('available reasoning renders as expandable thinking step with full text', () => {
  const rows = [
    { kind: 'user', cursor: '1', text: '解释原因' },
    {
      kind: 'assistant',
      cursor: '2',
      text: '这是正式结论。',
      reasoning: '第一步：检查输入边界。\n第二步：确认状态流转。',
      reasoningState: 'available',
    },
  ];
  const { segments } = buildTimelineSegments(rows, [], { isRunning: false });
  assert.equal(segments[1].type, 'process-group');
  const thinking = segments[1].steps[0];
  assert.equal(thinking.kind, 'thinking');
  assert.equal(thinking.hasDetail, true);
  assert.equal(thinking.restricted, false);
  assert.match(thinking.detail, /检查输入边界/);
  assert.equal(segments[2].type, 'assistant');
  assert.equal(segments[2].text, '这是正式结论。');
});

test('architectural invariants: only packages/ui/transport.js uses fetch/EventSource and no view hardcodes host lists', () => {
  const frontendFiles = [
    ...readdirSync(uiDir).filter((f) => f.endsWith('.js')).map((f) => resolve(uiDir, f)),
    ...readdirSync(webDir).filter((f) => f.endsWith('.js')).map((f) => resolve(webDir, f)),
  ];

  for (const file of frontendFiles) {
    const src = readFileSync(file, 'utf8');
    const isTransport = file === resolve(uiDir, 'transport.js');
    if (!isTransport) {
      assert.doesNotMatch(src, /\bfetch\s*\(/, `Non-transport file must not call fetch(): ${file}`);
      assert.doesNotMatch(src, /\bnew\s+EventSource\b/, `Non-transport file must not use EventSource: ${file}`);
    } else {
      assert.match(src, /\bfetch\s*\(/);
      assert.match(src, /\bnew\s+EventSource\b/);
    }
    assert.doesNotMatch(
      src,
      /\[\s*['"]dsh['"]\s*,\s*['"]pi['"]\s*,\s*['"]pi2['"]\s*\]/,
      `Frontend file must not hardcode ['dsh','pi','pi2']: ${file}`
    );
  }
});

test('a local bubble survives repeated prompts until the matching new user record', () => {
  const send = { requestId: 'new', cut: '9007199254740992', text: 'again' };
  const row = { kind: 'user', text: 'again', cursor: '9007199254740993' };
  assert.equal(hasUserEcho([{ ...row, cursor: send.cut }], send), false);
  assert.equal(hasUserEcho([{ ...row, kind: 'assistant' }], send), false);
  assert.equal(hasUserEcho([{ ...row, clientMessageId: 'other' }], send), false);
  assert.equal(hasUserEcho([{ ...row, text: 'different' }], send), false);
  assert.equal(hasUserEcho([row], send), true);
  assert.equal(hasUserEcho([{ ...row, clientMessageId: 'new', text: 'normalized' }], send), true);
});

test('tool records follow assistant content positions across host order and late results', () => {
  const tool = { kind: 'tool', callId: 'x', name: 'bash', status: 'proposed', arguments: { command: 'pwd' } };
  const parent = {
    kind: 'assistant', messageId: 'a', reasoning: 'A', toolCalls: ['x'],
    blocks: [{ kind: 'reasoning', text: 'A' }, { kind: 'tool', callId: 'x' }],
  };
  const answer = { kind: 'assistant', messageId: 'b', reasoning: 'B', text: 'answer' };
  const result = { kind: 'tool', callId: 'x', status: 'completed', output: 'ok' };
  for (const rows of [[tool, parent, result, answer], [parent, tool, result, answer]]) {
    const { segments, unmatchedLiveTools } = buildTimelineSegments(rows, [], {
      liveTools: [{ call_id: 'x', phase: 'tool_execution_end' }],
    });
    const [group, prose] = segments;
    assert.equal(group.autoCollapsed, true);
    assert.deepEqual(group.steps.map(s => s.detail || s.name), ['A', 'bash', 'B']);
    assert.equal(group.steps[1].commandLine, 'pwd');
    assert.equal(group.steps[1].output, 'ok');
    assert.equal(prose.text, 'answer');
    assert.deepEqual(unmatchedLiveTools, []);
  }
});

test('parallel calls use block order, preserve prose and leave unrelated tools alone', () => {
  const tool = callId => ({ kind: 'tool', callId, name: callId });
  const parent = {
    kind: 'assistant', messageId: 'm', toolCalls: ['a', 'b'], reasoningState: 'restricted',
    blocks: [
      { kind: 'text', text: 'before' },
      { kind: 'reasoning', text: 'hidden' },
      tool('a'), tool('b'),
      { kind: 'text', text: 'after' },
    ],
  };
  const { segments, unmatchedLiveTools } = buildTimelineSegments(
    [tool('outside'), tool('b'), parent], [], { liveTools: [{ call_id: 'a', name: 'read', status: 'running' }] }
  );
  assert.deepEqual(segments.map(s => s.text || s.steps.map(t => t.kind === 'thinking' ? t.detail : t.callId)),
    [['outside'], 'before', ['', 'a', 'b'], 'after']);
  assert.equal(segments[2].steps[0].restricted, true);
  assert.equal(segments[2].steps[1].name, 'read');
  assert.deepEqual(unmatchedLiveTools, []);
});

test('all browser modules parse as standard JavaScript without type stripping', async () => {
  const {spawnSync} = await import('node:child_process');
  const {readdirSync, readFileSync} = await import('node:fs');
  const root = new URL('.',import.meta.url);
  for (const name of [...readdirSync(root).filter(n=>n.endsWith('.js')),'../../apps/web/app.js']) {
    const r = spawnSync(process.execPath,['--input-type=module','--check'],{input:readFileSync(new URL(name,root))});
    assert.equal(r.status,0,name+' '+r.stderr);
  }
});

test('running sends prefer a later turn and explicit steering respects host controls', () => {
  const session = { running: true, controls: { can_steer: true }, submitModes: ['steer', 'start', 'follow_up'] };
  assert.equal(sendMode(session), 'follow_up');
  assert.equal(sendMode(session, true), 'steer');
  session.submitModes = ['steer', 'queue'];
  assert.equal(sendMode(session), 'queue');
  session.submitModes = ['steer'];
  assert.equal(sendMode(session), 'steer');
  session.controls.can_steer = false;
  assert.equal(sendMode(session), undefined);
  session.submitModes = ['start', 'follow_up', 'steer'];
  assert.equal(sendMode(session, true), undefined);
  assert.equal(sendMode(session), 'follow_up');
  session.running = false;
  assert.equal(sendMode(session), undefined);
  session.controls.can_submit = true;
  assert.equal(sendMode(session, true), 'start');
});

test('steer-first keyboard mapping never starts an idle queued message or changes intent', () => {
  const session = {runningEnterMode:'steer', running:true, submitModes:['queue','start','steer'],
    controls:{can_submit:false,can_steer:true}};
  assert.equal(sendMode(session),'steer');
  assert.equal(sendMode(session,true),'queue');
  session.controls.can_steer=false;
  assert.equal(sendMode(session),undefined);
  assert.equal(sendMode(session,true),'queue');
  session.running=false;
  session.controls.can_submit=true;
  assert.equal(sendMode(session),'start');
  assert.equal(sendMode(session,true),undefined);
});

test('desktop waits for gateway events and leaves empty installations and directories idle', async () => {
  const { recovery, calls, timers, status, store, catalog } = recoveryFixture();
  Object.assign(status, {workbench:{state:'ready'}, ready:false, agents:{}, gateway:{state:'starting'}});
  await recovery.open();
  for (const state of ['error','ready']) {
    status.gateway.state = state;
    await recovery.check();
    assert.equal(store.activeKey, null);
    assert.deepEqual(store.catalog.sessions, []);
    assert.equal(timers.size, 0);
    assert.equal(store.drafts.before, 'unsent text');
  }
  assert.deepEqual(calls, ['status','status','status']);
  status.agents.agent = {connected:true};
  catalog.workspaces = [];
  await recovery.check();
  assert.deepEqual(calls.slice(3), ['status','catalog']);
  assert.equal(store.activeKey, null);
  assert.equal(timers.size, 0);
});

test('authenticated shutdown accepts a terminal HTTP response after the SSE client has closed', async t => {
  const original = globalThis.EventSource;
  let events;
  t.after(() => {
    if (original) globalThis.EventSource = original;
    else delete globalThis.EventSource;
  });
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this; }
    close() {}
  };
  const transport = createHttpTransport();
  let stopped = false;
  transport.connectEvents({onShutdown() { stopped = true; }});
  events.dispatchEvent(new MessageEvent('hello', {data:JSON.stringify({id:'owner',revision:3})}));
  t.mock.method(globalThis,'fetch',async (path, options) => {
    if (path === '/status') return Response.json({revision:3,method:'host_exchange',capability:'host_session_v1_r3'},
      {headers:{'X-Rovewire-Session':'session-one'}});
    assert.equal(path,'/api/shutdown');
    assert.equal(options.headers['X-Rovewire-Session'],'session-one');
    events.dispatchEvent(new Event('service.stopping'));
    return Response.json({status:'stopping'},{status:202});
  });
  await transport.getStatus();
  assert.deepEqual(await transport.shutdown(),{status:'stopping'});
  assert.equal(stopped,true);
});

test('connection store uses service onboarding and refreshes only after commit',async()=>{
  const {AgentConnectionStore}=await import('./agent-connections.js');
  let refresh=0;
  const model=new AgentConnectionStore({
    async connections(action,id) {
      if (action==='offline') throw Object.assign(Error('private'),{code:'invalid_package'});
      return {connections:{showOnboarding:action==='scan',installations:[{id,connected:action==='connect'}]}};
    },
  },()=>refresh++);
  await model.act('scan');
  assert.equal(model.data.showOnboarding,true);
  assert.equal(await model.act('offline','A'),false);
  assert.match(model.error,/校验失败/);
  assert.equal(refresh,0);
  assert.equal(await model.act('connect','A'),true);
  assert.equal(refresh,1);
  assert.equal(model.data.showOnboarding,false);
});

test('directory actions refresh after service confirmation and never post a typed path',async()=>{
  const {AgentConnectionStore}=await import('./agent-connections.js');
  const order=[];
  const model=new AgentConnectionStore({async connections(action,id){
    order.push([action,id]);
    if(id==='lost')throw Object.assign(Error(),{code:'workspace_unavailable'});
    return {connections:{installations:[]}};
  }},()=>order.push('refresh'));
  await model.act('workspace');
  await model.act('sync','one');
  await model.act('remove','two');
  assert.equal(await model.act('remove','lost'),false);
  assert.deepEqual(order,[['workspace',undefined],'refresh',['sync','one'],'refresh',['remove','two'],'refresh',['remove','lost']]);
});

test('occupancy labels describe resumable and occupied states without sounding broken', () => {
  assert.equal(occupancyLabels.managed_active, '本机运行中');
  assert.equal(occupancyLabels.managed_cooling, '空闲');
  const warm = { mode: 'continue', occupancy: 'managed_cooling', controls: { can_release: false } };
  assert.equal(canReleaseSession(warm), false);
  warm.features = ['session.release'];
  assert.equal(canReleaseSession(warm), false);
  warm.controls.can_release = true;
  assert.equal(canReleaseSession(warm), true);
  assert.equal(canReleaseSession({ ...warm, mode: 'read' }), false);
  warm.capabilities = { operations: { 'session.release': { enabled: false } } };
  assert.equal(canReleaseSession(warm), false);
  for (const key of ['detached_idle', 'external_unknown']) {
    assert.equal(occupancyLabels[key], '可续聊');
    assert.doesNotMatch(occupancyLabels[key], /未知|只读|错误|异常/);
  }
  assert.match(occupancyLabels.external_locked, /外部占用/);
  assert.match(occupancyLabels.external_locked, /请回外部应用停止/);
  assert.notEqual(occupancyLabels.external_unknown, occupancyLabels.external_locked);
});

test('external_locked gives retry and fork exits plus the independence note; unknown stays sendable', () => {
  const locked = {
    occupancy: 'external_locked', mode: 'continue', running: false,
    submitModes: ['start'], controls: { can_submit: true },
    features: ['session.fork_latest'],
    capabilities: { operations: { 'session.fork_latest': { enabled: true } } },
  };
  const notice = occupancyNotice(locked);
  assert.equal(notice.title, externalLockedCopy.title);
  assert.match(notice.title, /这段对话正在外部应用里进行/);
  assert.match(notice.hint, /外部任务结束后即可继续发送/);
  assert.match(notice.hint, /草稿/);
  assert.match(notice.independence, /可以直接分叉/);
  assert.match(notice.independence, /停止原会话也不影响新对话/);
  assert.equal(notice.retryLabel, '继续对话');
  assert.equal(notice.forkLabel, '分叉');
  assert.equal(notice.canFork, true);
  assert.deepEqual(sendModes(locked), []);
  assert.equal(sendMode(locked), undefined);

  const unknown = { ...locked, occupancy: 'external_unknown' };
  assert.equal(occupancyNotice(unknown), null);
  assert.equal(occupancyNotice({ ...locked, occupancy: 'detached_idle' }), null);
  assert.doesNotMatch(occupancyLabels[unknown.occupancy], /外部占用/);
  assert.equal(occupancyHint(unknown), '发送消息继续对话');
  assert.equal(occupancyHint({ ...locked, occupancy: 'detached_idle' }), '');
  assert.equal(sendMode(unknown), 'start');

  const readOnly = { ...locked, mode: 'read' };
  const readNotice = occupancyNotice(readOnly);
  assert.equal(readNotice.canFork, false);
  assert.equal(readNotice.independence, '');
  assert.match(readNotice.hint, /只读/);
  assert.doesNotMatch(occupancyRetryNotice(readOnly).text, /分叉|继续发送/);
  assert.doesNotMatch(externalLockedCopy.blockedSend, /分叉/);
  assert.deepEqual(occupancyRetryNotice(locked), { kind: 'warn', text: externalLockedCopy.stillLocked });
  assert.equal(occupancyRetryNotice({ ...locked, occupancy: 'detached_idle' }).kind, 'good');
  assert.equal(occupancyRetryNotice({ ...locked, mode: 'read', occupancy: 'detached_idle' }).kind, 'info');
});

test('fork availability requires writable access and an enabled session.fork_latest feature', () => {
  assert.equal(featureEnabled({ features: ['session.fork_latest'] }, 'session.fork_latest'), true);
  assert.equal(featureEnabled({ capabilities: { operations: { 'session.fork_latest': { enabled: true } } } }, 'session.fork_latest'), true);
  assert.equal(featureEnabled({ features: ['session.fork_latest'], capabilities: { operations: { 'session.fork_latest': { enabled: false } } } }, 'session.fork_latest'), false);
  assert.equal(canForkSession({ mode: 'read', features: ['session.fork_latest'] }), false);
  assert.equal(canForkSession({ mode: 'continue', features: ['model.select'] }), false);
  assert.equal(canForkSession({ mode: 'continue', features: ['session.fork_latest'] }), true);
  assert.equal(canForkSession({ mode: 'continue', features: [], capabilities: { operations: { 'session.fork_latest': { enabled: true } } } }), true);
});

test('sidebar status mapping keeps occupied and unknown distinct and preserves forkedFrom', () => {
  const unknown = getSessionStatus({ host: 'codex', occupancy: 'external_unknown' }, null);
  assert.equal(unknown.externalLabel, occupancyLabels.external_unknown);
  assert.equal(unknown.externalRunning, false);
  const locked = getSessionStatus({ host: 'codex', occupancy: 'external_locked' }, { occupancy: 'external_locked' });
  assert.equal(locked.externalLabel, occupancyLabels.external_locked);
  assert.equal(locked.externalRunning, true);
  assert.equal(getSessionStatus({ occupancy: 'detached_idle' }, null).externalLabel, occupancyLabels.detached_idle);

  const origin = { title: '重构工作台', native_id: 'origin-1' };
  const mapped = getSessionStatus({ host: 'codex', occupancy: 'detached_idle' }, { forkedFrom: origin });
  assert.deepEqual(mapped.forkedFrom, origin);
  assert.equal(getSessionStatus({ forkedFrom: origin }, null).forkedFrom, origin);
  assert.equal(forkOriginLabel(mapped), '分叉自：重构工作台');
  assert.deepEqual(forkOriginOf({ forkedFrom: origin }), { title: '重构工作台', nativeId: 'origin-1' });
  assert.equal(forkOriginLabel({ forkedFrom: { title: '  ' } }), '');
  assert.equal(forkOriginLabel({ forkedFrom: null }), '');

  const { groups } = groupSessionsByWorkspace([{
    host: 'codex', workspaceId: 'w', nativeHandle: 'forked', title: '新分支',
    occupancy: 'detached_idle', forkedFrom: origin,
  }], []);
  assert.equal(groups[0].items[0].forkedFrom.title, '重构工作台');
});

test('model entry and current model display work for new and existing sessions', () => {
  const operations = {
    'model.list': { enabled: true }, 'model.select': { enabled: true, scopes: ['session'] },
  };
  const fresh = { key: 'new', mode: 'continue', running: false, model: null, features: ['model.list', 'model.select'], capabilities: { operations } };
  const existing = { key: 'old', mode: 'continue', running: false, model: { provider: 'p1', model_id: 'm1' }, features: ['model.select'], capabilities: { operations } };
  for (const session of [fresh, existing]) {
    assert.equal(canSelectSessionModel(session), true);
    assert.equal(canSwitchSessionModel(session), true);
    assert.equal(canListSessionModels(session), true);
  }
  assert.equal(canSelectSessionModel({ mode: 'continue', features: [], capabilities: { operations: { 'model.select': { enabled: true }, 'model.list': { enabled: true } } } }), true);
  assert.equal(canSelectSessionModel({ mode: 'continue', features: [], capabilities: { modelSelect: true } }), true);
  assert.equal(canSelectSessionModel({ mode: 'continue', features: ['model.select'], capabilities: { operations: { 'model.select': { enabled: false } } } }), false);
  assert.equal(canSelectSessionModel({ ...fresh, mode: 'read' }), false);
  assert.equal(canSwitchSessionModel({ ...existing, running: true }), false);
  const denied = { ...fresh, capabilities: { operations: { 'model.list': { enabled: false } } } };
  assert.equal(canListSessionModels(denied), false);
  assert.equal(canSwitchSessionModel(denied), false);
  assert.equal(canListSessionModels({ ...fresh, capabilities: { operations: {} } }), true);
  assert.equal(canSetSessionEffort({ ...existing, features: ['model.select', 'reasoning.select'], capabilities: { operations: { ...operations, 'reasoning.select': { enabled: true } } } }), true);
  assert.equal(canSetSessionEffort({ ...existing, features: [], capabilities: { operations: { 'reasoning.select': { enabled: true } } } }), true);
  assert.equal(canSetSessionEffort({ ...existing, mode: 'read' }), false);
  assert.equal(canListSessionModels({ mode: 'continue', features: [], capabilities: { operations: { 'model.list': { enabled: true } } } }), true);

  const models = [
    { provider: 'p1', provider_id: 'p1', model_id: 'm1', name: 'Model One', available: true },
    { provider: 'p2', provider_id: 'p2', model_id: 'm1', name: 'Model One', available: true },
    { provider: 'p1', provider_id: 'p1', model_id: 'm2', name: 'Model Two', available: true },
  ];
  const ambiguous = resolveModelDisplay(existing, { models }, {});
  assert.equal(ambiguous.name, 'Model One');
  assert.equal(ambiguous.provider, 'p1');
  assert.equal(ambiguous.label, 'Model One · p1');
  assert.equal(ambiguous.current, models[0]);
  const unique = resolveModelDisplay({ ...existing, model: { provider: 'p1', model_id: 'm2' } }, { models }, {});
  assert.equal(unique.label, 'Model Two');
  const sameName = [
    { provider: 'p1', provider_id: 'p1', model_id: 'm2', name: 'Model Two' },
    { provider: 'p3', provider_id: 'p3', model_id: 'm3', name: 'Model Two' },
  ];
  assert.equal(resolveModelDisplay({ ...existing, model: { provider: 'p1', model_id: 'm2' } }, { models: sameName }, {}).label, 'Model Two · p1');
  const chosen = resolveModelDisplay(fresh, { models, currentModel: { provider: 'p2', model_id: 'm1' } }, {});
  assert.equal(chosen.label, 'Model One · p2');
  assert.equal(resolveModelDisplay(fresh, { models }, {}), null);
});

test('forkSession posts to the session fork endpoint and returns the new snapshot', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    calls.push({ path, method: options.method, body: JSON.parse(options.body) });
    return Response.json({ status: 'ok', session: { key: 'fork-key', forkedFrom: { title: '原会话' } } });
  });
  const transport = createHttpTransport();
  const res = await transport.forkSession('old/key?x');
  assert.deepEqual(calls, [{ path: '/api/sessions/old%2Fkey%3Fx/fork', method: 'POST', body: {} }]);
  assert.equal(res.status, 'ok');
  assert.equal(res.session.key, 'fork-key');
  assert.equal(res.session.forkedFrom.title, '原会话');
});

function roomySession(overrides = {}) {
  const operations = {
    'message.submit': { enabled: true },
    'model.select': { enabled: true, scopes: ['session'] },
    'model.list': { enabled: true },
    'reasoning.select': { enabled: true },
    'session.fork_latest': { enabled: true },
  };
  return {
    key: 'roomy-1', host: 'codex', hostRef: 'codex:1', workspaceId: '/work/roomy', nativeHandle: 'native-1',
    sessionId: 'sid-1', bindingId: 'roomy-1', title: '被外部占用的会话', mode: 'continue', persisted: true,
    epoch: 'e1', head: 'h1', viewId: 'v1', generation: 1,
    features: Object.keys(operations),
    controls: { can_submit: true, can_steer: false, can_cancel: false, can_respond: false, can_release: false },
    occupancy: 'external_locked', running: false, runningEnterMode: 'enter', submitModes: ['start'],
    attachmentPolicy: null, imageInputDisabled: false,
    capabilities: { commands: false, files: false, candidateKinds: [], content: ['text'], operations },
    scopeEffect: 'session', model: { provider: 'p1', provider_id: 'p1', model_id: 'm1' },
    thinkingLevel: 'medium', permissions: null,
    queue: [], queueStatus: 'idle', queueRevision: '1', expiredQueue: [],
    summary: { count: 0, kinds: [], blocking: false, claimable: false, unclaimed: false }, pendingKinds: [], pending: [],
    notice: null, commands: [], telemetry: { recent: [] }, rows: [], cut: '0', next: null, hasMore: false,
    live: {}, drafts: [], liveTools: [], forkedFrom: null, ...overrides,
  };
}

function roomyStore(session, overrides = {}) {
  const store = createStore();
  store.status = { instance: 'i1', hosts: { codex: { connected: true, label: 'Codex' } }, agents: { codex: { connected: true, label: 'Codex' } } };
  store.sseConnected = true;
  store.bindingReady = true;
  store.catalog = { hosts: { codex: { hostRef: 'codex:1', state: 'ready' } }, workspaces: [], sessions: [] };
  store.activeKey = session.key;
  store.sessions.set(session.key, session);
  store.modelCatalog.set(session.key, {
    loaded: true, loading: false, models: [
      { provider: 'p1', provider_id: 'p1', model_id: 'm1', name: 'Model One', available: true },
      { provider: 'p2', provider_id: 'p2', model_id: 'm1', name: 'Model One', available: true },
    ], failures: [], hasMore: false, next: null, error: '',
  });
  return Object.assign(store, overrides);
}

test('typing survives a control refresh without splitting IME edits or moving focus', t => {
  const { root, doc } = useFakeDom(t);
  const edits = [];
  const session = roomySession();
  const store = roomyStore(session);
  const view = createConversationView(root, {
    onInputDraft(text) {
      edits.push(text);
      store.drafts[store.activeKey] = text;
    },
    onComposerKeyDown: event => edits.push(event.key),
  });
  view.render(store);
  const input = view.getTextarea();
  input.focus();
  input.dispatchEvent({ type: 'compositionstart' });
  input.value = 'pin';
  input.dispatchEvent({ type: 'input', isComposing: true });
  input.dispatchEvent({ type: 'keydown', key: 'Enter' });
  store.notice = { kind: 'info', text: '正在重连' };
  view.render(store);
  assert.equal(doc.activeElement, input);
  assert.equal(input.value, 'pin');
  input.value = '拼';
  input.dispatchEvent({ type: 'compositionend' });
  input.dispatchEvent({ type: 'input' });
  input.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229 });
  input.setSelectionRange(0, 1);
  store.notice = null;
  store.selectedFiles[session.key] = ['expired'];
  view.render(store);
  assert.equal(view.getTextarea(), input);
  assert.equal(input.isConnected, true);
  assert.equal(input.selectionEnd, 1);
  assert.ok(root.querySelector('.remove-attachment'));
  assert.deepEqual(edits, ['拼']);

  const next = roomySession({ key: 'next-session' });
  store.sessions.set(next.key, next);
  store.activeKey = next.key;
  view.render(store);
  assert.notEqual(view.getTextarea(), input);
  assert.equal(view.getTextarea().value, '');
  input.value = 'stale';
  input.dispatchEvent({ type: 'input' });
  assert.deepEqual(edits, ['拼']);
  assert.equal(store.drafts[session.key], '拼');
});

test('the editor exposes a stable active option and activates it by click, not mouse down', t => {
  const { root } = useFakeDom(t);
  const store = roomyStore(roomySession({}));
  const picks = [];
  const view = createConversationView(root, { onPickTrigger: item => picks.push(item.id) });
  view.render(store);
  const input = view.getTextarea();
  store.trigger = { kind: 'at', open: true, index: 0,
    items: ['one', 'two'].map(id => ({ group: 'file', id, label: '@' + id })) };
  view.renderTrigger(store);
  const second = root.querySelector('#composer-option-1');
  store.trigger.index = 1;
  view.renderTrigger(store);
  assert.equal(second, root.querySelector('#composer-option-1'));
  assert.equal(input.getAttribute('aria-activedescendant'), second.id);
  assert.equal(second.getAttribute('aria-selected'), 'true');
  second.dispatchEvent({ type: 'mousedown', preventDefault() {} });
  assert.deepEqual(picks, []);
  second.click();
  assert.deepEqual(picks, ['two']);
  store.trigger.open = false;
  view.renderTrigger(store);
  assert.equal(input.getAttribute('aria-controls'), null);
  assert.equal(input.getAttribute('aria-activedescendant'), null);
});

test('a draft retains its other attachment controls until the resource scope changes', t => {
  const { root } = useFakeDom(t);
  const session = roomySession({});
  const store = roomyStore(session);
  const inbox = ['first', 'second'].map(id => ({ resource_id: id, kind: 'file', name: id + '.txt' }));
  store.inbox = inbox;
  store.selectedFiles[session.key] = ['first', 'second'];
  const mediaReader = { canPreview: () => false };
  const view = createConversationView(root, { mediaReader });
  view.render(store);
  const second = root.querySelectorAll('.remove-attachment')[1];
  assert.ok(second);
  store.inbox = [{ resource_id: 'third' }, ...inbox];
  store.selectedFiles[session.key] = ['second'];
  view.render(store);
  assert.equal(root.querySelector('.remove-attachment'), second);
  session.viewId = 'different';
  view.render(store);
  assert.notEqual(root.querySelector('.remove-attachment'), second);
});

test('interaction controls survive unrelated refreshes and reset on scope or request revision changes', t => {
  const { root } = useFakeDom(t);
  const request = {
    kind: 'permissions', interaction_id: 'same', revision: 1, permissions: [{ id: 'read', display: '读取' }],
    available_decisions: ['allow_once', 'decline'],
  };
  const session = roomySession({ mode: 'continue', controls: { can_respond: true }, pending: [request],
    summary: { count: 1, kinds: ['permissions'] } });
  const store = roomyStore(session);
  const answers = [];
  const view = createConversationView(root, { onRespondInteraction: (key, item, data) => answers.push(data) });
  view.render(store);
  const input = root.querySelector('.interaction-card input');
  input.checked = true;
  input.dispatchEvent({ type: 'change' });
  session.pending = [{ ...request }, { kind: 'confirm', interaction_id: 'other', revision: 1 }];
  session.summary = { count: 2, kinds: ['permissions', 'confirm'] };
  view.render(store);
  assert.equal(root.querySelector('.interaction-card input'), input);
  root.querySelector('.interaction-card .btn-primary').click();
  assert.deepEqual(answers, [{ decision: 'allow_once', grant_ids: ['read'] }]);
  session.pending = [{ ...request, revision: 2 }];
  session.summary = { count: 1, kinds: ['permissions'] };
  view.render(store);
  const revised = root.querySelector('.interaction-card input');
  assert.notEqual(revised, input);
  assert.equal(revised.checked, false);
  session.mode = 'read';
  view.render(store);
  assert.equal(root.querySelector('.interaction-card input'), null);
  assert.equal(root.querySelector('.interaction-card button'), null);
});

test('conversation view renders the external-locked banner, keeps the draft, and wires retry/fork', async t => {
  const { root } = useFakeDom(t);
  const calls = [];
  const view = createConversationView(root, {
    onRetryOccupied: () => calls.push('retry'),
    onForkSession: () => calls.push('fork'),
    onSyncSession: () => calls.push('sync'),
  });
  const session = roomySession();
  const store = roomyStore(session);
  store.drafts[session.key] = '等会儿接着发';
  view.render(store);
  const text = root.textContent;
  assert.match(text, /这段对话正在外部应用里进行/);
  assert.match(text, /外部任务结束后即可继续发送/);
  assert.ok(text.includes(externalLockedCopy.independence));
  assert.match(text, /Model One · p1/);
  const retry = root.querySelector('#occupancy-retry-btn');
  const fork = root.querySelector('#fork-session-btn');
  const send = root.querySelector('#send-btn');
  assert.equal(retry.textContent, '继续对话');
  assert.equal(fork.textContent, '分叉');
  assert.equal(send.disabled, true);
  assert.equal(root.querySelector('#composer-input').value, '等会儿接着发');
  retry.click();
  fork.click();
  assert.deepEqual(calls, ['retry', 'fork']);
});

test('an uncertain session change offers navigation, distinct from retrying an open', t => {
  const { root } = useFakeDom(t);
  const store = roomyStore(roomySession());
  const view = createConversationView(root, {});
  const calls = [];
  for (const [key, label] of [['viewSessions', '查看会话'], ['retry', '重试']]) {
    store.notice = { kind: 'warn', text: '尚未确认', [key]: () => calls.push(key) };
    view.render(store);
    const action = root.querySelector('.composer-notice button');
    assert.equal(action.textContent, label);
    action.click();
  }
  assert.deepEqual(calls, ['viewSessions', 'retry']);
});

test('external_unknown renders as sendable, has no occupied banner, and shows the fork origin', async t => {
  const { root } = useFakeDom(t);
  const toggles = [];
  const view = createConversationView(root, {
    onToggleModelPopover: (...args) => toggles.push(args),
  });
  const session = roomySession({
    occupancy: 'external_unknown', forkedFrom: { title: '重构工作台', native_id: 'origin-1' },
  });
  const store = roomyStore(session);
  view.render(store);
  const text = root.textContent;
  assert.doesNotMatch(text, /这段对话正在外部应用里进行/);
  assert.equal(root.querySelector('.occupancy-notice'), null);
  assert.equal(root.querySelector('#fork-session-btn'), null);
  assert.doesNotMatch(text, /未接管|尝试续聊|重新检查|同步会话/);
  assert.equal(root.querySelector('.chat-fork-origin').textContent, '分叉自：重构工作台');
  const send = root.querySelector('#send-btn');
  assert.equal(send.disabled, false);
  assert.equal(send.getAttribute('title'), '发送 (Enter)');
  const input = root.querySelector('#composer-input');
  assert.equal(input.dataset.hint, '发送消息继续对话');
  assert.equal(input.placeholder, '发送消息继续对话');
  root.querySelector('#model-selector-btn').click();
  assert.deepEqual(toggles, [[session.key, true]]);
});

test('a new session exposes model selection before any message and loads the adapter model list', async t => {
  const { root } = useFakeDom(t);
  const toggles = [];
  const view = createConversationView(root, {
    onToggleModelPopover: (...args) => toggles.push(args),
  });
  const fresh = roomySession({
    key: 'fresh-1', nativeHandle: 'fresh-native', title: '新会话', occupancy: 'detached_idle', model: null, thinkingLevel: null,
  });
  const store = roomyStore(fresh);
  store.modelCatalog.delete(fresh.key);
  view.render(store);
  const button = root.querySelector('#model-selector-btn');
  assert.ok(button, 'new-session composer shows the model trigger');
  assert.equal(button.textContent.trim(), '选择模型');
  button.click();
  assert.deepEqual(toggles, [['fresh-1', true]]);

  const fetchCalls = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    fetchCalls.push({ path, method: options.method, body: JSON.parse(options.body) });
    return Response.json({ result: { models: [{ provider_id: 'p1', model_id: 'm1', name: 'Model One' }] } });
  });
  const transport = createHttpTransport();
  const listed = await transport.listModels('fresh-1');
  assert.equal(listed.result.models[0].name, 'Model One');
  assert.deepEqual(fetchCalls, [{ path: '/api/sessions/fresh-1/models', method: 'POST', body: { action: 'catalog' } }]);
});

test('retrying after the external lock releases keeps the draft and re-enables sending', async t => {
  const { root } = useFakeDom(t);
  const sends = [];
  const view = createConversationView(root, { onSend: () => sends.push('send') });
  const session = roomySession();
  const store = roomyStore(session);
  store.drafts[session.key] = '草稿原样保留';
  view.render(store);
  assert.equal(root.querySelector('#send-btn').disabled, true);
  assert.ok(root.querySelector('.occupancy-notice'));
  // syncActiveSession installs the freshly read snapshot: an unlocked session.
  store.sessions.set(session.key, { ...session, occupancy: 'detached_idle', generation: 2 });
  view.render(store);
  assert.equal(root.querySelector('.occupancy-notice'), null);
  assert.equal(root.querySelector('#composer-input').value, '草稿原样保留');
  const send = root.querySelector('#send-btn');
  assert.equal(send.disabled, false);
  send.click();
  assert.deepEqual(sends, ['send']);
});

test('connection and settings actions target the adapter, show progress and retry failures', async t=>{
  useFakeDom(t);
  const {AgentConnectionsView}=await import('./agent-connections.js');
  const calls=[];
  const pi={id:'pi',current:'0.0.1',latest:'0.0.2',available:true,notes:'修复连接失败'};
  const adapters={rows:[pi]};
  const model={data:{adapters,installations:[
    {id:'installation-a',agent:'pi',label:'Pi',connected:true,path:'pi.exe'}]},
    act:(...args)=>calls.push(args)};
  const view=new AgentConnectionsView(model);
  const button=name=>view.dialog.querySelectorAll('button').find(b=>b.dataset.focus===name);
  view.render();
  assert.equal(button('updatepi').textContent, '更新至 0.0.2');
  assert.equal(view.dialog.querySelector('.agent-connected').textContent, '已连接');
  assert.equal(button('syncinstallation-a').querySelector('.sync-label').textContent, '同步工作区');
  button('updatepi').click();
  button('updateall').click();
  assert.deepEqual(calls,[['update','pi'],['update','all']]);
  view.settings=true;
  pi.percent=45;
  view.render();
  assert.match(view.dialog.textContent,/已安装 0.0.1.*可用 0.0.2.*修复连接失败.*正在更新 45%/);
  assert.equal(button('updateall').disabled,true);
  delete pi.percent;
  pi.error='invalid_package';
  view.render();
  assert.match(view.dialog.textContent,/安装包校验失败/);
  assert.equal(button('updatepi').textContent,'重试');
  Object.assign(adapters,{builtin:true,invalid:true,rows:[{id:'pi',current:'0.0.1'}]});
  view.render();
  assert.match(view.dialog.textContent,/索引校验失败/);
  assert.doesNotMatch(view.dialog.textContent,/当前使用内置清单/);
  assert.equal(button('updateall'),undefined);
  Object.assign(adapters,{invalid:false,offline:true});
  view.render();
  assert.match(view.dialog.textContent,/无法下载更新索引/);
  assert.doesNotMatch(view.dialog.textContent,/当前使用内置清单|索引校验失败/);
  assert.equal(button('updateall'),undefined);
  button('check-updates').click();
  assert.equal(calls.at(-1)[0],'check-updates');
});

test('approval replay and committed reasoning leave only one live call per id', () => {
  const live = {callId:'a',name:'write',status:'running'};
  const end = {...live,status:'completed'};
  const draft = {kind:'reasoning',text:'checking'};
  const rows = [{kind:'user'}, {kind:'assistant',reasoning:'checking'}];
  for (const tools of [[live],[live,live],[end,live],[live,end,live]]) {
    const {unmatchedLiveTools} = buildTimelineSegments(rows,[],{isRunning:true,liveTools:tools});
    assert.equal(unmatchedLiveTools.length,1);
    if (tools.includes(end)) assert.equal(unmatchedLiveTools[0].status,'completed');
    assert.equal(extractLiveDrafts([draft],true,unmatchedLiveTools,rows).reasoning,'');
  }
  assert.equal(extractLiveDrafts([draft],true,[],[...rows,{kind:'user'}]).reasoning,'checking');
  const projected = buildTimelineSegments([...rows,{kind:'tool',...end}],[],{liveTools:[live,live]});
  assert.equal(projected.unmatchedLiveTools.length,0);
});

test('a list-only permission catalog works without snapshot presets and respects a revoked operation', t => {
  const { root } = useFakeDom(t);
  const opened = [];
  const view = createConversationView(root, { onTogglePermissionsPopover: (...args) => opened.push(args) });
  const session = roomySession({ occupancy: 'detached_idle', permissions: undefined });
  const operations = session.capabilities.operations;
  operations['permission.list'] = { enabled: true };
  const store = roomyStore(session);
  view.render(store);
  root.querySelector('#permissions-selector-btn').click();
  assert.deepEqual(opened, [[session.key, true]]);
  store.permissionsPopoverOpen = true;
  store.permissionsCatalog.set(session.key, { data: { current: 'read', live: true,
    items: [{ id: 'read', label: '只读', selectable: true }, { id: 'edit', label: '编辑', selectable: true }] } });
  view.render(store);
  assert.equal(root.querySelector('#permissions-selector-btn').getAttribute('aria-label'), '权限预设：只读');
  assert.equal(root.querySelectorAll('.perm-option').length, 2);
  assert.equal(session.permissions, undefined);
  operations['permission.list'].enabled = false;
  view.render(store);
  assert.equal(root.querySelector('.perm-option'), null);
  assert.equal(root.querySelector('#permissions-selector-btn').getAttribute('aria-label'), '权限预设：由 Agent 管理');
});

test('composer focus follows the permission and send mode through catalog and session changes', t => {
  const { root, doc } = useFakeDom(t);
  const view = createConversationView(root, {});
  const permissions = { current: 'read', live: true,
    items: ['read', 'edit', 'auto'].map(id => ({ id, label: id, selectable: true })) };
  const session = roomySession({ occupancy: 'detached_idle', permissions, running: false });
  const store = roomyStore(session);
  view.render(store);
  root.querySelector('#permissions-selector-btn').focus();
  store.permissionsPopoverOpen = true;
  view.render(store);
  assert.equal(doc.activeElement, root.querySelector('#permissions-selector-btn'));
  root.querySelectorAll('.perm-option')[1].focus();
  root.querySelector('#permissions-popover').scrollTop = 85;
  permissions.items.reverse();
  permissions.items.shift();
  view.render(store);
  assert.equal(doc.activeElement, root.querySelectorAll('.perm-option')[0]);
  assert.equal(root.querySelector('#permissions-popover').scrollTop, 85);
  permissions.items.shift();
  view.render(store);
  assert.equal(doc.activeElement, root.querySelector('#permissions-selector-btn'));
  store.permissionsPopoverOpen = false;
  Object.assign(session, { running: true, occupancy: 'managed_active',
    controls: { can_steer: true, can_cancel: true }, submitModes: ['start', 'queue', 'steer'] });
  store.drafts[session.key] = '稿';
  store.sendPopoverOpen = true;
  view.render(store);
  root.querySelectorAll('.send-options button')[1].focus();
  session.runningEnterMode = 'steer';
  view.render(store);
  assert.equal(doc.activeElement, root.querySelectorAll('.send-options button')[0]);
  assert.equal(doc.activeElement.dataset.sendMode, 'steer');
  view.getTextarea().focus();
  view.render(store);
  assert.equal(doc.activeElement, view.getTextarea());
});

test('shield explains unsupported permissions without offering a switch', t => {
  const {root} = useFakeDom(t);
  const view = createConversationView(root,{});
  view.render(roomyStore(roomySession({host:'pi'}),{permissionsPopoverOpen:true}));
  assert.match(root.textContent,/由 Pi 管理/);
  assert.equal(root.querySelector('.perm-option'),null);
});

test('offline selection cancellation and damaged or mismatched ZIP have distinct remedies',async()=>{
  const {AgentConnectionStore}=await import('./agent-connections.js');
  const model=new AgentConnectionStore({async connections(_,code){throw Object.assign(Error(),{code})}});
  await model.act('offline','no_file_selected');
  assert.match(model.error,/未选择文件/);
  assert.doesNotMatch(model.error,/校验失败/);
  await model.act('offline','invalid_package');
  assert.match(model.error,/校验失败.*与当前版本不匹配/);
});

test('workspace plus selects a connected writable host and never falls back to another workspace',async t=>{
  const {createSidebarView}=await import('./sidebar-view.js');
  const {root}=useFakeDom(t);
  const session=roomySession();
  const store=roomyStore(session);
  store.catalog.sessions=[session];
  const ws={host:'codex',workspaceId:session.workspaceId,path:'/work/roomy',canCreate:true};
  store.catalog.workspaces=[ws,{...ws,workspaceId:'other',path:'/work/elsewhere'}];
  const calls=[];
  const sidebar=createSidebarView(root,{onCreateSession:(...args)=>calls.push(args)});
  sidebar.render(store);
  root.querySelector('.workspace-create').click();
  assert.deepEqual(calls,[['codex',session.workspaceId]]);
  ws.canCreate=false;
  sidebar.render(store);
  assert.ok(root.querySelector('.workspace-create').disabled);
});

test('permission menus localize known presets and never offer a global fallback as session-local', t => {
  const { root } = useFakeDom(t);
  const view = createConversationView(root, {});
  const items = [{ id: 'custom', label: 'Custom', selectable: false,
    description: 'Current sandbox and approval settings do not match a preset.' },
    { id: 'project', label: '项目只读策略', selectable: true }];
  const session = roomySession({ host: 'dsh', permissions: { current: 'custom', live: true, items } });
  const store = roomyStore(session, { permissionsPopoverOpen: true });
  for (const scopes of [[], ['global'], ['global', 'session'], ['session']]) {
    session.capabilities = { operations: { 'permission.select': { enabled: true, scopes } } };
    view.render(store);
    assert.match(root.textContent, /自定义/);
    assert.match(root.textContent, /项目只读策略/);
    assert.doesNotMatch(root.textContent, /Custom|Current sandbox/);
    assert.equal(root.querySelectorAll('.perm-option')[1].disabled, scopes[0] !== 'session');
  }
  session.host = 'codex';
  session.permissions = { current: 'workspaceWrite', live: false };
  view.render(store);
  assert.match(root.textContent, /工作区可写/);
  assert.doesNotMatch(root.textContent, /workspaceWrite/);
});

for (const [host, current, next] of [
  ['claude-code', 'manual', 'acceptEdits'],
  ['antigravity', 'request-review', 'always-proceed'],
]) {
  test(host + ' shield forwards only selectable idle changes and explains unavailable modes', t => {
    const {root} = useFakeDom(t);
    const selections = [];
    const view = createConversationView(root, {onSelectPermission:(key, item) => selections.push([key,item.id])});
    const items = [{id:current, selectable:true}, {id:next, selectable:true},
      {id:'blocked', selectable:false, description:'Disabled by host policy'}];
    const session = roomySession({host, occupancy:'detached_idle', permissions:{current,live:true,items}});
    const store = roomyStore(session, {permissionsPopoverOpen:true});
    view.render(store);
    const buttons = root.querySelectorAll('.perm-option');
    assert.equal(buttons.length, 3);
    assert.equal(buttons[0].disabled, true);
    assert.ok(!buttons[1].disabled);
    assert.equal(buttons[2].disabled, true);
    assert.match(root.textContent, /Disabled by host policy/);
    assert.match(root.textContent, /下一回合生效/);
    buttons[1].click();
    assert.deepEqual(selections, [[session.key,next]]);
    for (const override of [{running:true}, {running:false,mode:'read'}]) {
      Object.assign(session,override);
      view.render(store);
      assert.equal(root.querySelectorAll('.perm-option')[1].disabled,true);
    }
  });
}
