import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionSettings } from './session-settings.js';
import { createStore } from './state.js';

function fixture() {
  const models = ['one', 'two'].map(provider_id => ({ provider_id, model_id: 'a', available: true, efforts: ['low', 'high'] }));
  const [first, second] = models;
  const items = ['read', 'edit'].map(id => ({ id, selectable: true, label: id }));
  const permissions = { current: 'read', items, live: true };
  const ops = Object.fromEntries(['model.list', 'model.select', 'reasoning.select', 'permission.list', 'permission.select']
    .map(name => [name, { enabled: true, scopes: ['session'] }]));
  const session = { key: 's', bindingId: 's', sessionId: 'thread', host: 'agent', hostRef: 'local',
    workspaceId: 'w', nativeHandle: 'n', scopeEffect: 'session', mode: 'continue', epoch: 'e', head: '1',
    generation: 1, running: false, viewId: 'v', model: first, thinkingLevel: 'low', permissions,
    controls: {}, capabilities: { operations: ops } };
  const store = createStore();
  Object.assign(store, { bindingReady: true, sseConnected: true, activeKey: 's',
    status: { instance: 'service', ready: true, agents: { agent: { hostRef: 'local', connected: true } },
      connections: { directories: [{ id: 'w', path: '/project' }] } } });
  store.sessions.set('s', session);
  store.modelCatalog.set('s', { models, loaded: true });
  store.permissionsCatalog.set('s', { data: permissions, loaded: true });
  const choice = { sessionKey: 's', model: second, scopeEffect: 'session', effort: 'high', current: false, expected: session };
  const current = () => store.sessions.get('s');
  const next = patch => ({ ...current(), generation: current().generation + 1, ...patch });
  const calls = [], installed = [], notices = [];
  const count = { render: 0, close: 0 };
  const handlers = {};
  const call = (name, key, payload) => {
    calls.push(name);
    return handlers[name]?.(payload, key);
  };
  const transport = {
    selectModel: (key, data) => call('model', key, data),
    selectPermission: (key, data) => call('permission', key, data),
    control: (key, name, data) => call(name, key, data),
    getSnapshot: (key, signal) => call('read', key, signal),
  };
  const settings = createSessionSettings({ store, transport,
    install(snapshot) {
      if (snapshot.permissions?.current !== current().permissions?.current) {
        settings.retire('s');
        store.permissionsCatalog.delete('s');
      }
      installed.push(snapshot);
      store.sessions.set(snapshot.key, snapshot);
    },
    render() { count.render++; }, closeMenus() { count.close++; store.pendingModelConfirm = null; },
    notify(kind, text) { notices.push({ kind, text }); store.notice = { kind, text }; },
  });
  return { session, store, settings, handlers, calls, installed, notices, items, permissions, ops, count,
    choice, first, second, models, next, current };
}

function reply({ requestId }, snapshot, deferred = false) {
  return { status: 'ok', requestId, snapshot, result: { scope_effect: 'session', receipt: {
    receipt_id: requestId, state: deferred ? 'accepted' : 'completed', effect: deferred ? 'admitted' : 'applied',
  } } };
}

const lost = () => { throw Object.assign(Error('HTTP 502 private request_id=abc'), { code: 'outcome_unknown', effect: 'unknown' }); };

test('model and reasoning use separate writes only after the exact active or staged provider is observed', async () => {
  for (const pending of [false, true]) {
    const { handlers, choice, settings, calls, next, current, first, second, notices } = fixture();
    const sent = [];
    handlers.model = body => {
      sent.push(body);
      return reply(body, next(pending ? { pendingSettings: { model: second }, notice: '待下次发送生效' } : { model: second }), pending);
    };
    handlers.reasoning = body => {
      sent.push(body);
      return reply(body, next(pending ? { pendingSettings: { model: second, effort: body.effort } } : { thinkingLevel: body.effort }), pending);
    };
    await settings.confirmSelectModel(choice);
    assert.deepEqual(calls, ['model', 'reasoning']);
    assert.equal(new Set(sent.map(b => b.requestId)).size, 2);
    assert.ok(sent.every(b => b.confirm === true && b.model.provider === 'two' && b.model.model_id === 'a' && b.scope === 'session'));
    assert.equal(sent[1].effort, 'high');
    assert.equal(current().model, pending ? first : second);
    assert.equal(current().thinkingLevel, pending ? 'low' : 'high');
    assert.equal(current().pendingSettings?.effort, pending ? 'high' : undefined);
    assert.deepEqual(notices, []);
  }
});

test('a legacy next-turn notice is not authority to set an effort on the current model', async () => {
  const { handlers, choice, settings, next, calls, current, first, notices } = fixture();
  handlers.model = body => reply(body, next({ notice: '待下次发送生效' }), true);
  handlers.read = () => ({ session: next({}) });
  await settings.confirmSelectModel(choice);
  assert.deepEqual(calls, ['model', 'read']);
  assert.equal(current().model, first);
  assert.deepEqual(notices, [{ kind: 'warn', text: '思考等级未更改。' }]);
});

test('a lost, empty, mismatched or incomplete acknowledgement gets one bounded read and no second model write', async () => {
  for (const reason of ['lost', 'empty', 'request', 'receipt', 'effect', 'foreign', 'weak', 'old']) {
    const { handlers, choice, settings, calls, next, current, second, notices, installed } = fixture();
    let signal;
    handlers.model = body => {
      const result = reply(body, next({ model: second }));
      if (reason === 'lost') return lost();
      if (reason === 'empty') return {};
      if (reason === 'request') result.requestId = 'other';
      if (reason === 'receipt') result.result.receipt.receipt_id = 'other';
      if (reason === 'effect') result.result.receipt.effect = 'admitted';
      if (reason === 'foreign') result.snapshot.workspaceId = 'another';
      if (reason === 'weak') delete result.snapshot.model;
      if (reason === 'old') result.snapshot.generation = 0;
      return result;
    };
    handlers.read = s => {
      signal = s;
      return { session: next({ model: second }) };
    };
    await settings.confirmSelectModel({ ...choice, effort: undefined });
    assert.deepEqual(calls, ['model', 'read'], reason);
    assert.ok(signal instanceof AbortSignal, reason);
    assert.equal(installed.length, 1, reason);
    assert.equal(current().model, second, reason);
    assert.deepEqual(notices, [], reason);
  }
});

test('a newer stream selection wins over the older HTTP response, even with repeated clicks', async () => {
  const { settings, choice, first, second, store, handlers, calls, next, installed, current } = fixture();
  const gate = Promise.withResolvers();
  let request;
  handlers.model = body => { request = body; return gate.promise; };
  handlers.reasoning = body => reply(body, next({ thinkingLevel: 'high' }));
  const pending = settings.confirmSelectModel(choice);
  await settings.confirmSelectModel(choice);
  store.sessions.set('s', next({ generation: 5, model: second }));
  gate.resolve(reply(request, next({ generation: 2, model: first })));
  await pending;
  assert.deepEqual(calls, ['model', 'reasoning']);
  assert.equal(current().generation, 6);
  assert.equal(current().model, second);
  assert.deepEqual(installed.map(s => s.generation), [6]);
});

test('an obsolete button or changed scope never submits a model or reasoning selection', async () => {
  for (const reason of ['expected', 'list', 'running', 'head', 'grant', 'effort', 'default', 'disabled', 'scope', 'read']) {
    const { settings, choice, ops, models, store, next, second, calls } = fixture();
    if (reason === 'expected') choice.expected = next({ model: { ...second, model_id: 'other' } });
    if (reason === 'list') models[1] = { ...second };
    if (reason === 'running') store.sessions.set('s', next({ running: true }));
    if (reason === 'head') store.sessions.set('s', next({ head: '2' }));
    if (reason === 'grant') ops['model.select'].enabled = false;
    if (reason === 'effort') ops['reasoning.select'].enabled = false;
    if (reason === 'default') ops['reasoning.select'].scopes = ['session_and_host_default'];
    if (reason === 'disabled') second.available = false;
    if (reason === 'scope') ops['model.select'].scopes = ['next_turn'];
    if (reason === 'read') store.sessions.set('s', next({ mode: 'read' }));
    await settings.confirmSelectModel(choice);
    assert.deepEqual(calls, [], reason);
  }
});

test('a newly observed model cannot authorize a chained effort after its grant or model list changed', async () => {
  for (const reason of ['grant', 'list', 'level', 'scope', 'head']) {
    const { settings, handlers, choice, calls, next, second, models, ops, current } = fixture();
    handlers.model = body => {
      const snapshot = next({ model: second });
      if (reason === 'grant') snapshot.capabilities = { operations: { ...ops, 'reasoning.select': { enabled: false } } };
      if (reason === 'list') models[1] = { ...second };
      if (reason === 'level') second.efforts = ['low'];
      if (reason === 'scope') snapshot.epoch = 'new';
      if (reason === 'head') snapshot.head = '2';
      return reply(body, snapshot);
    };
    await settings.confirmSelectModel(choice);
    assert.deepEqual(calls, ['model'], reason);
    assert.equal(current().model, second, reason);
  }
});

test('permissions require the exact live catalog item and do not trust old buttons', async () => {
  for (const reason of ['old', 'live', 'grant', 'stale', 'missing', 'current', 'loading', 'unselectable', 'pending', 'default', 'empty']) {
    const { settings, session, store, ops, items, permissions, calls } = fixture();
    const data = store.permissionsCatalog.get('s');
    let item = items[1];
    if (reason === 'old') item = { ...item };
    if (reason === 'live') session.permissions = { ...permissions, live: false };
    if (reason === 'grant') ops['permission.select'].enabled = false;
    if (reason === 'default') ops['permission.select'].scopes = ['session_and_host_default', 'session'];
    if (reason === 'empty') ops['permission.select'].scopes = [];
    if (reason === 'stale') data.data = { ...permissions, current: 'another' };
    if (reason === 'missing') data.data = { ...permissions, items: [] };
    if (reason === 'current') item = items[0];
    if (reason === 'loading') data.loading = true;
    if (reason === 'unselectable') item.selectable = false;
    if (reason === 'pending') session.pendingSettings = { presetId: item.id };
    await settings.handleSelectPermission('s', item);
    assert.deepEqual(calls, [], reason);
  }
});

test('a permission change reuses the current key but replaces stale permissions after access retirement', async () => {
  const { settings, items, permissions, handlers, next, store, calls, count, notices } = fixture();
  let body;
  handlers.permission = input => { body = input; return lost(); };
  const updated = { ...permissions, current: 'edit', items: [{ ...items[0] }] };
  handlers.read = () => ({ session: next({ permissions: updated }) });
  await settings.handleSelectPermission('s', items[1]);
  assert.deepEqual(calls, ['permission', 'read']);
  assert.ok(body.requestId && body.confirm && body.id === 'edit' && body.scope === 'session');
  assert.equal(store.permissionsCatalog.get('s').data, updated);
  assert.equal(count.render, 1);
  assert.deepEqual(notices, []);
});

test('list-only hosts keep the observed permission while exposing an explicit pending choice', async () => {
  const { settings, session, items, handlers, next, current, store, calls, notices } = fixture();
  delete session.permissions;
  handlers.permission = body => reply(body, next({ pendingSettings: { presetId: 'edit' } }), true);
  await settings.handleSelectPermission('s', items[1]);
  assert.deepEqual(calls, ['permission']);
  assert.equal(current().pendingSettings.presetId, 'edit');
  assert.equal(store.permissionsCatalog.get('s').data.current, 'read');
  assert.deepEqual(notices, []);
});

test('a lost effort response is checked on its own model without a model switch or replay', async () => {
  const { settings, choice, first, handlers, calls, next, notices } = fixture();
  handlers.reasoning = lost;
  handlers.read = () => ({ session: next({ model: { ...first, provider_id: 'other' }, thinkingLevel: 'high' }) });
  await settings.confirmSelectModel({ ...choice, model: first, current: true });
  assert.deepEqual(calls, ['reasoning', 'read']);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /思考等级/);
});

test('a failed read keeps the previous choice, explains denials and does not echo service details', async () => {
  for (const reason of ['denied', 'unknown', 'notice']) {
    const { settings, choice, handlers, calls, notices, first, current, store } = fixture();
    handlers.model = () => {
      if (reason === 'denied') throw Object.assign(Error('grant_denied'), { code: 'grant_denied', effect: 'none' });
      if (reason === 'notice') store.notice = { kind: 'warn', text: '其他操作' };
      return lost();
    };
    handlers.read = lost;
    await settings.confirmSelectModel(choice);
    assert.deepEqual(calls, reason === 'denied' ? ['model'] : ['model', 'read']);
    assert.equal(current().model, first);
    if (reason === 'notice') assert.deepEqual(notices, []);
    else {
      assert.equal(notices[0].kind, reason === 'denied' ? 'error' : 'warn');
      assert.doesNotMatch(notices[0].text, /回执|受理|请求|同步|核对|刷新|private|[a-z_]/i);
    }
  }
});

test('a superseded read cannot install a reply or surface a stale warning after navigation or revocation', async () => {
  for (const reason of ['selection', 'instance', 'active', 'binding', 'directory', 'revoke', 'disconnect', 'retire']) {
    const { settings, choice, store, handlers, calls, next, second, installed, notices, count } = fixture();
    const wait = Promise.withResolvers(), started = Promise.withResolvers();
    handlers.model = lost;
    handlers.read = signal => { started.resolve(signal); return wait.promise; };
    const pending = settings.confirmSelectModel(choice);
    const signal = await started.promise;
    const snapshot = next({ model: second });
    if (reason === 'selection') store.selectionGen++;
    if (reason === 'instance') store.status.instance = 'different';
    if (reason === 'active') store.activeKey = 'other';
    if (reason === 'binding') store.sessions.set('s', next({ sessionId: 'new-session' }));
    if (reason === 'directory') store.status.connections.directories[0].path = '/elsewhere';
    if (reason === 'revoke') store.status.connections.directories = [];
    if (reason === 'disconnect') store.sseConnected = false;
    if (reason === 'retire') {
      settings.retire('s');
      assert.equal(signal.aborted, true);
    }
    wait.resolve({ session: snapshot });
    await pending;
    assert.deepEqual(calls, ['model', 'read'], reason);
    assert.deepEqual(installed, [], reason);
    assert.deepEqual(notices, [], reason);
    assert.equal(count.render, 0, reason);
  }
});

test('initial model selection accepts an empty observed model and the service provider alias after explicit default confirmation', async () => {
  const { settings, handlers, session, store, ops, models, next, current, calls } = fixture();
  session.model = { model_id: null, provider_id: null };
  session.scopeEffect = 'session_and_host_default';
  ops['model.select'].scopes = [session.scopeEffect];
  const model = { provider: 'two', model_id: 'a', available: true };
  models[1] = model;
  const choice = { sessionKey: 's', model, expected: session, current: false, scopeEffect: session.scopeEffect };
  let request;
  handlers.model = body => {
    request = body;
    const result = reply(body, next({ model: { provider_id: 'two', model_id: 'a' } }));
    result.result.scope_effect = session.scopeEffect;
    return result;
  };
  await settings.confirmSelectModel(choice);
  store.pendingModelConfirm = choice;
  await settings.confirmSelectModel({ ...choice });
  assert.deepEqual(calls, []);
  await settings.confirmSelectModel(choice);
  assert.deepEqual(calls, ['model']);
  assert.deepEqual(request.model, { provider: 'two', model_id: 'a' });
  assert.equal(request.scope, session.scopeEffect);
  assert.equal(current().model.provider_id, 'two');
});

test('a read cannot undo a different stream choice at the same generation', async () => {
  const { settings, handlers, choice, store, calls, next, current, second, installed } = fixture();
  const latest = next({ model: { provider_id: 'third', model_id: 'a' } });
  handlers.model = lost;
  handlers.read = () => {
    store.sessions.set('s', latest);
    return { session: { ...latest, model: second } };
  };
  await settings.confirmSelectModel(choice);
  assert.deepEqual(calls, ['model', 'read']);
  assert.deepEqual(installed, []);
  assert.equal(current(), latest);
});
