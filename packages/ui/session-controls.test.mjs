import test from 'node:test';
import assert from 'node:assert/strict';
import { canUpdateQueue, createSessionControls } from './session-controls.js';
import { interactionKey } from './session-actions.js';
import { createStore, reconcileCancelNotice } from './state.js';
import { sameScope } from './session-refresh.js';

function fixture() {
  const operations = {
    'interaction.read': { enabled: true }, 'interaction.claim': { enabled: true },
    'attempt.cancel': { enabled: true }, 'session.release': { enabled: true },
    'queue.update': { enabled: true, modes: ['remove', 'steer'] },
  };
  const session = {
    key: 's', host: 'h', hostRef: 'host', workspaceId: 'workspace', sessionId: 'sid', bindingId: 's',
    viewId: 'view', epoch: 'profile', mode: 'continue', generation: 1, cut: '2', rows: [],
    capabilities: { operations }, features: Object.keys(operations),
    running: true, activeAttemptId: 'a', controls: { turn_id: 't', can_cancel: true, can_steer: true,
      can_release: false, can_respond: false },
    summary: { count: 1, claimable: true, kinds: ['question'] }, pending: [],
    queueRevision: 'q1', queueStatus: 'current', queue: [{ queue_id: 'item', placement: 'next_turn' }],
  };
  const store = Object.assign(createStore(), {
    status: { instance: 'one', ready: true, agents: { h: { hostRef: 'host', connected: true } } },
    activeKey: 's', selectionGen: 1, sseConnected: true, bindingReady: true,
  });
  store.sessions.set('s', session);
  store.drafts.s = 'unfinished';
  const writes = [], reads = [], installs = [], notices = [];
  const service = {
    write() { throw new TypeError('private diagnostic'); },
    read() { throw new TypeError('private diagnostic'); },
  };
  function write(key, op, body) {
    const request = { key, op, body };
    writes.push(request);
    return service.write(request);
  }
  function install(snapshot) {
    installs.push(snapshot);
    if (!sameScope(snapshot, store.sessions.get('s'))) controls.retire(snapshot.key);
    store.sessions.set(snapshot.key, snapshot);
    store.notice = reconcileCancelNotice(store.notice, snapshot);
    controls.reconcile();
  }
  const controls = createSessionControls({
    store, install, render() {},
    transport: {
      control: write,
      updateQueue: (key, body) => write(key, 'queue', body),
      cancelTurn: (key, body) => write(key, 'cancel', body),
    },
    sync(key, signal) {
      reads.push({ key, signal });
      return service.read();
    },
    notify(kind, text) {
      notices.push({ kind, text });
      store.notice = text ? { kind, text } : null;
    },
  });
  function fresh(fields = {}) {
    const current = store.sessions.get('s');
    return { ...current, generation: current.generation + 1, ...fields };
  }
  return { store, session, controls, operations, writes, reads, service, notices, installs, install, fresh };
}

const done = { running: false, activeAttemptId: undefined,
  controls: { can_cancel: false, can_respond: false, can_release: false } };

function result({ body, op }, snapshot, state = 'completed') {
  const requestId = body.requestId;
  const receipt = { receipt_id: requestId, state, effect: state === 'completed' ? 'applied' : 'admitted' };
  if (op === 'cancel') {
    receipt.attempt_id = body.attemptId;
    receipt.turn_id = 't';
    if (state === 'completed') receipt.evidence = { kind: 'interrupted', attempt_id: body.attemptId, turn_id: 't' };
  }
  if (op === 'release') receipt.evidence = { kind: 'process_exit' };
  return { status: 'ok', requestId, result: { receipt, queue_revision: snapshot.queueRevision }, snapshot };
}

test('a deliberate claim runs once and may update details without a generation bump', async () => {
  const f = fixture();
  const pending = Promise.withResolvers();
  f.service.write = () => pending.promise;
  const opening = f.controls.control('s', 'pending', f.session);
  await f.controls.control('s', 'pending', f.session);
  assert.equal(f.controls.pending('s', 'pending'), true);
  assert.deepEqual(f.writes.map(r => r.op), ['pending']);
  assert.ok(f.writes[0].body.requestId);
  const snapshot = { ...f.session, controls: { ...f.session.controls, can_respond: true },
    pending: [{ kind: 'question', interaction_id: 'q', revision: '1' }] };
  pending.resolve({ snapshot });
  await opening;
  assert.equal(f.store.sessions.get('s'), snapshot);
  assert.equal(f.controls.pending('s', 'pending'), false);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.notices, []);
});

test('a late read cannot reopen a replaced question at the same generation', async () => {
  const f = fixture();
  const reading = Promise.withResolvers();
  const late = Promise.withResolvers();
  f.service.read = () => {
    reading.resolve();
    return late.promise;
  };
  const request = f.controls.control('s', 'pending', f.session);
  await reading.promise;
  const newer = { ...f.session, summary: { count: 1, claimable: true, kinds: ['approval'] } };
  f.install(newer);
  late.resolve({ ...f.session, controls: { ...f.session.controls, can_respond: true },
    pending: [{ kind: 'question', interaction_id: 'old', revision: '1' }] });
  await request;
  assert.equal(f.store.sessions.get('s'), newer);
  assert.deepEqual(f.installs, [newer]);
  assert.equal(f.controls.pending('s', 'pending'), false);
  assert.equal(f.writes.length, 1);
});

test('a failed claim or missing reply triggers only a read, never a second claim', async () => {
  for (const why of ['empty', 'denied', 'offline', 'resolved']) {
    const f = fixture();
    if (why === 'empty') f.service.write = () => ({});
    if (why === 'denied') f.service.write = () => {
      throw Object.assign(Error('private'), { code: 'grant_denied', effect: 'none' });
    };
    if (why === 'resolved') f.service.read = () => f.fresh({ summary: { count: 0 } });
    await f.controls.control('s', 'pending');
    assert.equal(f.writes.length, 1);
    assert.equal(f.reads.length, 1);
    if (why === 'resolved') assert.equal(f.notices.length, 0);
    else {
      assert.equal(f.store.notice.kind, 'warn');
      assert.doesNotMatch(f.store.notice.text, /private|grant_denied|同步|回执/);
    }
    assert.equal(f.store.drafts.s, 'unfinished');
  }
});

test('a previously answered cached row cannot count as the requested new question', async () => {
  const f = fixture();
  const old = { kind: 'question', interaction_id: 'old', revision: '1', state: 'open' };
  f.store.answeredInteractions.add(interactionKey(f.session, old));
  f.service.write = () => ({ snapshot: f.fresh({ pending: [old],
    controls: { ...f.session.controls, can_respond: true } }) });
  f.service.read = () => f.fresh();
  await f.controls.control('s', 'pending', f.session);
  assert.equal(f.writes.length, 1);
  assert.equal(f.reads.length, 1);
  assert.equal(f.store.notice.kind, 'warn');
});

test('a stale claim button cannot take ownership of a replacement request on the same turn', async () => {
  const f = fixture();
  f.install(f.fresh({ summary: { ...f.session.summary, revision: 'new' } }));
  await f.controls.control('s', 'pending', f.session);
  assert.equal(f.writes.length, 0);
});

test('release accepts a legitimate reduction of available operations and never claims an uncertain exit', async () => {
  const f = fixture();
  Object.assign(f.session, done, { controls: { can_release: true } });
  const snapshot = f.fresh({ ...done, features: [], capabilities: { operations: {} } });
  f.service.write = request => result(request, snapshot);
  await Promise.all([f.controls.control('s', 'release'), f.controls.control('s', 'release')]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.store.sessions.get('s'), snapshot);
  assert.equal(f.controls.pending('s', 'release'), false);
  assert.equal(f.reads.length, 0);

  const g = fixture();
  Object.assign(g.session, done, { controls: { can_release: true } });
  g.service.write = () => { throw Object.assign(Error(), { code: 'release_pending' }); };
  await g.controls.control('s', 'release');
  assert.equal(g.reads.length, 1);
  assert.match(g.store.notice.text, /无法确认/);
});

test('queue controls require a supported mode, visible row, current revision and a target for steering', () => {
  const { session, operations } = fixture();
  const allowed = (mode, overrides = {}) => canUpdateQueue({ ...session, ...overrides }, mode, 'item');
  for (const mode of ['steer', 'remove']) {
    assert.ok(allowed(mode));
    for (const invalid of [{ mode: 'read' }, { queueStatus: 'unknown' }, { queueStatus: 'restricted' },
      { queueRevision: undefined }, { queue: [] }, { queue: [{ queue_id: 'item', placement: 'next_step' }] }]) {
      assert.equal(allowed(mode, invalid), false);
    }
  }
  assert.equal(allowed('edit'), false);
  assert.equal(allowed('remove', done), true);
  assert.equal(allowed('steer', done), false);
  assert.equal(allowed('steer', { controls: { turn_id: 't', can_steer: false } }), false);
  operations['queue.update'].modes = ['remove'];
  assert.equal(allowed('steer'), false);
  operations['queue.update'].enabled = false;
  assert.equal(allowed('remove'), false);
});

test('removing or steering an item submits its reviewed revision once and accepts a moved row', async () => {
  for (const mode of ['remove', 'steer']) {
    const f = fixture();
    f.service.write = request => result(request, f.fresh({ queueRevision: 'q2',
      queue: mode === 'remove' ? [] : [{ queue_id: 'item', placement: 'next_step' }] }));
    const dispatch = () => f.controls.queue('s', mode, 'item', f.session);
    await Promise.all([dispatch(), dispatch()]);
    assert.equal(f.writes.length, 1);
    const { body } = f.writes[0];
    assert.deepEqual(body, { action: mode, itemId: 'item', queueRevision: 'q1', requestId: body.requestId });
    assert.ok(body.requestId);
    assert.equal(f.reads.length, 0);
    assert.equal(f.store.sessions.get('s').queueRevision, 'q2');
    assert.equal(f.controls.pending('s', 'queue'), false);
  }
});

test('a missing queue entry only counts if the refreshed queue is trustworthy', async () => {
  for (const status of ['current', 'unknown', 'restricted']) {
    const f = fixture();
    f.service.read = () => f.fresh({ queue: [], queueStatus: status, queueRevision: 'q2' });
    await f.controls.queue('s', 'remove', 'item');
    assert.equal(f.writes.length, 1);
    assert.equal(f.reads.length, 1);
    assert.equal(f.notices.length, status === 'current' ? 0 : 1);
  }
});

test('a newer same-turn stream revision and independent notice survive a late queue response', async () => {
  const f = fixture();
  const late = Promise.withResolvers();
  f.service.write = () => late.promise;
  const request = f.controls.queue('s', 'remove', 'item', f.session);
  const old = f.fresh({ queue: [], queueRevision: 'q2' });
  const latest = f.fresh({ generation: 3, queueRevision: 'q3' });
  f.install(latest);
  const notice = f.store.notice = { kind: 'info', text: '附件已更新' };
  f.service.read = () => old;
  late.resolve(result(f.writes[0], old));
  await request;
  assert.equal(f.store.sessions.get('s'), latest);
  assert.equal(f.store.notice, notice);
  assert.equal(f.writes.length, 1);
  assert.equal(f.reads.length, 1);
});

test('only matching completion evidence and an ended task justify a stopped notice', async () => {
  for (const why of ['ok', 'empty', 'other-id', 'other-attempt', 'proof', 'running']) {
    const f = fixture();
    f.service.write = request => {
      if (why === 'empty') return {};
      const reply = result(request, f.fresh(why === 'running' ? {} : done));
      if (why === 'other-id') reply.result.receipt.receipt_id = 'other';
      if (why === 'other-attempt') reply.result.receipt.attempt_id = 'other';
      if (why === 'proof') reply.result.receipt.evidence.turn_id = 'other';
      return reply;
    };
    await f.controls.cancel(f.session);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].body.attemptId, 'a');
    assert.ok(f.writes[0].body.requestId);
    assert.equal(f.store.cancelling.size, 0);
    assert.equal(f.store.notice.kind, why === 'ok' ? 'good' : 'warn', why);
    assert.equal(f.reads.length, why === 'ok' ? 0 : 1, why);
    if (why === 'ok') assert.match(f.store.notice.text, /仍有 1 条/);
  }
});

test('accepted cancellation remains single-flight until the stream closes the target', async () => {
  const f = fixture();
  f.service.write = request => result(request, f.fresh(), 'accepted');
  f.service.read = () => f.fresh();
  await Promise.all([f.controls.cancel(), f.controls.cancel()]);
  await f.controls.cancel();
  assert.equal(f.writes.length, 1);
  assert.equal(f.reads.length, 1);
  assert.equal(f.store.cancelling.has('s'), true);
  assert.doesNotMatch(f.store.notice.text, /已停止/);
  f.install(f.fresh({ ...done, cut: '3', rows: [{ kind: 'turn', status: 'completed',
    turnId: 't', attemptId: 'a', cursor: '3' }] }));
  assert.equal(f.store.cancelling.has('s'), false);
  assert.equal(f.store.notice.text, '本轮已结束。');
});

test('an SSE change wins over an earlier write and leaves the next stop action untouched', async () => {
  const f = fixture();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  f.service.write = () => first.promise;
  const old = f.controls.cancel();
  const oldResult = result(f.writes[0], f.fresh(done));
  f.install(f.fresh({ activeAttemptId: 'b', controls: { turn_id: 'u', can_cancel: true } }));
  assert.equal(f.store.cancelling.size, 0);
  f.service.write = () => second.promise;
  const next = f.controls.cancel();
  const progress = f.store.notice;
  first.resolve(oldResult);
  await old;
  assert.equal(f.store.notice, progress);
  assert.ok(f.store.cancelling.has('s'));
  assert.equal(f.store.sessions.get('s').activeAttemptId, 'b');
  second.reject(new TypeError('private'));
  await next;
  assert.equal(f.store.cancelling.size, 0);
  assert.equal(f.reads.length, 1);
});

test('a status read cannot restore a revoked binding, a different session or an old turn', async () => {
  for (const why of ['directory', 'generation', 'instance', 'session', 'permissions', 'retire']) {
    const f = fixture();
    const called = Promise.withResolvers(), late = Promise.withResolvers();
    f.service.read = () => { called.resolve(); return late.promise; };
    const action = f.controls.queue('s', 'remove', 'item');
    await called.promise;
    const notice = f.store.notice = { kind: 'warn', text: '新提示' };
    if (why === 'directory') f.store.status.connections = { directories: [] };
    if (why === 'generation') f.store.selectionGen++;
    if (why === 'instance') f.store.status.instance = 'two';
    if (why === 'session') f.store.activeKey = 'other';
    if (why === 'permissions') f.store.sessions.set('s', f.fresh({ permissions: { current: 'read' } }));
    if (why === 'retire') f.controls.retire('s');
    f.controls.reconcile();
    assert.ok(f.reads[0].signal.aborted, why);
    late.resolve(f.fresh({ queue: [] }));
    await action;
    assert.equal(f.installs.length, 0, why);
    assert.equal(f.store.notice, notice, why);
    assert.equal(f.controls.pending('s', 'queue'), false, why);
  }
});

test('an older rendered button cannot act on a replacement queue, attempt or session', async () => {
  const f = fixture();
  f.install(f.fresh({ queueRevision: 'q2' }));
  await f.controls.queue('s', 'remove', 'item', f.session);
  f.install(f.fresh({ activeAttemptId: 'b', controls: { turn_id: 'u', can_cancel: true } }));
  await f.controls.cancel(f.session);
  await f.controls.control('s', 'pending', f.session);
  await f.controls.control('s', 'pending', { ...f.session, key: 'other' });
  assert.equal(f.writes.length, 0);
});

test('offline, read-only and unauthorized transitions refuse new writes', async () => {
  for (const mutate of [
    f => { f.store.bindingReady = false; },
    f => { f.store.sseConnected = false; },
    f => { f.store.status.agents.h.connected = false; },
    f => { f.store.status.agents.h.hostRef = 'other'; },
    f => { f.store.selectingSession = true; },
    f => { f.session.mode = 'read'; },
  ]) {
    const f = fixture();
    mutate(f);
    await f.controls.control('s', 'pending');
    await f.controls.queue('s', 'steer', 'item');
    await f.controls.cancel();
    assert.deepEqual(f.writes, []);
  }
});
