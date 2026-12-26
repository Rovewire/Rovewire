import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canSelectMode, confirmedMode, createModePicker, matchesMode, modeLabel } from './execution-mode.js';
import { useFakeDom } from './test-dom.mjs';

const executionMode = { revision: 'v1', mode_id: 'plan', source: 'effective' };
const session = {
  key: 's', mode: 'continue', executionMode,
  features: ['mode.list', 'mode.select'], capabilities: { operations: {
    'mode.list': { enabled: true }, 'mode.select': { enabled: true, scopes: ['session'] },
  } },
};

test('execution mode is optional and independent of session access and permission presets', () => {
  assert.equal(modeLabel({ mode: 'read', permissions: { current: 'plan' } }), '');
  assert.equal(modeLabel(session), 'plan');
  assert.equal(modeLabel({ executionMode: { ...executionMode, source: 'cached' } }), 'plan（上次记录）');
  assert.equal(modeLabel({ executionMode: { ...executionMode, label: '规划' } }), '规划');
  assert.equal(modeLabel({ executionMode: { mode_id: null } }), '');
  assert.equal(canSelectMode(session), true);
  for (const change of [
    { mode: 'read' }, { running: true }, { occupancy: 'external_locked' },
    { executionMode: null }, { executionMode: { mode_id: 'plan' } },
    { capabilities: {} }, { capabilities: { operations: { 'mode.select': { scopes: 'session_and_host_default' } } } },
    { capabilities: { operations: { 'mode.select': { enabled: false, scopes: ['session'] } } } },
    { capabilities: { operations: { ...session.capabilities.operations, 'mode.list': { enabled: false } } } },
  ]) assert.equal(canSelectMode({ ...session, ...change }), false);
});

const build = { mode_id: 'build', label: '构建', revision: 'v2', source: 'effective' };
function catalog(current = executionMode) {
  return { result: { current, items: [
    { id: 'plan', label: '规划', selectable: true }, { id: 'build', label: '构建', selectable: true },
  ] } };
}

function pickerFixture(t, { list = catalog, select = assert.fail, read = assert.fail }) {
  const { doc } = useFakeDom(t);
  const create = doc.createElement;
  doc.createElement = tag => {
    const node = create(tag);
    if (tag === 'dialog') {
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; node.dispatchEvent({ type: 'close' }); };
    }
    return node;
  };
  const store = {
    activeKey: 's', selectionGen: 1, bindingReady: true, sseConnected: true, status: { instance: 'local' },
    sessions: new Map([['s', session]]),
  };
  const current = () => store.sessions.get('s');
  const calls = [];
  const picker = createModePicker({
    store,
    control(key, body) {
      assert.equal(key, 's');
      calls.push(body.action);
      return body.action === 'list' ? list(current().executionMode, body.page) : select(body);
    },
    install(snapshot) {
      calls.push('install');
      store.sessions.set(snapshot.key, snapshot);
    },
    notify(kind, text) { store.notice = text ? { kind, text } : null; },
    async sync() {
      calls.push('read');
      const snapshot = await read();
      if (snapshot && store.activeKey === 's' && store.selectionGen === 1) {
        store.sessions.set('s', snapshot);
        picker.validate();
      }
      return snapshot;
    },
  });
  const find = selector => doc.body.querySelector(selector);
  const submit = () => {
    find('[data-mode="build"]').click();
    const apply = find('footer .btn-primary');
    assert.equal(apply.disabled, false);
    return [...apply.listeners.get('click')][0]();
  };
  return { picker, store, current, calls, find, submit };
}

test('a stale catalog resets the old choice and reloads from the first page without writing', async t => {
  const { picker, calls, find } = pickerFixture(t, {
    list: (mode, page) => page ? catalog(build) :
      { result: { ...catalog(mode).result, has_more: true, next: 'page-two' } },
    read: () => ({ ...session, executionMode: build }),
  });
  await picker.open();
  find('[data-mode="build"]').click();
  assert.equal(find('footer .btn-primary').disabled, false);
  const more = find('.mode-picker').children.find(node => node.textContent === '加载更多');
  await [...more.listeners.get('click')][0]();
  assert.deepEqual(calls, ['list', 'list', 'read', 'list']);
  assert.match(find('.mode-picker p').textContent, /构建/);
  assert.equal(find('[data-mode="build"]').disabled, true);
  assert.equal(find('[data-mode="plan"]').disabled, false);
  assert.equal(find('footer .btn-primary').disabled, true);
});

test('a repeatedly changing catalog stops after one automatic read and offers a read-only retry', async t => {
  const { picker, calls, find } = pickerFixture(t, {
    list() { throw { code: 'stale_revision' }; }, read: () => session,
  });
  await picker.open();
  assert.deepEqual(calls, ['list', 'read', 'list']);
  assert.equal(find('.mode-note button').textContent, '重试');
  assert.equal(find('footer .btn-primary').disabled, true);
});

test('a missing or ambiguous selection result is recovered by reading once, never repeating the write', async t => {
  for (const [name, select, read, expected] of [
    ['lost reply', () => { throw { effect: 'unknown' }; }, () => ({ ...session, executionMode: build }), null],
    ['deferred', () => ({ result: { receipt: { state: 'accepted' } } }),
      () => ({ ...session, pendingSettings: { modeId: 'build' } }), null],
    ['different mode', () => { throw { code: 'stale_revision' }; }, () => session, /当前模式为「规划」/],
    ['cached only', () => ({}), () => ({ ...session, executionMode: { ...build, source: 'cached' } }), /暂时无法查看/],
    ['read failed', () => ({}), () => null, /暂时无法查看/],
  ]) await t.test(name, async t => {
    const { picker, store, calls, submit } = pickerFixture(t, { select, read });
    await picker.open();
    await submit();
    assert.deepEqual(calls, ['list', 'select', 'read']);
    if (expected) assert.match(store.notice.text, expected);
    else assert.equal(store.notice, null);
    assert.doesNotMatch(store.notice?.text ?? '', /同步|回执|stale_revision/);
  });
});

test('an acknowledged next-turn mode is displayed without probing again', async t => {
  const { picker, store, calls, submit, current } = pickerFixture(t, {
    select: () => ({ result: { receipt: { state: 'accepted' } },
      snapshot: { ...session, pendingSettings: { modeId: 'build' } } }),
  });
  await picker.open();
  await submit();
  assert.deepEqual(calls, ['list', 'select', 'install']);
  assert.equal(store.notice, null);
  assert.equal(current().pendingSettings.modeId, 'build');
  assert.equal(current().executionMode, executionMode);
});

test('a late reply cannot overwrite a newer choice or an unrelated notice', async t => {
  const response = Promise.withResolvers();
  const newer = { ...session, pendingSettings: { modeId: 'review' } };
  const { picker, store, calls, submit, current } = pickerFixture(t, {
    select: () => response.promise, read: () => newer,
  });
  await picker.open();
  const writing = submit();
  store.sessions.set('s', newer);
  const notice = store.notice = { kind: 'warn', text: '另一项操作' };
  await picker.open();
  response.resolve({ snapshot: { ...session, executionMode: build } });
  await writing;
  assert.deepEqual(calls, ['list', 'select', 'read']);
  assert.equal(current(), newer);
  assert.equal(store.notice, notice);
});

test('switching sessions retires an in-flight selection before any read or notice', async t => {
  const response = Promise.withResolvers();
  const { picker, store, calls, submit } = pickerFixture(t, { select: () => response.promise });
  await picker.open();
  const writing = submit();
  store.selectionGen++;
  store.notice = null;
  response.reject({ effect: 'unknown' });
  await writing;
  assert.deepEqual(calls, ['list', 'select']);
  assert.equal(store.notice, null);
});

test('an explicit refusal leaves the current choice alone and does not retry', async t => {
  const { picker, calls, store, current, submit } = pickerFixture(t, {
    select() { throw { code: 'grant_denied', message: 'Host exchange failed' }; },
  });
  await picker.open();
  await submit();
  assert.deepEqual(calls, ['list', 'select']);
  assert.equal(current().executionMode, executionMode);
  assert.equal(store.notice.text, '当前会话不允许切换模式。');
});

test('losing mode access during recovery also retires the progress message', async t => {
  const { picker, calls, store, current, submit } = pickerFixture(t, {
    select: () => ({}), read: () => ({ ...session, capabilities: {} }),
  });
  await picker.open();
  await submit();
  assert.deepEqual(calls, ['list', 'select', 'read']);
  assert.equal(canSelectMode(current()), false);
  assert.equal(store.notice, null);
});

test('a changed revision or mode makes the displayed choices stale', () => {
  assert.equal(matchesMode(executionMode, { ...executionMode }), true);
  assert.equal(matchesMode(executionMode, { ...executionMode, revision: 'v2' }), false);
  assert.equal(matchesMode({ ...executionMode, mode_id: 'build' }, executionMode), false);
  assert.equal(matchesMode(null, executionMode), false);
});

test('mode switching requires a matching receipt, revision, scope and snapshot', () => {
  const ok = {
    receipt: { state: 'completed', effect: 'applied' }, scope_effect: 'session',
    current: executionMode, revision: 'v1',
  };
  assert.equal(confirmedMode(ok, session, 'plan'), true);
  assert.equal(confirmedMode(ok, session, 'other'), false);
  assert.equal(confirmedMode(ok, { ...session, executionMode: null }, 'plan'), false);
  for (const change of [{ scope_effect: 'session_and_host_default' }, { current: null }, { revision: 'v2' },
    { receipt: { state: 'accepted', effect: 'admitted' } }, { receipt: { state: 'completed', effect: 'unknown' } }]) {
    assert.equal(confirmedMode({ ...ok, ...change }, session, 'plan'), false);
  }
});
