import test from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { createDiagnosticsDrawer } from './diagnostics-drawer.js';
import { createSessionLauncher } from './session-launcher.js';
import { createStore, getHostEntries } from './state.js';

function inspection(t, status) {
  const { root } = useFakeDom(t);
  const store = Object.assign(createStore(), {
    status, sseConnected: true, settingsOpen: true, diagnosticsOpen: true, diagnosticsTab: 'overview',
  });
  const drawer = createDiagnosticsDrawer(root, {});
  drawer.render(store);
  return { root, store, drawer };
}

test('dynamic desktop hosts omit credentials without implying a missing local credential', t => {
  const status = {
    ready: true, model: 'local-default',
    agents: { orbit: { host: 'orbit', label: 'Orbit', connected: true, status: 'connected' } },
    connections: { installations: [{ agent: 'orbit', id: 'one', connected: true }] },
  };
  const { root, store, drawer } = inspection(t, status);
  assert.equal(getHostEntries(status)[0].credentials, null);
  assert.match(root.textContent, /凭据状态由宿主管理/);
  assert.match(root.textContent, /标记验证在会话中验证/);
  assert.doesNotMatch(root.textContent, /缺少本机凭据|缺失|local-default|默认模型/);
  status.connections.installations[0] = { agent: 'orbit', id: 'one', selected: true, connected: false };
  status.agents.orbit.connected = false;
  drawer.render(store);
  assert.match(root.textContent, /凭据状态由宿主管理/);
  status.connections.installations[0].selected = false;
  drawer.render(store);
  assert.match(root.textContent, /凭据状态未报告/);
  assert.doesNotMatch(root.textContent, /缺失|local-default/);
});

test('explicit credentials retain their legacy meaning, and invalid or absent fields stay unreported', t => {
  const status = {
    hosts: {
      ready: { credentials: true, proof: { verified: true, marker: 'checked' } },
      missing: { credentials: false },
      managed: { credentials: null },
      absent: { connected: true },
      invalid: { credentials: 'unexpected-field-value' },
    },
    connections: { installations: [{ agent: 'missing', connected: true }, { agent: 'absent-2', connected: true }] },
  };
  const catalog = { hosts: { inferred: { state: 'ready' } } };
  const entries = getHostEntries(status, catalog);
  assert.deepEqual(entries.map(row => row.credentials), [true, false, null, undefined, undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(entries), /unexpected-field-value/);
  const { root, store, drawer } = inspection(t, status);
  store.catalog = catalog;
  drawer.render(store);
  const [, ready, missing, managed, ...unknown] = root.querySelectorAll('.diag-card');
  assert.match(ready.textContent, /凭据状态已就绪.*已验证 \(checked\)/);
  assert.match(missing.textContent, /凭据状态缺失.*缺少本机凭据/);
  assert.match(managed.textContent, /凭据状态由宿主管理/);
  assert.equal(unknown.length, 3);
  for (const card of unknown) assert.match(card.textContent, /凭据状态未报告.*标记验证未报告/);
  assert.doesNotMatch(root.textContent, /unexpected-field-value/);
});

test('protocol inspection updates cells in place and only reports known timing and model information', t => {
  const { root, store, drawer } = inspection(t, { hosts: { local: { connected: true } } });
  store.diagnosticsTab = 'session';
  store.activeKey = 'a';
  const session = {
    host: 'local', sessionId: 'stable-id', rows: [], features: ['changes.summary'],
    model: { provider_id: 'sample', model_id: 'model' },
    telemetry: { active: { requestId: 'request', firstDeltaAt: 140, deltaCount: 1 } },
  };
  store.sessions.set('a', session);
  drawer.render(store);
  const identity = root.querySelectorAll('dd')[1];
  const row = root.querySelector('tbody').children[0];
  assert.equal(identity.textContent, 'stable-id');
  assert.match(root.textContent, /sample \/ model/);
  assert.match(root.textContent, /changes=true/);
  assert.doesNotMatch(root.textContent, /effective|NaN/);
  assert.equal(row.children[2].textContent, '—');
  session.telemetry.active.submitAt = 0;
  session.telemetry.active.deltaCount = 8;
  session.capabilities = { operations: { 'changes.summary': { enabled: false } } };
  session.queue = [{ id: 'next' }];
  drawer.render(store);
  assert.equal(identity, root.querySelectorAll('dd')[1]);
  assert.equal(row, root.querySelector('tbody').children[0]);
  assert.equal(row.children[2].textContent, '140 ms');
  assert.equal(row.children[3].textContent, '8');
  assert.match(root.textContent, /changes=false/);
  assert.match(root.textContent, /active=1/);
  session.telemetry.active.submitAt = 141;
  drawer.render(store);
  assert.equal(row.children[2].textContent, '—');
  session.telemetry = { recent: [] };
  drawer.render(store);
  assert.equal(root.querySelector('tbody').children.length, 0);
  assert.equal(root.querySelector('.diag-table-wrap').parentNode.hidden, true);
});

test('gap inspection reports the total, bounds recent details and clears them on session changes', t => {
  const { root, store, drawer } = inspection(t, { hosts: {} });
  store.diagnosticsTab = 'session';
  store.activeKey = 'one';
  const rows = Array.from({ length: 104 }, (_, i) => ({ kind: 'gap', cursor: String(i), code: 'missing-' + i }));
  store.sessions.set('one', { sessionId: 'id-one', rows });
  drawer.render(store);
  assert.equal(root.querySelector('.diag-gap-list').children.length, 20);
  assert.match(root.textContent, /共 104 条，显示最近 20 条/);
  assert.match(root.querySelector('.diag-gap-list').firstElementChild.textContent, /missing-103/);
  assert.doesNotMatch(root.textContent, /missing-83/);
  const list = root.querySelector('.diag-gap-list');
  store.sessions.get('one').rows = [{ kind: 'gap', code: 'unavailable' }];
  drawer.render(store);
  assert.equal(list.children.length, 1);
  assert.match(list.textContent, /unavailable/);
  store.activeKey = 'two';
  store.sessions.set('two', { sessionId: 'id-two', rows: [] });
  drawer.render(store);
  assert.match(root.textContent, /id-two/);
  assert.doesNotMatch(root.textContent, /id-one|unavailable/);
  assert.equal(root.querySelector('.diag-gap-list').parentNode.hidden, true);
});

test('launcher only falls back to a local default for hosts that report local credential status', t => {
  const { root } = useFakeDom(t);
  const store = createStore();
  store.sseConnected = true;
  store.newWorkspaceKey = 'path:/project';
  store.status = {
    ready: true, model: 'local-default', connections: { installations: [{ agent: 'orbit', connected: true }] },
    agents: { orbit: { connected: true }, unknown: { connected: true },
      local: { connected: true, credentials: true }, named: { connected: true, catalogModel: 'host-model' } },
  };
  store.catalog = { workspaces: Object.keys(store.status.agents).map(host => ({
    host, workspaceId: host, path: '/project', canCreate: true,
  })) };
  const launcher = createSessionLauncher({});
  root.append(launcher.root);
  launcher.render(store);
  const choice = host => root.querySelector('.launch-host[data-host="' + host + '"]');
  for (const host of ['orbit', 'unknown']) {
    assert.doesNotMatch(choice(host).textContent, /local-default/);
    assert.equal(choice(host).getAttribute('title'), host.toUpperCase());
  }
  assert.equal(choice('local').getAttribute('title'), 'local-default');
  assert.equal(choice('named').getAttribute('title'), 'host-model');
});
