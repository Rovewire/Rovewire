import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { createMessageRecovery } from './message-recovery.js';
import { createAcceptedMessages } from './accepted-message.js';
import {
  beginSubmission, commandPrefix, composerText, dismissSubmission, dispatchHostCommand, queueConfirmationValid,
  receiptDisposition, settleSubmission,
} from './session-actions.js';

function commandFixture({ typed = false } = {}) {
  const session = { key: 'a', epoch: '1', host: 'local', mode: 'continue', sessionId: 's', workspaceId: 'w',
    hostRef: 'h', generation: 1, rows: [], capabilities: { commands: true } };
  const store = createStore();
  store.sessions.set('a', session);
  store.status = { instance: 'app', ready: true };
  store.sseConnected = store.bindingReady = true;
  store.activeKey = 'a';
  store.claimedCommand = typed ? null : { id: 'summarize' };
  store.drafts.a = '/summarize first';
  const requests = [];
  const reads = [];
  const accepted = createAcceptedMessages({ storage: {} });
  const timers = new Set();
  const transport = {
    async getCandidates() { return { supported: true, candidates: [{ id: 'summarize' }] }; },
    async invokeCommand(key, request) {
      requests.push({ key, request });
      return { status: 'ok', requestId: request.requestId, snapshot: session,
        result: { receipt: { receipt_id: request.requestId, state: 'completed', effect: 'applied' } } };
    },
    async lookupRequest(key, { requestId }) {
      reads.push({ key, requestId });
      return { lookup: { found: false }, snapshot: session };
    },
  };
  const recovery = createMessageRecovery({ store, transport, accepted, render() {}, install() {},
    settle: (key, item, result, scope) => settleSubmission(store, accepted, key, item, result, { scope }),
    defer(task) { timers.add(task); return () => timers.delete(task); },
  });
  return {
    session, store, transport, id: 'summarize', args: 'first', requests, reads, timers, accepted, recovery,
    async step() {
      assert.equal(timers.size, 1);
      const [task] = timers;
      timers.delete(task);
      await task();
    },
    notify(kind, text) { store.notice = { kind, text }; },
    submit: recovery.submitCommand,
  };
}

test('a claimed draft survives a reload as a full slash command and success consumes only its own text', async () => {
  const options = commandFixture();
  const { store } = options;
  assert.equal(commandPrefix(store.claimedCommand), '/summarize ');
  assert.equal(composerText(store, 'a'), 'first');
  const dispatched = dispatchHostCommand(options);
  store.drafts.a = '/summarize next';
  await dispatched;
  assert.equal(store.drafts.a, '/summarize next');
  assert.equal(store.claimedCommand, null);
  assert.equal(store.pendingRequests.a, undefined);
  store.claimedCommand = null;
  assert.equal(composerText(store, 'a'), '/summarize next');
});

test('a late command receipt never touches another session, newer notice, or a replacement binding', async () => {
  for (const action of ['switch', 'rebind', 'notice']) {
    const options = commandFixture();
    const { store } = options;
    const dispatched = dispatchHostCommand(options);
    const notice = store.notice = { kind: 'warn', text: '核对当前会话' };
    if (action === 'switch') {
      store.activeKey = 'b';
      store.selectionGen++;
      store.claimedCommand = { id: 'different' };
      store.drafts.b = '/different another';
    }
    if (action === 'rebind') {
      store.sessions.set('a', { ...options.session, epoch: '2' });
      store.drafts.a = '新绑定';
    }
    await dispatched;
    assert.equal(store.notice, notice);
    assert.equal(store.drafts.a, action === 'rebind' ? '新绑定' : '');
    assert.equal(store.pendingRequests.a, undefined);
    if (action === 'switch') {
      assert.equal(store.claimedCommand.id, 'different');
      assert.equal(store.drafts.b, '/different another');
    }
  }
});

test('editing, attaching, revocation or leaving during discovery cancels a typed command', async () => {
  for (const action of ['edit', 'leave', 'revoke', 'file', 'busy', 'fail']) {
    const options = commandFixture({ typed: true });
    const { store, session } = options;
    if (action === 'fail') options.transport.getCandidates = async () => { throw Error('offline'); };
    const dispatched = dispatchHostCommand(options);
    if (action === 'edit') store.drafts.a = 'normal message';
    if (action === 'leave') store.selectionGen++;
    if (action === 'revoke') session.capabilities.commands = false;
    if (action === 'file') store.selectedFiles.a = ['file'];
    if (action === 'busy') session.occupancy = 'external_locked';
    await dispatched;
    assert.equal(options.requests.length, 0, action);
    assert.ok(store.drafts.a);
    if (action === 'fail') assert.equal(store.notice.kind, 'error');
  }
});

test('matching typed commands are dispatched once with arguments and an independent request id', async () => {
  const options = commandFixture({ typed: true });
  await dispatchHostCommand(options);
  assert.equal(options.requests.length, 1);
  const { key, request } = options.requests[0];
  assert.equal(key, 'a');
  assert.equal(request.commandId, 'summarize');
  assert.equal(request.arguments, 'first');
  assert.ok(request.requestId);
  assert.equal(options.store.drafts.a, '');
  assert.equal(options.store.pendingRequests.a, undefined);
});

test('a confirmed refusal keeps the command, but a lost response cannot be submitted again by pressing Enter', async () => {
  for (const kind of ['list', 'refusal', 'unknown', 'wrong-id']) {
    const options = commandFixture({ typed: true });
    const { store, transport, requests, reads, timers, step } = options;
    if (kind === 'list') transport.getCandidates = async () => { throw Error('internal details'); };
    transport.invokeCommand = async (key, request) => {
      requests.push({ key, request });
      if (kind === 'wrong-id') return { status: 'ok', requestId: 'other', snapshot: options.session };
      throw Object.assign(Error('internal details'), kind === 'refusal'
        ? { code: 'invalid_request', effect: 'none' } : { code: 'outcome_unknown', effect: 'unknown' });
    };
    await dispatchHostCommand(options);
    if (kind === 'list' || kind === 'refusal') {
      assert.match(store.notice.text, /草稿已保留/);
      assert.doesNotMatch(store.notice.text, /internal|invalid_request|回执|核对/);
      assert.equal(store.drafts.a, '/summarize first');
      assert.equal(timers.size, 0);
      continue;
    }
    assert.equal(store.drafts.a, '');
    assert.equal(store.pendingRequests.a.mode, 'command');
    await dispatchHostCommand(options);
    store.drafts.a = '新消息';
    while (timers.size && reads.length < 9) await step();
    assert.equal(requests.length, 1);
    assert.equal(reads.length, 5);
    assert.ok(reads.every(({ requestId }) => requestId === requests[0].request.requestId));
    assert.equal(store.pendingRequests.a, undefined);
    const [copy] = store.messageCopies.get('a');
    assert.equal(copy.deliveryUnknown, true);
    assert.equal(copy.text, '/summarize first');
    assert.equal(store.drafts.a, '新消息');
    const { accepted, recovery, session } = options;
    const scope = accepted.scope(store.status, session);
    const next = { mode: 'start', requestId: 'B', text: store.drafts.a, files: [], submittedScope: scope };
    beginSubmission(store, 'a', next);
    assert.doesNotMatch(JSON.stringify(store.pendingRequests), /summarize/);
    assert.equal(store.messageCopies.get('a')[0], copy);
    store.sending.delete('a');
    assert.equal(settleSubmission(store, accepted, 'a', next, 'unsent', { scope }), 'draft');
    assert.equal(store.drafts.a, '新消息');
    session.rows = [{ kind: 'user', clientMessageId: copy.requestId }];
    recovery.update();
    assert.equal(store.messageCopies.get('a')[0], copy);
    session.viewId = 'new';
    recovery.update();
    assert.equal(store.messageCopies.has('a'), false);
  }
});

test('only the original command under the same authority can be settled in the background', async () => {
  for (const result of ['completed', 'unsent', 'revoked']) {
    const options = commandFixture();
    const { session, store, transport, timers, step } = options;
    let id;
    transport.invokeCommand = async (_, request) => { id = request.requestId; throw Error('offline'); };
    await dispatchHostCommand(options);
    session.rows = [{ kind: 'user', clientMessageId: id }];
    let round = 0;
    transport.lookupRequest = async (key, { requestId }) => {
      assert.equal(requestId, id);
      const lookup = result === 'unsent'
        ? { found: true, error: { effect: 'none', code: 'failed' } }
        : { found: true, result: { receipt: { receipt_id: id, state: 'completed', effect: 'applied' } } };
      if (!round++) return { snapshot: { ...session, bindingId: 'other' }, lookup };
      if (result === 'revoked') store.status.connections = { directories: [] };
      return { snapshot: session, lookup };
    };
    await step();
    assert.equal(store.pendingRequests.a.requestId, id);
    await step();
    assert.equal(store.pendingRequests.a, undefined);
    assert.equal(store.drafts.a, result === 'unsent' ? '/summarize first' : '');
    assert.equal(store.outgoing.size, 0);
    assert.equal(timers.size, 0);
  }
});

test('R3 lookup effects determine when a failed request can safely become an editable draft', () => {
  const classify = (state, effect) => receiptDisposition({ found: true, outcome: { state, effect } });
  for (const state of ['failed', 'expired']) assert.equal(classify(state, 'none'), 'unsent');
  for (const effect of ['admitted', 'applied']) assert.equal(classify('failed', effect), 'failed-after-submit');
  for (const state of ['queued', 'accepted']) assert.equal(classify(state, 'admitted'), 'submitted');
  assert.equal(classify('completed', 'applied'), 'submitted');
  assert.equal(classify('expired', 'unknown'), 'pending');
  assert.equal(classify('outcome_unknown', 'unknown'), 'pending');
  assert.equal(receiptDisposition({ found: true, error: { effect: 'none' } }), 'unsent');
  assert.equal(receiptDisposition({ found: true, error: { effect: 'unknown' } }), 'pending');
  assert.equal(receiptDisposition({ found: true }), 'invalid');
  assert.equal(receiptDisposition({ found: false }), 'pending');
});

test('a queue confirmation is only valid for the reviewed text, files, revision and paused session', () => {
  const { store, session } = commandFixture({ typed: true });
  Object.assign(session, { queue: [{}], queueRevision: '1' });
  store.drafts.a = 'hello';
  store.queueConfirm = { sessionKey: 'a', queueRevision: '1', files: ['1'], text: 'hello' };
  store.selectedFiles.a = ['1'];
  assert.equal(queueConfirmationValid(store), true);
  for (const changes of [{ running: true }, { queueRevision: '2' }, { queue: [] }, { queueStatus: 'unknown' }]) {
    store.sessions.set('a', { ...session, ...changes });
    assert.equal(queueConfirmationValid(store), false);
  }
  store.sessions.set('a', session);
  store.selectedFiles.a = ['2'];
  assert.equal(queueConfirmationValid(store), false);
  store.selectedFiles.a = ['1'];
  store.drafts.a = 'new';
  assert.equal(queueConfirmationValid(store), false);
});

function submissionFixture() {
  const store = createStore();
  const session = { key: 'a', host: 'pi', hostRef: 'installation', workspaceId: 'workspace', sessionId: 'session',
    bindingId: 'a', viewId: 'view', mode: 'continue', epoch: '1', rows: [] };
  store.status = { instance: 'service' };
  store.sessions.set('a', session);
  store.activeKey = 'a';
  let data;
  const storage = { getItem: () => data, setItem: (_, value) => { data = value; }, removeItem: () => { data = undefined; } };
  const reload = () => createAcceptedMessages({ storage, now: () => 2 });
  const accepted = reload();
  const prior = { requestId: 'A', mode: 'start', text: 'already admitted', at: 1, files: [], cut: '0' };
  store.outgoing.set('a', accepted.save(store.status, session, prior));
  const scope = accepted.scope(store.status, session);
  const send = { requestId: 'B', mode: 'start', text: 'second', at: 2, files: ['X'], fileKinds: ['file'], cut: '0' };
  store.drafts.a = send.text;
  store.selectedFiles.a = [...send.files];
  beginSubmission(store, 'a', send);
  const settle = (result, editing = false) => {
    store.sending.delete('a');
    return settleSubmission(store, accepted, 'a', send, result, { scope, editing });
  };
  return { store, session, accepted, send, settle, reload };
}

test('a second request can be pending and rejected without discarding the previous admission', () => {
  const { store, session, settle, send, reload } = submissionFixture();
  assert.equal(store.outgoing.get('a'), send);
  assert.equal(store.drafts.a, '');
  assert.deepEqual(store.selectedFiles.a, []);
  settle('pending');
  assert.equal(store.pendingRequests.a, send);
  assert.equal(reload().restore(store.status, session).requestId, 'A');
  assert.equal(settle('unsent'), 'draft');
  assert.equal(store.pendingRequests.a, undefined);
  assert.equal(store.drafts.a, 'second');
  assert.deepEqual(store.selectedFiles.a, ['X']);
  assert.equal(store.outgoing.get('a').requestId, 'A');
  assert.equal(settle('submitted'), undefined);
  assert.equal(reload().restore(store.status, session).requestId, 'A');
});

test('a rejected prompt never merges with a new attachment, upload, command, text or uncommitted edit', () => {
  for (const change of ['file', 'upload', 'command', 'text', 'editing']) {
    const { store, session, settle, reload } = submissionFixture();
    if (change === 'file') store.selectedFiles.a = ['Y'];
    if (change === 'upload') store.uploadKey = 'a';
    if (change === 'command') store.claimedCommand = { id: 'summary' };
    if (change === 'text') store.drafts.a = 'new draft';
    assert.equal(settle('unsent', change === 'editing'), 'separate', change);
    assert.equal(store.drafts.a, change === 'text' ? 'new draft' : '');
    assert.deepEqual(store.selectedFiles.a, change === 'file' ? ['Y'] : []);
    const original = store.outgoing.get('a');
    assert.equal(original.requestId, 'A');
    const [copy] = store.messageCopies.get('a');
    assert.equal(copy.requestId, 'B');
    assert.deepEqual(copy.files, ['X']);
    assert.equal(reload().restore(store.status, session).rejected, undefined);
  }
});

test('the pending admission and a rejected follow-up are independently removable without touching the editor', () => {
  for (const first of ['A', 'B']) {
    const { store, session, accepted, settle, reload } = submissionFixture();
    store.drafts.a = 'C';
    store.selectedFiles.a = ['Y'];
    settle('unsent');
    assert.equal(dismissSubmission(store, accepted, 'a', 'stale'), false);
    assert.equal(dismissSubmission(store, accepted, 'a', first), true);
    const remaining = first === 'A' ? 'B' : 'A';
    assert.equal(store.outgoing.get('a')?.requestId ?? store.messageCopies.get('a')[0].requestId, remaining);
    assert.equal(Boolean(reload().restore(store.status, session)), remaining === 'A');
    assert.equal(dismissSubmission(store, accepted, 'a', remaining), true);
    assert.equal(store.outgoing.has('a'), false);
    assert.equal(store.messageCopies.has('a'), false);
    assert.equal(store.drafts.a, 'C');
    assert.deepEqual(store.selectedFiles.a, ['Y']);
  }
});

test('only the originating session recovers its rejected draft, never a replacement binding', () => {
  const { store, settle } = submissionFixture();
  store.activeKey = 'other';
  store.drafts.other = 'other draft';
  store.selectedFiles.other = ['Y'];
  store.claimedCommand = { id: 'summary' };
  store.uploadKey = 'other';
  assert.equal(settle('unsent'), 'draft');
  assert.equal(store.drafts.other, 'other draft');
  assert.deepEqual(store.selectedFiles.other, ['Y']);
  assert.equal(store.drafts.a, 'second');
  assert.deepEqual(store.selectedFiles.a, ['X']);
  for (const change of ['revoke', 'replace', 'restart']) {
    const next = submissionFixture();
    if (change === 'revoke') next.store.status.connections = { directories: [] };
    if (change === 'replace') next.session.bindingId = 'other';
    if (change === 'restart') next.store.status.instance = 'other';
    assert.equal(next.settle('unsent'), undefined);
    assert.equal(next.store.drafts.a, '');
    assert.deepEqual(next.store.selectedFiles.a, []);
    assert.equal(next.store.outgoing.has('a'), false);
  }
});

test('a late history echo for the earlier admission never suppresses the rejected message', () => {
  const { store, session, settle, reload } = submissionFixture();
  session.rows = [{ kind: 'user', clientMessageId: 'A', text: 'already admitted', cursor: '1' }];
  store.selectedFiles.a = ['Y'];
  assert.equal(settle('unsent'), 'separate');
  assert.equal(reload().restore(store.status, session), null);
  assert.equal(store.messageCopies.get('a')[0].requestId, 'B');
  assert.equal(store.messageCopies.get('a')[0].unsent, true);
  assert.deepEqual(store.selectedFiles.a, ['Y']);
});

test('a successful admission retires its predecessor even when its own echo arrived first', () => {
  for (const outcome of ['submitted', 'failed-after-submit']) {
    const { store, session, settle, reload } = submissionFixture();
    store.outgoing.delete('a');
    assert.equal(settle(outcome), outcome);
    assert.equal(reload().restore(store.status, session), null);
    assert.equal(store.drafts.a, '');
    assert.deepEqual(store.selectedFiles.a, []);
  }
});
