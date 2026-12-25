import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRefreshQueue, onlyLiveText, retainsAccess, sameScope } from './session-refresh.js';
import { reconcileHistory } from './session-stream.js';

test('workspace removal, going offline and installation changes invalidate the old grant', () => {
  const session = { key: 'a', host: 'agent', hostRef: 'installation', workspaceId: 'project' };
  const status = { agents: { agent: { hostRef: 'installation', connected: false } } };
  assert.equal(retainsAccess(session, status), true);
  status.connections = { directories: [{ id: 'project' }] };
  assert.equal(retainsAccess(session, status), true);
  status.connections.directories[0].offline = true;
  assert.equal(retainsAccess(session, status), false);
  status.connections.directories = [{ id: 'other' }];
  assert.equal(retainsAccess(session, status), false);
  status.connections.directories.push({ id: 'project' });
  status.agents.agent.hostRef = 'replacement';
  assert.equal(retainsAccess(session, status), false);
  delete status.agents.agent;
  assert.equal(retainsAccess(session, status), false);
});

function harness(read) {
  const frames = new Set();
  const queue = createRefreshQueue(read, fn => { frames.add(fn); return fn; }, id => frames.delete(id));
  return {
    ...queue, frames,
    flush() {
      const fn = frames.values().next().value;
      frames.delete(fn);
      return fn();
    },
  };
}

test('repeated hints coalesce, but a hint during a read still obtains the latest snapshot', async () => {
  let calls = 0;
  const queue = harness(() => { calls++; });
  for (let i = 0; i < 30; i++) queue.request();
  assert.equal(queue.frames.size, 1);
  const reading = queue.flush();
  queue.request();
  queue.request();
  assert.equal(queue.frames.size, 0);
  await reading;
  assert.equal(queue.frames.size, 1);
  await queue.flush();
  assert.equal(calls, 2);
  assert.equal(queue.frames.size, 0);
});

test('a new selection can refresh immediately without replaying the old selection', async () => {
  const queue = harness(() => {});
  queue.request();
  queue.reset();
  assert.equal(queue.frames.size, 0);
  queue.request();
  const old = queue.flush();
  queue.request();
  queue.reset();
  queue.request();
  await old;
  assert.equal(queue.frames.size, 1);
  await queue.flush();
  assert.equal(queue.frames.size, 0);
});

test('redactions, scope changes, tools, approvals and new host controls bypass live text rendering', () => {
  const session = { key: 's', sessionId: 'a', mode: 'continue', viewId: 'v', cut: '1',
    rows: [{ kind: 'user', cursor: '1', text: 'question' }], running: true, controls: { can_cancel: true } };
  const next = structuredClone(session);
  next.live = { after: '2' };
  next.drafts = [{ kind: 'agent', text: 'streaming' }];
  reconcileHistory(session, next);
  assert.equal(onlyLiveText(session, next), true);
  for (const patch of [{ pending: [{ id: '1' }] }, { liveTools: [{ callId: 't' }] },
    { running: false }, { controls: { can_cancel: false } }, { hostMode: 'read' }]) {
    assert.equal(onlyLiveText(session, { ...next, ...patch }), false);
  }
  for (const patch of [{ hostRef: 'changed' }, { epoch: '2' }, { mode: 'read' }, { viewId: 'other' },
    { permissions: { current: 'read' } },
    { features: ['changes.summary'] }, { capabilities: { operations: { 'changes.diff': { enabled: false } } } }]) {
    assert.equal(sameScope(session, { ...next, ...patch }), false);
  }
  const redacted = { ...next, rows: [{ kind: 'user', cursor: '1', text: '[restricted]' }] };
  reconcileHistory(session, redacted);
  assert.equal(onlyLiveText(session, redacted), false);
});
