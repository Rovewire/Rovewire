import test from 'node:test';
import assert from 'node:assert/strict';
import { useFakeDom } from './test-dom.mjs';
import { layoutFor } from './workbench-layout.js';
import { createWorkPanel } from './work-panel.js';
import { workspaceScope, workspaceFilesProvider, previewFormat } from './workspace-view.js';
import { createHttpTransport } from './transport.js';

function ready() {
  const session = { key: 'bound', bindingId: 'bound', sessionId: 'thread', workspaceId: 'project',
    host: 'a', hostRef: 'installation', mode: 'read', capabilities: { files: true } };
  const mount = { ...session, canBrowseFiles: true, canRead: true, path: '/examples/project' };
  const host = { hostRef: 'installation', connected: true };
  const directory = { id: 'project', path: mount.path };
  const status = { ready: true, instance: 'app', agents: { a: host }, connections: { directories: [directory] } };
  const store = { activeKey: 'bound', bindingReady: true, sseConnected: true,
    sessions: new Map([['bound', session]]), catalog: { workspaces: [mount] }, status };
  return { store, host, session, mount, directory };
}

test('the file tool requires an advertised grant for the live installation, path and binding', () => {
  const { store } = ready();
  assert.deepEqual(workspaceScope(store).target,
    { key: 'bound', sessionId: 'thread', hostRef: 'installation', workspaceId: 'project' });
  assert.equal(workspaceFilesProvider({ sessionReady: false }).resolve(store), false);
  for (const alter of [
    f => f.store.sseConnected = false, f => f.store.bindingReady = false, f => f.store.selectingSession = true,
    f => f.session.bindingId = 'wrong', f => delete f.session.sessionId, f => f.host.connected = false,
    f => delete f.mount.canBrowseFiles, f => f.mount.canRead = false, f => f.mount.hostRef = 'new-install',
    f => f.directory.offline = true, f => f.directory.path = '/replacement', f => f.host.hostRef = 'new-install',
    f => f.store.status.instance = '', f => f.store.status.gateway = { state: 'offline' },
  ]) {
    const fixture = ready();
    alter(fixture);
    assert.equal(workspaceScope(fixture.store), undefined, String(alter));
  }
});

test('only bounded complete markdown renders, and executable document types remain source', () => {
  for (const path of ['test.svg', 'page.html', 'x.js', 'about.md.js', 'data.xml']) {
    assert.equal(previewFormat({ path, kind: 'text', content: '<script></script>' }), 'source');
  }
  const doc = { path: 'docs/Guide.MD', kind: 'text', content: '## Heading' };
  assert.equal(previewFormat(doc), 'markdown');
  assert.equal(previewFormat({ ...doc, truncated: true }), 'source');
  assert.equal(previewFormat({ ...doc, content: '# x\n'.repeat(2000) }), 'source');
  assert.equal(previewFormat({ ...doc, content: '*'.repeat(132000) }), 'unavailable');
  assert.equal(previewFormat({ ...doc, kind: 'image', mime: 'image/svg+xml', size: 12 }), 'unavailable');
  assert.equal(previewFormat({ kind: 'binary', path: 'test.png' }), 'unavailable');
});

test('a source preview colors short code and keeps raw markup and long logs as literal text', async t => {
  const { root } = useFakeDom(t);
  const files = new Map([
    ['main.mjs', 'export const x = "<b>hello</b>"\n'],
    ['notes.html', '<img src="demo.png" />'],
    ['large.ts', 'const x = "x";\n'.repeat(7900)],
    ['single.ts', 'const title = "' + 'x'.repeat(16000) + '"'],
    ['many.ts', 'let a;\n'.repeat(500)],
  ]);
  const provider = workspaceFilesProvider({
    async readWorkspace(target, { path, action }) {
      if (action === 'list') return { entries: [] };
      const content = files.get(path);
      return { path, kind: 'text', content, size: content.length };
    },
  });
  const view = provider.create({ label: 'project' }, {});
  root.append(view.element);
  t.after(view.destroy);
  for (const [path, text] of files) {
    view.select(path, {});
    await new Promise(resolve => setImmediate(resolve));
    const code = root.querySelector('.preview-source code');
    assert.equal(code.textContent, text);
    if (path === 'main.mjs') {
      assert.equal(code.querySelector('.md-token-keyword').textContent, 'export');
      assert.equal(code.querySelector('.md-token-string').textContent, '"<b>hello</b>"');
      assert.equal(code.querySelector('b'), null);
    } else assert.equal(code.firstElementChild, null);
  }
});

test('source wrapping follows panel width until changed and keeps reading offsets per tab and mode', async t => {
  const { root } = useFakeDom(t);
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(node) {
      if (node.classList.contains('workspace-view')) resize = width => this.callback([{ contentRect: { width } }]);
    }
    disconnect() {}
  };
  const reads = [];
  const provider = workspaceFilesProvider({
    async readWorkspace(target, { path, action }) {
      if (action === 'list') return { entries: [] };
      reads.push(path);
      return { path, kind: 'text', content: 'let a = 1;\n'.repeat(400), size: 4400 };
    },
  });
  const view = provider.create({ label: 'project' }, {});
  root.append(view.element);
  t.after(view.destroy);
  const active = {};
  const open = async (name, state) => {
    view.select(name, state);
    await new Promise(resolve => setImmediate(resolve));
  };
  await open('main.ts', active);
  const wrap = root.querySelector('[aria-label="自动换行"]');
  const pressed = () => wrap.getAttribute('aria-pressed') === 'true';
  const preview = root.querySelector('.workspace-preview');
  const code = preview.querySelector('code');
  assert.ok(!wrap.hidden && !pressed());
  preview.scrollTop = 521;
  preview.scrollLeft = 70;
  resize(375);
  assert.ok(pressed());
  preview.scrollTop = 834;
  wrap.click();
  assert.deepEqual([preview.scrollTop, preview.scrollLeft], [521, 70]);
  wrap.click();
  resize(780);
  assert.ok(pressed());
  assert.equal(preview.scrollTop, 834);
  assert.equal(preview.querySelector('code'), code);
  assert.deepEqual(reads, ['main.ts']);
  const heading = root.querySelector('.preview-path');
  const mixed = '显示设置/مجلد/אב/演示 文件.json';
  await open(mixed, {});
  assert.ok(!pressed());
  assert.equal(heading.title, mixed);
  assert.equal(heading.textContent, mixed);
  assert.equal(heading.tabIndex, 0);
  assert.equal(heading.querySelector('.workspace-prefix').textContent, '显示设置/مجلد/אב/');
  heading.scrollLeft = -76;
  heading.dispatchEvent({ type: 'scroll' });
  assert.ok(heading.classList.contains('is-panned'));
  resize(365);
  assert.equal(heading.scrollLeft, -76);
  resize(780);
  await open('README.md', {});
  assert.equal(heading.textContent, 'README.md');
  assert.equal(heading.scrollLeft, 0);
  assert.equal(heading.classList.contains('is-panned'), false);
  assert.ok(wrap.hidden);
  await open('main.ts', active);
  assert.ok(pressed());
  assert.equal(preview.scrollTop, 834);
});

test('a narrow file picker defers preview reads and restores the same reading position after resume', async t => {
  const { root } = useFakeDom(t);
  let resize, reads = 0, finish;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(node) {
      if (node.classList.contains('workspace-view')) resize = this.callback;
    }
    disconnect() {}
  };
  const provider = workspaceFilesProvider({
    async readWorkspace(target, { path, action }) {
      if (action === 'list') return { entries: [] };
      if (++reads === 2) await new Promise(resolve => { finish = resolve; });
      return { path, kind: 'text', content: 'example', size: 7 };
    },
  });
  const view = provider.create({ label: 'project' }, {});
  root.append(view.element);
  t.after(view.destroy);
  resize([{ contentRect: { width: 380 } }]);
  const state = {};
  view.select('example.md', state);
  await new Promise(resolve => setImmediate(resolve));
  const preview = root.querySelector('.workspace-preview');
  preview.scrollTop = 324;
  assert.equal(view.back(), true);
  view.suspend();
  view.select('example.md', state);
  assert.equal(reads, 1);
  assert.ok(preview.hidden);
  view.select('example.md', state);
  assert.equal(reads, 2);
  assert.equal(view.back(), true);
  preview.scrollTop = 0;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(preview.hidden);
  assert.equal(preview.scrollTop, 0);
  view.select('example.md', state);
  assert.equal(preview.scrollTop, 324);
  assert.equal(reads, 2);
});

test('equal file names show just enough of the parent path and shorten again on close', t => {
  const { root, doc } = useFakeDom(t);
  const { store } = ready();
  const selected = [];
  let open;
  const tool = {
    ...workspaceFilesProvider({ sessionReady: true }),
    create(scope, api) {
      open = api.open;
      return { element: doc.createElement('section'), select(path) { selected.push(path); }, destroy() {} };
    },
  };
  const panel = createWorkPanel(root, [tool], {});
  panel.discover(store);
  panel.render({ panel: 'docked', canSplit: true });
  const details = () => root.querySelectorAll('.work-tab-detail').map(node => node.textContent);
  open('src/index.ts');
  assert.deepEqual(details(), []);
  open('app/src/index.ts');
  open('lib/src/index.ts');
  open('index.ts');
  open('docs/index.ts');
  open('example.ts');
  assert.deepEqual(details(), ['./src', 'app/src', 'lib/src', './', 'docs']);
  const tabs = root.querySelectorAll('.work-tab');
  const close = tabs[1].querySelector('button.icon-only');
  assert.equal(close.getAttribute('aria-label'), '关闭 app/src/index.ts');
  open('lib/src/index.ts');
  assert.equal(root.querySelectorAll('.work-tab').length, 6);
  close.click();
  assert.deepEqual(details(), ['./src', 'lib/src', './', 'docs']);
  tabs[0].querySelector('button.icon-only').click();
  assert.deepEqual(details(), ['src', './', 'docs']);
  tabs[3].querySelector('button.icon-only').click();
  tabs[4].querySelector('button.icon-only').click();
  assert.deepEqual(details(), []);
  assert.deepEqual(selected.slice(-2), ['example.ts', 'lib/src/index.ts']);
  assert.equal(tabs[2].querySelector('[role="tab"]').getAttribute('aria-selected'), 'true');
});

test('a failed grant drops all files and waits for an explicit retry even with a stale catalog', async t => {
  const { root } = useFakeDom(t);
  const { store, mount } = ready();
  const calls = [];
  const provider = workspaceFilesProvider({
    sessionReady: true,
    async readWorkspace(target, { path, action }) {
      calls.push(action);
      if (action === 'list') return { entries: [] };
      if (path === 'later.txt') throw Object.assign(Error(), { code: 'grant_denied' });
      return { path, kind: 'text', content: 'old data', size: 8 };
    },
  });
  let open;
  const panel = createWorkPanel(root, [{ ...provider, create(scope, api) {
    open = api.open;
    return provider.create(scope, api);
  } }], {});
  const render = () => {
    panel.discover(store);
    panel.render({ panel: 'docked', canSplit: true });
  };
  render();
  const stale = open;
  open('earlier.txt');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(root.textContent, /old data/);
  root.querySelector('.workspace-preview').focus();
  open('later.txt');
  await new Promise(resolve => setImmediate(resolve));
  stale('earlier.txt');
  render();
  assert.match(root.textContent, /工作区暂不可用/);
  assert.doesNotMatch(root.textContent, /earlier|later|old data/);
  assert.equal(document.activeElement, root.querySelector('.work-unavailable button'));
  assert.deepEqual(calls, ['list', 'preview', 'preview']);
  root.querySelector('.work-unavailable button').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['list', 'preview', 'preview', 'list']);
  assert.ok(root.querySelector('.workspace-tree'));
  assert.ok(!root.querySelector('.work-unavailable'));
  mount.canBrowseFiles = false;
  assert.equal(panel.discover(store), false);
  assert.ok(!root.querySelector('.workspace-tree'));
});

test('a tool displaces a docked summary without touching either preferred width', () => {
  for (const collapsed of [true, false]) for (const left of [233, 900]) {
    const prefs = { left, collapsed, right: 270, work: 686 };
    for (const width of [320, 360, 390, 768, 780, 781, 834, 980, 1055, 1056, 1280, 1366, 1920, 2560, 3440]) {
      const view = { session: true, useful: true, work: true, floating: true };
      const layout = layoutFor(width, prefs, view);
      assert.ok(['floating', 'closed'].includes(layout.context));
      assert.equal(layout.panel, layout.canSplit ? 'docked' : 'page');
      if (layout.panel === 'docked') {
        assert.equal(layout.context, 'floating');
        assert.ok(width - layout.inset - layout.right >= 480);
        assert.ok(layout.right >= 352);
      } else assert.equal(layout.context, 'closed');
      const expanded = layoutFor(width, prefs, { ...view, expanded: true });
      assert.equal(expanded.panel, 'page');
      assert.equal(expanded.context, 'closed');
    }
    assert.equal(layoutFor(1920, prefs, { session: true, work: true }).right, 686);
    assert.equal(layoutFor(1920, prefs, { session: true, useful: true }).right, 270);
  }
});

test('a registered tool shares the same tabs, reuses a matching target and retires its view on scope loss', t => {
  const { root, doc } = useFakeDom(t);
  root.hidden = true;
  const scope = { first: { key: '1' }, second: { key: '2' } };
  const retired = [], mounted = [], open = {}, invalidate = {};
  const providers = Object.keys(scope).map(id => {
    const icon = () => doc.createElement('svg');
    return {
      id, label: id, icon, resolve: store => store[id],
      describe: target => ({ label: target || 'start', icon }),
      create(value, api) {
        mounted.push(value.key);
        open[id] = api.open;
        invalidate[id] = api.invalidate;
        const element = doc.createElement('section');
        return {
          element, select(target) { element.textContent = id + ' ' + (target || 'start'); },
          destroy() { element.remove(); retired.push(value.key); },
        };
      },
    };
  });
  let closed = 0;
  const panel = createWorkPanel(root, providers, { onClose() { closed++; }, onUnavailable() { closed++; } });
  assert.equal(panel.discover(scope), true);
  assert.deepEqual(mounted, []);
  const render = () => panel.render({ panel: 'docked', canSplit: true });
  render();
  open.first('a');
  open.first('b');
  open.first('a');
  const tabs = () => root.querySelectorAll('[role="tab"]');
  assert.equal(tabs().length, 2);
  assert.deepEqual(mounted, ['1']);
  root.querySelectorAll('#work-menu button')[1].click();
  open.second('a');
  assert.equal(tabs().length, 3);
  assert.deepEqual(mounted, ['1', '2']);
  invalidate.first();
  assert.equal(closed, 0);
  assert.equal(tabs().length, 1);
  assert.equal(tabs()[0].getAttribute('aria-selected'), 'true');
  assert.match(root.textContent, /second a/);
  assert.equal(panel.discover(scope), true);
  root.querySelectorAll('#work-menu button')[1].click();
  open.first('a');
  open.first('b');
  open.second('a');
  const stale = open.second;
  delete scope.second;
  assert.equal(panel.discover(scope), true);
  render();
  stale('stale');
  assert.deepEqual(retired, ['1', '2']);
  assert.equal(tabs().length, 2);
  assert.doesNotMatch(root.textContent, /stale|second/);
  assert.equal(panel.discover({}), false);
  assert.equal(tabs().length, 0);
  assert.deepEqual(retired, ['1', '2', '1']);
  assert.equal(closed, 0);
});

test('file reads wait for subscription and cannot replay with a replacement client', async t => {
  const gate = Promise.withResolvers();
  const calls = [];
  const original = globalThis.EventSource;
  let events;
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this; }
  };
  t.after(() => {
    if (original) globalThis.EventSource = original;
    else delete globalThis.EventSource;
  });
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push({ path, body: JSON.parse(init.body) });
    if (path === '/api/subscriptions') await gate.promise;
    return Response.json({ entries: [] });
  });
  const transport = createHttpTransport();
  const hello = id => events.dispatchEvent(new MessageEvent('hello', { data: JSON.stringify({ id, revision: 3 }) }));
  const { session } = ready();
  transport.connectEvents();
  hello('one');
  const subscription = transport.subscribe(session.key);
  const stale = transport.readWorkspace(session, { action: 'list', path: '' });
  await Promise.resolve();
  assert.equal(calls.length, 1);
  hello('two');
  gate.resolve();
  await subscription;
  await assert.rejects(stale, { code: 'grant_denied' });
  assert.equal(calls.length, 1);
  await transport.subscribe(session.key);
  await transport.readWorkspace(session, { action: 'list', path: '', sessionId: 'wrong' });
  assert.deepEqual(calls.at(-1), { path: '/api/sessions/bound/workspace', body: {
    action: 'list', path: '', sessionId: 'thread', hostRef: 'installation', workspaceId: 'project',
  } });
  await transport.subscribe(null);
  await assert.rejects(transport.readWorkspace(session, { action: 'search', query: 'file' }), { code: 'grant_denied' });
});
