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
