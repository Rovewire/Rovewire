import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { createAcceptedMessages } from './accepted-message.js';
import { beginSubmission, dismissSubmission, settleSubmission } from './session-actions.js';
import { createMessageRecovery, submissionResult, uncertainSubmission } from './message-recovery.js';

const key = 'session-key';
const acceptedReceipt = { state: 'accepted', effect: 'admitted', receipt_id: 'A', client_message_id: 'A', attempt_id: 'run' };
const rejected = { found: true, error: { code: 'failed', effect: 'none' } };
const echo = { kind: 'user', clientMessageId: 'A', text: '原文', cursor: '2' };

function setup({ queued = false, historyOnly = false } = {}) {
  let time = 10000, renders = 0;
  const now = () => time;
  const store = createStore();
  const session = { key, host: 'pi', hostRef: 'install', workspaceId: 'project', sessionId: 's', bindingId: 'b',
    epoch: '1', viewId: 'v', mode: 'continue', permissions: { current: 'default' }, generation: 1, rows: [] };
  const status = { instance: 'service', agents: { pi: { hostRef: 'install', connected: true } },
    connections: { directories: [{ id: 'project' }] } };
  Object.assign(store, { status, activeKey: key, sseConnected: true, bindingReady: true });
  store.sessions.set(key, session);
  const accepted = createAcceptedMessages({ storage: {}, now });
  const send = { requestId: 'A', mode: queued ? 'queue' : 'start', queued, at: now(), cut: '1', text: '原文',
    files: queued ? [] : ['X'], fileKinds: queued ? [] : ['file'], submittedScope: accepted.scope(status, session) };
  if (historyOnly) store.outgoing.set(key, accepted.save(status, session, send));
  else {
    beginSubmission(store, key, send);
    store.sending.delete(key);
  }
  const timers = new Set(), reads = [], settled = [];
  function defer(task, delay) {
    const timer = { task, delay };
    timers.add(timer);
    return () => timers.delete(timer);
  }
  function step() {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    timers.delete(timer);
    time += timer.delay;
    return timer.task();
  }
  const io = {
    lookupRequest(k, { requestId }, signal) {
      reads.push({ k, requestId, signal });
      return { lookup: { found: false }, snapshot: session };
    },
    getSnapshot(k, signal) {
      reads.push({ k, signal });
      return { session };
    },
  };
  const recovery = createMessageRecovery({ store, accepted, transport: io, now, defer,
    settle(k, item, result, scope) {
      settled.push(result);
      return settleSubmission(store, accepted, k, item, result, { scope });
    },
    remember(k, item, scope, attemptId) {
      assert.deepEqual(scope, item.submittedScope);
      const copy = accepted.save(store.status, store.sessions.get(k), { ...item, attemptId });
      if (copy) store.outgoing.set(k, copy);
    },
    install(snapshot) {
      store.sessions.set(snapshot.key, snapshot);
      const pending = recovery.pending(snapshot);
      if (pending && !pending.queued) store.outgoing.set(snapshot.key, pending);
      const copy = store.outgoing.get(snapshot.key);
      if (copy?.acceptedScope && snapshot.rows.some(row => row.clientMessageId === copy.requestId))
        dismissSubmission(store, accepted, snapshot.key, copy.requestId);
    },
    render() { renders++; recovery.update(); },
  });
  return { store, session, status, send, io, timers, reads, settled, step, accepted, recovery, renders: () => renders };
}

test('empty successes and mismatched identifiers are not proof that a message arrived', () => {
  const send = { requestId: 'A' };
  const response = { status: 'ok', requestId: 'A', result: { receipt: acceptedReceipt } };
  assert.equal(submissionResult(response, send), 'submitted');
  for (const bad of [null, {}, { status: 'ok' }, { ...response, requestId: 'B' },
    { ...response, status: 'outcome_unknown' }]) assert.equal(submissionResult(bad, send), 'pending');
  const classify = patch => submissionResult({ result: { receipt: { ...acceptedReceipt, ...patch } } }, send);
  for (const patch of [{ receipt_id: 'B' }, { client_message_id: 'B' }, { state: 'expired', effect: 'unknown' },
    { state: 'expired' }, { state: 'outcome_unknown' }, { effect: 'none' }]) assert.equal(classify(patch), 'pending');
  assert.equal(classify({ state: 'expired', effect: 'none' }), 'unsent');
  assert.equal(classify({ state: 'failed', effect: 'admitted' }), 'failed-after-submit');
  for (const code of ['expired', 'http_error', 'outcome_unknown', 'failed', undefined]) {
    assert.equal(uncertainSubmission({ code }), true);
    assert.equal(uncertainSubmission({ code, effect: 'none' }), false);
  }
});

test('repeated renders share one original-ID lookup, followed only by reads for a missing history entry', async () => {
  const { store, recovery, step, timers, reads, io, session, settled } = setup();
  const response = Promise.withResolvers();
  const lookup = io.lookupRequest;
  io.lookupRequest = (...args) => { lookup(...args); return response.promise; };
  store.sending.add(key);
  recovery.update();
  assert.equal(timers.size, 0);
  store.sending.delete(key);
  recovery.update();
  const reading = step();
  for (let i = 0; i < 50; i++) recovery.update();
  assert.equal(reads.length, 1);
  assert.equal(reads[0].requestId, 'A');
  assert.equal(timers.size, 0);
  response.resolve({ lookup: { found: true, outcome: acceptedReceipt }, snapshot: session });
  await reading;
  assert.deepEqual(settled, ['submitted']);
  assert.equal(store.outgoing.get(key).attemptId, 'run');
  assert.equal(store.pendingRequests[key], undefined);
  io.getSnapshot = () => ({ session: { ...session, rows: [echo] } });
  await step();
  assert.equal(store.outgoing.has(key), false);
  assert.equal(timers.size, 0);
});

test('an exact history echo settles an unknown send while matching text alone does not', async () => {
  const { store, session, io, recovery, step, settled, timers } = setup();
  session.rows = [{ ...echo, clientMessageId: undefined }, { ...echo, clientMessageId: 'other' }];
  recovery.update();
  io.lookupRequest = () => ({ lookup: rejected, snapshot: { ...session, rows: [echo] } });
  await step();
  assert.deepEqual(settled, ['submitted']);
  assert.equal(store.drafts[key], '');
  assert.equal(store.outgoing.has(key), false);
  assert.equal(timers.size, 0);
});

test('only a proven rejection restores the original draft and does not merge another selection', async () => {
  for (const busy of [false, true]) {
    const { store, session, io, recovery, step, settled } = setup();
    if (busy) {
      store.drafts[key] = '下一条';
      store.selectedFiles[key] = ['Y'];
    }
    io.lookupRequest = () => ({ lookup: rejected, snapshot: session });
    recovery.update();
    await step();
    assert.deepEqual(settled, ['unsent']);
    assert.equal(store.drafts[key], busy ? '下一条' : '原文');
    assert.deepEqual(store.selectedFiles[key], busy ? ['Y'] : ['X']);
    assert.equal(store.messageCopies.get(key)?.[0].unsent, busy || undefined);
  }
});

test('late rejection can only affect the original authorized binding, never a new editor', async () => {
  const { store, io, recovery, step, session, renders } = setup();
  const response = Promise.withResolvers();
  io.lookupRequest = () => response.promise;
  recovery.update();
  const reading = step();
  store.activeKey = 'other';
  store.drafts.other = '另一条会话';
  store.selectedFiles.other = ['Y'];
  recovery.update();
  response.resolve({ lookup: rejected, snapshot: session });
  await reading;
  assert.equal(store.drafts.other, '另一条会话');
  assert.deepEqual(store.selectedFiles.other, ['Y']);
  assert.equal(store.drafts[key], '原文');
  assert.equal(renders(), 0);
});

test('replacement, revocation, shutdown and a newer request invalidate a delayed response', async () => {
  for (const change of ['instance', 'access', 'binding', 'permission', 'stop', 'new']) {
    const { store, status, session, io, recovery, step, settled, send } = setup();
    const response = Promise.withResolvers();
    let signal;
    io.lookupRequest = (k, body, token) => { signal = token; return response.promise; };
    recovery.update();
    const reading = step();
    if (change === 'instance') status.instance = 'replacement';
    if (change === 'access') status.connections.directories = [];
    if (change === 'binding') session.bindingId = 'other';
    if (change === 'permission') session.permissions.current = 'new';
    if (change === 'stop') recovery.disconnect();
    if (change === 'new') store.pendingRequests[key] = { ...send, requestId: 'B' };
    recovery.update();
    assert.equal(signal.aborted, true, change);
    response.resolve({ lookup: rejected, snapshot: session });
    await reading;
    assert.deepEqual(settled, []);
    assert.equal(store.drafts[key], '');
    assert.deepEqual(store.selectedFiles[key], []);
    if (change === 'new') assert.equal(store.pendingRequests[key].requestId, 'B');
    else if (change !== 'stop') assert.equal(store.pendingRequests[key], undefined, change);
  }
});

test('offline pauses reads, reconnect checks the same ID and preserves a failed execution as a copy', async () => {
  const { store, session, io, recovery, timers, step, settled } = setup();
  store.sseConnected = false;
  recovery.update();
  assert.equal(timers.size, 0);
  store.sseConnected = true;
  recovery.update();
  io.lookupRequest = (k, { requestId }) => ({ snapshot: session,
    lookup: { found: true, outcome: { receipt_id: requestId, state: 'failed', effect: 'applied' } } });
  await step();
  assert.deepEqual(settled, ['failed-after-submit']);
  assert.equal(store.outgoing.get(key).executionFailed, true);
  assert.equal(store.drafts[key], '');
});

test('expired or inconclusive results stop after bounded reads without restoring or replaying the original', async () => {
  const { store, session, io, recovery, timers, step, settled, accepted } = setup();
  const outcomes = [
    { ...acceptedReceipt, receipt_id: 'wrong', state: 'failed', effect: 'none' },
    { ...acceptedReceipt, client_message_id: 'wrong', state: 'failed', effect: 'none' },
    { state: 'expired', effect: 'unknown' },
  ];
  let count = 0;
  io.lookupRequest = () => ({ lookup: { found: true, outcome: outcomes[count++] }, snapshot: session });
  store.drafts[key] = '下一条';
  store.selectedFiles[key] = ['Y'];
  recovery.update();
  while (timers.size && count < 10) await step();
  for (let i = 0; i < 30; i++) recovery.update();
  assert.ok(count >= 3 && count <= 6);
  assert.equal(timers.size, 0);
  assert.deepEqual(settled, []);
  const [copy] = store.messageCopies.get(key);
  assert.equal(copy.deliveryUnknown, true);
  assert.equal(copy.text, '原文');
  assert.deepEqual(copy.files, []);
  assert.equal(store.pendingRequests[key], undefined);
  assert.equal(accepted.restore(store.status, session), null);
  assert.equal(store.drafts[key], '下一条');
  assert.deepEqual(store.selectedFiles[key], ['Y']);
  assert.equal(dismissSubmission(store, accepted, key, 'A'), true);
});

test('a late exact echo removes only its original during the next submission', async () => {
  const { store, session, send, recovery, timers, step } = setup();
  recovery.update();
  while (timers.size) await step();
  assert.equal(store.messageCopies.get(key)[0].requestId, 'A');
  const next = { ...send, requestId: 'B', text: '下一条', files: [] };
  beginSubmission(store, key, next);
  session.rows = [{ ...echo, clientMessageId: 'other' }];
  recovery.update();
  assert.equal(store.messageCopies.get(key)[0].requestId, 'A');
  session.rows = [echo];
  recovery.update();
  assert.equal(store.messageCopies.size, 0);
  assert.equal(store.pendingRequests[key], next);
  assert.equal(store.outgoing.get(key), next);
});

test('fallback reads never mistake a lookup transport error for the result of a queued send', async () => {
  const { store, session, io, recovery, timers, step, settled } = setup({ queued: true });
  io.lookupRequest = () => { throw { code: 'unsupported_capability', effect: 'none' }; };
  io.getSnapshot = () => ({ session: { ...session, rows: [echo] } });
  recovery.update();
  await step();
  assert.deepEqual(settled, []);
  await step();
  assert.deepEqual(settled, ['submitted']);
  assert.equal(store.outgoing.has(key), false);
  assert.equal(timers.size, 0);
});

test('an accepted display copy gets bounded idle history reads, never another lookup or a resend', async () => {
  const { session, recovery, timers, step, reads, store } = setup({ historyOnly: true });
  session.running = true;
  recovery.update();
  assert.equal(timers.size, 0);
  session.running = false;
  recovery.update();
  for (let i = 0; i < 10 && timers.size; i++) await step();
  recovery.update();
  assert.equal(timers.size, 0);
  assert.equal(reads.length, 3);
  assert.ok(reads.every(read => read.k === key && !read.requestId));
  assert.equal(store.outgoing.get(key).text, '原文');
});

test('a committed stream entry releases the editor before a slow lookup can return', async () => {
  const { recovery, io, store, step, session, settled, timers } = setup();
  const late = Promise.withResolvers();
  let signal;
  io.lookupRequest = (k, body, value) => { signal = value; return late.promise; };
  recovery.update();
  const check = step();
  store.sessions.set(key, { ...session, generation: 2, rows: [echo] });
  recovery.update();
  assert.equal(signal.aborted, true);
  assert.equal(store.pendingRequests[key], undefined);
  assert.equal(store.outgoing.get(key), undefined);
  store.drafts[key] = '新消息';
  late.resolve({ lookup: rejected, snapshot: session });
  await check;
  assert.deepEqual(settled, ['submitted']);
  assert.equal(store.drafts[key], '新消息');
  assert.equal(timers.size, 0);
});

test('a permission change returned with a rejection closes the original view before any text or files are restored', async () => {
  const { recovery, io, store, step, session, settled, timers } = setup();
  io.lookupRequest = () => ({ lookup: rejected, snapshot: { ...session, permissions: { current: 'different' } } });
  recovery.update();
  await step();
  assert.equal(store.pendingRequests[key], undefined);
  assert.equal(store.outgoing.has(key), false);
  assert.equal(store.drafts[key], '');
  assert.deepEqual(store.selectedFiles[key], []);
  assert.deepEqual(settled, []);
  assert.equal(timers.size, 0);
});

test('a lookup cannot overwrite newer history or adopt an unrelated binding', async () => {
  const { recovery, io, store, step, session, settled } = setup();
  io.lookupRequest = () => ({ lookup: rejected, snapshot: { ...session, bindingId: 'other' } });
  recovery.update();
  await step();
  assert.deepEqual(settled, []);
  const fresh = { ...session, generation: 3, rows: [{ ...echo, clientMessageId: 'B' }] };
  store.sessions.set(key, fresh);
  io.lookupRequest = () => ({ lookup: { found: true, outcome: acceptedReceipt }, snapshot: session });
  await step();
  assert.deepEqual(settled, ['submitted']);
  assert.equal(store.sessions.get(key), fresh);
});

test('a direct submit response cannot move text or files across views or authority changes', () => {
  const { send, session } = setup();
  const result = { receipt: { ...acceptedReceipt, state: 'failed', effect: 'none' } };
  assert.equal(submissionResult({ result, snapshot: session }, send), 'unsent');
  for (const change of [{ mode: 'read' }, { permissions: { current: 'full' } }, { viewId: 'other' },
    { key: 'other' }, { epoch: 'new' }, { bindingId: 'new' }]) {
    assert.equal(submissionResult({ result, snapshot: { ...session, ...change } }, send), 'pending');
  }
});

test('a pending message survives reload only under its original scope, without accepting injected local fields', () => {
  for (const change of [null, { submittedScope: undefined }, { files: 'invalid' }, { acceptedScope: {} },
    { rejected: { text: 'untrusted', files: ['foreign'] } }]) {
    const { recovery, store, send, session } = setup();
    const restored = JSON.parse(JSON.stringify({ ...send, ...change }));
    store.pendingRequests[key] = restored;
    store.outgoing.clear();
    if (!change) assert.equal(recovery.pending(session), restored);
    else {
      assert.equal(recovery.pending(session), undefined);
      assert.equal(store.pendingRequests[key], undefined);
      assert.equal(store.drafts[key], '');
      assert.deepEqual(store.selectedFiles[key], []);
    }
  }
});
