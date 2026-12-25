import test from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { adapterKeywords, AgentConnectionStore, AgentConnectionsView } from './agent-connections.js';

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
  mount(updates);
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
  assert.match(root.textContent, /session_busy/);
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
