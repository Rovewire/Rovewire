import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachmentKind, attachmentPolicy, checkAttachments, preflightFiles } from './attachments.js';
import { createConversationView } from './conversation-view.js';
import { canForkSession, externalLockedCopy, featureEnabled, occupancyHint, occupancyLabels, occupancyNotice, occupancyRetryNotice, sendMode, sendModes } from './session-stream.js';
import { agentMark } from './icons.js';
import { createSessionRecovery } from './session-recovery.js';
import { createHttpTransport } from './transport.js';
import {
  formatFileReference,
  parseInlineTokens,
  parseMarkdownBlocks,
} from './markdown.js';
import {
  buildTimelineSegments,
  extractLiveDrafts,
  formatToolArguments,
  formatToolError,
  partitionTimelineRows,
} from './timeline-model.js';
import {
  canListSessionModels,
  canSelectSessionModel,
  canSetSessionEffort,
  canSwitchSessionModel,
  createStore,
  forkOriginLabel,
  forkOriginOf,
  getHostEntries,
  getSessionStatus,
  hasUserEcho,
  groupSessionsByWorkspace,
  launchTarget,
  workspaceChoices,
  resolveModelDisplay,
  resolveSessionModel,
  resolveWorkspaceGroupKey,
  resolveWorkspaceName,
} from './state.js';

const uiDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(uiDir, '../../apps/web');

function recoveryFixture(mode = 'continue') {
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
    store, transport,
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

function pagedFixture(mode = 'continue') {
  const fixture = recoveryFixture(mode);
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
  assert.equal(steps[2].restrictedReason, '权限受限');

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
  assert.equal(occupancyLabels.managed_cooling, '等待交回桌面版');
  for (const key of ['detached_idle', 'external_unknown']) {
    assert.match(occupancyLabels[key], /未接管/);
    assert.match(occupancyLabels[key], /发送即续聊/);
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
  assert.match(notice.hint, /请回到外部应用手动停止该会话/);
  assert.match(notice.hint, /重试/);
  assert.match(notice.independence, /分叉和停止外部旧对话互不影响/);
  assert.match(notice.independence, /分叉不需要先停/);
  assert.match(notice.independence, /停了也不影响分叉/);
  assert.equal(notice.retryLabel, '重试');
  assert.equal(notice.forkLabel, '分叉');
  assert.equal(notice.canFork, true);
  assert.deepEqual(sendModes(locked), []);
  assert.equal(sendMode(locked), undefined);

  const unknown = { ...locked, occupancy: 'external_unknown' };
  assert.equal(occupancyNotice(unknown), null);
  assert.equal(occupancyNotice({ ...locked, occupancy: 'detached_idle' }), null);
  assert.doesNotMatch(occupancyLabels[unknown.occupancy], /外部占用/);
  assert.equal(occupancyHint(unknown), '未接管，发送即续聊');
  assert.equal(occupancyHint({ ...locked, occupancy: 'detached_idle' }), '未接管，发送即续聊');
  assert.equal(sendMode(unknown), 'start');

  const readOnly = { ...locked, mode: 'read' };
  const readNotice = occupancyNotice(readOnly);
  assert.equal(readNotice.canFork, false);
  assert.equal(readNotice.independence, '');
  assert.match(readNotice.hint, /只读/);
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

// A tiny structural DOM is enough to exercise the real view renderers without
// adding a dependency. It implements the small surface the views use.
function createFakeDom() {
  function matchesCompound(node, part) {
    if (node.nodeType !== 1) return false;
    let rest = part;
    const tag = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tag) {
      if (node.tagName !== tag[0].toUpperCase()) return false;
      rest = rest.slice(tag[0].length);
    }
    for (const m of rest.matchAll(/([#.])([-\w]+)/g)) {
      if (m[1] === '#' && node.id !== m[2]) return false;
      if (m[1] === '.' && !node.classList.contains(m[2])) return false;
    }
    for (const m of rest.matchAll(/\[([-\w]+)(?:="([^"]*)")?\]/g)) {
      const value = node.getAttribute(m[1]);
      if (m[2] === undefined ? value === null : value !== m[2]) return false;
    }
    return true;
  }
  function matchesSelector(node, selector) {
    for (const group of selector.split(',')) {
      const parts = group.trim().split(/\s+/).filter(Boolean);
      if (!parts.length || !matchesCompound(node, parts[parts.length - 1])) continue;
      let current = node;
      let ok = true;
      for (let i = parts.length - 2; i >= 0; i--) {
        current = current.parentNode;
        while (current && current.nodeType === 1 && !matchesCompound(current, parts[i])) current = current.parentNode;
        if (!current || current.nodeType !== 1) { ok = false; break; }
      }
      if (ok) return true;
    }
    return false;
  }
  class FakeNode {
    constructor(tag, ns = null) {
      this.tagName = String(tag).toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.namespaceURI = ns;
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = { setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; } };
      this.dataset = {};
      this._className = '';
      this._text = '';
      this.disabled = false;
      this.hidden = false;
      this.inert = false;
      this.value = '';
      this.placeholder = '';
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.clientWidth = 0;
      this.scrollWidth = 0;
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      this.offsetLeft = 0;
      this.offsetTop = 0;
      this.offsetParent = null;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.checked = false;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const name of names) set.add(name);
          this.className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const name of names) set.delete(name);
          this.className = [...set].join(' ');
        },
        toggle: (name, force) => {
          const on = force === undefined ? !this.classList.contains(name) : Boolean(force);
          if (on) this.classList.add(name); else this.classList.remove(name);
          return on;
        },
        contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name),
      };
    }
    get className() { return this._className; }
    set className(value) { this._className = String(value ?? ''); }
    get id() { return this.attributes.get('id') || ''; }
    set id(value) { this.attributes.set('id', String(value)); }
    get textContent() {
      if (!this.children.length) return this._text;
      return this._text + this.children.map((child) => child.textContent).join('');
    }
    set textContent(value) { this._text = String(value ?? ''); this.children = []; }
    get isConnected() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return node === doc.body;
    }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children.find((child) => child.nodeType === 1) || null; }
    get previousElementSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.children;
      for (let i = siblings.indexOf(this) - 1; i >= 0; i--) if (siblings[i].nodeType === 1) return siblings[i];
      return null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.children;
      for (let i = siblings.indexOf(this) + 1; i < siblings.length; i++) if (siblings[i].nodeType === 1) return siblings[i];
      return null;
    }
    append(...nodes) {
      for (const raw of nodes) {
        if (raw === undefined || raw === null || raw === false) continue;
        const node = typeof raw === 'string' ? doc.createTextNode(raw) : raw;
        if (node.parentNode) {
          const index = node.parentNode.children.indexOf(node);
          if (index >= 0) node.parentNode.children.splice(index, 1);
        }
        node.parentNode = this;
        this.children.push(node);
      }
    }
    appendChild(node) { this.append(node); return node; }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    }
    contains(node) {
      let current = node;
      while (current) { if (current === this) return true; current = current.parentNode; }
      return false;
    }
    setAttribute(name, value) {
      const text = String(value);
      this.attributes.set(name, text);
      if (name === 'class') this.className = text;
      if (name === 'value') this.value = text;
      if (name === 'placeholder') this.placeholder = text;
      if (name === 'disabled') this.disabled = true;
      if (name === 'hidden') this.hidden = true;
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    dispatchEvent(event) {
      const evt = event || {};
      evt.target = evt.target || this;
      evt.currentTarget = this;
      evt.preventDefault = evt.preventDefault || (() => {});
      evt.stopPropagation = evt.stopPropagation || (() => {});
      for (const listener of this.listeners.get(evt.type) || []) listener(evt);
      return true;
    }
    click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }); }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    scrollIntoView() {}
    scrollTo(options) { if (options && typeof options.top === 'number') this.scrollTop = options.top; }
    getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
    getAnimations() { return []; }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
      let node = this;
      while (node) {
        if (node.nodeType === 1 && matchesSelector(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.nodeType !== 1) continue;
          if (matchesSelector(child, selector)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }
  const doc = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag, ns),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    body: new FakeNode('body'),
    activeElement: null,
  };
  const root = doc.createElement('div');
  doc.body.append(root);
  return { doc, root };
}

function useFakeDom(t) {
  const previous = {
    document: globalThis.document, window: globalThis.window, matchMedia: globalThis.matchMedia,
    getComputedStyle: globalThis.getComputedStyle, ResizeObserver: globalThis.ResizeObserver,
  };
  const { doc, root } = createFakeDom();
  const media = () => ({ matches: true, addEventListener() {} });
  globalThis.document = doc;
  globalThis.window = { matchMedia: media };
  globalThis.matchMedia = media;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { root, doc };
}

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
  assert.match(text, /请回到外部应用手动停止该会话/);
  assert.match(text, /分叉和停止外部旧对话互不影响/);
  assert.match(text, /分叉不需要先停/);
  assert.match(text, /停了也不影响分叉/);
  assert.match(text, /Model One · p1/);
  const retry = root.querySelector('#occupancy-retry-btn');
  const fork = root.querySelector('#fork-session-btn');
  const send = root.querySelector('#send-btn');
  assert.equal(retry.textContent, '重试');
  assert.equal(fork.textContent, '分叉');
  assert.equal(send.disabled, true);
  assert.equal(root.querySelector('#composer-input').value, '等会儿接着发');
  retry.click();
  fork.click();
  assert.deepEqual(calls, ['retry', 'fork']);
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
  assert.match(text, /未接管 · 发送即续聊/);
  assert.equal(root.querySelector('.chat-fork-origin').textContent, '分叉自：重构工作台');
  const send = root.querySelector('#send-btn');
  assert.equal(send.disabled, false);
  assert.equal(send.getAttribute('title'), '未接管，发送即续聊');
  const input = root.querySelector('#composer-input');
  assert.equal(input.dataset.hint, '未接管，发送即续聊');
  assert.equal(input.placeholder, '未接管，发送即续聊');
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
  assert.match(button('updatepi').textContent,/有新版本/);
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
  assert.match(view.dialog.textContent,/当前使用内置清单 · 索引校验失败/);
  assert.equal(button('updateall'),undefined);
  button('check-updates').click();
  assert.equal(calls.at(-1)[0],'check-updates');
});
