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
