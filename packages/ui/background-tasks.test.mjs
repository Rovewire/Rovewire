import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { createBackgroundTasks } from './background-tasks.js';

function fixture(reply) {
  const ops = { 'agent.list': { enabled: true }, 'job.list': { enabled: true } };
  const session = { key: 's', bindingId: 's', sessionId: 'id', host: 'h', hostRef: 'h1', workspaceId: 'w',
    viewId: 'v', mode: 'continue', epoch: 'e', capabilities: { operations: ops }, generation: 1 };
  const store = Object.assign(createStore(), {
    status: { instance: 'one', ready: true, agents: { h: { hostRef: 'h1', connected: true } } },
    sseConnected: true, bindingReady: true, activeKey: session.key, backgroundTasks: null,
  });
  store.sessions.set(session.key, session);
  const requests = [], timers = new Set(), renders = [];
  const view = createBackgroundTasks({
    store, transport: { exchange(request, signal) {
      requests.push({ request, signal });
      return reply(request, requests.length);
    } },
    render() { renders.push(store.backgroundTasks); view.update(); },
    defer(task) { timers.add(task); return () => timers.delete(task); },
  });
  return { view, store, session, ops, requests, timers, renders };
}

test('reads only explicit list grants, bounds pagination and retains only display fields', async () => {
  const { view, store, session, ops, requests, timers } = fixture(({ op, body }) => {
    if (op === 'job.list') return { has_more: false, jobs: [
      { job_id: 'secret', state: 'completed', kind: 'build', progress: 'done', owner: 'private' },
    ] };
    return { has_more: true, next: String(Number(body.page || 0) + 1), agents: [
      { agent_id: body.page || 'first', state: 'inactive', label: ' Review ', prompt: 'private' },
    ] };
  });
  session.features = ['agent.list', 'job.list'];
  session.rows = [{ type: 'tool.execution', tool: 'spawn_agent' }];
  session.capabilities = {};
  await view.update();
  session.capabilities.operations = ops;
  await view.update({ visible: false });
  assert.equal(requests.length, 0);
  await view.update();
  assert.deepEqual(requests.map(({ request }) => [request.op, request.body]), [
    ['agent.list', {}], ['agent.list', { page: '1' }], ['agent.list', { page: '2' }], ['job.list', {}],
  ]);
  for (const { request } of requests) {
    assert.equal(request.method, 'host_exchange');
    assert.equal(request.revision, 3);
    assert.deepEqual(request.target, { binding_id: 's', session_id: 'id' });
  }
  assert.deepEqual(store.backgroundTasks, { key: 's', partialAgents: true, partialJobs: false,
    agents: Array(3).fill({ state: 'inactive', label: 'Review' }),
    jobs: [{ state: 'completed', kind: 'build', progress: 'done' }] });
  assert.equal(timers.size, 0);
});

test('streams share a read, a turn ending during it causes one follow-up, active jobs settle', async () => {
  const first = Promise.withResolvers();
  const { view, session, ops, timers, requests, renders } = fixture((_, n) => n === 1 ? first.promise :
    { jobs: [{ job_id: 'one', kind: 'build', state: n < 4 ? 'running' : 'completed' }], has_more: false });
  ops['agent.list'].enabled = false;
  session.running = true;
  const pending = view.update();
  for (let i = 0; i < 100; i++) { session.generation++; view.update(); }
  session.running = false;
  view.update();
  assert.equal(requests.length, 1);
  first.resolve({ jobs: [], has_more: false });
  await pending;
  assert.equal(requests.length, 2);
  assert.equal(timers.size, 1);
  await [...timers][0]();
  assert.equal(renders.length, 1);
  await [...timers][0]();
  assert.equal(renders.at(-1).jobs[0].state, 'completed');
  assert.equal(timers.size, 0);
});

test('foreground, grant and instance changes fence old replies and clear visible tasks', async () => {
  const old = Promise.withResolvers();
  const { view, store, ops, requests, timers } = fixture((_, n) => n === 1 ? old.promise :
    { agents: [{ agent_id: 'a', state: 'resident' }], has_more: false, truncated: true });
  ops['job.list'].enabled = false;
  const before = view.update();
  store.status.instance = 'two';
  await view.update();
  assert.ok(requests[0].signal.aborted);
  old.resolve({ agents: [], has_more: false });
  await before;
  assert.equal(store.backgroundTasks.partialAgents, true);
  assert.deepEqual(store.backgroundTasks.agents, [{ state: 'resident' }]);
  assert.equal(timers.size, 1);
  view.update({ visible: false });
  assert.equal(store.backgroundTasks, null);
  assert.equal(timers.size, 0);
  await view.update();
  store.status.connections = { directories: [] };
  view.update();
  assert.equal(store.backgroundTasks, null);
  assert.equal(timers.size, 0);
  assert.equal(requests.length, 3);
});

test('unsupported lists do not poll during a running turn, reconnect can recheck', async () => {
  const { view, store, session, requests, timers } = fixture(() => {
    throw Object.assign(Error(), { code: 'unsupported_capability' });
  });
  session.running = true;
  await view.update();
  assert.equal(requests.length, 2);
  assert.equal(store.backgroundTasks, null);
  assert.equal(timers.size, 0);
  store.sseConnected = false;
  view.update();
  store.sseConnected = true;
  await view.update();
  assert.equal(requests.length, 4);
});

test('denial between pages drops earlier rows, while a sibling list may still be valid', async () => {
  const { view, store, timers } = fixture(({ op, body }) => {
    if (op === 'job.list') return { has_more: false, jobs: Array.from({ length: 130 }, (_, i) =>
      ({ job_id: String(i), kind: 'build', state: 'completed' })) };
    if (body.page) throw Object.assign(Error(), { code: 'grant_denied' });
    return { agents: [{ agent_id: 'a', state: 'resident', label: 'Private' }], has_more: true, next: 'more' };
  });
  await view.update();
  assert.deepEqual(store.backgroundTasks.agents, []);
  assert.equal(store.backgroundTasks.jobs.length, 128);
  assert.equal(store.backgroundTasks.partialJobs, true);
  assert.equal(timers.size, 0);
});

test('a grant denial clears displayed data even when the last turn ends during the check', async () => {
  const next = Promise.withResolvers();
  const { view, store, timers, session, ops } = fixture((_, n) => n > 1 ? next.promise :
    { agents: [{ agent_id: 'a', state: 'resident' }], has_more: false });
  ops['job.list'].enabled = false;
  session.running = true;
  await view.update();
  assert.equal(store.backgroundTasks.agents.length, 1);
  const pending = [...timers][0]();
  session.running = false;
  view.update();
  next.reject(Object.assign(Error(), { code: 'grant_denied' }));
  await pending;
  assert.equal(store.backgroundTasks, null);
  assert.equal(timers.size, 0);
});
