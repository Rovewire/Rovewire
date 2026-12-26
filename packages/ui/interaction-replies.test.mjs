import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { createInteractionReplies, interactionKey } from './session-actions.js';

function fixture() {
  const item = { interaction_id: 'q', revision: 'r1', kind: 'input', state: 'open' };
  const operations = {
    'interaction.read': { enabled: true }, 'interaction.respond': { enabled: true },
    'request.lookup': { enabled: true },
  };
  const session = {
    key: 's', host: 'h', hostRef: 'h1', workspaceId: 'ws', bindingId: 's', viewId: 'v',
    sessionId: 'sid', epoch: 'e', mode: 'continue', generation: 1, activeAttemptId: 'attempt',
    controls: { can_respond: true, turn_id: 'turn' }, capabilities: { operations },
    summary: { count: 1 }, pending: [item],
  };
  const store = Object.assign(createStore(), {
    status: { instance: 'one', ready: true, agents: { h: { hostRef: 'h1', connected: true } } },
    sseConnected: true, bindingReady: true, activeKey: session.key,
  });
  store.sessions.set(session.key, session);
  const writes = [], lookups = [], snapshots = [], reads = [], installs = [], syncs = [];
  let time = 0, scheduled;
  const fresh = () => {
    const current = store.sessions.get('s');
    return { ...current, generation: current.generation + 1 };
  };
  const service = {
    answer() { throw Object.assign(Error('private detail'), { code: 'outcome_unknown', effect: 'unknown' }); },
    lookup() { return { lookup: { found: false }, snapshot: fresh() }; },
    read() { return { pending: [item] }; },
    snapshot() { return { session: fresh() }; },
  };
  const transport = {
    respondInteraction(key, body) { writes.push({ key, body }); return service.answer(body); },
    lookupRequest(key, body, signal) { lookups.push({ key, body, time }); return service.lookup(body, signal); },
    getSnapshot(key) { snapshots.push(key); return service.snapshot(); },
    exchange(request, signal) { reads.push(request); return service.read(signal); },
  };
  const replies = createInteractionReplies({
    store, transport, now: () => time, sync: () => syncs.push(store.activeKey),
    defer(task, delay) {
      assert.ok(!scheduled, 'all questions share one timer');
      scheduled = { task, delay };
      return () => { scheduled = null; };
    },
    render() { replies.pending(store.activeKey); },
    install(snapshot) {
      installs.push(snapshot);
      if (store.sessions.get(snapshot.key).generation <= snapshot.generation) store.sessions.set(snapshot.key, snapshot);
    },
  });
  const submit = (question = item) => replies.respond('s', question, { value: 'private answer' });
  const entry = (question = item) => replies.pending('s').get(interactionKey(store.sessions.get('s'), question));
  async function step() {
    assert.ok(scheduled, 'a check should have been scheduled');
    const { task, delay } = scheduled;
    scheduled = null;
    time += delay;
    await task();
  }
  async function drain() {
    for (let i = 0; scheduled && i < 12; i++) await step();
    assert.ok(!scheduled, 'background work must stop');
  }
  return { store, session, item, operations, service, replies, fresh, submit, entry, step, drain,
    writes, lookups, snapshots, reads, installs, syncs, scheduled: () => Boolean(scheduled) };
}

test('a lost answer is verified by original id once without touching chat or another notice', async () => {
  const f = fixture();
  f.store.drafts.s = 'other text';
  f.store.pendingRequests.s = 'unrelated message';
  const notice = f.store.notice = { kind: 'warn', text: '附件上传失败' };
  f.service.lookup = ({ requestId }) => ({
    lookup: { found: true, outcome: { state: 'accepted', effect: 'admitted', receipt_id: requestId } },
    snapshot: f.fresh(),
  });
  await f.submit();
  assert.equal(f.entry().phase, 'checking');
  assert.equal(f.entry().busy, true);
  assert.doesNotMatch(JSON.stringify(f.entry()), /private answer|private detail/);
  await f.submit();
  await f.drain();
  await f.submit();
  assert.equal(f.writes.length, 1);
  const id = f.writes[0].body.requestId;
  assert.ok(id);
  assert.deepEqual(f.lookups, [{ key: 's', body: { requestId: id }, time: 0 }]);
  assert.equal(f.entry(), undefined);
  assert.ok(f.store.answeredInteractions.has(interactionKey(f.session, f.item)));
  assert.equal(f.store.notice, notice);
  assert.equal(f.store.drafts.s, 'other text');
  assert.equal(f.store.pendingRequests.s, 'unrelated message');
});

test('a verified answer remains retired when its own snapshot already removed the question', async () => {
  const f = fixture();
  f.service.lookup = ({ requestId }) => {
    const receipt = { receipt_id: requestId, state: 'completed', effect: 'applied', entity_id: 'q' };
    return { lookup: { found: true, receipt, outcome: receipt, result: { receipt } },
      snapshot: { ...f.fresh(), pending: [], summary: { count: 0 } } };
  };
  await f.submit();
  await f.drain();
  assert.equal(f.store.sessions.get('s').summary.count, 0);
  assert.ok(f.store.answeredInteractions.has(interactionKey(f.session, f.item)));
  f.store.sessions.set('s', f.session);
  await f.submit();
  assert.equal(f.writes.length, 1);
});

test('direct rejection allows a fresh user action, direct success needs no other request', async () => {
  const f = fixture();
  f.service.answer = () => { throw Object.assign(Error('secret'), { code: 'invalid_request', effect: 'none' }); };
  await f.submit();
  assert.equal(f.entry().phase, 'failed');
  assert.equal(f.entry().busy, false);
  assert.doesNotMatch(f.entry().text, /secret|invalid_request/);
  f.service.answer = ({ requestId }) => ({ status: 'ok', requestId, snapshot: f.fresh(),
    result: { receipt: { receipt_id: requestId, state: 'accepted', effect: 'admitted' } } });
  await f.submit();
  assert.equal(f.writes.length, 2);
  assert.notEqual(f.writes[0].body.requestId, f.writes[1].body.requestId);
  assert.equal(f.entry(), undefined);
  assert.equal(f.store.answeredInteractions.size, 1);
  assert.equal(f.scheduled(), false);
});

test('a delayed read is single-flight, effect none unlocks only when answering is possible', async () => {
  const f = fixture();
  const late = Promise.withResolvers();
  f.service.lookup = () => late.promise;
  await f.submit();
  const checking = f.step();
  for (let i = 0; i < 10; i++) f.replies.reconcile();
  assert.equal(f.scheduled(), false);
  assert.equal(f.lookups.length, 1);
  f.session.controls.can_respond = false;
  late.resolve({ lookup: { found: true, error: { effect: 'none' } }, snapshot: f.fresh() });
  await checking;
  assert.equal(f.entry().busy, true);
  assert.match(f.entry().text, /暂时无法/);
  f.session.controls.can_respond = true;
  f.store.status.ready = false;
  await f.submit();
  assert.equal(f.entry().busy, true);
  f.store.status.ready = true;
  assert.equal(f.entry().busy, false);
  assert.equal(f.writes.length, 1);
});

test('network failures back off and fall back to a snapshot without ever replaying the answer', async () => {
  const f = fixture();
  f.service.answer = () => { throw new TypeError('network'); };
  f.service.lookup = () => { throw new TypeError('network'); };
  f.service.snapshot = () => { throw new TypeError('network'); };
  await f.submit();
  await f.drain();
  for (let i = 0; i < 20; i++) f.replies.reconcile();
  await f.submit();
  assert.equal(f.scheduled(), false);
  assert.equal(f.writes.length, 1);
  assert.equal(f.lookups.length, 2);
  assert.ok(f.lookups[1].time > f.lookups[0].time);
  assert.deepEqual(f.lookups[0].body, f.lookups[1].body);
  assert.deepEqual(f.snapshots, ['s', 's']);
  assert.equal(f.entry().phase, 'waiting');
  assert.match(f.entry().text, /暂时无法确认/);
  assert.doesNotMatch(f.entry().text, /回执|刷新|重试|重新作答|network/);
});

test('only a read of the exact open native question makes an unknown answer editable', async () => {
  const f = fixture();
  f.service.answer = () => ({});
  await f.submit();
  await f.step();
  assert.equal(f.entry().busy, true, 'the snapshot may contain an old interaction.read result');
  await f.drain();
  assert.equal(f.writes.length, 1);
  assert.equal(f.reads.length, 1);
  const [request] = f.reads;
  assert.equal(request.op, 'interaction.read');
  assert.deepEqual(request.target, { binding_id: 's', session_id: 'sid' });
  assert.deepEqual(request.body, { interaction_id: 'q' });
  assert.equal(f.entry().busy, false);
  assert.match(f.entry().text, /仍在等待/);
  assert.ok(f.lookups.length <= 4);
});

test('explicit claim hosts stay locked on ambiguous cached rows, then resume after reconnect', async () => {
  const f = fixture();
  f.operations['interaction.claim'] = { enabled: true };
  f.service.lookup = ({ requestId }) => ({ lookup: { found: true,
    outcome: { receipt_id: requestId, state: 'outcome_unknown', effect: 'unknown' } }, snapshot: f.fresh() });
  await f.submit();
  await f.drain();
  assert.equal(f.entry().phase, 'waiting');
  assert.deepEqual(f.reads, []);
  f.store.bindingReady = false;
  f.replies.reconcile();
  assert.equal(f.scheduled(), false);
  f.store.bindingReady = true;
  f.service.lookup = ({ requestId }) => ({ lookup: { found: true,
    outcome: { receipt_id: requestId, state: 'completed', effect: 'applied' } }, snapshot: f.fresh() });
  f.replies.reconcile();
  await f.drain();
  assert.equal(f.entry(), undefined);
  assert.equal(f.store.answeredInteractions.size, 1);
  assert.equal(f.writes.length, 1);
});

test('missing lookup support and a dropped detail list never trigger claim or unlock', async () => {
  const f = fixture();
  f.operations['request.lookup'].enabled = false;
  f.service.snapshot = () => ({ session: { ...f.fresh(), pending: [] } });
  await f.submit();
  await f.drain();
  assert.deepEqual(f.lookups, []);
  assert.ok(f.snapshots.length > 0);
  assert.deepEqual(f.reads, []);
  assert.equal(f.entry().busy, true);
  f.store.sessions.get('s').summary.count = 0;
  assert.equal(f.entry(), undefined);
});

test('a restored detail list permits one authoritative check, never a write or an endless poll', async () => {
  const f = fixture();
  f.operations['request.lookup'].enabled = false;
  await f.submit();
  f.session.pending = [];
  await f.drain();
  assert.equal(f.entry().phase, 'waiting');
  f.store.sessions.get('s').pending = [f.item];
  f.replies.reconcile();
  await f.drain();
  assert.equal(f.reads.length, 1);
  assert.equal(f.entry().busy, false);
  assert.equal(f.writes.length, 1);
});

test('a withdrawn or revised question never unlocks the previous answer', async () => {
  for (const scenario of ['withdrawn', 'revision', 'wrong-turn', 'not-open']) {
    const f = fixture();
    const row = { ...f.item };
    if (scenario === 'wrong-turn') row.turn_id = 'different';
    if (scenario === 'revision') row.revision = 'different';
    if (scenario === 'not-open') row.state = 'closed';
    f.service.read = () => ({ pending: scenario === 'withdrawn' ? [] : [row] });
    await f.submit();
    await f.drain();
    assert.notEqual(f.entry()?.busy, false, scenario);
    await f.submit();
    assert.equal(f.writes.length, 1, scenario);
  }
});

test('a mismatched receipt or foreign snapshot cannot resolve or reopen an answer', async () => {
  const f = fixture();
  f.service.lookup = () => ({ lookup: { found: true, outcome: { state: 'completed', effect: 'applied', receipt_id: 'other' } },
    snapshot: f.fresh() });
  await f.submit();
  await f.step();
  f.service.lookup = ({ requestId }) => ({ lookup: { found: true, outcome: { state: 'completed', effect: 'applied', receipt_id: requestId } },
    snapshot: { ...f.fresh(), bindingId: 'other' } });
  await f.drain();
  assert.deepEqual(f.installs, []);
  assert.equal(f.entry().busy, true);
  assert.equal(f.store.answeredInteractions.size, 0);
});

test('a successful HTTP response still needs matching R3 receipt and usable snapshot', async () => {
  for (const why of ['missing', 'wrong-id', 'wrong-turn', 'empty', 'incomplete', 'other-scope', 'contradiction']) {
    const f = fixture();
    f.service.answer = ({ requestId }) => {
      const receipt = { receipt_id: requestId, state: 'completed', effect: 'applied' };
      const response = { status: 'ok', requestId, result: { receipt }, snapshot: f.fresh() };
      if (why === 'missing') delete response.result;
      if (why === 'wrong-id') response.requestId = 'other';
      if (why === 'wrong-turn') receipt.attempt_id = 'other';
      if (why === 'empty') response.snapshot = {};
      if (why === 'incomplete') delete response.snapshot.summary;
      if (why === 'other-scope') response.snapshot.viewId = 'other';
      if (why === 'contradiction') receipt.effect = 'none';
      return response;
    };
    await f.submit();
    await f.submit();
    assert.equal(f.writes.length, 1, why);
    assert.equal(f.entry().phase, 'checking', why);
    assert.equal(f.installs.length, 0, why);
    f.replies.retire();
  }
});

test('contradictory lookup projections cannot unlock a potentially delivered answer', async () => {
  for (const why of ['state', 'original', 'projections', 'error', 'false-found', 'wrong-entity', 'malformed']) {
    const f = fixture();
    f.service.lookup = ({ requestId }) => {
      const outcome = { receipt_id: requestId, state: 'accepted', effect: 'admitted' };
      const lookup = { found: true, outcome };
      if (why === 'state') outcome.effect = 'none';
      if (why === 'original') lookup.original_request_id = 'unrelated';
      if (why === 'projections') lookup.result = { receipt: { ...outcome, state: 'completed', effect: 'applied' } };
      if (why === 'error') lookup.error = { effect: 'none', code: 'stale_revision' };
      if (why === 'false-found') lookup.found = false;
      if (why === 'wrong-entity') outcome.entity_id = 'different-question';
      if (why === 'malformed') delete outcome.receipt_id;
      return { lookup, snapshot: f.fresh() };
    };
    await f.submit();
    await f.drain();
    await f.submit();
    assert.equal(f.entry().phase, 'waiting', why);
    assert.equal(f.writes.length, 1, why);
    assert.equal(f.reads.length, 0, why);
    assert.equal(f.installs.length, 0, why);
  }
});

test('a background form keeps its own turn while its former run ends and can be verified when idle', async () => {
  const f = fixture();
  Object.assign(f.item, { is_blocking: false, attempt_id: 'attempt', turn_id: 'turn' });
  const key = interactionKey(f.session, f.item);
  await f.submit();
  const idle = { ...f.fresh(), pending: [], activeAttemptId: undefined, controls: { can_respond: true } };
  f.store.sessions.set('s', idle);
  assert.equal(interactionKey(idle, f.item), key);
  assert.equal(f.entry().busy, true);
  idle.pending = [f.item];
  await f.submit();
  await f.drain();
  assert.equal(f.reads.length, 1);
  assert.equal(f.entry().busy, false);
  idle.controls.turn_id = 'different';
  f.store.sessions.set('s', idle);
  await f.submit();
  assert.equal(f.writes.length, 1);
});

test('a background question stays independent of another active turn, without relaxing approval scope', async () => {
  for (const [kind, allowed] of [['request_user_input', true], ['question', true], ['approval', false]]) {
    const f = fixture();
    Object.assign(f.item, { kind, is_blocking: false, attempt_id: 'previous', turn_id: 'earlier' });
    await f.submit();
    assert.equal(f.writes.length, Number(allowed));
    if (!allowed) continue;
    f.session.controls.turn_id = 'later';
    await f.submit();
    assert.equal(f.writes.length, 1);
    await f.drain();
    assert.equal(f.entry().busy, false);
    await f.submit({ ...f.item, attempt_id: 'different' });
    assert.equal(f.writes.length, 1);
  }
});

test('temporary loss of can_respond never forgets or confirms an unanswered send', async () => {
  const f = fixture();
  await f.submit();
  const hidden = { ...f.fresh(), controls: { can_respond: false }, activeAttemptId: undefined, pending: [] };
  f.store.sessions.set('s', hidden);
  assert.equal(f.replies.pending('s').size, 1);
  f.store.sessions.set('s', f.session);
  await f.submit();
  assert.equal(f.writes.length, 1);
  assert.equal(f.entry().busy, true);
  await f.drain();
  assert.equal(f.entry().busy, false);
  f.session.controls.can_respond = false;
  assert.equal(f.entry().busy, true);
  f.session.controls.can_respond = true;
  await f.submit();
  assert.equal(f.writes.length, 1, 'the earlier open check must not outlive the permission change');
  await f.drain();
  assert.equal(f.reads.length, 2);
  assert.equal(f.entry().busy, false);
});

test('a permission change during the final read cancels that authority, even if permission returns', async () => {
  const f = fixture();
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  f.service.read = signal => { started.resolve(signal); return late.promise; };
  await f.submit();
  await f.step();
  await f.step();
  await f.step();
  const last = f.step();
  const signal = await started.promise;
  f.session.controls.can_respond = false;
  f.replies.reconcile();
  assert.ok(signal.aborted);
  f.session.controls.can_respond = true;
  f.replies.reconcile();
  late.resolve({ pending: [f.item] });
  await last;
  assert.equal(f.entry().busy, true);
  assert.equal(f.writes.length, 1);
  f.replies.retire();
});

test('replacing a question, changing service, revoking access or retiring a binding cancels a late result', async () => {
  for (const why of ['question', 'instance', 'access', 'binding', 'turn', 'retire']) {
    const f = fixture();
    const late = Promise.withResolvers();
    let signal;
    f.service.lookup = (_body, abort) => { signal = abort; return late.promise; };
    await f.submit();
    const checking = f.step();
    const changed = f.fresh();
    if (why === 'question') changed.pending = [{ ...f.item, revision: 'r2' }];
    if (why === 'instance') f.store.status.instance = 'two';
    if (why === 'access') f.store.status.connections = { directories: [] };
    if (why === 'binding') changed.bindingId = 'new';
    if (why === 'turn') changed.activeAttemptId = 'new';
    if (why === 'retire') f.replies.retire('s');
    f.store.sessions.set('s', changed);
    f.replies.reconcile();
    assert.equal(signal.aborted, true, why);
    late.resolve({ lookup: { found: true, outcome: {
      state: 'completed', effect: 'applied', receipt_id: f.writes[0].body.requestId,
    } }, snapshot: f.session });
    await checking;
    assert.equal(f.store.sessions.get('s'), changed, why);
    assert.equal(f.entry(), undefined, why);
    assert.equal(f.store.answeredInteractions.size, 0, why);
    assert.equal(f.scheduled(), false, why);
  }
});

test('an interrupted answer stays with the original session, including during reconnect', async () => {
  const f = fixture();
  const late = Promise.withResolvers();
  f.service.answer = () => late.promise;
  const submitting = f.submit();
  assert.equal(f.entry().phase, 'sending');
  await f.submit();
  f.store.activeKey = 'other';
  f.store.sessions.set('other', { ...f.session, key: 'other', sessionId: 'other', bindingId: 'other' });
  late.reject(new TypeError('network'));
  await submitting;
  assert.equal(f.replies.pending('other').size, 0);
  assert.equal(f.scheduled(), false);
  f.store.activeKey = 's';
  f.store.sseConnected = false;
  assert.match(f.entry().text, /连接恢复/);
  assert.equal(f.scheduled(), false);
  f.store.sseConnected = true;
  f.replies.reconcile();
  await f.step();
  assert.equal(f.lookups[0].key, 's');
  assert.equal(f.writes.length, 1);
  f.replies.retire();
  assert.equal(f.scheduled(), false);
});

test('stale answers retire their own revision only and request one read-only update', async () => {
  const f = fixture();
  f.service.answer = () => { throw Object.assign(Error(), { code: 'stale_revision', effect: 'none' }); };
  await f.submit();
  await f.submit();
  assert.deepEqual(f.syncs, ['s']);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.lookups, []);
  assert.equal(f.entry(), undefined);
  const next = { ...f.item, revision: 'r2' };
  f.session.pending = [next];
  await f.submit(next);
  assert.equal(f.writes.length, 2);
});

test('independent replies keep separate errors, share a bounded read slot and cannot overwrite each other', async () => {
  const f = fixture();
  const b = { ...f.item, interaction_id: 'b' };
  f.session.pending.push(b);
  f.session.summary.count++;
  await f.submit();
  await f.submit(b);
  f.service.lookup = ({ requestId }) => ({ lookup: requestId === f.writes[0].body.requestId
    ? { found: true, error: { effect: 'none' } }
    : { found: true, outcome: { receipt_id: requestId, state: 'completed', effect: 'applied' } },
  snapshot: f.fresh() });
  await f.step();
  assert.equal(f.entry().phase, 'failed');
  assert.equal(f.entry(b).busy, true);
  await f.drain();
  assert.equal(f.entry().phase, 'failed');
  assert.equal(f.entry(b), undefined);
  assert.ok(f.lookups[1].time > f.lookups[0].time);
  assert.equal(f.writes.length, 2);
  assert.ok(f.store.answeredInteractions.has(interactionKey(f.session, b)));
});
