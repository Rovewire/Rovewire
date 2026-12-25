import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { commandPrefix, composerText, dispatchHostCommand, queueConfirmationValid, receiptDisposition } from './session-actions.js';

function commandFixture({ typed = false } = {}) {
  const session = { key: 'a', epoch: '1', host: 'local', mode: 'continue', capabilities: { commands: true } };
  const store = createStore();
  store.sessions.set('a', session);
  store.bindingReady = true;
  store.activeKey = 'a';
  store.claimedCommand = typed ? null : { id: 'summarize' };
  store.drafts.a = '/summarize first';
  const requests = [];
  const replies = [];
  const transport = {
    async getCandidates() { return { supported: true, candidates: [{ id: 'summarize' }] }; },
    async invokeCommand(key, request) {
      requests.push({ key, request });
      return { status: 'ok' };
    },
  };
  return {
    session, store, transport, id: 'summarize', args: 'first', requests, replies,
    notify(kind, text) { store.notice = { kind, text }; },
    onAccepted(consumed) { replies.push(consumed); },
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
  assert.equal(composerText(store, 'a'), 'next');
  assert.deepEqual(options.replies, [false]);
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
    if (action === 'rebind') store.sessions.set('a', { ...options.session, epoch: '2' });
    await dispatched;
    assert.equal(store.notice, notice);
    assert.equal(store.drafts.a, action === 'rebind' ? '/summarize first' : '');
    assert.equal(options.replies.length, action === 'notice' ? 1 : 0);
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
  assert.deepEqual(options.replies, [true]);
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
  assert.equal(receiptDisposition({ found: true }), 'pending');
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
