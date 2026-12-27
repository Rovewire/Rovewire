import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { createPairingPage } from './settings-pairing.js';

const local = { id: 'desktop', name: '本机', platform: 'win32' };
const remote = { id: 'laptop', name: '书房电脑', platform: 'darwin' };
const workspaces = [{ id: 'a', name: '项目' }, { id: 'b', name: '资料' }];
const pending = { ...remote, approvalId: 'first' };
const peer = { ...remote, revision: 'revision-1', role: 'controller', state: 'connected', workspaces };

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
  assert.deepEqual(calls, [{ action: 'disconnect', revision: peer.revision }]);
  render({ peer: { ...peer, state: 'paused' } });
  assert.match(find('#setting-pairing-relationship').textContent, /保留/);
  button('连接').click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), { action: 'retry', revision: peer.revision });
  render({ peer: { ...peer, state: 'connecting' } });
  assert.equal(status.textContent, '正在连接…');
  assert.equal(button('断开').disabled, false);
  for (let attempt = 1; attempt <= 5; attempt++) {
    const delay = 2 ** (attempt - 1);
    render({ peer: { ...peer, state: 'retrying', attempt, nextRetryAt: Date.now() + 1000 * delay } });
    assert.equal(status.textContent, delay + ' 秒后进行第 ' + attempt + ' / 5 次重试');
    t.mock.timers.tick(delay * 1000);
    assert.match(status.textContent, /正在进行/);
  }
  assert.equal(calls.length, 2);
  render({ peer: { ...peer, state: 'exhausted', listening: false } });
  assert.match(find('#setting-pairing-relationship').textContent, /恢复本机监听/);
  render({ peer: { ...peer, state: 'exhausted', role: 'host' } });
  assert.match(find('#setting-pairing-peer').textContent, /本机是被控端.*5 次/);
  assert.match(find('#setting-pairing-relationship').textContent, /仍可接听/);
  button('重试').click();
  assert.deepEqual(calls.at(-1), { action: 'retry', revision: peer.revision });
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
  assert.deepEqual(calls, [{ action: 'unpair', revision: peer.revision }]);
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
  assert.deepEqual(calls, [{ action: 'discover', flow: 1 }]);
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
  assert.deepEqual(calls.at(-1), { action: 'join', flow: 1, id: other.id, code });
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
  assert.deepEqual(calls.at(-1), { action: 'cancel', flow: 1 });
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

function invitation(value = code) {
  return { code: value, expiresAt: Date.now() + 180000, qr: ['101', '011', '100'] };
}

test('a host renders a white four-module margin and retires both credentials on time even during a slow inspect', async t => {
  const slow = Promise.withResolvers();
  let snapshot;
  const { calls, find, button, render } = setup(t, {}, ({ action }) => {
    if (action === 'invite') return Promise.resolve({ local, invite: initial });
    return snapshot ? Promise.resolve(snapshot) : slow.promise;
  });
  const initial = invitation();
  button('显示配对信息').click();
  assert.equal(button('连接其他电脑').disabled, true);
  await Promise.resolve();
  const qr = find('.pairing-qr');
  assert.equal(qr.getAttribute('viewBox'), '0 0 11 11');
  assert.equal(qr.querySelector('rect').getAttribute('fill'), 'white');
  assert.equal(qr.querySelector('rect').getAttribute('width'), '11');
  assert.equal(qr.querySelector('path').getAttribute('d'), 'M4 4h1v1h-1zM6 4h1v1h-1zM5 5h2v1h-2zM4 6h1v1h-1z');
  assert.equal(find('.pairing-credentials .pairing-code').textContent, grouped);
  assert.match(find('.pairing-countdown').textContent, /3:00/);
  render();
  assert.equal(find('.pairing-qr'), qr);
  t.mock.timers.tick(1000);
  assert.match(find('.pairing-countdown').textContent, /2:59/);
  t.mock.timers.tick(178999);
  assert.match(find('.pairing-countdown').textContent, /0:01/);
  t.mock.timers.tick(1);
  assert.equal(find('.pairing-qr'), null);
  assert.equal(find('.pairing-code'), null);
  assert.deepEqual(calls, [{ action: 'invite', flow: 1 }, { action: 'inspect', flow: 1 }]);
  slow.resolve({ local, invite: initial });
  await slow.promise;
  assert.equal(find('.pairing-credentials'), null);
  snapshot = { local, workspaces };
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(find('.pairing-credentials'), null);
  snapshot = { local, invite: { ...invitation('Ab9cDE01F2gh34iJ'), qr: ['11', '01'] } };
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(find('.pairing-code').textContent, 'Ab9c-DE01-F2gh-34iJ');
  assert.equal(find('.pairing-qr').getAttribute('viewBox'), '0 0 10 10');
  button('隐藏配对信息').click();
  t.mock.timers.tick(180000);
  assert.deepEqual(calls.map(c => c.action), ['invite', 'inspect', 'inspect', 'inspect', 'cancel']);
  assert.equal(find('.pairing-credentials'), null);
  assert.equal(button('连接其他电脑').disabled, false);
});

test('host confirmation follows the current pending device and only grants explicitly selected, still available IDs', async t => {
  const { calls, find, button, render } = setup(t, {}, async () => snapshot);
  let snapshot = { local, invite: invitation(), pending, workspaces };
  button('显示配对信息').click();
  await Promise.resolve();
  assert.equal(find('.pairing-credentials'), null);
  assert.match(find('#pairing-host').textContent, /书房电脑.*macOS.*无法访问任何目录/);
  const first = find('input[value="a"]');
  const second = find('input[value="b"]');
  assert.equal(first.checked, false);
  first.checked = second.checked = true;
  second.dispatchEvent({ type: 'change' });
  assert.match(find('.pairing-choices').textContent, /所选工作区的文件和会话/);
  assert.match(find('.pairing-choices').textContent, /使用本机 Agent 发送消息和确认操作/);
  assert.match(find('.pairing-choices').textContent, /只授权信任的电脑/);
  snapshot = { ...snapshot, workspaces: [{ ...workspaces[1] }, { id: 'new', name: '项目' }] };
  render();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(find('input[value="a"]'), null);
  assert.equal(find('input[value="b"]'), second);
  assert.equal(second.checked, true);
  assert.equal(find('input[value="new"]').checked, false);
  const confirm = button('确认配对');
  snapshot = { local, peer: { ...peer, role: 'host', workspaces: [workspaces[1]] } };
  confirm.click();
  confirm.click();
  assert.deepEqual(calls.at(-1), { action: 'accept', flow: 1, id: remote.id, approvalId: pending.approvalId, workspaces: ['b'] });
  await Promise.resolve();
  render();
  assert.equal(button('显示配对信息').disabled, true);
  assert.equal(button('连接其他电脑').disabled, true);
  assert.match(find('#settings-pairing').textContent, /正在同步连接状态/);
  assert.equal(find('.pairing-credentials'), null);
  render(snapshot);
  assert.equal(find('.pairing-status').textContent, '已连接');
  assert.equal(find('#setting-pairing-workspaces .setting-note').textContent, '资料');
  assert.equal(button('显示配对信息'), undefined);
  assert.equal(find('.pairing-choices'), null);
  t.mock.timers.tick(180000);
  assert.equal(calls.length, 3);
});

test('a replacement request never inherits grants, denial targets its ID and an empty grant is explicit', async t => {
  const { calls, find, button } = setup(t, {}, async () => snapshot);
  let snapshot = { local, invite: invitation(), pending, workspaces };
  button('显示配对信息').click();
  await Promise.resolve();
  find('input[value="a"]').checked = true;
  const approve = button('确认配对');
  snapshot = { ...snapshot, pending: { ...remote, id: 'other', approvalId: 'other-request' } };
  t.mock.timers.tick(1000);
  await Promise.resolve();
  approve.click();
  assert.equal(calls.length, 2);
  assert.equal(find('input[value="a"]').checked, false);
  snapshot = { local, workspaces };
  button('拒绝').click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), { action: 'deny', flow: 1, id: 'other', approvalId: 'other-request' });
  assert.equal(find('.pairing-choices'), null);
  assert.equal(find('.pairing-code'), null);
  snapshot = { local, invite: invitation(), pending, workspaces: [] };
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.match(find('.pairing-choices').textContent, /暂无可用工作区.*无法访问任何目录/);
  button('确认配对').click();
  assert.deepEqual(calls.at(-1), { action: 'accept', flow: 1, id: remote.id, approvalId: pending.approvalId, workspaces: [] });
});

test('a new request from the same device starts with a fresh, empty approval form', async t => {
  let request = pending;
  const { button, find, calls } = setup(t, {}, async () => ({ local, invite, pending: request, workspaces }));
  const invite = invitation();
  button('显示配对信息').click();
  await Promise.resolve();
  const previous = button('确认配对');
  find('input[value="a"]').checked = true;
  request = { ...pending, name: '新名称', approvalId: 'replacement' };
  t.mock.timers.tick(1000);
  await Promise.resolve();
  previous.click();
  assert.equal(calls.length, 2);
  assert.match(find('#pairing-host').textContent, /新名称/);
  assert.equal(find('input[value="a"]').checked, false);
  button('确认配对').click();
  assert.deepEqual(calls.at(-1), { action: 'accept', flow: 1, id: remote.id, approvalId: 'replacement', workspaces: [] });
});

test('a response overtaken by another request refreshes consent without cancelling the replacement', async t => {
  const { button, find, calls } = setup(t, {}, async ({ action }) => {
    if (action === 'deny') throw { code: 'stale_revision' };
    return { local, invite: invitation(), pending: { ...pending, approvalId: action }, workspaces };
  });
  button('显示配对信息').click();
  await Promise.resolve();
  find('input[value="b"]').checked = true;
  button('拒绝').click();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls.map(c => c.action), ['invite', 'deny', 'inspect']);
  assert.match(find('[role="alert"]').textContent, /重新核对/);
  assert.equal(find('input[value="b"]').checked, false);
});

test('a new visit can poll while the previous inspection and cancellation are still in flight', async t => {
  const slow = Promise.withResolvers();
  const { button, page, render, find, calls } = setup(t, {}, ({ action, flow }) => {
    if (flow === 1 && action !== 'discover') return slow.promise;
    if (action === 'discover') return { local, discovered: [] };
    return { local, invite: invitation(), pending: action === 'inspect' ? pending : undefined, workspaces };
  });
  button('连接其他电脑').click();
  await Promise.resolve();
  t.mock.timers.tick(1000);
  page.hide();
  render();
  button('显示配对信息').click();
  await Promise.resolve();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.deepEqual(calls.map(c => [c.action, c.flow]),
    [['discover', 1], ['inspect', 1], ['cancel', 1], ['invite', 2], ['inspect', 2]]);
  assert.ok(button('确认配对'));
  slow.resolve({ local, error: 'invite_closed' });
  await slow.promise;
  assert.ok(button('确认配对'));
  assert.equal(find('[role="alert"]').textContent, '');
});

test('an expired request and hidden or disconnected pages reject old approvals and late credentials', async t => {
  const deferred = Promise.withResolvers();
  const { doc, render, find, calls, button, store } = setup(t, {}, ({ action }) =>
    action === 'cancel' ? Promise.resolve({ local }) : next);
  let next = Promise.resolve({ local, invite: { ...invitation(), expiresAt: Date.now() + 500 }, pending, workspaces });
  button('显示配对信息').click();
  await next;
  const confirm = button('确认配对');
  t.mock.timers.tick(500);
  assert.equal(find('.pairing-choices'), null);
  confirm.click();
  assert.equal(calls.length, 1);
  next = deferred.promise;
  t.mock.timers.tick(500);
  doc.hidden = true;
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.deepEqual(calls.at(-1), { action: 'cancel', flow: 1 });
  doc.hidden = false;
  doc.dispatchEvent({ type: 'visibilitychange' });
  deferred.resolve({ local, invite: invitation() });
  await next;
  assert.equal(find('.pairing-code'), null);
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 3);
  button('显示配对信息').click();
  await next;
  assert.equal(find('.pairing-code').textContent, grouped);
  store.sseConnected = false;
  render();
  assert.equal(find('.pairing-code'), null);
  assert.equal(find('.pairing-qr'), null);
  assert.equal(button('显示配对信息').disabled, true);
  assert.equal(calls.at(-1).action, 'cancel');
});

test('device lists and settings abbreviate real identities but commands and tooltips keep the full ID', async t => {
  const first = { ...remote, id: 'fa29' + '0'.repeat(56) + '234a' };
  const other = { ...first, id: 'fa29' + 'b'.repeat(56) + '234a' };
  const { find, button, calls, render } = setup(t, {}, async () => ({ local, discovered: [first, other] }));
  button('连接其他电脑').click();
  await Promise.resolve();
  const rows = find('#pairing-computers').querySelectorAll('.setting-row');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /fa29…234a/);
  assert.equal(rows[0].querySelector('.setting-note').getAttribute('title'), first.id);
  assert.equal(rows[1].querySelector('.setting-note').getAttribute('title'), other.id);
  rows[1].querySelector('button').click();
  assert.equal(find('#pairing-device .setting-note').getAttribute('title'), other.id);
  assert.doesNotMatch(find('dialog').textContent, /[a-f0-9]{64}/);
  typeCode(find('.pairing-input'), code);
  button('发送配对请求').click();
  assert.equal(calls.at(-1).id, other.id);
  render({ local: first, peer: { ...peer, id: other.id } });
  assert.equal(find('.pairing-local').getAttribute('title'), first.id);
  assert.equal(find('#setting-pairing-peer .setting-note').getAttribute('title'), other.id);
  assert.doesNotMatch(find('#settings-pairing').textContent, /[a-f0-9]{64}/);
});

test('only a host can adjust grants, including clearing the last authorization without unpairing', async t => {
  const host = { ...peer, role: 'host', workspaces: [workspaces[1]] };
  const { find, render, button, calls } = setup(t, { peer }, async () => ({ local, peer: host, workspaces }));
  assert.equal(button('调整授权'), undefined);
  render({ peer: host });
  button('调整授权').click();
  await Promise.resolve();
  assert.deepEqual(calls, [{ action: 'inspect' }]);
  const a = find('input[value="a"]');
  const b = find('input[value="b"]');
  assert.equal(a.checked, false);
  assert.equal(b.checked, true);
  const save = button('保存授权');
  assert.equal(save.disabled, true);
  a.checked = true;
  a.dispatchEvent({ type: 'change' });
  assert.equal(save.disabled, false);
  render({ peer: { ...host, workspaces: [{ ...workspaces[1] }] } });
  assert.equal(find('input[value="a"]'), a);
  assert.equal(a.checked, true);
  assert.equal(button('解除配对').disabled, true);
  save.click();
  save.click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), { action: 'grants', revision: peer.revision, workspaces: ['a', 'b'] });
  assert.equal(find('.pairing-choices'), null);
  assert.equal(button('解除配对').disabled, false);
  host.workspaces = workspaces;
  render({ peer: { ...host } });
  button('调整授权').click();
  await Promise.resolve();
  for (const input of find('#pairing-grants').querySelectorAll('input')) {
    input.checked = false;
    input.dispatchEvent({ type: 'change' });
  }
  assert.match(find('.pairing-choices').textContent, /无法访问任何目录/);
  button('保存授权').click();
  assert.deepEqual(calls.at(-1), { action: 'grants', revision: peer.revision, workspaces: [] });
  await Promise.resolve();
  render({ peer: { ...host, workspaces: [] } });
  assert.equal(find('#setting-pairing-workspaces .setting-note').textContent, '暂无授权');
  assert.equal(find('.pairing-status').textContent, '已连接');
  assert.equal(calls.length, 4);
});

test('closing, replacing or externally changing a host grant selection invalidates stale save controls', async t => {
  const host = { ...peer, role: 'host' };
  const { find, button, render, calls } = setup(t, { peer: host }, async () => ({ local, peer: host, workspaces }));
  for (const leave of [() => button('取消调整').click(),
    () => render({ peer: { ...host, workspaces: [] } }),
    () => render({ peer: { ...host, id: 'another-laptop' } }),
    () => render({ peer })]) {
    render({ peer: host });
    button('调整授权').click();
    await Promise.resolve();
    const a = find('input[value="a"]');
    a.checked = false;
    a.dispatchEvent({ type: 'change' });
    const save = button('保存授权');
    assert.equal(save.disabled, false);
    leave();
    assert.equal(find('.pairing-choices'), null);
    save.click();
  }
  assert.deepEqual(calls.map(c => c.action), ['inspect', 'inspect', 'inspect', 'inspect']);
});

test('a delayed or mismatched grant inspection cannot edit another device', async t => {
  const host = { ...peer, role: 'host' };
  const delayed = Promise.withResolvers();
  const { find, button, render, calls } = setup(t, { peer: host }, () => delayed.promise);
  const adjust = button('调整授权');
  adjust.click();
  adjust.click();
  assert.deepEqual(calls, [{ action: 'inspect' }]);
  render({ peer: { ...host, id: 'other' } });
  delayed.resolve({ local, peer: host, workspaces });
  await delayed.promise;
  assert.equal(find('.pairing-choices'), null);
  button('调整授权').click();
  await Promise.resolve();
  assert.equal(find('.pairing-choices'), null);
  assert.match(find('[role="alert"]').textContent, /重新选择/);
});

test('a grant refresh invalidates an outstanding editor request before it can expose obsolete choices', async t => {
  const old = Promise.withResolvers();
  const host = { ...peer, role: 'host' };
  const { button, render, find } = setup(t, { peer: host }, () => old.promise);
  button('调整授权').click();
  render({ peer: { ...host, workspaces: [] } });
  old.resolve({ local, peer: host, workspaces });
  await old.promise;
  assert.equal(find('.pairing-choices'), null);
  assert.match(find('[role="alert"]').textContent, /授权已变更/);
  assert.equal(button('调整授权').disabled, false);
});

test('a fresh pairing with the same device invalidates both grant and removal confirmations', async t => {
  const host = { ...peer, role: 'host' };
  const { button, render, find, calls } = setup(t, { peer: host }, async () => ({ local, peer: host, workspaces }));
  button('调整授权').click();
  await Promise.resolve();
  const a = find('input[value="a"]');
  a.checked = false;
  a.dispatchEvent({ type: 'change' });
  const save = button('保存授权');
  render({ peer: { ...host, revision: 'revision-2' } });
  save.click();
  assert.equal(find('.pairing-choices'), null);
  button('解除配对').click();
  const remove = button('确认解除配对');
  render({ peer: { ...host, revision: 'revision-3' } });
  remove.click();
  assert.equal(find('dialog'), null);
  assert.deepEqual(calls, [{ action: 'inspect' }]);
});

test('an incomplete QR matrix never exposes the accompanying code or raw service error', async t => {
  const { button, find, calls } = setup(t, {}, async () =>
    ({ local, invite: { ...invitation(), qr: ['100', '01', '001'] } }));
  button('显示配对信息').click();
  await Promise.resolve();
  assert.equal(find('.pairing-code'), null);
  assert.equal(find('.pairing-qr'), null);
  assert.match(find('[role="alert"]').textContent, /重新显示/);
  assert.deepEqual(calls, [{ action: 'invite', flow: 1 }, { action: 'cancel', flow: 1 }]);
});

test('a hidden page scrubs a live code dialog and never reconnects an old row after discovery restarts', async t => {
  const { button, doc, find, calls } = setup(t, {}, async () => ({ local, discovered: [remote] }));
  button('连接其他电脑').click();
  await Promise.resolve();
  const row = button('连接');
  row.click();
  const input = find('.pairing-input');
  typeCode(input, code);
  doc.hidden = true;
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(input.value, '');
  assert.equal(find('dialog'), null);
  doc.hidden = false;
  doc.dispatchEvent({ type: 'visibilitychange' });
  button('连接其他电脑').click();
  await Promise.resolve();
  row.click();
  assert.equal(find('dialog'), null);
  assert.deepEqual(calls.map(c => c.action), ['discover', 'cancel', 'discover']);
});
