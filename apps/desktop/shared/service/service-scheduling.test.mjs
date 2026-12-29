import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createGatewayScheduler } from './gateway-scheduler.mjs';

const binding = {binding_id:'binding', session_id:'session'};
const host = {host_ref:'host'};
const busy = {code:'backpressure'};
const stopped = {code:'gateway_unavailable'};

function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  let now = 0;
  const started = [];
  function dispatch(op, target, body, id, match) {
    const gate = Promise.withResolvers();
    started.push({op, target, body, id, match, ...gate});
    return gate.promise;
  }
  const scheduler = createGatewayScheduler(dispatch, () => now);
  const read = () => scheduler.call('state.read', binding);
  const cancel = id => scheduler.call('attempt.cancel', binding, {attempt_id:id});
  const fill = () => Array.from({length:7}, read);
  const advance = (ms, timers = true) => {
    now += ms;
    if (timers) t.mock.timers.tick(ms);
  };
  async function finish(promises) {
    for (const gate of started) gate.resolve();
    await Promise.all(promises);
    assert.equal(scheduler.busy, false);
  }
  return {scheduler, started, read, cancel, fill, advance, finish};
}

function watchSessions(scheduler, count) {
  return Array.from({length:count}, (_, i) => {
    const target = {binding_id:`binding-${i}`, session_id:`agent-${i % 2}-session-${i}`};
    return i % 2
      ? scheduler.call('live.pull', target, {epoch:'live', after:'0', wait_ms:1500})
      : scheduler.call('state.wait', target, {after:'1', timeout_ms:3000});
  });
}

test('mixed long polls leave room for another agent and Pause without blocking foreground handoffs', async t => {
  const {scheduler, started, cancel, finish} = fixture(t);
  const watches = watchSessions(scheduler, 8);
  assert.equal(started.length, 6);
  const create = scheduler.call('session.create', host);
  const send = scheduler.call('message.submit', binding, {text:'hello'});
  const answer = scheduler.call('interaction.respond', binding,
    {interaction_id:'question', revision:'1', answer:{decision:'allow_once'}});
  const pause = cancel('active');
  assert.deepEqual(started.slice(6).map(job => job.op), ['session.create', 'attempt.cancel']);
  started[7].resolve();
  await pause;
  assert.equal(started.length, 8);
  started[6].resolve();
  await create;
  assert.equal(started[8].op, 'message.submit');
  started[8].resolve();
  await send;
  assert.equal(started[9].op, 'interaction.respond');
  for (const i of [0, 1]) {
    started[i].resolve();
    await watches[i];
    assert.equal(started[10 + i].target.binding_id, `binding-${6 + i}`);
  }
  await finish([...watches, answer]);
});

test('zero and omitted waits can use the seventh ordinary slot', async t => {
  const {scheduler, started, finish} = fixture(t);
  const watches = watchSessions(scheduler, 6);
  for (const [op, body] of [
    ['state.wait', {after:'1', timeout_ms:0}],
    ['live.pull', {epoch:'live', after:'0', wait_ms:0}],
    ['live.pull', {epoch:'live', after:'0'}],
  ]) {
    const read = scheduler.call(op, binding, body);
    assert.equal(started.at(-1).body, body);
    started.at(-1).resolve();
    await read;
  }
  await finish(watches);
});

test('unsubscribe removes a queued poll before the next slot opens', async t => {
  const {scheduler, started, finish} = fixture(t);
  const running = watchSessions(scheduler, 6);
  const subscription = new AbortController();
  const queued = scheduler.call('live.pull', binding, {epoch:'live', after:'0', wait_ms:1500},
    'unsubscribed', undefined, subscription.signal);
  const aborted = assert.rejects(queued, {code:'aborted'});
  const fresh = scheduler.call('state.wait', binding, {after:'1', timeout_ms:3000}, 'fresh');
  assert.equal(started.length, 6);
  subscription.abort();
  started[0].resolve();
  await running[0];
  assert.equal(started[6].id, 'fresh');
  await finish([...running, aborted, fresh]);
  assert.equal(started.length, 7);
});

test('disconnect keeps active polls counted and a failed poll skips expired waiters', async t => {
  const {scheduler, started, advance, finish} = fixture(t);
  const client = new EventEmitter();
  const running = scheduler.forClient(client, () => watchSessions(scheduler, 6));
  const poll = id => scheduler.call('live.pull', binding, {epoch:'live', after:'0', wait_ms:1500}, id);
  const left = assert.rejects(scheduler.forClient(client, () => poll('left')), {code:'aborted'});
  assert.equal(started.length, 6);
  client.emit('close');
  await left;
  const expired = assert.rejects(poll('expired'), busy);
  advance(5000, false);
  const fresh = poll('fresh');
  assert.equal(started.length, 6);
  const failed = assert.rejects(running[0], /Link lost/);
  started[0].reject(Error('Link lost'));
  await Promise.all([failed, expired]);
  assert.equal(started.length, 7);
  assert.equal(started[6].id, 'fresh');
  await finish([...running.slice(1), fresh]);
});

test('Pause keeps the eighth slot and wins every handoff ahead of older ordinary calls', async t => {
  const {scheduler, started, fill, read, cancel, finish} = fixture(t);
  const running = fill();
  const transfer = Promise.withResolvers();
  const send = t.mock.fn(() => transfer.promise);
  const chunk = scheduler.run('file_transfer', send);
  const waiting = read();
  const pauses = ['first','second','third'].map(cancel);
  assert.equal(started.length, 8);
  assert.equal(send.mock.callCount(), 0);
  for (const [index, id] of ['first','second','third'].entries()) {
    assert.equal(started[7 + index].body.attempt_id, id);
    started[7 + index].resolve();
    await pauses[index];
    assert.equal(send.mock.callCount(), 0);
  }
  started[0].resolve();
  await running[0];
  assert.equal(send.mock.callCount(), 1);
  assert.equal(started.length, 10);
  transfer.resolve();
  await chunk;
  assert.equal(started[10].op, 'state.read');
  await finish([...running, waiting]);
});

test('a full ordinary backlog leaves room for a queued cancel and expires without releasing active slots', async t => {
  const {scheduler, started, fill, read, cancel, advance, finish} = fixture(t);
  const running = [...fill(), cancel('active')];
  const backlog = Array.from({length:63}, () => assert.rejects(read(), busy));
  await assert.rejects(read(), busy);
  const pause = assert.rejects(cancel('waiting'), busy);
  await assert.rejects(cancel('overflow'), busy);
  advance(5000);
  await Promise.all([...backlog, pause]);
  assert.equal(scheduler.busy, true);
  const fresh = cancel('fresh');
  assert.equal(started.length, 8);
  started[7].resolve();
  await running[7];
  assert.equal(started[8].body.attempt_id, 'fresh');
  await finish([...running, fresh]);
  assert.equal(started.length, 9);
});

test('a slot returned before the timer callback cannot admit expired work or strand the next call', async t => {
  const {scheduler, started, fill, read, cancel, advance, finish} = fixture(t);
  const running = [...fill(), cancel('active')];
  const write = assert.rejects(scheduler.call('message.submit', binding, {text:'expired'}), busy);
  const pause = assert.rejects(cancel('expired'), busy);
  advance(5000, false);
  const fresh = read();
  started[7].resolve();
  started[0].resolve();
  await Promise.all([write, pause, running[0], running[7]]);
  assert.equal(started.length, 9);
  assert.equal(started[8].op, 'state.read');
  advance(115000);
  await finish([...running, fresh]);
});

test('admission just before expiry forwards the original answer and keeps its slot until settlement', async t => {
  const {scheduler, started, fill, read, advance, finish} = fixture(t);
  const running = fill();
  const body = {interaction_id:'question', revision:'1', answer:{decision:'allow_once'}};
  const match = {profile_epoch:'profile', interaction_revision:'1'};
  const answer = scheduler.call('interaction.respond', binding, body, 'reply', match);
  advance(4999);
  started[0].resolve();
  await running[0];
  assert.equal(started[7].body, body);
  assert.equal(started[7].match, match);
  assert.equal(started[7].id, 'reply');
  advance(115000);
  const waiting = read();
  assert.equal(started.length, 8);
  started[7].resolve();
  await answer;
  assert.equal(started.length, 9);
  await finish([...running, waiting]);
});

test('synchronous dispatch failure and a rejected flight each release one slot', async t => {
  const {scheduler, started, fill, read, finish} = fixture(t);
  const running = fill();
  const denied = Object.assign(Error('Grant changed'), {code:'grant_denied'});
  const queued = assert.rejects(scheduler.run('session.bind', () => { throw denied; }), denied);
  const next = read(), last = read();
  const failed = assert.rejects(running[0], {code:'disconnected'});
  started[0].reject(Object.assign(Error('Link lost'), {code:'disconnected'}));
  await Promise.all([failed, queued]);
  assert.equal(started.length, 8);
  started[7].resolve();
  await next;
  assert.equal(started.length, 9);
  await finish([...running.slice(1), last]);
});

test('shutdown rejects both queues and new callers immediately, including readers of a running catalog', async t => {
  const {scheduler, started, read, cancel, advance, finish} = fixture(t);
  const catalog = () => scheduler.call('catalog.list', host);
  const running = [catalog(), ...Array.from({length:6}, read), cancel('active')];
  const queued = [assert.rejects(read(), stopped), assert.rejects(cancel('queued'), stopped)];
  scheduler.close();
  scheduler.close();
  await Promise.all(queued);
  await assert.rejects(catalog(), stopped);
  await assert.rejects(cancel('late'), stopped);
  advance(115000);
  assert.equal(scheduler.busy, true);
  await finish(running);
  assert.equal(started.length, 8);
});

test('a disconnected client loses only its queued work, including across an asynchronous preflight', async t => {
  const {scheduler, started, fill, finish} = fixture(t);
  const running = fill();
  const first = new EventEmitter(), second = new EventEmitter();
  const catalog = () => scheduler.call('catalog.list', host);
  const left = assert.rejects(scheduler.forClient(first, catalog), {code:'aborted'});
  const shared = scheduler.forClient(second, catalog);
  const write = assert.rejects(scheduler.forClient(first, () =>
    scheduler.call('session.rename', binding, {title:'abandoned'})), {code:'aborted'});
  const preflight = Promise.withResolvers();
  const late = assert.rejects(scheduler.forClient(first, async () => {
    await preflight.promise;
    return scheduler.call('session.bind', host);
  }), {code:'aborted'});
  first.emit('close');
  preflight.resolve();
  await Promise.all([left, write, late]);
  started[0].resolve();
  await running[0];
  assert.equal(started[7].op, 'catalog.list');
  second.emit('close');
  started[7].resolve({sessions:[]});
  assert.deepEqual(await shared, {sessions:[]});
  await finish(running);
  assert.equal(started.length, 8);
});

test('a queued shared read survives disconnect but its caller cannot dispatch a later write', async t => {
  const {scheduler, started, fill, read, finish} = fixture(t);
  const running = fill();
  const client = new EventEmitter();
  const write = t.mock.fn();
  const request = scheduler.forClient(client, async () => {
    await scheduler.runShared(read);
    return scheduler.run('message.submit', write);
  });
  const aborted = assert.rejects(request, {code:'aborted'});
  client.emit('close');
  started[0].resolve();
  await running[0];
  assert.equal(started.length, 8);
  assert.equal(started[7].op, 'state.read');
  started[7].resolve();
  await aborted;
  assert.equal(write.mock.callCount(), 0);
  await finish(running);
});

test('the last disconnected reader removes the queued catalog before another tab joins', async t => {
  const {scheduler, started, fill, finish} = fixture(t);
  const running = fill();
  const response = new EventEmitter();
  const old = scheduler.forClient(response, () => scheduler.call('catalog.list', host, {}, 'old'));
  response.emit('close');
  const fresh = scheduler.call('catalog.list', host, {}, 'fresh');
  await assert.rejects(old, {code:'aborted'});
  started[0].resolve();
  await running[0];
  assert.equal(started[7].id, 'fresh');
  await finish([...running, fresh]);
});

test('shared catalog readers count towards admission and a fresh caller cannot join an expired read', async t => {
  const {scheduler, started, fill, advance, finish} = fixture(t);
  const running = fill();
  const catalog = id => scheduler.call('catalog.list', host, {}, id);
  const expired = Array.from({length:63}, () => assert.rejects(catalog('old'), busy));
  await assert.rejects(catalog('overflow'), busy);
  advance(5000, false);
  const fresh = catalog('fresh');
  await Promise.all(expired);
  started[0].resolve();
  await running[0];
  assert.equal(started[7].id, 'fresh');
  await finish([...running, fresh]);
});

test('a queued read detached by a rename cannot evict the replacement when it fails', async t => {
  const {scheduler, started, read, finish} = fixture(t);
  const running = Array.from({length:6}, read);
  const rename = scheduler.call('session.rename', binding, {title:'updated'});
  const catalog = id => scheduler.call('catalog.list', host, {}, id);
  const old = assert.rejects(catalog('old'), /old read/);
  started[6].resolve({receipt:{state:'completed', effect:'applied'}, title:'updated'});
  await rename;
  const replacement = catalog('fresh');
  assert.equal(started[7].id, 'old');
  started[7].reject(Error('old read'));
  await old;
  assert.equal(started[8].id, 'fresh');
  const joined = catalog('same');
  assert.equal(started.length, 9);
  started[8].resolve({sessions:[{title:'updated'}]});
  assert.deepEqual(await joined, await replacement);
  await finish(running);
});

for (const op of ['session.create','session.bind','session.fork_latest','session.rename','session.resume']) {
  test(op + ' separates catalog generations and late cleanup preserves the new read', async t => {
    const {scheduler, started, finish} = fixture(t);
    const catalog = () => scheduler.call('catalog.list', host, {limit:50});
    const old = catalog();
    assert.equal(catalog(), old);
    const change = scheduler.call(op, op === 'session.create' || op === 'session.bind' ? host : binding);
    assert.equal(catalog(), old);
    started[1].resolve({receipt:{state:'completed', effect:'applied'}});
    await change;
    const fresh = catalog();
    assert.notEqual(fresh, old);
    started[0].resolve({sessions:[{title:'old'}]});
    await old;
    assert.equal(catalog(), fresh);
    assert.equal(started.length, 3);
    await finish([fresh]);
  });
}

test('only identical simultaneous catalogs share a flight, and failures are never replayed', async t => {
  const {scheduler, started, finish} = fixture(t);
  const catalog = () => scheduler.call('catalog.list', host, {limit:50});
  const first = catalog();
  const otherPage = scheduler.call('catalog.list', host, {limit:50, page:'next'});
  const otherHost = scheduler.call('catalog.list', {host_ref:'other'}, {limit:50});
  const write = scheduler.call('session.rename', binding, {title:'one'});
  const duplicate = scheduler.call('session.rename', binding, {title:'one'});
  assert.equal(started.length, 5);
  started[3].reject(Error('failed rename'));
  await assert.rejects(write, /failed rename/);
  started[4].resolve({receipt:{state:'expired', effect:'none'}});
  await duplicate;
  assert.equal(catalog(), first);
  started[0].reject(Error('failed catalog'));
  await assert.rejects(first, /failed catalog/);
  const retry = catalog();
  assert.equal(started.length, 6);
  const raw = scheduler.run('session.bind', () => ({result:{session:{title:'raw'}}}));
  await raw;
  const fresh = catalog();
  assert.notEqual(fresh, retry);
  await finish([otherPage, otherHost, retry, fresh]);
});

test('raw long polls share the subscription limit without blocking an interactive request', async t => {
  const {scheduler, started, finish} = fixture(t);
  const open = Promise.withResolvers();
  const polls = Array.from({length:6}, () => scheduler.run('live.pull', () => open.promise, {wait_ms:2000}));
  let sent = false;
  const next = scheduler.run('state.wait', () => { sent = true; }, {timeout_ms:1000});
  const choice = scheduler.call('interaction.respond', binding);
  assert.equal(sent, false);
  assert.deepEqual(started.map(job => job.op), ['interaction.respond']);
  open.resolve();
  await finish([...polls, choice, next]);
  assert.equal(sent, true);
});

test('a binding reads its history and checkpoint in order without blocking other work', async t => {
  const {scheduler, started, read, cancel, finish} = fixture(t);
  const first = scheduler.call('history.page', binding, {page:'older'});
  const pull = scheduler.call('sync.pull', binding, {after:'31'});
  const ack = scheduler.call('sync.ack', binding, {after:'33'});
  const raw = Promise.withResolvers();
  const snapshot = scheduler.run('sync.snapshot', () => {
    started.push(raw);
    return raw.promise;
  }, {}, {target:binding});
  const other = scheduler.call('sync.pull', {...binding, binding_id:'other'});
  const foreground = read();
  const pause = cancel('in-flight');
  assert.deepEqual(started.map(x => x.op), ['history.page', 'sync.pull', 'state.read', 'attempt.cancel']);
  started[0].resolve('page');
  assert.equal(await first, 'page');
  assert.equal(started[4].op, 'sync.pull');
  assert.equal(started[4].body.after, '31');
  started[4].reject(busy);
  await assert.rejects(pull, busy);
  assert.equal(started[5].op, 'sync.ack');
  assert.equal(started.length, 6);
  started[5].resolve();
  await ack;
  assert.equal(started[6], raw);
  await finish([snapshot, other, foreground, pause]);
});

test('an abandoned page does not consume its cursor or free the active checkpoint', async t => {
  const {scheduler, started, advance, finish} = fixture(t);
  const active = new AbortController(), pending = new AbortController();
  const pull = scheduler.call('sync.pull', binding, {}, 'a', undefined, active.signal);
  const page = scheduler.call('history.page', binding, {page:'next'}, 'b', undefined, pending.signal);
  const expired = scheduler.call('sync.ack', binding);
  assert.equal(started.length, 1);
  pending.abort();
  active.abort();
  await assert.rejects(page, {code:'aborted'});
  advance(5000);
  await assert.rejects(expired, busy);
  const retry = scheduler.call('history.page', binding, {page:'next'}, 'c');
  assert.equal(started.length, 1);
  started[0].resolve();
  await pull;
  assert.equal(started.length, 2);
  assert.equal(started[1].id, 'c');
  await finish([retry]);
});
