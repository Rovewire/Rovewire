import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentConnectionStore, AgentConnectionsView } from './agent-connections.js';
import { useFakeDom } from './test-dom.mjs';
import { createQuickSettings, createSettingsView, connectionSummary } from './settings-view.js';
import { workbenchHint } from './state.js';
import { applyAppearance, currentAppearance, defaultAppearance, encodeTheme, maxThemeBytes } from './theme.js';

function settings(t, layout = 'compact') {
  const { root: shell, doc } = useFakeDom(t);
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => new EventTarget() });
  doc.documentElement = doc.createElement('html');
  applyAppearance('system', defaultAppearance);
  shell.id = 'app-shell';
  shell.dataset.layout = layout;
  const root = doc.createElement('section');
  shell.append(root);
  const store = {
    settingsOpen: true, sseConnected: true, inbox: [], theme: 'system',
    status: { ready: true, agents: {}, gateway: { state: 'ready' } },
  };
  const actions = [];
  const connectionView = new AgentConnectionsView({
    update(data) { this.data = data; this.render(); },
    act(action, id) {
      actions.push(['connection', action, id]);
      return true;
    },
  });
  const callbacks = {
    connectionView,
    onSettingsNavigate: page => actions.push(['page', page]),
    onBack: exit => actions.push(['back', exit]),
    onDiagnostics: (...args) => actions.push(['diagnostics', ...args]),
    onOpenSettings: () => actions.push(['settings']),
    onSettingsDiagnostics: () => actions.push(['diagnostics']),
    onDirectory: (...args) => actions.push(['directory', ...args]),
    onShutdown: () => actions.push(['shutdown']),
    onThemeChange(mode) { store.theme = mode; applyAppearance(mode); },
  };
  const view = createSettingsView(root, callbacks);
  view.render(store);
  const find = selector => root.querySelector(selector);
  function search(query, isComposing = false) {
    const input = find('.settings-search input');
    input.value = query;
    input.dispatchEvent({ type: 'input', isComposing });
    return input;
  }
  return { doc, shell, root, view, find, search, store, callbacks, actions };
}

test('settings drill-in preserves search, focus and scroll through status changes and breakpoints', t => {
  const { root, doc, shell, store, view, find, search, actions } = settings(t);
  const nav = find('.settings-nav');
  const detail = find('.settings-detail-pane');
  assert.equal(view.page, null);
  assert.equal(detail.inert, true);
  assert.equal(nav.inert, false);
  const input = search('正文', true);
  assert.equal(find('.settings-result'), null);
  input.dispatchEvent({ type: 'compositionend' });
  const result = find('.settings-result');
  assert.ok(result.textContent.includes('对话正文宽度'));
  const list = result.parentElement;
  list.scrollTop = 57;
  result.click();
  const page = find('#settings-appearance');
  const row = find('#setting-appearance-width');
  assert.equal(doc.activeElement, row);
  assert.equal(detail.inert, false);
  assert.equal(nav.inert, true);
  assert.equal(view.page, 'appearance');
  assert.deepEqual(actions, [['page', 'appearance']]);
  page.scrollTop = 301;
  shell.dataset.layout = 'wide';
  view.render(store);
  assert.equal(nav.inert, false);
  assert.equal(detail.inert, false);
  assert.equal(page.hidden, false);
  shell.dataset.layout = 'compact';
  view.render(store);
  assert.equal(root.querySelector('#settings-appearance'), page);
  assert.equal(page.scrollTop, 301);
  assert.equal(view.back(), true);
  assert.equal(nav.inert, false);
  assert.equal(detail.inert, true);
  assert.equal(list.scrollTop, 57);
  assert.equal(input.value, '正文');
  assert.equal(doc.activeElement, result);
  assert.equal(view.back(), false);
  view.navigate('appearance');
  assert.equal(view.page, 'appearance');
  assert.equal(page.scrollTop, 301);
  assert.deepEqual(actions, [['page', 'appearance']]);
  find('.settings-up').click();
  assert.deepEqual(actions.at(-1), ['back', undefined]);
  view.navigate(null);
  find('.settings-back').click();
  assert.deepEqual(actions.at(-1), ['back', { exit: true }]);
});

test('device information stays in General and search tracks the current environment', t => {
  const { doc, find, view, store, search } = settings(t, 'wide');
  store.catalog = {};
  for (const [source, display] of [
    ['本机 · linux', '本机 · Linux'], ['本机 · win32', '本机 · Windows'], ['本机 · darwin', '本机 · macOS'],
    ['android', 'Android'], ['远端 · linux', '远端 · linux'], ['本机 · linux / guest', '本机 · linux / guest'],
    ['本机 · OtherOS', '本机 · OtherOS'],
  ]) {
    store.catalog.environment = source;
    view.render(store);
    assert.equal(find('#setting-general-diagnostics .setting-note').textContent, display);
    assert.equal(store.catalog.environment, source);
  }
  store.catalog.environment = '本机 · win32';
  view.render(store);
  search('设备 Windows');
  const result = find('.settings-result');
  assert.match(result.textContent, /连接与诊断/);
  result.click();
  assert.equal(doc.activeElement, find('#setting-general-diagnostics'));
  store.catalog = null;
  store.status.environment = '本机 · darwin';
  view.render(store);
  assert.equal(find('.settings-result'), null);
  assert.equal(find('#setting-general-diagnostics .setting-note').textContent, '本机 · macOS');
  search('macOS');
  assert.match(find('.settings-result').textContent, /连接与诊断/);
  delete store.status.environment;
  view.render(store);
  assert.equal(find('.settings-result'), null);
  assert.equal(find('#setting-general-diagnostics .setting-note').textContent, '检查运行环境和会话状态。');
});

test('settings filter real capabilities, refresh search and route each desktop action', t => {
  const { find, store, search, actions, view, callbacks } = settings(t, 'wide');
  assert.equal(find('#sidebar-diag-btn').textContent, '暂无 Agent');
  find('#sidebar-diag-btn').click();
  find('#settings-files-btn').click();
  assert.deepEqual(actions, [['diagnostics', 'overview', 'sidebar-diag-btn'], ['diagnostics', 'files', 'settings-files-btn']]);
  search('适配器更新');
  assert.equal(find('.settings-result'), null);
  assert.equal(find('[data-page="workspaces"]').hidden, true);
  store.status.connections = { directories: [{ id: 'one', path: '/project' }] };
  view.render(store);
  assert.equal(find('.settings-result'), null);
  assert.equal(find('[data-page="workspaces"]').hidden, false);
  store.status.connections.adapters = { rows: [{ id: 'custom', label: 'Custom', latest: '1.1', available: true }] };
  const { connectionView } = callbacks;
  connectionView.sync(store.status);
  view.render(store);
  find('.settings-result').click();
  assert.equal(view.page, 'adapters');
  assert.equal(actions.some(([, action]) => action === 'check-updates'), true);
  assert.equal(find('#settings-adapters .agent-copy strong').textContent, 'Custom');
  find('#settings-adapters [data-focus="updatecustom"]').click();
  assert.deepEqual(actions.at(-1), ['connection', 'update', 'custom']);
  delete store.status.connections.adapters;
  view.render(store);
  assert.equal(find('.settings-result'), null);
  search('');
  find('[data-page="workspaces"]').click();
  const remove = find('.authorized-directories button');
  remove.click();
  assert.deepEqual(actions.at(-1), ['directory', 'remove', 'one']);
  store.status.connections.directories = [{ id: 'one', path: '/project' }];
  view.render(store);
  assert.equal(remove, find('.authorized-directories button'));
  store.updatingWorkspaces = true;
  view.render(store);
  assert.equal(remove, find('.authorized-directories button'));
  assert.equal(remove.disabled, true);
  assert.equal(find('#setting-workspaces-add button').disabled, true);
  store.updatingWorkspaces = false;
  store.status.connections.directories = [{ id: 'two', path: '/new', offline: true }];
  view.render(store);
  assert.equal(find('.authorized-directories .setting-state').textContent, '离线');
  find('.authorized-directories button').click();
  assert.deepEqual(actions.at(-1), ['directory', 'remove', 'two']);
  delete store.status.connections;
  view.render(store);
  assert.equal(view.page, null);
  assert.equal(find('#settings-general').hidden, false);
  assert.equal(find('[data-page="workspaces"]').hidden, true);
});

test('LAN pairing belongs to the full workbench settings and follows the service capability', t => {
  const { store, callbacks, view, find, search, actions } = settings(t);
  const link = find('[data-page="pairing"]');
  const group = link.closest('.settings-nav-group');
  assert.equal(group.querySelector('h2').textContent, '工作台');
  assert.equal(link.hidden, true);
  search('局域网');
  assert.equal(find('.settings-result'), null);
  store.status.lan = { local: { id: 'desktop', name: '本机', platform: 'win32' } };
  view.render(store);
  assert.equal(link.hidden, true);
  callbacks.onPairing = input => actions.push(input);
  view.render(store);
  assert.equal(link.hidden, false);
  assert.equal(find('.settings-result').textContent, '配对与连接');
  find('.settings-result').click();
  assert.equal(view.page, 'pairing');
  assert.deepEqual(actions, [['page', 'pairing']]);
  const quick = createQuickSettings(callbacks);
  assert.doesNotMatch(quick.panel.textContent, /配对/);
  delete store.status.lan;
  view.render(store);
  assert.equal(view.page, null);
  assert.equal(link.hidden, true);
  assert.equal(find('.settings-result'), null);
});

test('leaving pairing drops temporary credentials across compact back, settings exit and lost capability', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  const { store, view, callbacks, find, search, shell } = settings(t);
  const local = { id: 'host', name: '本机', platform: 'linux' };
  const invite = { code: 'aB12eF34Gh56iJ78', qr: ['10', '01'], expiresAt: Date.now() + 180000 };
  const calls = [];
  callbacks.onPairing = async ({ action }) => {
    calls.push(action);
    return { local, invite };
  };
  store.status.lan = { local };
  view.render(store);
  search('二维码');
  find('.settings-result').click();
  assert.equal(view.page, 'pairing');
  const display = find('#setting-pairing-invite button');
  for (const leave of [
    () => view.back(),
    () => { shell.dataset.layout = 'wide'; view.navigate('general'); },
    () => { store.settingsOpen = false; view.render(store); },
    () => { delete store.status.lan; view.render(store); },
  ]) {
    store.settingsOpen = true;
    view.render(store);
    view.navigate('pairing');
    assert.equal(find('.pairing-code'), null);
    display.click();
    await Promise.resolve();
    assert.ok(find('.pairing-credentials'));
    search(invite.code);
    assert.equal(find('.settings-result'), null);
    search('');
    store.status = { ...store.status, lan: { local } };
    view.render(store);
    assert.ok(find('.pairing-credentials'));
    leave();
    assert.equal(find('.pairing-code'), null);
    assert.equal(find('.pairing-qr'), null);
    t.mock.timers.tick(1000);
    assert.deepEqual(calls.splice(0), ['invite', 'cancel']);
  }
});

test('appearance controls apply values, save a snapshot, reset and restore both palettes', t => {
  const { view, find, root } = settings(t, 'wide');
  view.navigate('appearance');
  function change(selector, value) {
    const element = find(selector);
    element.value = value;
    element.dispatchEvent({ type: 'change' });
    return element;
  }
  change('#setting-appearance-width select', '920');
  change('#setting-appearance-accent input[type="text"]', 'a423f1');
  assert.equal(currentAppearance().prefs.width, 920);
  assert.equal(currentAppearance().prefs.light.accent, '#a423f1');
  find('#setting-appearance-mode input[value="dark"]').dispatchEvent({ type: 'change' });
  const field = change('#setting-appearance-accent input[type="text"]', '#05218f');
  assert.equal(currentAppearance().prefs.dark.accent, '#05218f');
  change('#setting-appearance-accent input[type="text"]', 'invalid');
  assert.equal(field.value, '#05218f');
  const [restore, save] = root.querySelectorAll('#setting-appearance-snapshot button');
  assert.equal(restore.disabled, true);
  save.click();
  assert.equal(restore.disabled, false);
  find('#setting-appearance-reset button').click();
  assert.deepEqual(currentAppearance().prefs, defaultAppearance);
  assert.equal(currentAppearance().mode, 'system');
  restore.click();
  assert.equal(currentAppearance().mode, 'dark');
  assert.equal(currentAppearance().prefs.light.accent, '#a423f1');
  assert.equal(currentAppearance().prefs.dark.accent, '#05218f');
  assert.equal(find('#setting-appearance-width select').value, 920);
});

test('file import refuses oversized or invalid themes without applying partial updates', async t => {
  const { find, view } = settings(t);
  view.navigate('appearance');
  const picker = find('#setting-appearance-transfer input');
  let reads = 0;
  async function choose(size, text) {
    const promise = Promise.resolve(text);
    picker.files = [{ size, text: () => { reads++; return promise; } }];
    picker.dispatchEvent({ type: 'change' });
    await promise;
  }
  await choose(maxThemeBytes + 1, 'invalid');
  assert.equal(reads, 0);
  await choose(100, encodeTheme('dark', { ...defaultAppearance, size: 120 }));
  assert.equal(currentAppearance().mode, 'system');
  assert.deepEqual(currentAppearance().prefs, defaultAppearance);
  await choose(300, encodeTheme('dark', { ...defaultAppearance, preset: 'tide' }));
  assert.equal(currentAppearance().mode, 'dark');
  assert.equal(currentAppearance().prefs.preset, 'tide');
});

test('file errors stay next to the import button and a retry keeps keyboard focus', async t => {
  const { view, doc, find } = settings(t);
  view.navigate('appearance');
  const row = find('#setting-appearance-transfer');
  const picker = row.querySelector('input');
  const open = row.querySelector('button');
  const feedback = row.querySelector('[role="status"]');
  assert.equal(open.getAttribute('aria-describedby'), feedback.id);
  const scroll = t.mock.method(row, 'scrollIntoView');
  open.focus();
  const read = Promise.withResolvers();
  picker.files = [{ size: 10, text: () => read.promise }];
  picker.dispatchEvent({ type: 'change' });
  assert.equal(open.getAttribute('aria-busy'), 'true');
  assert.ok(!open.disabled);
  read.reject(new Error('unreadable'));
  await assert.rejects(read.promise);
  assert.equal(doc.activeElement, open);
  assert.match(feedback.textContent, /无法读取/);
  assert.equal(feedback.classList.contains('is-error'), true);
  assert.equal(scroll.mock.callCount(), 1);
  assert.equal(open.getAttribute('aria-busy'), null);
  const retry = Promise.resolve(encodeTheme('dark', defaultAppearance));
  picker.files = [{ size: 128, text: () => retry }];
  picker.dispatchEvent({ type: 'change' });
  await retry;
  assert.match(feedback.textContent, /已导入/);
  assert.equal(feedback.classList.contains('is-error'), false);
  assert.equal(doc.activeElement, open);
});

test('a late theme file cannot override a reset, a different page or a more recent import', async t => {
  const { view, find } = settings(t);
  view.navigate('appearance');
  const picker = find('#setting-appearance-transfer input');
  const content = encodeTheme('dark', { ...defaultAppearance, preset: 'tide' });
  const read = () => {
    const pending = Promise.withResolvers();
    picker.files = [{ size: 512, text: () => pending.promise }];
    picker.dispatchEvent({ type: 'change' });
    return pending;
  };
  for (const cancel of [() => find('#setting-appearance-reset button').click(),
    () => { view.back(); view.navigate('appearance'); }]) {
    const file = read();
    cancel();
    file.resolve(content);
    await file.promise;
    assert.equal(currentAppearance().mode, 'system');
    assert.deepEqual(currentAppearance().prefs, defaultAppearance);
  }
  const old = read();
  const fresh = read();
  fresh.resolve(encodeTheme('light', defaultAppearance));
  await fresh.promise;
  old.reject(new Error('unreadable'));
  await assert.rejects(old.promise);
  assert.equal(currentAppearance().mode, 'light');
  assert.match(find('#setting-appearance-transfer .setting-note').textContent, /已导入/);
});

test('Escape cancels only a pending color edit and then bubbles to navigation', t => {
  const { view, find } = settings(t);
  view.navigate('appearance');
  const hex = find('#setting-appearance-accent input[type="text"]');
  hex.focus();
  const original = hex.value;
  function escape(keyCode = 27) {
    const result = [];
    hex.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode,
      preventDefault: () => result.push('prevented'), stopPropagation: () => result.push('stopped') });
    return result;
  }
  hex.value = '#213456';
  assert.deepEqual(escape(229), []);
  assert.equal(hex.value, '#213456');
  assert.deepEqual(escape(), ['prevented', 'stopped']);
  assert.equal(hex.value, original);
  assert.deepEqual(escape(), []);
  assert.equal(currentAppearance().wanted.accent, original);
});

test('quick settings keeps diagnostics and preferences separate from connection management', t => {
  const { store, callbacks, actions } = settings(t);
  const quick = createQuickSettings(callbacks);
  store.status.connections = { adapters: { rows: [] } };
  store.status.agents = { sample: { label: 'Sample', connected: true } };
  quick.render(store);
  assert.equal(connectionSummary(store), '1/1 已连接');
  const buttons = quick.panel.querySelectorAll('.quick-setting');
  assert.deepEqual(buttons.map(b => b.textContent), ['连接与诊断', '全部设置']);
  for (const button of buttons) button.click();
  assert.deepEqual(actions, [['diagnostics'], ['settings']]);
  store.sseConnected = false;
  quick.render(store);
  assert.equal(connectionSummary(store), '正在重连');
  store.status.gateway.state = 'error';
  assert.equal(connectionSummary(store), '本机服务不可用');
  store.status.workbench = { state: 'ready' };
  assert.ok(workbenchHint(store.status).startsWith(connectionSummary(store)));
  store.status.gateway.state = 'starting';
  assert.equal(workbenchHint(store.status), '正在连接本机服务…');
});

test('keyboard search navigates results and escapes search before leaving settings', t => {
  const { view, find, root, doc, search, actions } = settings(t, 'wide');
  view.focusSearch();
  const input = search('字体');
  const nav = find('.settings-nav');
  const results = root.querySelectorAll('.settings-result');
  assert.ok(results.length >= 2);
  function press(key) {
    nav.dispatchEvent({ type: 'keydown', key, target: doc.activeElement });
  }
  press('ArrowDown');
  assert.equal(doc.activeElement, results[0]);
  press('ArrowDown');
  assert.equal(doc.activeElement, results[1]);
  press('ArrowUp');
  assert.equal(doc.activeElement, results[0]);
  press('Escape');
  assert.equal(input.value, '');
  assert.equal(doc.activeElement, input);
  assert.equal(view.page, null);
  assert.deepEqual(actions, []);
});

test('returning from a closed workspace resets the menu without replacing pages', t => {
  const { view, find, store, search } = settings(t, 'wide');
  const general = find('#settings-general');
  const appearance = find('#settings-appearance');
  view.navigate('appearance');
  const query = search('字号');
  store.settingsOpen = false;
  view.render(store);
  assert.equal(view.page, null);
  store.settingsOpen = true;
  view.render(store);
  assert.equal(query.value, '');
  assert.equal(find('#settings-general'), general);
  assert.equal(general.hidden, false);
  assert.equal(appearance.hidden, true);
  assert.equal(find('[data-page="general"]').getAttribute('aria-current'), 'page');
});

test('search follows the available actions on the selected installation', t => {
  const { store, callbacks, view, search, find } = settings(t);
  const current = { id: 'one', label: 'Kilo', agent: 'kilo', enabled: true, selected: true };
  const adapter = { id: 'kilo', current: '2.0', rollback: '1.0' };
  const update = (row, versions) => {
    store.status.connections = { installations: [row], adapters: { configured: false, rows: [versions] } };
    callbacks.connectionView.sync(store.status);
    view.render(store);
  };
  update(current, adapter);
  search('停用');
  assert.equal(find('.settings-result').textContent, 'Agent 与连接');
  search('启用');
  assert.equal(find('.settings-result'), null);
  update({ ...current, enabled: false }, adapter);
  assert.equal(find('.settings-result').textContent, 'Agent 与连接');
  search('回滚');
  assert.equal(find('.settings-result').textContent, '适配器更新');
  update(current, { ...adapter, rollback: undefined });
  assert.equal(find('.settings-result'), null);
  search('移除适配器');
  assert.equal(find('.settings-result').textContent, '适配器更新');
  update({ id: current.id, agent: current.agent }, adapter);
  assert.equal(find('.settings-result'), null);
});

test('connection pages start on demand, stay offline-safe and detach while hidden', t => {
  const { doc, find, view, store, actions, callbacks, search } = settings(t);
  const { connectionView } = callbacks;
  const candidate = { id: 'tool', agent: 'orb', label: 'Orbit', path: '/tools/bin/orbit' };
  store.status.connections = {
    installations: [candidate], directories: [{ id: 'w', path: '/project' }],
    adapters: { configured: false, rows: [{ id: 'orb', current: '1.0' }] },
  };
  connectionView.sync(store.status);
  view.render(store);
  assert.equal(find('#settings-agents .agent-list'), null);
  assert.equal(find('.authorized-directories button'), null);
  assert.deepEqual(actions, []);
  search('离线导入');
  find('.settings-result').click();
  assert.equal(view.page, 'agents');
  assert.equal(find('#settings-agents .agent-path').textContent, candidate.path);
  assert.equal(find('#settings-agents .agent-copy strong').textContent, 'Orbit');
  const button = action => find('#settings-agents [data-focus="' + action + 'tool"]');
  button('connect').click();
  button('offline').click();
  assert.deepEqual(actions.slice(-2), [['connection', 'connect', 'tool'], ['connection', 'offline', 'tool']]);
  view.render(store);
  assert.equal(actions.filter(([, action]) => action === 'scan').length, 1);
  button('ignore').focus();
  connectionView.model.update({ ...store.status.connections, scanning: true });
  assert.equal(doc.activeElement, button('ignore'));
  connectionView.model.update({ ...store.status.connections, installations: [{ ...candidate, phase: 'wait_confirmation' }] });
  button('confirm').click();
  button('cancel').click();
  assert.deepEqual(actions.slice(-2), [['connection', 'confirm', 'tool'], ['connection', 'cancel', 'tool']]);
  store.sseConnected = false;
  view.render(store);
  assert.equal(button('confirm').disabled, true);
  assert.equal(button('cancel').disabled, true);
  assert.match(find('#settings-agents').textContent, /连接已断开/);
  view.back();
  assert.equal(connectionView.panel, null);
  const list = find('#settings-agents .agent-list');
  store.sseConnected = true;
  connectionView.model.update(store.status.connections);
  assert.equal(find('#settings-agents .agent-list'), list);
  view.navigate('adapters');
  assert.equal(find('#settings-adapters .agent-copy strong').textContent, 'Orbit');
  assert.equal(actions.some(([, action]) => action === 'check-updates'), false);
  store.settingsOpen = false;
  view.render(store);
  assert.equal(connectionView.panel, null);
});

test('onboarding and standalone management still work without an active settings page', async t => {
  const { store, actions, callbacks } = settings(t);
  const { connectionView } = callbacks;
  const { dialog } = connectionView;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  store.status.connections = { installations: [], showOnboarding: true };
  connectionView.sync(store.status);
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /稍后配置/);
  assert.deepEqual(actions, [['connection', 'scan', undefined]]);
  await connectionView.close();
  assert.equal(dialog.open, false);
  assert.deepEqual(actions.at(-1), ['connection', 'later', undefined]);
  connectionView.sync({ ...store.status, connections: { ...store.status.connections } });
  assert.equal(dialog.open, false);
  connectionView.open();
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /手动添加/);
  connectionView.model.update({ installations: [{ id: 'manual', agent: 'orb', label: 'Orbit' }] });
  const connect = dialog.querySelector('[data-focus="connectmanual"]');
  assert.equal(connect.textContent, '连接');
  connect.click();
  assert.deepEqual(actions.at(-1), ['connection', 'connect', 'manual']);
  await connectionView.close();
  assert.equal(dialog.open, false);
  assert.deepEqual(actions.at(-1), ['connection', 'connect', 'manual']);
});

test('read-only gateways show host status without offering unsupported connection actions', t => {
  const { view, store, find, search, actions } = settings(t, 'wide');
  store.status.agents = { cloud: { label: 'Cloud', version: '1.0', connected: true } };
  view.render(store);
  view.navigate('agents');
  assert.match(find('#settings-agents .setting-agent').textContent, /Cloud1.0已连接/);
  assert.equal(find('#settings-agents .agent-tools'), null);
  assert.equal(find('[data-page="adapters"]').hidden, true);
  search('离线导入');
  assert.equal(find('.settings-result'), null);
  assert.deepEqual(actions, []);
});

test('palette samples follow effective mode and reset only the color scheme being edited', t => {
  const { view, root, find, callbacks } = settings(t, 'wide');
  view.navigate('appearance');
  const swatches = root.querySelectorAll('.theme-palette');
  assert.equal(swatches.length, 6);
  const selected = () => swatches.find(item => item.querySelector('input').checked);
  const canvas = () => selected().querySelector('.theme-sample').style.backgroundColor;
  const choose = (name, value) => {
    const field = find('#setting-appearance-' + name + ' input[type="text"]');
    field.value = value;
    field.dispatchEvent({ type: 'change' });
  };
  const revert = find('.setting-palette-colors h2 button');
  assert.equal(revert.disabled, true);
  assert.equal(canvas(), '#ffffff');
  choose('background', '#f3f2f1');
  assert.equal(canvas(), '#f3f2f1');
  assert.equal(find('#setting-appearance-background .setting-swatch').style.backgroundColor, '#f3f2f1');
  assert.equal(revert.disabled, false);
  callbacks.onThemeChange('dark');
  assert.equal(canvas(), '#0d0d0e');
  choose('accent', '#9090ff');
  revert.click();
  assert.deepEqual(currentAppearance().prefs.dark, {});
  assert.equal(currentAppearance().prefs.light.background, '#f3f2f1');
  view.navigate('general');
  callbacks.onThemeChange('light');
  assert.equal(canvas(), '#0d0d0e');
  view.navigate('appearance');
  assert.equal(canvas(), '#f3f2f1');
  find('.theme-palette input[value="neutral"]').dispatchEvent({ type: 'change' });
  assert.equal(canvas(), '#fcfcfc');
  assert.deepEqual(currentAppearance().prefs.light, {});
});

test('an old connection result cannot replace installations or errors after a service restart', async t => {
  useFakeDom(t);
  let resolve, reject, refreshes = 0;
  const model = new AgentConnectionStore({
    connections: () => new Promise((yes, no) => { resolve = yes; reject = no; }),
  }, () => { refreshes++; });
  const view = new AgentConnectionsView(model);
  const first = { installations: [{ id: 'one', label: 'First' }] };
  const second = { installations: [{ id: 'two', label: 'Second' }] };
  view.sync({ ready: true, instance: 'first', connections: first });
  const importJob = model.act('offline', 'one');
  view.sync({ ready: true, instance: 'second', connections: second });
  resolve({ connections: first });
  assert.equal(await importJob, false);
  assert.equal(model.data, second);
  assert.equal(refreshes, 0);
  const scan = model.act('scan');
  view.sync({ ready: true, instance: 'third', connections: first });
  reject({ code: 'timeout' });
  assert.equal(await scan, false);
  assert.equal(model.error, '');
  assert.equal(model.data, first);
  const connect = model.act('connect', 'one');
  resolve({ connections: first });
  assert.equal(await connect, true);
  assert.equal(refreshes, 1);
});

test('a reconnecting settings page gates service changes but leaves diagnostics and local preferences usable', t => {
  const { view, callbacks, store, find, actions } = settings(t, 'wide');
  const { connectionView } = callbacks;
  store.status.connections = { installations: [], directories: [{ id: 'one', path: '/project' }] };
  connectionView.model.sessionReady = false;
  connectionView.sync(store.status);
  view.render(store);
  assert.equal(find('#shutdown-btn').disabled, true);
  assert.ok(!find('#sidebar-diag-btn').disabled);
  assert.ok(!find('#setting-general-grouping select').disabled);
  view.navigate('workspaces');
  const remove = find('.authorized-directories button');
  const add = find('#setting-workspaces-add button');
  assert.equal(remove.disabled, true);
  assert.equal(add.disabled, true);
  remove.click();
  add.click();
  assert.deepEqual(actions, []);
  connectionView.model.sessionReady = true;
  connectionView.sync(store.status);
  view.render(store);
  assert.equal(remove.disabled, false);
  assert.equal(add.disabled, false);
  assert.equal(find('#shutdown-btn').disabled, false);
});
