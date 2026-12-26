import test from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { createStore } from './state.js';
import { createHttpTransport } from './transport.js';
import { createSessionRecovery } from './session-recovery.js';
import { adapterKeywords, AgentConnectionStore, AgentConnectionsView, hostProblem } from './agent-connections.js';

function snapshot(row = {}, adapter = {}) {
  return {
    installations: [
      { id: 'one', agent: 'kilo', label: 'Kilo', path: '/bin/one',
        selected: true, enabled: true, connected: true, ...row },
      { id: 'two', agent: 'kilo', label: 'Kilo', path: '/bin/two',
        selected: false, enabled: false, connected: false },
    ],
    adapters: { configured: false, rows: [{ id: 'kilo', current: '2.0', rollback: '1.0', ...adapter }] },
  };
}

function setup(t, data = snapshot(), updates = false) {
  const { root, doc } = useFakeDom(t);
  const create = doc.createElement;
  doc.createElement = tag => {
    const element = create(tag);
    if (tag === 'dialog') {
      element.showModal = () => { element.open = true; };
      element.close = () => {
        element.open = false;
        element.dispatchEvent({ type: 'close' });
      };
    }
    return element;
  };
  const calls = [];
  const pending = [];
  const model = new AgentConnectionStore({
    connections(action, id) {
      if (action === 'scan') return { connections: model.data };
      calls.push([action, id]);
      const ticket = Promise.withResolvers();
      pending.push(ticket);
      return ticket.promise;
    },
  }, () => { calls.push(['refresh']); });
  const act = model.act.bind(model);
  let task;
  model.act = (...args) => (task = act(...args));
  const last = () => task;
  const view = new AgentConnectionsView(model);
  const sync = (connections, instance = 'one') => view.sync({ ready: true, connections, instance });
  const mount = (adapters, offline = false) => view.mountSettings(root, adapters, offline);
  sync(data);
  if (updates !== null) mount(updates);
  const button = action => root.querySelector('[data-focus="' + action + 'kilo"]');
  const dialog = () => doc.body.querySelector('.adapter-confirm');
  const accept = () => dialog().querySelector('.agent-actions').children[1];
  return { doc, root, model, view, mount, sync, button, dialog, accept, calls, pending, last };
}

test('legacy and ambiguous installation snapshots never expose adapter management', async t => {
  const old = snapshot();
  for (const row of old.installations) {
    delete row.selected;
    delete row.enabled;
  }
  const { root, model, mount, sync, calls, button } = setup(t, old);
  assert.ok(root.querySelector('[data-focus="syncone"]'));
  assert.equal(button('disable'), null);
  assert.equal(adapterKeywords(old, false), '');
  mount(true);
  for (const data of [old, snapshot({ enabled: undefined }), snapshot({ selected: false }),
    { ...snapshot(), installations: snapshot().installations.map(row => ({ ...row, selected: true })) }]) {
    sync(data);
    assert.equal(adapterKeywords(data, true), '');
    for (const action of ['rollback', 'remove-adapter']) {
      assert.equal(button(action), null);
      assert.equal(await model.act(action, 'kilo'), false);
    }
  }
  assert.deepEqual(calls, []);
});

test('only the selected installation offers a toggle, and disabling requires a separate decision', async t => {
  const { doc, root, model, button, dialog, accept, calls, pending, last } = setup(t);
  await last();
  assert.equal(root.querySelectorAll('[data-focus="disablekilo"]').length, 1);
  assert.ok(root.querySelector('[data-focus="connecttwo"]'));
  assert.equal(adapterKeywords(model.data, false), '停用');
  button('disable').click();
  assert.match(dialog().textContent, /Kilo.*停用.*\/bin\/one.*停止自动连接/);
  dialog().dispatchEvent({ type: 'cancel' });
  assert.equal(dialog(), null);
  assert.equal(doc.activeElement, button('disable'));
  assert.deepEqual(calls, []);
  button('disable').click();
  const submit = accept();
  submit.click();
  submit.click();
  assert.equal(button('disable').disabled, true);
  assert.deepEqual(calls, [['disable', 'one']]);
  const disabling = last();
  assert.equal(await model.act('disable', 'kilo'), false);
  pending[0].resolve({ connections: snapshot({ enabled: false, connected: false }) });
  assert.equal(await disabling, true);
  assert.equal(button('disable'), null);
  assert.match(root.textContent, /已停用/);
  assert.equal(adapterKeywords(model.data, false), '启用');
  assert.deepEqual(calls, [['disable', 'one'], ['refresh']]);
  button('enable').click();
  assert.equal(dialog(), null);
  assert.deepEqual(calls.at(-1), ['enable', 'one']);
  pending[1].resolve({ connections: snapshot() });
  assert.equal(await last(), true);
  assert.ok(button('disable'));
  assert.equal(button('enable'), null);
});

test('rollback uses only an advertised target and is cancelled on retarget, disconnect or navigation', async t => {
  const { model, view, root, mount, sync, button, dialog, accept, calls, pending, last } = setup(t, snapshot(), true);
  for (const rollback of ['', undefined, '2.0']) {
    sync(snapshot({}, { rollback }));
    assert.equal(button('rollback'), null);
    assert.doesNotMatch(adapterKeywords(model.data, true), /回滚/);
  }
  sync(snapshot());
  assert.match(adapterKeywords(model.data, true), /回滚/);
  for (const invalidate of [() => sync(snapshot({}, { rollback: '1.1' })),
    () => sync(snapshot({ id: 'other' })), () => sync(snapshot(), 'new'),
    () => mount(true, true), () => view.unmountSettings(root)]) {
    button('rollback').click();
    const confirm = accept();
    invalidate();
    assert.equal(dialog(), null);
    confirm.click();
    assert.deepEqual(calls, []);
    sync(snapshot());
    mount(true);
  }
  button('rollback').click();
  sync(snapshot());
  assert.match(dialog().textContent, /2.0.*1.0.*下次连接/);
  accept().click();
  assert.deepEqual(calls, [['rollback', 'one']]);
  pending[0].resolve({ connections: snapshot({}, { current: '1.0', active: '2.0', rollback: undefined }) });
  assert.equal(await last(), true);
  assert.match(root.textContent, /已安装 1.0.*运行中 2.0.*下次连接生效/);
  assert.equal(button('rollback'), null);
});

test('removal forgets the adapter selection, distinguishes retained caches and never removes a directory', async t => {
  const { root, sync, dialog, accept, calls, pending, button, last } = setup(t, snapshot(), true);
  for (const [cache, removed, note] of [['clean', 2, /已清理 2 个缓存包/],
    ['retained', 0, /缓存已保留/], ['unsupported', undefined, /不支持清理缓存/]]) {
    sync(snapshot());
    button('remove-adapter').click();
    assert.match(dialog().textContent, /移除适配器.*回滚记录.*保留 Agent 程序、工作区授权和会话/);
    dialog().querySelector('.btn-ghost').click();
    assert.equal(dialog(), null);
    assert.equal(calls.length, pending.length * 2);
    button('remove-adapter').click();
    accept().click();
    const connections = snapshot({ selected: false, connected: false, enabled: false },
      { current: undefined, rollback: undefined });
    pending.at(-1).resolve({ connections, cache, removed });
    assert.equal(await last(), true);
    assert.match(root.textContent, note);
    assert.equal(button('remove-adapter'), null);
    assert.deepEqual(calls.slice(-2), [['remove-adapter', 'one'], ['refresh']]);
  }
});

test('switches, update jobs and missing binaries restrict only actions unsafe in that state', async t => {
  const { sync, button, model, mount, calls } = setup(t, snapshot(), true);
  for (const data of [snapshot({ phase: 'release' }), snapshot({}, { percent: 0 }),
    { ...snapshot(), scanning: true }, { ...snapshot(), updating: true }]) {
    sync(data);
    assert.equal(button('remove-adapter').disabled, true);
    assert.equal(button('rollback').disabled, true);
    assert.equal(await model.act('rollback', 'kilo'), false);
  }
  sync(snapshot({ missing: true, connected: false }));
  assert.equal(button('remove-adapter').disabled, false);
  mount(false);
  assert.ok(button('disable'));
  for (const status of [{ missing: true }, { ignored: true }]) {
    sync(snapshot({ ...status, enabled: false, connected: false }));
    assert.equal(button('enable'), null);
    assert.equal(await model.act('enable', 'kilo'), false);
  }
  assert.deepEqual(calls, []);
});

test('a failed removal can be retried explicitly, and a reply from a retired service cannot remove its replacement', async t => {
  const { root, model, sync, button, accept, calls, pending, last } = setup(t, snapshot(), true);
  button('remove-adapter').click();
  accept().click();
  pending[0].reject({ code: 'session_busy' });
  assert.equal(await last(), false);
  assert.match(root.textContent, /Agent 正忙/);
  assert.doesNotMatch(root.textContent, /session_busy/);
  assert.equal(button('remove-adapter').disabled, false);
  button('remove-adapter').click();
  accept().click();
  const fresh = snapshot({ id: 'replacement' });
  sync(fresh, 'next');
  pending[1].resolve({ cache: 'clean', removed: 1, connections: snapshot({ selected: false }) });
  assert.equal(await last(), false);
  assert.equal(model.data, fresh);
  assert.doesNotMatch(root.textContent, /已移除适配器/);
  assert.deepEqual(calls, [['remove-adapter', 'one'], ['remove-adapter', 'one']]);
});

test('a delayed scan cannot resurrect a selection after the removal response', async () => {
  const discovery = Promise.withResolvers();
  const before = snapshot();
  const after = snapshot({ selected: false, enabled: false, connected: false },
    { current: undefined, rollback: undefined });
  const calls = [];
  const model = new AgentConnectionStore({
    connections(action, id) {
      calls.push([action, id]);
      return action === 'scan' ? discovery.promise : { cache: 'clean', removed: 1, connections: after };
    },
  }, () => {});
  model.update(before, 'service');
  const scan = model.act('scan');
  assert.equal(await model.act('remove-adapter', 'kilo'), true);
  discovery.resolve({ connections: before });
  assert.equal(await scan, false);
  assert.equal(model.data, after);
  assert.deepEqual(calls, [['scan', undefined], ['remove-adapter', 'one']]);
});

test('a delayed update check cannot undo a newer rollback target from the connection stream', async t => {
  const before = snapshot();
  before.adapters.configured = true;
  const { model, sync, pending, last, button, dialog, accept, calls } = setup(t, before, true);
  const checking = last();
  assert.deepEqual(calls, [['check-updates', undefined]]);
  button('rollback').click();
  const staleConfirm = accept();
  const fresh = snapshot({}, { current: '3.0', rollback: '2.0' });
  sync(fresh);
  assert.equal(dialog(), null);
  pending[0].resolve({ connections: before });
  assert.equal(await checking, false);
  sync(fresh);
  assert.equal(model.data, fresh);
  staleConfirm.click();
  assert.equal(calls.length, 1);
  button('rollback').click();
  assert.match(dialog().textContent, /从 3\.0 回滚到 2\.0/);
  dialog().dispatchEvent({ type: 'cancel' });
});

test('a change during confirmation focus restoration cannot retarget a removal', t => {
  const { sync, button, accept, calls, dialog } = setup(t, snapshot(), true);
  const trigger = button('remove-adapter');
  trigger.click();
  trigger.focus = () => sync(snapshot({ id: 'replacement' }));
  accept().click();
  assert.equal(dialog(), null);
  assert.deepEqual(calls, []);
});

test('failed first-run preference saves leave a visible local exit and do not repeat on Escape', async t => {
  const data = { installations: [], showOnboarding: true };
  const { view, calls, pending, last } = setup(t, data, null);
  await last();
  const { dialog } = view;
  const close = () => dialog.querySelector('[data-focus="close"]');
  const saving = view.close();
  assert.match(dialog.textContent, /正在保存偏好/);
  assert.equal(close().disabled, false);
  assert.equal(dialog.querySelector('[data-focus="add"]').disabled, true);
  pending[0].reject({ code: 'permission_denied' });
  await saving;
  assert.equal(dialog.open, true);
  assert.match(dialog.querySelector('[role="alert"]').textContent, /未能保存偏好.*下次启动/);
  assert.equal(close().textContent, '仅本次关闭');
  dialog.dispatchEvent({ type: 'cancel' });
  assert.equal(dialog.open, false);
  assert.deepEqual(calls, [['later', undefined]]);
});

test('a delayed preference save cannot trap the user or close a replacement setup', async t => {
  const data = { installations: [], showOnboarding: true };
  const { view, calls, pending, last, sync } = setup(t, data, null);
  await last();
  const saving = view.close();
  view.dialog.querySelector('[data-focus="close"]').click();
  assert.equal(view.dialog.open, false);
  assert.deepEqual(calls, [['later', undefined]]);
  sync(data, 'next');
  await last();
  pending[0].resolve({ connections: { ...data, showOnboarding: false } });
  await saving;
  assert.equal(view.dialog.open, true);
  assert.match(view.dialog.textContent, /稍后配置/);
  view.sync({ ready: true, instance: 'unmanaged' });
  assert.equal(view.dialog.open, false);
  assert.equal(view.model.data, null);
});

test('disconnected setup allows local dismissal, without posting or reopening on the next hello', async t => {
  const data = { installations: [], showOnboarding: true };
  const { view, calls, model, last, sync } = setup(t, data, null);
  await last();
  model.transport.sessionReady = false;
  sync(data);
  assert.match(view.dialog.textContent, /连接暂不可用.*仅本次关闭/);
  assert.equal(view.dialog.querySelector('[data-focus="scan"]').disabled, true);
  assert.equal(await model.act('add'), false);
  view.dialog.querySelector('[data-focus="close"]').click();
  model.transport.sessionReady = true;
  sync({ ...data });
  assert.equal(view.dialog.open, false);
  assert.deepEqual(calls, []);
});

test('discovery progress does not suppress a failed scan or revive a superseded error', async t => {
  const { model, sync, root, last } = setup(t);
  await last();
  const request = Promise.withResolvers();
  model.transport.connections = () => request.promise;
  const scan = model.act('scan');
  sync({ ...snapshot(), scanning: true });
  sync({ ...snapshot(), scanning: false });
  request.reject({ code: 'permission_denied' });
  assert.equal(await scan, false);
  assert.match(root.querySelector('[role="alert"]').textContent, /未能扫描本机安装.*权限/);
  assert.doesNotMatch(root.textContent, /permission_denied/);
  const late = Promise.withResolvers();
  model.transport.connections = () => late.promise;
  const stale = model.act('scan');
  model.transport.connections = async () => ({ connections: snapshot() });
  await model.act('scan');
  late.reject({ code: 'timeout' });
  assert.equal(await stale, false);
  assert.equal(root.querySelector('[role="alert"]'), null);
});

test('reconnecting management waits for a verified /status even with no Agent binding', async t => {
  const { root } = useFakeDom(t);
  const previous = globalThis.EventSource;
  let events;
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this; }
  };
  t.after(() => {
    if (previous) globalThis.EventSource = previous;
    else delete globalThis.EventSource;
  });
  const status = {
    ready: true, instance: 'service', gateway: { state: 'ready' }, workbench: { state: 'ready' }, agents: {},
    revision: 3, method: 'host_exchange', capability: 'host_session_v1_r3',
    connections: { installations: [], adapters: { configured: true, rows: [] } },
  };
  const reply = (key, data = status) => Response.json(data, {
    headers: key ? { 'X-Rovewire-Session': key } : {},
  });
  let response = reply('one');
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (path, { headers, body }) => {
    if (path === '/status') return response;
    posts.push([path, JSON.parse(body).action, headers['X-Rovewire-Client'], headers['X-Rovewire-Session']]);
    return Response.json({ connections: status.connections });
  });
  const store = createStore();
  const transport = createHttpTransport();
  const view = new AgentConnectionsView(new AgentConnectionStore(transport, assert.fail));
  let updates = false;
  const render = () => {
    view.sync(store.status);
    if (store.status?.connections) view.mountSettings(root, updates, !store.sseConnected || !store.status.ready);
  };
  const recovery = createSessionRecovery({ store, transport, render, activate: assert.fail, invalidate() {},
    applyCatalog: catalog => { store.catalog = catalog; } });
  let opening;
  transport.connectEvents({ onOpen: () => { opening = recovery.open(); }, onError: recovery.disconnect });
  function hello(id) {
    events.dispatchEvent(new MessageEvent('hello', { data: JSON.stringify({ id, revision: 3 }) }));
    return opening;
  }

  await hello('first');
  assert.equal(store.bindingReady, false);
  assert.deepEqual(posts, [['/api/connections', 'scan', 'first', 'one']]);
  events.onerror();
  assert.match(root.textContent, /连接已断开/);
  const gate = Promise.withResolvers();
  response = gate.promise;
  const reconnect = hello('second');
  assert.match(root.textContent, /正在连接本机服务/);
  assert.equal(transport.sessionReady, false);
  assert.equal(root.querySelector('[data-focus="scan"]').disabled, true);
  await assert.rejects(transport.connections('scan'), { code: 'session_required' });
  await assert.rejects(transport.pickWorkspace('agent'), { code: 'session_required' });
  await assert.rejects(transport.shutdown(), { code: 'session_required' });
  assert.equal(posts.length, 1);
  gate.resolve(reply('two'));
  await reconnect;
  assert.equal(root.querySelector('[data-focus="scan"]').disabled, false);
  assert.deepEqual(posts.slice(1), [['/api/connections', 'scan', 'second', 'two']]);

  events.onerror();
  updates = true;
  response = reply(null);
  await hello('third');
  assert.equal(transport.sessionReady, false);
  assert.equal(root.querySelector('[data-focus="check-updates"]').disabled, true);
  response = reply('invalid', { ...status, revision: 2 });
  await assert.rejects(transport.getStatus(), /版本不兼容/);
  assert.equal(transport.sessionReady, false);
  const stale = Promise.withResolvers();
  response = stale.promise;
  const late = transport.getStatus();
  events.onerror();
  response = reply('four');
  await hello('fourth');
  stale.resolve(reply('old'));
  await assert.rejects(late, { effect: 'unknown' });
  await transport.connections('scan');
  assert.deepEqual(posts.slice(2), [
    ['/api/connections', 'check-updates', 'fourth', 'four'],
    ['/api/connections', 'scan', 'fourth', 'four'],
  ]);
});

test('busy gateways get one local remedy and workspace errors keep their specific detail once', () => {
  for (const reason of ['Gateway busy', 'backpressure', 'Host exchange failed', 'HTTP 422']) {
    const message = hostProblem('backpressure', reason);
    assert.match(message, /工作台正忙/);
    assert.doesNotMatch(message, /backpressure|Gateway busy|登录|安装|切换模型/);
    assert.equal(hostProblem('backpressure', message), message);
  }
  const detail = hostProblem('workspace_unavailable', '目录不可用');
  assert.match(detail, /目录不可用/);
  assert.equal(hostProblem('workspace_unavailable', detail), detail);
  // Only a session snapshot can offer a fork. A transport error has no capabilities.
  assert.doesNotMatch(hostProblem('external_locked'), /分叉/);
});

test('control errors keep only trusted local detail and still carry diagnostic data on the transport', async t => {
  const cases = [
    ['workspace_unavailable', '工作区导入失败', '工作区导入失败，请检查目录权限。'],
    ['workspace_unavailable', '工作目录不可用，请检查路径和授权范围', '工作目录不可用，请检查路径和授权范围。'],
    ['session_busy', '正在应用工作区设置', '正在应用工作区设置，请稍候。'],
    ['workspace_unregistered', 'workspace_unregistered', '请在 Agent 中打开此目录后重试。'],
  ];
  for (const [code, reason, local] of cases) {
    assert.equal(hostProblem(code, reason), local);
    assert.equal(hostProblem(code, local), local);
  }
  for (const code of ['http_error', 'unexpected_error', 'constructor', 'timeout', undefined]) {
    for (const reason of ['Service stopping', 'Gateway not connected', 'Error: EACCES /test',
      '未知错误 /test', 'HTTP 404', '已受理，请刷新核对', null]) {
      assert.equal(hostProblem(code, reason), hostProblem(code));
      assert.doesNotMatch(hostProblem(code, reason), /http_error|unexpected_error|constructor|timeout|undefined/);
    }
  }
  const data = { code: 'outcome_unknown', effect: 'unknown', message: '已受理，请刷新核对' };
  t.mock.method(globalThis, 'fetch', async () => Response.json(data, { status: 422 }));
  await assert.rejects(createHttpTransport().getStatus(), err => {
    assert.equal(err.code, data.code);
    assert.equal(err.effect, data.effect);
    assert.deepEqual(err.data, data);
    assert.equal(err.message, hostProblem(data.code));
    assert.doesNotMatch(err.message, /outcome_unknown|刷新|已受理/);
    return true;
  });
});

test('an installation and adapter reporting the same failure present only one remedy', async t => {
  const { root, last } = setup(t, snapshot({ error: 'invalid_package' }, { error: 'invalid_package' }));
  await last();
  assert.equal(root.textContent.match(/安装包校验失败/g)?.length, 1);
  assert.doesNotMatch(root.textContent, /invalid_package/);
});

test('only a deferred workspace sync announces automatic continuation', async t => {
  const { root, model, pending, last, calls, sync } = setup(t);
  await last();
  const result = model.act('sync', 'one');
  pending[0].reject({ code: 'wait_confirmation' });
  assert.equal(await result, false);
  assert.equal(model.error, '');
  assert.match(root.textContent, /工作区已保存，当前任务结束后会自动同步/);
  assert.doesNotMatch(root.textContent, /核对|重试/);
  sync(snapshot());
  assert.doesNotMatch(root.textContent, /自动同步/);
  assert.deepEqual(calls, [['sync', 'one']]);
});

test('a busy operation is distinct from a pending switch that still offers confirmation', async t => {
  const code = 'wait_confirmation';
  const transportMessage = hostProblem(code, code);
  assert.equal(hostProblem(code, transportMessage), transportMessage);
  assert.match(transportMessage, /任务正在运行/);
  assert.doesNotMatch(transportMessage, /继续同步/);
  const { root, button, accept, sync, pending, last, calls } = setup(t);
  await last();
  button('disable').click();
  accept().click();
  sync(snapshot({ error: code }));
  pending[0].reject({ code });
  assert.equal(await last(), false);
  assert.ok(button('disable'));
  assert.equal(root.textContent.match(/任务正在运行/g)?.length, 1);
  assert.doesNotMatch(root.textContent, /继续同步|继续切换/);
  sync(snapshot({ phase: code }));
  const confirm = root.querySelector('[data-focus="confirmone"]');
  assert.equal(confirm.textContent, '继续切换');
  assert.ok(root.querySelector('[data-focus="cancelone"]'));
  assert.deepEqual(calls, [['disable', 'one']]);
  confirm.click();
  pending[1].resolve({ connections: snapshot() });
  assert.equal(await last(), true);
  assert.deepEqual(calls.at(-1), ['confirm', 'one']);
});

test('signed offline guidance is scoped to newer configured pickers and visible for both error sources', async t => {
  const data = snapshot({ connected: false, selected: false, enabled: false }, { current: undefined, rollback: undefined });
  data.adapters.configured = true;
  const { root, sync, pending, last } = setup(t, data);
  await last();
  const offline = () => root.querySelector('[data-focus="offlineone"]');
  const hint = offline().getAttribute('aria-description');
  assert.equal(offline().title, hint);
  assert.match(hint, /首次离线安装非内置适配器.*修复缺失的安装记录.*同版.*index\.json.*ZIP.*同一目录/);
  offline().click();
  pending[0].reject({ code: 'invalid_index' });
  assert.equal(await last(), false);
  assert.match(root.querySelector('[role="alert"]').textContent, /索引校验失败.*index\.json/);
  assert.doesNotMatch(root.textContent, /invalid_index/);

  offline().click();
  const repair = snapshot({ connected: false, error: 'invalid_package' });
  repair.adapters.configured = true;
  sync(repair);
  pending[1].reject({ code: 'invalid_package' });
  assert.equal(await last(), false);
  assert.match(root.querySelector('.agent-row .agent-error').textContent, /安装包校验失败.*index\.json/);
  assert.doesNotMatch(root.textContent, /invalid_package/);
  assert.equal(root.querySelector('[role="alert"]'), null);
  for (const legacy of [
    { ...data, installations: [{ id: 'one', agent: 'kilo', error: 'invalid_package' }] },
    snapshot({ connected: false, error: 'invalid_package' }),
  ]) {
    sync(legacy);
    assert.equal(offline().getAttribute('aria-description'), null);
    assert.match(root.textContent, /安装包校验失败.*官方 ZIP/);
    assert.doesNotMatch(root.textContent, /index\.json/);
  }
});
