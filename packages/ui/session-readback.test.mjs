import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { canRespondInteraction, interactionKey } from './session-actions.js';
import { createSessionReadback } from './session-readback.js';

const item = (id = 'one') => ({ interaction_id: id, revision: 'r1', kind: 'input', state: 'open',
  prompt: '请输入名称', attempt_id: 'attempt', turn_id: 'turn' });
const settled = () => new Promise(resolve => setImmediate(resolve));

function fixture(change = {}) {
  const operations = { 'interaction.read': { enabled: true }, 'interaction.respond': { enabled: true } };
  const session = { key: 's', bindingId: 's', sessionId: 'id', host: 'h', hostRef: 'h1', workspaceId: 'ws',
    generation: 1, mode: 'continue', viewId: 'v', epoch: 'e', activeAttemptId: 'attempt',
    controls: { can_respond: true, turn_id: 'turn' }, capabilities: { operations },
    summary: { count: 1, kinds: ['input'], blocking: true, claimable: false, unclaimed: false },
    pending: [], ...change };
  const store = Object.assign(createStore(), {
    status: { instance: 'one', ready: true, agents: { h: { hostRef: 'h1', connected: true } } },
    sseConnected: true, bindingReady: true, activeKey: session.key,
  });
  store.sessions.set(session.key, session);
  const current = () => store.sessions.get('s');
  const reads = [], snapshots = [], installs = [], writes = [], timers = new Set();
  const provider = {
    details: () => ({ pending: [item()] }),
    snapshot: () => ({ session: { ...current(), generation: current().generation + 1 } }),
  };
  const transport = {
    control(...args) { writes.push(args); },
    respondInteraction(...args) { writes.push(args); },
    exchange(body, signal) { reads.push({ body, signal }); return provider.details(); },
    getSnapshot(key, signal) { snapshots.push({ key, signal }); return provider.snapshot(); },
  };
  const view = createSessionReadback({
    store, transport,
    install(next) { store.sessions.set(next.key, next); installs.push(next); },
    render() { view.update(); },
    defer(task) {
      timers.add(task);
      return () => timers.delete(task);
    },
  });
  function replace(update) {
    store.sessions.set('s', { ...current(), generation: current().generation + 1, ...update });
    view.update();
  }
  function step() {
    assert.equal(timers.size, 1);
    const [task] = timers;
    timers.clear();
    return task();
  }
  return { store, session, current, operations, provider, transport, view, replace, step, timers,
    reads, snapshots, installs, writes, status: () => view.status(current()) };
}

test('missing questions are a single binding-scoped read, reused through streamed snapshots', async () => {
  const f = fixture();
  f.store.drafts.s = '下一轮草稿';
  const notice = f.store.notice = { text: '正在上传附件' };
  f.view.update();
  assert.equal(f.status(), 'loading');
  await settled();
  assert.equal(f.status(), null);
  const shown = f.current().pending;
  assert.deepEqual(shown, [item()]);
  for (let after = 1; after <= 100; after++) {
    f.replace({ live: { after }, pending: [] });
    assert.equal(f.current().pending, shown);
  }
  assert.equal(f.reads.length, 1);
  const { request_id, ...body } = f.reads[0].body;
  assert.ok(request_id);
  assert.deepEqual(body, { method: 'host_exchange', revision: 3, op: 'interaction.read',
    target: { binding_id: 's', session_id: 'id' }, body: {} });
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.installs, []);
  assert.equal(f.store.notice, notice);
  assert.equal(f.store.drafts.s, '下一轮草稿');
});

test('a replacement approval on the same turn retires the previous decision even with an identical summary', async () => {
  const approval = (id, revision) => ({ ...item(id), revision, kind: 'approval', available_decisions: ['allow_once'] });
  const f = fixture({ head: 'h1', summary: { count: 1, blocking: true, kinds: ['approval'] } });
  const old = approval('one', 'r1');
  const next = approval('two', 'r2');
  f.provider.details = () => ({ pending: [old] });
  f.view.update();
  await settled();
  assert.equal(canRespondInteraction(f.current(), old), true);

  // Another client answered the first request. No empty summary was observed.
  f.provider.details = () => ({ pending: [next] });
  f.replace({ head: 'h2', pending: [] });
  assert.equal(canRespondInteraction(f.current(), old), false);
  await settled();
  for (let after = 1; after <= 100; after++) f.replace({ live: { after }, pending: [] });
  assert.deepEqual(f.current().pending, [next]);
  assert.equal(canRespondInteraction(f.current(), next), true);
  assert.deepEqual(f.reads.map(r => r.body.op), ['interaction.read', 'interaction.read']);
  assert.deepEqual(f.writes, []);
});

test('a late read from an earlier head cannot overwrite a new revision of the same question', async () => {
  const f = fixture({ head: 'h1' });
  const earlier = Promise.withResolvers();
  f.provider.details = () => earlier.promise;
  f.view.update();
  const next = { ...item(), revision: 'r2' };
  f.provider.details = () => ({ pending: [next] });
  f.replace({ head: 'h2', pending: [] });
  await settled();
  assert.equal(f.reads[0].signal.aborted, true);
  assert.deepEqual(f.current().pending, [next]);
  earlier.resolve({ pending: [item()] });
  await settled();
  assert.deepEqual(f.current().pending, [next]);
  assert.equal(f.reads.length, 2);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.writes, []);
});

test('a completed cached question cannot hide the next one with the same summary', async () => {
  const f = fixture();
  f.view.update();
  await settled();
  f.store.answeredInteractions.add(interactionKey(f.session, item()));
  f.provider.details = () => ({ pending: [item('two')] });
  f.view.update();
  await settled();
  assert.deepEqual(f.current().pending, [item('two')]);
  f.replace({ pending: [item()] });
  assert.deepEqual(f.current().pending, [item('two')]);
  f.replace({ pending: [item('three')] });
  assert.deepEqual(f.current().pending, [item('three')], 'new service details win over the cache');
  assert.equal(f.reads.length, 2);
  assert.equal(f.timers.size, 0);
});

test('a non-blocking question survives end_turn with its own identity and no active controls', async () => {
  const f = fixture({ activeAttemptId: null, running: false, controls: { can_respond: true },
    summary: { count: 1, blocking: false, kinds: ['request_user_input'], claimable: false, unclaimed: false } });
  const question = { ...item(), kind: 'request_user_input', is_blocking: false,
    questions: [{ id: 'name', text: '项目名称？', options: [], allow_custom: true, multiple: false, is_secret: false }] };
  f.provider.details = () => ({ pending: [question] });
  f.view.update();
  await settled();
  assert.deepEqual(f.current().pending, [question]);
  assert.equal(canRespondInteraction(f.current(), question), true);
  assert.equal(f.reads.length, 1);
  assert.equal(f.status(), null);
  const second = { ...item('next'), turn_id: 'next', attempt_id: 'next-attempt', is_blocking: true };
  f.provider.details = () => ({ pending: [question, second] });
  f.replace({ pending: [], running: true, activeAttemptId: 'next-attempt',
    controls: { can_respond: true, turn_id: 'next' },
    summary: { count: 2, blocking: true, kinds: ['request_user_input', 'input'] } });
  await settled();
  assert.deepEqual(f.current().pending, [question, second]);
  assert.equal(canRespondInteraction(f.current(), second), true);
  f.replace({ summary: { count: 0 }, pending: [] });
  assert.equal(canRespondInteraction(f.current(), question), false);
  assert.deepEqual(f.current().pending, []);
});

test('a partial list is replaced by authoritative details; a zero count retires them', async () => {
  const f = fixture({ pending: [item()], summary: { count: 2, kinds: ['input'] } });
  f.provider.details = () => ({ pending: [item(), item('two')] });
  f.view.update();
  await settled();
  assert.equal(f.current().pending.length, 2);
  f.replace({ summary: { count: 0, kinds: ['input'], claimable: true }, pending: [] });
  assert.deepEqual(f.current().pending, []);
  assert.equal(f.status(), null);
  f.replace({ summary: { count: null, blocking: true }, pending: undefined });
  await settled();
  assert.equal(f.current().pending.length, 2);
  assert.equal(f.reads.length, 2);
});

test('explicit claims, read-only sessions, unavailable capabilities and lost grants never read', () => {
  for (const update of [
    { summary: { count: 1, claimable: true } }, { summary: { count: null, unclaimed: true } },
    { features: ['interaction.claim'] }, { capabilities: { claim_mode: 'explicit' } },
    { capabilities: { operations: { 'interaction.claim': { enabled: true } } } },
  ]) {
    const f = fixture(update);
    f.view.update();
    assert.equal(f.status(), 'explicit');
    assert.equal(f.view.retry(f.session), false);
    assert.equal(f.reads.length + f.writes.length, 0);
  }
  for (const update of [
    { mode: 'read' }, { controls: { can_respond: false } }, { capabilities: {} }, { sessionId: null },
    { features: ['interaction.read'], capabilities: { operations: { 'interaction.read': { enabled: false } } } },
    { features: ['interaction.read'], capabilities: { operations: { 'interaction.respond': { enabled: false } } } },
    { hostRef: 'replaced' },
  ]) {
    const f = fixture(update);
    f.view.update();
    assert.equal(f.status(), 'unavailable');
    assert.equal(f.reads.length + f.writes.length, 0);
  }
});

test('stale generations never install late details, but allow one bounded read of the latest turn', async () => {
  const f = fixture();
  const reply = Promise.withResolvers();
  f.provider.details = () => reply.promise;
  f.view.update();
  f.replace({ pending: [] });
  reply.resolve({ pending: [item('old')] });
  await settled();
  assert.deepEqual(f.current().pending, []);
  f.provider.details = () => ({ pending: [item('new')] });
  await f.step();
  assert.deepEqual(f.current().pending, [item('new')]);
  assert.equal(f.reads.length, 2);
});

test('switching binding, turn, access, instance or selection retires the old request', async () => {
  for (const variant of ['grant', 'turn', 'instance', 'selection', 'binding', 'close']) {
    const f = fixture();
    const reply = Promise.withResolvers();
    f.provider.details = () => reply.promise;
    f.view.update();
    if (variant === 'grant') f.store.status.connections = { directories: [] };
    if (variant === 'selection') f.store.selectionGen++;
    if (variant === 'instance') f.store.status.instance = 'two';
    if (variant === 'close') f.view.disconnect();
    else f.replace({ pending: [], summary: { count: 0 }, ...(variant === 'turn' && { activeAttemptId: 'next' }),
      ...(variant === 'binding' && { bindingId: 'different' }) });
    assert.equal(f.reads[0].signal.aborted, true, variant);
    reply.resolve({ pending: [item('old')] });
    await settled();
    assert.deepEqual(f.current().pending, [], variant);
    assert.equal(f.timers.size, 0);
  }
});

test('empty, invalid or failed reads stop, then require an explicit read-only retry', async () => {
  for (const response of [
    {}, { pending: [] }, { pending: [null] }, { pending: [{ ...item(), state: 'closed' }] },
    { pending: [{ ...item(), turn_id: 'other' }] }, { pending: [{ ...item(), attempt_id: 'other' }] },
    { pending: [item(), item()] }, { pending: [{ ...item(), kind: 'confirm' }] }, null,
  ]) {
    const f = fixture();
    f.provider.details = () => { if (!response) throw Error('offline'); return response; };
    f.view.update();
    await settled();
    assert.equal(f.view.retry(f.current()), false);
    await f.step();
    for (let i = 0; i < 30; i++) f.replace({ pending: [] });
    assert.equal(f.reads.length, 2);
    assert.equal(f.status(), 'failed');
    assert.equal(f.timers.size, 0);
    f.provider.details = () => ({ pending: [item()] });
    assert.equal(f.view.retry(f.current()), true);
    assert.equal(f.view.retry(f.current()), false);
    await settled();
    assert.equal(f.status(), null);
    assert.equal(f.reads.length, 3);
    assert.deepEqual(f.writes, []);
  }
});

test('a denied read stops immediately without exposing an action or falling back to /pending', async () => {
  const f = fixture();
  f.provider.details = () => { throw { code: 'unsupported_capability' }; };
  f.view.update();
  await settled();
  f.replace({ pending: [] });
  assert.equal(f.status(), 'unavailable');
  assert.equal(f.view.retry(f.current()), false);
  assert.equal(f.reads.length, 1);
  assert.equal(f.timers.size + f.writes.length, 0);
});

test('a single snapshot covers both the unknown queue and external occupancy until foreground or reconnect', async () => {
  for (const change of [{ queueStatus: 'unknown' }, { occupancy: 'external_locked' },
    { queueStatus: 'unknown', occupancy: 'external_unknown' }]) {
    const f = fixture({ ...change, summary: { count: 0 } });
    assert.equal(f.view.update(), true);
    assert.equal(f.view.update(), true);
    await settled();
    for (let i = 0; i < 20; i++) f.replace({});
    assert.equal(f.snapshots.length, 1);
    assert.equal(f.view.update({ foreground: true }), true);
    await settled();
    f.view.disconnect();
    f.provider.snapshot = () => ({ session: { ...f.current(), queueStatus: 'ready', occupancy: 'detached_idle' } });
    assert.equal(f.view.update(), true);
    await settled();
    assert.equal(f.view.update({ foreground: true }), false);
    assert.equal(f.snapshots.length, 3);
    assert.equal(f.installs.length, 3);
    assert.equal(f.reads.length + f.writes.length, 0);
  }
});

test('snapshot failure does not prevent an authorized question read or spin another snapshot', async () => {
  const f = fixture({ queueStatus: 'unknown' });
  f.provider.snapshot = () => { throw Error('offline'); };
  f.view.update();
  await settled();
  assert.equal(f.snapshots.length, 1);
  assert.deepEqual(f.current().pending, [item()]);
  assert.equal(f.reads.length, 1);
});

test('an inactive, stale or foreign occupancy read never replaces current work', async () => {
  for (const why of ['closed', 'generation', 'binding', 'grant']) {
    const f = fixture({ occupancy: 'external_locked', summary: { count: 0 } });
    const response = Promise.withResolvers();
    f.provider.snapshot = () => response.promise;
    f.view.update();
    if (why === 'closed') f.view.disconnect();
    if (why === 'generation') f.replace({});
    if (why === 'grant') f.store.status.connections = { directories: [] };
    response.resolve({ session: { ...f.session, occupancy: 'detached_idle',
      ...(why === 'binding' && { bindingId: 'different' }) } });
    await settled();
    assert.equal(f.installs.length, 0, why);
    assert.equal(f.snapshots.length, 1);
    assert.equal(f.current().occupancy, 'external_locked');
  }
});
