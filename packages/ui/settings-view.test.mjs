import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { createQuickSettings, createSettingsView, connectionSummary } from './settings-view.js';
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
  const callbacks = {
    onSettingsNavigate: page => actions.push(['page', page]),
    onBack: exit => actions.push(['back', exit]),
    onDiagnostics: (...args) => actions.push(['diagnostics', ...args]),
    onConnections: () => actions.push(['connections']),
    onAdapterUpdates: () => actions.push(['updates']),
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

test('settings filter real capabilities, refresh search and route each desktop action', t => {
  const { find, store, search, actions, view } = settings(t, 'wide');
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
  store.status.connections.adapters = { rows: [{ available: true }] };
  view.render(store);
  find('.settings-result').click();
  assert.equal(view.page, 'agents');
  find('#setting-agents-updates button').click();
  assert.deepEqual(actions.at(-1), ['updates']);
  delete store.status.connections.adapters;
  view.render(store);
  assert.equal(find('.settings-result'), null);
  search('');
  find('[data-page="workspaces"]').click();
  const remove = find('.authorized-directories button');
  remove.click();
  assert.deepEqual(actions.at(-1), ['directory', 'remove', 'one']);
  store.updatingWorkspaces = true;
  view.render(store);
  assert.equal(remove, find('.authorized-directories button'));
  assert.equal(remove.disabled, true);
  assert.equal(find('#setting-workspaces-add button').disabled, true);
  delete store.status.connections;
  view.render(store);
  assert.equal(view.page, null);
  assert.equal(find('#settings-general').hidden, false);
  assert.equal(find('[data-page="workspaces"]').hidden, true);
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
  const { find } = settings(t);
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

test('quick actions and diagnostic status follow connection state', t => {
  const { store, callbacks, actions } = settings(t);
  const quick = createQuickSettings(callbacks);
  const [manage, update] = quick.panel.querySelectorAll('.quick-setting');
  quick.render(store);
  assert.equal(manage.hidden, true);
  assert.equal(update.hidden, true);
  store.status.connections = { adapters: { rows: [] } };
  store.status.agents = { sample: { label: 'Sample', connected: true } };
  quick.render(store);
  assert.equal(connectionSummary(store), '1/1 已连接');
  assert.equal(manage.hidden, false);
  assert.equal(update.hidden, false);
  manage.click();
  update.click();
  assert.deepEqual(actions, [['connections'], ['updates']]);
  store.sseConnected = false;
  quick.render(store);
  assert.equal(manage.disabled, true);
  assert.equal(update.disabled, true);
  assert.equal(connectionSummary(store), '正在重连');
  store.status.gateway.state = 'error';
  assert.equal(connectionSummary(store), '网关不可用');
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
