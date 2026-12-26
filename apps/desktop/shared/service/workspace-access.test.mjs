import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceAccess } from './workspace-access.mjs';

function fixture({ managed = false, read, root = '/project' } = {}) {
  const item = { id: 'project', root };
  const workspace = { host: 'a', hostRef: 'installation', workspaceId: item.id, canRead: true };
  const session = { ...workspace, key: 'binding', mode: 'read', state: {},
    target: { binding_id: 'binding', session_id: 'thread' } };
  const state = { ready: true, a: { status: 'connected' } };
  const refs = { a: session.hostRef };
  const hub = { sessions: new Map([[session.key, session]]), clients: new Map([['client', { key: session.key }]]) };
  const mounts = { a: [item] };
  const pin = { workspace_id: item.id, path: item.root, identity: 'original' };
  const manager = { directories: [pin], applied: new Map([['a', [pin]]]),
    live: new Map([['a', { state: 'connected', host_ref: session.hostRef }]]) };
  const calls = [];
  const actual = { ...pin };
  const access = createWorkspaceAccess({
    hub, refs, state, mounts, managed: () => managed && manager, serviceRoot: '/local/state',
    identify: () => ({ ...actual }), read: async (context, input) => {
      calls.push({ context, input });
      return read ? read(context, input) : { entries: [] };
    },
  });
  if (!managed) access.register(mounts);
  const body = { sessionId: 'thread', hostRef: workspace.hostRef, workspaceId: item.id, action: 'list', path: '' };
  const controller = new AbortController();
  const request = (options = {}) => access.request({
    key: session.key, body, clientId: 'client', signal: controller.signal, ...options,
  });
  return { item, actual, workspace, session, state, refs, hub, mounts, manager, access, body, request, calls, controller };
}

const denied = { code: 'grant_denied' };

test('only the authorized binding resolves the root and passes file arguments to the reader', async () => {
  for (const managed of [true, false]) {
    const f = fixture({ managed });
    assert.equal(f.access.canBrowse(f.workspace), true);
    assert.equal(f.access.canBrowse({ ...f.workspace, canRead: false }), false);
    assert.equal(f.access.canBrowse({ ...f.workspace, hostRef: 'other' }), false);
    for (const field of ['sessionId', 'workspaceId', 'hostRef']) {
      await assert.rejects(f.request({ body: { ...f.body, [field]: 'other' } }), denied);
    }
    await assert.rejects(f.request({ clientId: 'expired' }), denied);
    await assert.rejects(f.request({ key: 'different' }), denied);
    await assert.rejects(f.request({ body: null }), denied);
    assert.equal(f.calls.length, 0);
    await f.request();
    assert.equal(f.calls[0].context.root, '/project');
    assert.deepEqual(f.calls[0].context.excludedRoots, ['/local/state']);
    assert.deepEqual(f.calls[0].input, { action: 'list', path: '' });
    f.actual.identity = 'replacement';
    await assert.rejects(f.request(), denied);
    assert.equal(f.calls.length, 1);
  }
});

test('only the explicit development project can be a mount inside service storage', async () => {
  for (const managed of [true, false]) {
    for (const path of ['', '/config', '/gateway', '/workspace/tmp', '/workspace-logs', '/workspace']) {
      const f = fixture({ managed, root: '/local/state' + path });
      const demo = !managed && path === '/workspace';
      assert.equal(f.access.canBrowse(f.workspace), demo);
      if (demo) await f.request();
      else await assert.rejects(f.request(), denied);
    }
  }
});

test('the opened directory must match the pin even if separate path checks still pass', async () => {
  const f = fixture({ managed: true, read: ({ verify }) => {
    verify({ dev: 1n, ino: 2n, birthtimeNs: 3n });
    return { entries: [] };
  } });
  await assert.rejects(f.request(), denied);
  f.actual.identity = f.manager.directories[0].identity = JSON.stringify(['', '1', '2', '3']);
  assert.deepEqual(await f.request(), { entries: [] });
  for (const identity of [['', '1', '4', '3'], ['', '1', '2', '5'], ['', '0', '2', '3']]) {
    f.actual.identity = f.manager.directories[0].identity = JSON.stringify(identity);
    await assert.rejects(f.request(), denied);
  }
});

test('a WSL file ID stays bound to its distribution and exact workspace path', async () => {
  const f = fixture({ managed: true, root: '\\\\wsl.localhost\\Ubuntu\\home\\Example', read: ({ verify }) => {
    verify({ dev: 0n, ino: 2n, birthtimeNs: 3n });
    return { entries: [] };
  } });
  function setPin(volume, stamp) {
    f.actual.identity = f.manager.directories[0].identity = JSON.stringify([volume, '0', '2', stamp]);
  }
  setPin('ubuntu', '3');
  assert.deepEqual(await f.request(), { entries: [] });
  setPin('ubuntu', '/home/Example');
  assert.deepEqual(await f.request(), { entries: [] });
  setPin('ubuntu', '/home/example');
  await assert.rejects(f.request(), denied);
  setPin('alternate', '/home/Example');
  await assert.rejects(f.request(), denied);
});

test('unapplied, offline and revoking workspace grants never enable the browser', async () => {
  for (const change of [
    f => f.manager.applied.clear(), f => f.manager.directories[0].offline = true,
    f => f.manager.live.clear(), f => f.manager.revoking = true,
    f => f.refs.a = 'replacement', f => f.state.ready = false, f => f.mounts.a = [],
  ]) {
    const f = fixture({ managed: true });
    change(f);
    assert.equal(f.access.canBrowse(f.workspace), false);
    await assert.rejects(f.request(), denied);
    assert.equal(f.calls.length, 0);
  }
});

test('the service withholds an in-flight result after disconnect, replacement or grant withdrawal', async () => {
  for (const change of [
    f => f.hub.clients.delete('client'), f => f.hub.clients.get('client').key = 'other',
    f => f.hub.sessions.set('binding', { ...f.session }),
    f => f.session.target.binding_id = 'other', f => f.session.state = null, f => f.session.mode = 'closed',
    f => f.manager.directories = [], f => f.manager.applied.clear(),
    f => f.actual.identity = 'replaced', f => f.state.a.status = 'offline',
  ]) {
    const gate = Promise.withResolvers();
    const f = fixture({ managed: true, read: () => gate.promise });
    const result = f.request({ body: { ...f.body, action: 'preview', path: 'src/a.ts' } });
    assert.equal(f.calls.length, 1);
    change(f);
    gate.resolve({ kind: 'text', content: 'old preview' });
    await assert.rejects(result, denied);
  }
});

test('an inaccessible file is distinct from losing access during a file preview', async () => {
  const f = fixture({ managed: true, read: () => { throw Object.assign(Error('private'), denied); } });
  const body = { ...f.body, action: 'preview', path: 'config.txt' };
  await assert.rejects(f.request({ body }), { code: 'preview_unavailable' });
  const reply = f.request({ body });
  f.manager.directories = [];
  await assert.rejects(reply, denied);
});

test('a read deadline does not revoke access to other files or expose native errors', async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ managed: true, read: () => gate.promise });
  const pending = f.request();
  f.controller.abort(new DOMException('private path', 'TimeoutError'));
  gate.resolve({ entries: [] });
  await assert.rejects(pending, { code: 'timeout', message: 'Read timed out' });
  assert.equal(f.access.canBrowse(f.workspace), true);
  assert.deepEqual(await f.request({ signal: new AbortController().signal }), { entries: [] });
});

test('a busy browser bounds concurrent reads and releases its slots after abort', async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ read: () => gate.promise });
  const jobs = Array.from({ length: 4 }, () => f.request());
  await assert.rejects(f.request(), { code: 'backpressure' });
  f.controller.abort();
  gate.resolve({ entries: [] });
  for (const reply of jobs) await assert.rejects(reply, { name: 'AbortError' });
  assert.deepEqual(await f.request({ signal: new AbortController().signal }), { entries: [] });
});
