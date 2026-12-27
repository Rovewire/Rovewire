import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {layout} from './layout.mjs';
import {sessionAction, sessionRead} from './session-api.mjs';

layout.uiPackageDir = resolve(import.meta.dirname, '../../../../packages/ui');
const {SessionHub} = await import('./session-hub.mjs');
const replay = JSON.parse(readFileSync(resolve(layout.uiPackageDir, 'test/fixtures/r3.json'), 'utf8'));
const {session, send, receipt, answer} = replay;

function project(call, mode = session.mode) {
  const hub = new SessionHub({call});
  const entry = {
    key: session.key, host: session.host, hostRef: session.hostRef,
    nativeHandle: session.nativeHandle, workspaceId: session.workspaceId,
    target: {binding_id: session.key, session_id: session.sessionId},
    generation: session.generation, mode, title: session.title, persisted: true,
    running: false, features: new Set(session.features), pending: [],
    state: {
      head: '0', profile_epoch: session.epoch, controls: session.controls,
      capabilities: session.capabilities, occupancy: session.occupancy,
      pending_interactions_summary: session.summary,
    },
    historyWindow: {records: [], cut: '0', view_id: session.viewId, has_more: false},
  };
  hub.sessions.set(entry.key, entry);
  // Replace the gateway refresh, retaining the production projection and dispatcher.
  hub.syncSession = async current => { assert.equal(current, entry); };
  return hub;
}

test('client replay uses the actual projection and does not grant extra operations', async () => {
  const hub = project(() => assert.fail('unexpected gateway write'));
  const reply = await sessionRead(hub, session.key, 'snapshot', {}, replay.hello.id);
  for (const [key, expected] of Object.entries(session)) {
    if (key === 'capabilities') assert.deepEqual(reply.session[key].operations, expected.operations);
    else assert.deepEqual(reply.session[key], expected, key);
  }
  await assert.rejects(sessionRead(hub, 'retired', 'snapshot', {}), {code:'stale_binding'});
  await assert.rejects(sessionAction(hub, session.key, 'shutdown', {}), {code:'not_found'});
});

test('a lost acknowledgement is looked up once against the same request', async () => {
  const ops = [];
  const hub = project(async (op, target, data, id, expected) => {
    ops.push(op);
    if (op === 'request.lookup') {
      assert.equal(data.original_request_id, send.requestId);
      return {found:true, result:{receipt}};
    }
    assert.equal(op, 'message.submit');
    assert.equal(target.session_id, session.sessionId);
    assert.equal(target.binding_id, session.key);
    assert.equal(id, send.requestId);
    assert.deepEqual(expected, {profile_epoch:session.epoch, head:'0'});
    assert.equal(data.content[0].text, send.text);
    return {receipt:{effect:'unknown'}};
  });
  await assert.rejects(sessionAction(hub, session.key, 'submit', send), replay.failure);
  const {lookup, snapshot} = await sessionAction(hub, session.key, 'lookup', {requestId:send.requestId});
  assert.deepEqual(lookup.outcome, receipt);
  assert.equal(snapshot.key, session.key);
  assert.deepEqual(ops, ['message.submit', 'request.lookup']);
});

test('read-only target and a stale turn reject dispatch before a gateway write', async () => {
  const unreachable = () => assert.fail('unexpected gateway write');
  const read = project(unreachable, 'read');
  for (const [op, body] of [['submit', send], ['respond', answer]]) {
    await assert.rejects(sessionAction(read, session.key, op, body), {code:'unsupported_capability'});
  }
  await assert.rejects(sessionAction(project(unreachable), session.key, 'submit',
    {...send, mode:'steer', attemptId:'retired'}), {code:'stale_revision'});
});

test('interaction denial remains bound to the displayed revision', async () => {
  const schema = JSON.parse(readFileSync(resolve(import.meta.dirname,
    '../../../../docs/schemas/host-session-r3-request.schema.json'), 'utf8'));
  assert.ok(schema.$defs.Decision.enum.includes(answer.decision));
  const hub = project(async (op, target, data, id, expected) => {
    assert.equal(op, 'interaction.respond');
    assert.equal(id, answer.requestId);
    assert.equal(target.binding_id, session.key);
    assert.equal(data.interaction_id, answer.interactionId);
    assert.deepEqual(data.answer, {decision:'decline'});
    assert.equal(expected.interaction_revision, answer.revision);
    return {receipt:{receipt_id:id, state:'completed', effect:'applied'}};
  });
  const result = await sessionAction(hub, session.key, 'respond', answer);
  assert.equal(result.requestId, answer.requestId);
  assert.deepEqual(result.snapshot.pending, []);
});
