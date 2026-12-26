import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAcceptedMessages } from './accepted-message.js';

const status = { instance: 'service', agents: { pi: { hostRef: 'install' } }, connections: { directories: [{ id: 'workspace' }] } };
const session = { mode: 'continue', host: 'pi', hostRef: 'install', workspaceId: 'workspace', sessionId: 'session',
  key: 'key', bindingId: 'binding', epoch: '1', viewId: 'view', rows: [] };
const send = { mode: 'start', queued: false, at: 100, requestId: 'request', cut: '0', attemptId: 'attempt',
  text: '  检查当前项目。\n', files: ['private-resource'], fileKinds: ['image'] };

function harness() {
  const disk = new Map();
  const storage = { getItem: key => disk.get(key), setItem: (key, data) => disk.set(key, data), removeItem: key => disk.delete(key) };
  let time = send.at;
  const reload = () => createAcceptedMessages({ storage, now: () => time });
  return { disk, storage, reload, advance: ms => { time += ms; } };
}

test('a first accepted prompt survives a same-tab refresh as text only, never as a file grant or draft', () => {
  const { reload, disk } = harness();
  const cache = reload();
  const saved = cache.save(status, { ...session, permissions: { secret: 'private-grant' } },
    { ...send, files: [...send.files], upload: 'private-bytes', draft: 'private-draft' });
  assert.deepEqual(saved, { ...send, files: [], acceptedScope: cache.scope(status, session) });
  assert.doesNotMatch([...disk.values()][0], /private-/);
  const refreshed = reload();
  const copy = refreshed.restore(status, session);
  assert.deepEqual(copy, saved);
  copy.acceptedScope.viewId = 'changed';
  copy.fileKinds[0] = 'file';
  copy.files.push('replaced');
  assert.deepEqual(refreshed.restore(status, session), saved);
  assert.equal(reload().restore(status, session).text, send.text);
});

test('a confirmed execution failure retains the admission and never grants permission to replay', () => {
  const { reload } = harness();
  reload().save(status, session, { ...send, executionFailed: true, retry: true });
  const restored = reload().restore(status, session);
  assert.equal(restored.executionFailed, true);
  assert.equal(restored.retry, undefined);
  assert.deepEqual(restored.files, []);
});

test('changes to service, authorization, binding or history view prevent reuse and retire the prior copy', () => {
  const { reload, disk } = harness();
  for (const field of ['host', 'hostRef', 'workspaceId', 'sessionId', 'bindingId', 'epoch', 'viewId', 'mode']) {
    const cache = reload();
    const { acceptedScope } = cache.save(status, session, send);
    const changed = { ...session, [field]: field === 'mode' ? 'read' : 'changed' };
    assert.equal(cache.matches(status, changed, acceptedScope), false, field);
    assert.equal(cache.restore(status, changed), null, field);
    assert.equal(reload().restore(status, session), null, field);
  }
  const cache = reload();
  const minimal = { ...session, bindingId: undefined, viewId: undefined };
  const { acceptedScope } = cache.save(status, minimal, send);
  assert.equal(cache.matches(status, minimal, acceptedScope), true);
  assert.equal(cache.matches(status, session, acceptedScope), false);
  assert.equal(cache.matches(status, { ...minimal, key: 'other' }, acceptedScope), false);
  assert.equal(cache.matches({ ...status, instance: 'new' }, minimal, acceptedScope), false);
  for (const change of [{ instance: 'new' }, { agents: {} }, { connections: { directories: [] } },
    { connections: { directories: [{ id: session.workspaceId, offline: true }] } }]) {
    cache.save(status, session, send);
    cache.prune({ ...status, ...change });
    assert.equal(disk.size, 0);
  }
});

test('a saved display copy cannot cross permission presets in the same binding', () => {
  const { reload, disk } = harness();
  const bound = { ...session, permissions: { current: 'limited', items: ['private-rules'] } };
  const copy = reload().save(status, bound, send);
  assert.equal(reload().restore(status, bound).requestId, send.requestId);
  assert.doesNotMatch([...disk.values()][0], /private-rules/);
  const changed = { ...bound, permissions: { current: 'full' } };
  assert.equal(reload().matches(status, changed, copy.acceptedScope), false);
  assert.equal(reload().restore(status, changed), null);
  assert.equal(disk.size, 0);
});

test('exact and post-cut echoed prompts clear recovery while earlier identical prompts do not', () => {
  const { reload, disk } = harness();
  const cache = reload();
  const row = { kind: 'user', text: send.text, media: [{ type: 'image' }], cursor: '1' };
  const withRow = patch => ({ ...session, rows: [{ ...row, ...patch }] });
  cache.save(status, session, { ...send, cut: '1' });
  assert.equal(cache.restore(status, withRow({})).requestId, send.requestId);
  assert.ok(cache.restore(status, withRow({ cursor: '2', media: [] })));
  assert.ok(cache.restore(status, withRow({ cursor: '2', clientMessageId: 'other' })));
  assert.equal(cache.restore(status, withRow({ cursor: '2' })), null);
  assert.equal(disk.size, 0);
  assert.equal(cache.save(status, withRow({ clientMessageId: send.requestId }), send), null);
  assert.equal(disk.size, 0);
});

test('newer admissions supersede the old copy and a late discard cannot clear the replacement', () => {
  const { reload, advance, disk } = harness();
  const cache = reload();
  cache.save(status, session, send);
  advance(1);
  const next = { ...send, at: send.at + 1, requestId: 'new', text: '更新后的消息' };
  cache.save(status, session, next);
  assert.equal(cache.save(status, session, send), null);
  assert.equal(cache.save(status, session, { ...next, queued: true, mode: 'queue' }), null);
  cache.discard(session.key, send.requestId);
  assert.equal(reload().restore(status, session).text, next.text);
  cache.discard(session.key, next.requestId);
  assert.equal(disk.size, 0);
});

test('expired entries and excessive sessions are removed on use without scheduling timers', () => {
  const { reload, advance, disk } = harness();
  const cache = reload();
  const item = i => ({ ...session, sessionId: 'session-' + i, key: 'key-' + i, bindingId: 'key-' + i });
  for (let i = 0; i < 9; i++) cache.save(status, item(i), { ...send, requestId: 'send-' + i });
  assert.equal(reload().restore(status, item(0)), null);
  assert.ok(reload().restore(status, item(1)));
  advance(30 * 60 * 1000);
  assert.equal(reload().restore(status, item(8)), null);
  assert.equal(disk.size, 0);
  assert.equal(cache.restore(status, item(1)), null);
});

test('only valid start messages and a writable, identified snapshot can produce an entry', () => {
  const { reload, disk } = harness();
  const cache = reload();
  for (const patch of [{ queued: true }, { mode: 'steer' }, { failed: true }, { cut: 'wrong' },
    { text: 'x'.repeat(128 * 1024 + 1) }, { requestId: '' }, { at: send.at + 1 }]) {
    assert.equal(cache.save(status, session, { ...send, ...patch }), null);
  }
  for (const patch of [{ rows: undefined }, { epoch: undefined }, { mode: 'read' }, { sessionId: null }, { hostRef: 'replacement' }]) {
    assert.equal(cache.save(status, { ...session, ...patch }, send), null);
  }
  assert.equal(cache.save(status, session, { ...send, acceptedScope: cache.scope(status, { ...session, epoch: 'old' }) }), null);
  assert.equal(disk.size, 0);
});

test('malformed or blocked storage and quota errors never resurrect private references or a stale entry', () => {
  const { reload, storage, disk } = harness();
  const cache = reload();
  cache.save(status, session, send);
  const [key] = disk.keys();
  disk.set(key, '{');
  assert.equal(reload().restore(status, session), null);
  assert.equal(disk.size, 0);
  cache.save(status, session, send);
  storage.setItem = () => { throw new Error('quota'); };
  cache.save(status, session, { ...send, text: '仅在当前页面保留' });
  assert.equal(cache.restore(status, session).text, '仅在当前页面保留');
  assert.equal(reload().restore(status, session), null);
  storage.getItem = storage.removeItem = () => { throw new Error('blocked'); };
  const blocked = reload();
  blocked.save(status, session, send);
  assert.equal(blocked.restore(status, session).text, send.text);
  blocked.clear();
  assert.equal(blocked.restore(status, session), null);
});
