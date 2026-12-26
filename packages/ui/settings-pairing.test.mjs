import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { createPairingPage } from './settings-pairing.js';

const local = { id: 'desktop', name: '本机', platform: 'win32' };
const remote = { id: 'laptop', name: '书房电脑', platform: 'darwin' };
const workspaces = [{ id: 'a', name: '项目' }, { id: 'b', name: '资料' }];
const peer = { ...remote, role: 'controller', state: 'connected', workspaces };

function setup(t, initial = {}, respond = () => Promise.resolve({ local })) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  const { root, doc } = useFakeDom(t);
  const create = doc.createElement;
  doc.createElement = tag => {
    const node = create(tag);
    if (tag === 'dialog') {
      node.showModal = () => { node.open = true; node.querySelector('[autofocus]')?.focus(); };
      node.close = () => { node.open = false; };
    }
    return node;
  };
  const calls = [];
  const callbacks = { onPairing(input) { calls.push(input); return respond(input); } };
  const store = { sseConnected: true, status: { ready: true, instance: 'first' } };
  const page = createPairingPage(callbacks);
  page.element.hidden = false;
  root.append(page.element);
  function render(snapshot = store.status.lan) {
    store.status.lan = { local, ...snapshot };
    page.sync(store);
    page.show(store);
  }
  render(initial);
  t.after(() => page.hide());
  const find = selector => doc.body.querySelector(selector);
  function visible(node) {
    for (; node; node = node.parentElement) if (node.hidden) return false;
    return true;
  }
  const button = text => doc.body.querySelectorAll('button').find(node => visible(node) && node.textContent === text);
  return { page, doc, store, calls, callbacks, render, find, button };
}

test('device management follows the local role and service retry schedule without initiating retries', async t => {
  const { render, calls, find, button } = setup(t, { peer });
  const status = find('.pairing-status');
  assert.equal(status.textContent, '已连接');
  assert.match(find('#setting-pairing-peer').textContent, /书房电脑.*macOS.*本机是控制端/);
  assert.match(find('#setting-pairing-workspaces').textContent, /项目、资料/);
  button('断开').click();
  await Promise.resolve();
  assert.deepEqual(calls, [{ action: 'disconnect' }]);
  render({ peer: { ...peer, state: 'paused' } });
  assert.match(find('#setting-pairing-relationship').textContent, /保留/);
  button('连接').click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), { action: 'retry' });
  for (let attempt = 1; attempt <= 5; attempt++) {
    const delay = 2 ** (attempt - 1);
    render({ peer: { ...peer, state: 'retrying', attempt, nextRetryAt: Date.now() + 1000 * delay } });
    assert.equal(status.textContent, delay + ' 秒后进行第 ' + attempt + ' / 5 次重试');
    t.mock.timers.tick(delay * 1000);
    assert.match(status.textContent, /正在进行/);
  }
  assert.equal(calls.length, 2);
  render({ peer: { ...peer, state: 'exhausted', role: 'host' } });
  assert.match(find('#setting-pairing-peer').textContent, /本机是被控端.*5 次/);
  assert.match(find('#setting-pairing-relationship').textContent, /仍可接听/);
  button('重试').click();
  assert.deepEqual(calls.at(-1), { action: 'retry' });
  render({ peer: { ...peer, state: 'disconnected' } });
  assert.equal(status.textContent, '未连接');
  render({ peer });
  assert.equal(status.textContent, '已连接');
});

test('unpair requires a fresh confirmation for the same peer and service instance', t => {
  const { render, store, calls, doc, find, button } = setup(t, { peer });
  button('解除配对').click();
  assert.equal(doc.activeElement, button('取消'));
  assert.match(find('dialog').textContent, /书房电脑.*重新配对/);
  find('dialog').dispatchEvent({ type: 'cancel' });
  assert.equal(find('dialog'), null);
  button('解除配对').click();
  const previous = button('确认解除配对');
  render({ peer: { ...peer, id: 'another-laptop' } });
  previous.click();
  assert.equal(find('dialog'), null);
  button('解除配对').click();
  store.status.instance = 'second';
  render();
  assert.equal(find('dialog'), null);
  assert.deepEqual(calls, []);
  button('解除配对').click();
  button('确认解除配对').click();
  assert.deepEqual(calls, [{ action: 'unpair' }]);
  assert.equal(find('dialog'), null);
  render({});
  assert.equal(button('解除配对'), undefined);
});

test('offline settings block changes, suppress stale failures and never echo service details', async t => {
  const request = Promise.withResolvers();
  const { store, render, calls, find, button } = setup(t, { peer }, () => request.promise);
  const disconnect = button('断开');
  disconnect.click();
  render({ peer: { ...peer } });
  disconnect.click();
  assert.equal(calls.length, 1);
  store.sseConnected = false;
  render();
  assert.equal(disconnect.disabled, true);
  assert.equal(button('解除配对').disabled, true);
  const notice = find('[role="alert"]');
  assert.match(notice.textContent, /本机服务/);
  store.sseConnected = true;
  render();
  request.reject({ code: 'peer_unavailable' });
  await assert.rejects(request.promise);
  assert.equal(notice.textContent, '');
  assert.equal(disconnect.disabled, false);
  render({ peer, error: 'untrusted service details' });
  assert.doesNotMatch(notice.textContent, /untrusted/);
  assert.match(notice.textContent, /重试/);
  render({ peer });
  assert.equal(notice.textContent, '');
});

const code = 'aB12eF34Gh56iJ78';
const grouped = 'aB12-eF34-Gh56-iJ78';

function typeCode(input, value) {
  input.value = value;
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent({ type: 'input', inputType: 'insertFromPaste' });
}

test('discovery distinguishes identical names, keeps a live edit, and joins only the selected ID', async t => {
  const other = { ...remote, id: 'another-laptop' };
  const handshake = Promise.withResolvers();
  const { doc, find, calls, button, render } = setup(t, {}, ({ action }) => {
    if (action === 'join') return handshake.promise;
    return Promise.resolve({ local, discovered: [local, remote, other, { ...remote }] });
  });
  button('连接其他电脑').click();
  await Promise.resolve();
  assert.deepEqual(calls, [{ action: 'discover' }]);
  const list = find('#pairing-computers');
  const devices = list.querySelectorAll('button');
  assert.equal(devices.length, 2);
  assert.match(devices[0].getAttribute('aria-label'), /书房电脑.*macOS.*laptop/);
  assert.match(devices[1].getAttribute('aria-label'), /another-laptop/);
  devices[1].click();
  assert.match(find('dialog').textContent, /输入配对码.*another-laptop.*区分大小写/);
  assert.equal(find('input[type="file"]'), null);
  const input = find('.pairing-input');
  assert.equal(doc.activeElement, input);
  assert.equal(input.getAttribute('autocomplete'), 'off');
  const send = button('发送配对请求');
  for (const invalid of [code.slice(1), code + '0', code.slice(1) + '!', '１２３４ ５６７８ ９０１２ ３４５６']) {
    typeCode(input, invalid);
    assert.equal(send.disabled, true);
    send.click();
  }
  assert.equal(calls.length, 1);
  for (const pasted of [code, grouped, ' aB12 eF34 Gh56 iJ78 ']) {
    typeCode(input, pasted);
    assert.equal(input.value, grouped);
    assert.equal(send.disabled, false);
  }
  render();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(find('.pairing-input'), input);
  assert.equal(input.value, grouped);
  assert.equal(list.querySelectorAll('button')[1], devices[1]);
  input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true });
  assert.equal(find('.pairing-input'), input);
  input.dispatchEvent({ type: 'keydown', key: 'Enter' });
  send.click();
  assert.equal(input.value, '');
  assert.equal(find('dialog'), null);
  assert.equal(list.childElementCount, 0);
  assert.deepEqual(calls.at(-1), { action: 'join', id: other.id, code });
  t.mock.timers.tick(8000);
  assert.deepEqual(calls.map(call => call.action), ['discover', 'inspect', 'join']);
  handshake.resolve({ local, joining: other });
  await handshake.promise;
  assert.match(find('.pairing-progress').textContent, /等待.*确认/);
  render({ peer: { ...peer, id: other.id } });
  assert.equal(find('.pairing-status').textContent, '已连接');
  assert.equal(button('连接其他电脑'), undefined);
  t.mock.timers.tick(10000);
  assert.equal(calls.length, 3);
});

test('only one inspection runs and a late snapshot cannot replace a newer handshake or reopen a cancelled page', async t => {
  const snapshot = Promise.withResolvers();
  const handshake = Promise.withResolvers();
  const { find, page, button, calls } = setup(t, {}, ({ action }) => {
    if (action === 'inspect') return snapshot.promise;
    if (action === 'join') return handshake.promise;
    return Promise.resolve({ local, discovered: [remote] });
  });
  button('连接其他电脑').click();
  await Promise.resolve();
  t.mock.timers.tick(1000);
  t.mock.timers.tick(10000);
  assert.deepEqual(calls.map(c => c.action), ['discover', 'inspect']);
  button('连接').click();
  typeCode(find('.pairing-input'), code);
  button('发送配对请求').click();
  snapshot.resolve({ local, error: 'peer_unavailable' });
  await snapshot.promise;
  assert.match(find('.pairing-progress').textContent, /正在连接/);
  assert.equal(find('[role="alert"]').textContent, '');
  page.hide();
  handshake.resolve({ local, joining: remote });
  await handshake.promise;
  t.mock.timers.tick(10000);
  assert.deepEqual(calls.map(c => c.action), ['discover', 'inspect', 'join', 'cancel']);
  assert.equal(find('.pairing-progress').textContent, '');
  assert.equal(find('dialog'), null);
});

test('losing a discovery target clears the code instead of retargeting a same-name computer', async t => {
  const { find, button, calls } = setup(t, {}, async ({ action }) =>
    ({ local, discovered: action === 'discover' ? [remote] : [{ ...remote, id: 'replacement' }] }));
  button('连接其他电脑').click();
  await Promise.resolve();
  button('连接').click();
  const oldInput = find('.pairing-input');
  typeCode(oldInput, code);
  const send = button('发送配对请求');
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(find('dialog'), null);
  assert.equal(oldInput.value, '');
  send.click();
  assert.equal(calls.length, 2);
  assert.match(find('#pairing-computers').textContent, /replacement/);
  button('停止查找').click();
  assert.equal(find('#pairing-computers').childElementCount, 0);
  assert.deepEqual(calls.at(-1), { action: 'cancel' });
});

test('handshake and later inspection errors use actionable messages without echoing the code', async t => {
  let failure;
  const { find, calls, button } = setup(t, {}, async ({ action }) => {
    if (action === 'discover') return { local, discovered: [remote] };
    if (action === 'join') {
      if (failure === 'invalid_code') throw { code: failure, message: code };
      return { local, joining: remote };
    }
    return { local, error: failure };
  });
  for (const [reason, expected] of [
    ['invalid_code', /大小写/], ['code_expired', /过期/], ['denied', /拒绝/],
    ['rate_limited', /频繁/], ['invite_closed', /关闭/], ['disconnected', /中断/],
  ]) {
    failure = reason;
    button('连接其他电脑').click();
    await Promise.resolve();
    button('连接').click();
    typeCode(find('.pairing-input'), code);
    button('发送配对请求').click();
    await Promise.resolve();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.match(find('[role="alert"]').textContent, expected);
    assert.equal(find('#settings-pairing').textContent.includes(code), false);
    assert.equal(find('dialog'), null);
    assert.equal(calls.at(-1).action, 'cancel');
  }
});
