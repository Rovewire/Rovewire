import assert from 'node:assert/strict';
import test from 'node:test';
import { createConversationHeader } from './conversation-header.js';
import { createStore } from './state.js';
import { useFakeDom } from './test-dom.mjs';

const prefix = 'lan-0123456789abcdef-';
const remote = {
  host: prefix + 'pi', hostRef: prefix + 'installation', agentId: 'pi', key: prefix + 'binding',
  deviceId: 'study', deviceName: '书房电脑', workspaceId: 'local', shareId: 'grant',
  nativeHandle: 'private-handle', sessionId: 'private-session', title: '上次的名称',
};

function mount(t) {
  const { root } = useFakeDom(t);
  const store = createStore();
  const peer = { id: remote.deviceId, name: remote.deviceName, state: 'connected', role: 'controller',
    workspaces: [{ id: remote.shareId, name: '已授权项目' }] };
  store.status = {
    lan: { local: { id: 'desk', name: '办公电脑' }, peer },
    agents: { pi: { label: 'Pi', connected: true }, [remote.host]: { label: 'Pi', connected: true } },
  };
  store.sseConnected = store.bindingReady = true;
  store.catalog = {
    workspaces: [{ host: 'pi', workspaceId: 'local', path: '/projects/本机工程' },
      { ...remote, title: undefined, label: '远端工程' }],
    sessions: [{ ...remote, boundKey: remote.key, title: '更新文档' }],
  };
  const header = createConversationHeader({});
  root.append(header.element);
  t.after(() => header.disconnect());
  const find = selector => root.querySelector(selector);
  return { store, peer, find, update: session => header.update(session, store) };
}

test('the same mounted heading follows device, workspace and bound title changes without disturbing the menu', t => {
  const { store, peer, find, update } = mount(t);
  const local = { key: 'local-key', host: 'pi', workspaceId: 'local', title: '整理文件' };
  update(local);
  const path = find('.chat-path');
  const title = find('h1.chat-title');
  assert.equal(path.textContent, '办公电脑 / 本机工程 / 整理文件');
  store.status.lan.local.name = 'local-office';
  update(local);
  assert.equal(path.textContent, 'local-office / 本机工程 / 整理文件');
  update(remote);
  assert.equal(path.textContent, '书房电脑 / 远端工程 / 更新文档');
  assert.equal(title.textContent, '更新文档');
  assert.equal(find('.chat-agent svg').getAttribute('aria-label'), 'Pi');
  const menu = find('#chat-menu');
  menu.showPopover();
  peer.name = '另一台电脑';
  store.catalog.workspaces[1].label = '重命名项目';
  const long = '跟踪工作区变更'.repeat(120);
  store.catalog.sessions[0].title = long;
  update({ ...remote, forkedFrom: { title: '旧会话', nativeId: 'source-id' } });
  assert.equal(find('.chat-path'), path);
  assert.equal(find('h1.chat-title'), title);
  assert.equal(path.title, '另一台电脑 / 重命名项目 / ' + long);
  assert.equal(title.textContent, long);
  assert.equal(title.title, path.title + ' · Pi · 分叉自：旧会话');
  assert.equal(find('#chat-more-btn').getAttribute('aria-expanded'), 'true');
  update(local);
  assert.equal(menu.popoverOpen, false);
  assert.equal(path.textContent, 'local-office / 本机工程 / 整理文件');
});

test('offline sessions keep their path and suppress stale running and file actions until reconnection', t => {
  const { peer, find, update } = mount(t);
  const session = { ...remote, running: true };
  update(session);
  const status = find('.chat-host-indicator');
  const files = find('#chat-menu button');
  assert.equal(status.textContent, '运行中');
  assert.equal(files.disabled, false);
  for (const state of ['retrying', 'exhausted', 'paused', 'disconnected']) {
    peer.state = state;
    update(session);
    assert.equal(find('.chat-path').textContent, '书房电脑 / 远端工程 / 更新文档');
    assert.equal(status.dataset.state, 'offline');
    assert.equal(status.textContent, '设备离线');
    assert.equal(files.disabled, true);
  }
  peer.state = 'connected';
  update({ ...session, offline: true });
  assert.equal(files.disabled, true);
  update(session);
  assert.equal(status.textContent, '运行中');
  assert.equal(files.disabled, false);
});

test('catalog replacement can use the same peer’s share name but never raw identities or another device’s grant', t => {
  const { store, peer, find, update } = mount(t);
  store.catalog = null;
  const session = { ...remote, title: remote.nativeHandle, forkedFrom: { title: 'source-id', nativeId: 'source-id' } };
  update(session);
  const path = find('.chat-path');
  assert.equal(path.textContent, '书房电脑 / 已授权项目 / 新会话');
  assert.equal(find('.chat-fork-origin').textContent, '');
  peer.id = 'replacement';
  peer.name = '其他电脑';
  delete store.status.agents[remote.host];
  for (const title of [session.key, session.sessionId, session.hostRef, session.shareId, '0123456789abcdef']) {
    update({ ...session, deviceName: session.deviceId, title });
    assert.equal(path.textContent, '远端设备 / 远端工作区 / 新会话');
    assert.equal(find('.chat-title').title, path.textContent + ' · PI');
    assert.equal(find('.chat-agent svg').getAttribute('aria-label'), 'PI');
  }
});

test('older services retain a full local path and duplicate unnamed conversations keep their short hint', t => {
  const { store, find, update } = mount(t);
  delete store.status.lan;
  const session = { key: 'one', host: 'pi', hostRef: 'ref', workspaceId: 'opaque', sessionId: 'session-1234' };
  store.catalog.sessions = [{ ...session, boundKey: 'one' }, { ...session, sessionId: 'session-5678', boundKey: 'two' }];
  update(session);
  assert.equal(find('.chat-path').title, '本机 / 本地工作区 / 新会话 #1234');
  assert.equal(find('.session-hint').textContent, '#1234');
  update({ ...session, workspaceId: '', title: '一般讨论' });
  assert.equal(find('.chat-path').textContent, '本机 / 通用会话 / 一般讨论');
});
