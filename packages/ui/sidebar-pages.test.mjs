import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogPages } from './catalog-pages.js';
import { createSidebarView } from './sidebar-view.js';
import { activeSessionHint, activeSessionTitle, createStore, groupSessionsByWorkspace } from './state.js';
import { useFakeDom } from './test-dom.mjs';

// Like SessionHub.catalog, each host has a distinct opaque token and a full
// workspace list on each page. Only previously opened sessions have boundKey.
function fixture(names = ['pi'], total = 600) {
  const store = createStore();
  const agents = Object.fromEntries(names.map(host => [host, { host, hostRef: 'ref-' + host, connected: true }]));
  store.status = { instance: 'one', ready: true, agents, connections: { directories: [{ id: 'w', path: '/project' }] } };
  store.sseConnected = store.bindingReady = true;
  const calls = [], commits = [];
  function page({ host: filter, page, limit = 50 } = {}) {
    const data = { hosts: {}, workspaces: [], sessions: [] };
    for (const host of filter ? [filter] : names) {
      const hostRef = agents[host].hostRef;
      const offset = page ? Number(page.split('/')[1]) : 0;
      const end = Math.min(total, offset + limit);
      data.hosts[host] = { host, hostRef, state: 'ready', count: end - offset, hasMore: end < total,
        next: end < total ? host + '/' + end : undefined };
      data.workspaces.push({ host, hostRef, workspaceId: 'w', path: '/project', groupId: 'w',
        canCreate: true, canContinue: true, canRead: true });
      for (let i = offset; i < end; i++) {
        data.sessions.push({ host, hostRef, workspaceId: 'w', nativeHandle: 'n' + i,
          title: '会话 ' + i, lastActivity: total - i, mode: 'continue', catalogState: 'idle' });
      }
    }
    return data;
  }
  const transport = { async getCatalog(options) { calls.push(options); return page(options); } };
  store.catalog = page();
  const pages = createCatalogPages({ store, transport,
    commit(data) { store.catalog = data; store.catalogError = false; commits.push(data); },
    render() {},
  });
  const more = (host = 'pi') => pages.more(host, store.catalog.hosts[host].next);
  return { pages, store, transport, page, more, calls, commits };
}

function pending() {
  let resolve;
  const result = new Promise(accept => { resolve = accept; });
  return { result, resolve };
}

test('the native title for a new binding reaches the header and search without changing pagination', async () => {
  const { store, pages, transport, page, more } = fixture(['pi', 'pi2']);
  await more();
  const initial = store.catalog;
  const row = initial.sessions[0];
  Object.assign(row, { ephemeral: true, title: '新会话', boundKey: 'bound', sessionId: 'one' });
  const session = { ...row, key: 'bound', rows: [{ kind: 'user', text: 'private prompt' }] };
  store.activeKey = session.key;
  store.sessions.set(session.key, session);
  const name = '项目导览';
  const result = page({ host: 'pi' });
  const updated = { ...row, title: name, ephemeral: false };
  result.sessions[0] = updated;
  transport.getCatalog = async options => {
    assert.equal(options.host, 'pi');
    assert.equal(options.limit, 50);
    return result;
  };
  assert.equal(activeSessionTitle(session, store), '新会话');
  await pages.refreshTitle();
  assert.equal(activeSessionTitle(session, store), name);
  assert.equal(session.title, '新会话');
  assert.equal(store.catalog.sessions.length, 150);
  assert.equal(store.catalog.hosts, initial.hosts);
  const matches = groupSessionsByWorkspace(store.catalog.sessions, store.catalog.workspaces,
    { boundSessions: store.sessions, searchQuery: name });
  assert.deepEqual(matches.groups.flatMap(group => group.items.map(item => item.boundKey)), ['bound']);
  for (const diff of [{ host: 'pi2' }, { hostRef: 'other' }, { workspaceId: 'x' }, { key: 'other' },
    { sessionId: 'other' }, { nativeHandle: 'other' }]) {
    assert.equal(activeSessionTitle({ ...session, ...diff }, store), '新会话');
  }
});

test('a late title response cannot change a new grant or overwrite a newer catalog', async () => {
  const { store, pages, transport, page, commits } = fixture();
  const row = store.catalog.sessions[0];
  Object.assign(row, { ephemeral: true, boundKey: 'bound', sessionId: 'one' });
  const session = { ...row, key: 'bound' };
  store.activeKey = session.key;
  store.sessions.set(session.key, session);
  const next = page();
  next.sessions[0] = { ...row, ephemeral: false, title: '旧标题' };
  const delayed = pending();
  transport.getCatalog = () => delayed.result;
  const resolving = pages.refreshTitle();
  pages.replace(page());
  delayed.resolve(next);
  await resolving;
  assert.equal(commits.length, 1);
  assert.notEqual(store.catalog.sessions[0].title, '旧标题');
  store.catalog.sessions[0] = row;
  next.sessions[0].mode = 'read';
  await pages.refreshTitle();
  assert.equal(commits.length, 1);
});

function boundPage(title = '新会话', names = ['pi']) {
  const app = fixture(names);
  const { store, page, pages } = app;
  Object.assign(store.catalog.sessions[0], { boundKey: 'bound', sessionId: 'one', title });
  let current = { ...store.catalog.sessions[0], key: 'bound', persisted: true, cut: '4', running: true };
  store.activeKey = current.key;
  store.sessions.set(current.key, current);
  const observe = fields => {
    const previous = current;
    current = { ...previous, ...fields };
    store.sessions.set(current.key, current);
    return pages.observeSession(previous, current);
  };
  function response(nextTitle, host = 'pi') {
    const data = page({ host });
    Object.assign(data.sessions[0], { boundKey: 'bound', sessionId: 'one', title: nextTitle });
    return data;
  }
  const displayed = () => activeSessionTitle(current, store);
  return { ...app, observe, response, displayed };
}

test('persisting during a stream does not end discovery of later native names', async () => {
  const { observe, response, displayed, transport, store, commits } = boundPage('新会话', ['pi', 'pi2']);
  const other = store.catalog.sessions[50];
  const requests = [];
  let name = '新会话';
  transport.getCatalog = async ({ host, limit }) => {
    requests.push([host, limit]);
    return response(name);
  };
  for (const title of ['新会话', '', '项目预览', '文件树与预览']) {
    name = title;
    await observe({ running: true });
    await observe({ drafts: [{ text: '正在读取' }] });
    await observe({ running: false });
    await observe({ running: false, rows: [] });
    assert.equal(displayed(), name || '新会话');
    assert.equal(store.catalog.sessions[0].title, displayed());
  }
  assert.deepEqual(requests, Array(4).fill(['pi', 50]));
  assert.equal(commits.length, 2);
  assert.equal(store.catalog.sessions[50], other);
  const initial = store.catalog;
  name = '手动修改的名字';
  await observe({ cut: '7', rows: [{ cursor: '7', kind: 'turn', status: 'completed' }] });
  assert.equal(displayed(), name, 'a quick turn may have no visible running state');
  assert.equal(store.catalog.hosts, initial.hosts);
  assert.equal(store.catalog.sessions[0].boundKey, 'bound');
});

test('a returning user sees an external rename even when the opened title stays nonempty', async () => {
  const { pages, transport, store, observe, response, displayed, commits } = boundPage('最初的标题');
  const name = '用户重新命名';
  transport.getCatalog = async () => response(name);
  await pages.refreshTitle();
  await observe({ drafts: [] });
  assert.equal(displayed(), name);
  assert.equal(store.sessions.get('bound').title, '最初的标题', 'do not modify the protocol snapshot');
  assert.equal(commits.length, 1);
  const { groups } = groupSessionsByWorkspace(store.catalog.sessions, store.catalog.workspaces,
    { boundSessions: store.sessions, searchQuery: name });
  assert.deepEqual(groups.flatMap(g => g.items.map(item => item.displayTitle)), [name]);
  transport.getCatalog = async () => response('  ');
  await pages.refreshTitle();
  assert.equal(displayed(), name, 'an empty directory field is not a rename');
});

test('new live titles survive an older targeted read, refresh or pagination response', async () => {
  for (const kind of ['title', 'refresh', 'page']) {
    const { observe, response, displayed, pages, more, transport, store } = boundPage('原标题');
    const delayed = pending();
    transport.getCatalog = () => delayed.result;
    const reading = kind === 'title' ? pages.refreshTitle() : kind === 'refresh' ? pages.refresh() : more();
    await observe({ title: '运行中改名' });
    assert.equal(displayed(), '运行中改名');
    assert.equal(store.catalog.sessions[0].title, displayed());
    const data = response('过时的名字');
    if (kind === 'page') data.hosts.pi.next = 'pi/100';
    delayed.resolve(data);
    await reading;
    assert.equal(displayed(), '运行中改名', kind);
    assert.equal(store.catalog.sessions[0].title, displayed(), kind);
  }
});

test('older title requests lose to a later turn, selection or grant', async () => {
  const { observe, pages, response, displayed, store, transport } = boundPage('原始标题');
  const delayed = pending();
  transport.getCatalog = () => delayed.result;
  const old = pages.refreshTitle();
  transport.getCatalog = async () => response('第二轮');
  await observe({ running: false });
  delayed.resolve(response('第一轮'));
  await old;
  assert.equal(displayed(), '第二轮');
  for (const change of [{ hostRef: 'ref-pi2' }, { workspaceId: 'other' }, { nativeHandle: 'other' },
    { sessionId: 'other' }, { boundKey: 'other' }, { mode: 'read' }]) {
    const next = response('不匹配');
    Object.assign(next.sessions[0], change);
    transport.getCatalog = async ({ host }) => host ? next : response('第二轮');
    await pages.refreshTitle();
    assert.equal(displayed(), '第二轮');
  }
  const held = pending();
  transport.getCatalog = () => held.result;
  const reading = pages.refreshTitle();
  store.activeKey = 'other';
  held.resolve(response('切换后的旧数据'));
  await reading;
  assert.equal(displayed(), '第二轮');
});

test('a fast first turn during a post-bind refresh still reconciles the native name', async () => {
  const { pages, observe, response, transport, displayed } = boundPage();
  const delayed = pending();
  transport.getCatalog = ({ host }) => host ? response('已生成的标题') : delayed.result;
  const reading = pages.refresh();
  await observe({ running: false });
  delayed.resolve(response('新会话'));
  await reading;
  assert.equal(displayed(), '已生成的标题');
});

test('returning during a slow directory refresh rechecks the native name once after publication', async () => {
  for (const leave of [false, true]) {
    const { pages, page, store, transport, response, displayed } = boundPage('原标题', ['pi', 'pi2']);
    const held = pending();
    const targeted = [];
    transport.getCatalog = ({ host, limit }) => {
      if (!host) return held.result;
      targeted.push([host, limit]);
      return response('外部改名', host);
    };
    const stale = page();
    stale.sessions[0] = { ...store.catalog.sessions[0] };
    const reading = pages.refresh();
    await pages.refreshTitle();
    await pages.refreshTitle();
    assert.deepEqual(targeted, []);
    if (leave) store.activeKey = null;
    held.resolve(stale);
    await reading;
    assert.deepEqual(targeted, leave ? [] : [['pi', 50]]);
    assert.equal(displayed(), leave ? '原标题' : '外部改名');
    assert.equal(store.catalog.sessions[50], stale.sessions[50]);
  }
});

test('a stale cursor rebuild cannot undo an intervening native rename on an older service', async () => {
  const { more, pages, response, transport, displayed, store } = boundPage('初始名字');
  const held = pending();
  const started = pending();
  transport.getCatalog = ({ page, limit }) => {
    if (page) throw Error('stale_cursor');
    if (limit === 50) return response('已手动改名');
    started.resolve();
    return held.result;
  };
  const reading = more();
  await started.result;
  await pages.refreshTitle();
  assert.equal(displayed(), '已手动改名');
  assert.equal(store.sessions.get('bound').title, '初始名字');
  const stale = response('初始名字');
  stale.hosts.pi.hasMore = false;
  held.resolve(stale);
  await reading;
  assert.equal(displayed(), '已手动改名');
  assert.equal(store.catalog.sessions[0].title, displayed());
});

test('a title read drops withdrawn grants even when the status stream is late', async () => {
  for (const code of ['revoked', 'scope_changed', 'grant_denied']) {
    const { pages, transport, store } = boundPage('不应再显示');
    let calls = 0;
    transport.getCatalog = ({ host }) => {
      calls++;
      if (host) throw Error(code);
      assert.equal(store.catalog, null);
      throw Error('host_unavailable');
    };
    await pages.refreshTitle();
    assert.equal(calls, 2);
    assert.equal(store.catalog, null);
    assert.equal(store.catalogError, true);
  }
});

test('an obsolete title denial cannot clear the new selection or its directory', async () => {
  const { pages, transport, store } = boundPage();
  const catalog = store.catalog;
  const held = pending();
  transport.getCatalog = async () => { await held.result; throw Error('grant_denied'); };
  const reading = pages.refreshTitle();
  store.activeKey = 'other';
  held.resolve();
  await reading;
  assert.equal(store.catalog, catalog);
});

test('persistence while already idle retries a still temporary name without polling', async () => {
  const { store, transport, observe, response, displayed } = boundPage();
  const row = store.catalog.sessions[0];
  row.ephemeral = true;
  transport.getCatalog = () => store.catalog;
  await observe({ running: false, persisted: false });
  transport.getCatalog = () => response('稍后生成');
  await observe({ persisted: true });
  assert.equal(displayed(), '稍后生成');
  assert.equal(store.catalog.sessions[0].ephemeral, undefined);
});

test('preset changes can update a title, but a replacement session cannot inherit it', async () => {
  const { observe, displayed, store } = boundPage('原标题');
  await observe({ permissions: { current: 'read' }, title: '新标题', viewId: 'new-history-window' });
  assert.equal(displayed(), '新标题');
  await observe({ title: '另一个会话', bindingId: 'other' });
  assert.equal(store.catalog.sessions[0].title, '新标题');
});

test('the header reuses the selected row but rechecks its binding and position after changes', () => {
  const { store } = boundPage('新名字');
  const active = store.sessions.get('bound');
  const rows = store.catalog.sessions;
  rows.push(rows.shift());
  let inspected = 0;
  store.catalog.sessions = new Proxy(rows, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) inspected++;
      return Reflect.get(target, property, receiver);
    },
  });
  for (const title of ['新名字', '']) {
    rows.at(-1).title = active.title = title;
    function read() {
      const label = activeSessionTitle({ ...active }, store);
      assert.equal(label, title || '新会话');
      assert.equal(activeSessionHint(active, store, label), '');
    }
    read();
    inspected = 0;
    for (let i = 0; i < 10; i++) read();
    assert.ok(inspected <= 20, 'normal control updates do not rescan the catalog');
  }
  rows.unshift({ ...rows[0], title: '新分叉' });
  rows.at(-1).title = '在原应用修改';
  assert.equal(activeSessionTitle(active, store), '在原应用修改');
  rows[rows.length - 1] = { ...rows.at(-1), hostRef: 'other' };
  assert.equal(activeSessionTitle(active, store), '新会话');
});

test('an idle control update does not recheck the title of an unchanged final turn', async () => {
  const { observe, calls } = boundPage();
  const rows = [{ kind: 'turn', status: 'completed', cursor: '4' }];
  await observe({ running: false, rows });
  await observe({ cut: '5', rows: rows.slice() });
  assert.equal(calls.length, 1);
});

test('a post-bind refresh retains page 2 without issuing an oversized R3 request or publishing intermediate rows', async () => {
  const { pages, store, more, calls, commits } = fixture();
  await more();
  assert.equal(store.catalog.sessions.length, 100);
  store.activeKey = 'opened';
  store.sessions.set('opened', { ...store.catalog.sessions[50], key: 'opened' });
  await pages.refresh();
  assert.deepEqual(commits.map(data => data.sessions.length), [100, 100]);
  assert.equal(store.catalog.sessions[50].nativeHandle, 'n50');
  for (let n = 0; n < 5; n++) await more();
  await pages.refresh();
  assert.deepEqual(commits.slice(-2).map(data => data.sessions.length), [350, 350]);
  assert.ok(calls.every(request => request.limit <= 256));
  assert.equal(store.catalog.hosts.pi.next, 'pi/350');
});

test('two simultaneous hosts append in either order while repeated clicks and superseded cursors are ignored', async () => {
  const { pages, store, transport, page, more } = fixture(['pi', 'codex']);
  const pi = pending(), codex = pending();
  const calls = [];
  transport.getCatalog = request => {
    calls.push(request);
    return request.host === 'pi' ? pi.result : codex.result;
  };
  const a = more(), b = more('codex');
  await more();
  codex.resolve(page(calls[1]));
  await b;
  pi.resolve(page(calls[0]));
  await a;
  await pages.more('pi', 'pi/50');
  assert.equal(calls.length, 2);
  assert.equal(store.catalog.sessions.length, 200);
  for (const host of ['pi', 'codex']) assert.equal(store.catalog.hosts[host].next, host + '/100');
});

test('a replaced catalog rejects slow page reads and a newer refresh wins even if cancellation is ignored', async () => {
  const { pages, store, transport, page, more } = fixture();
  const delayed = pending(), older = pending(), newer = pending();
  const queue = [delayed, older, newer];
  transport.getCatalog = () => queue.shift().result;
  const loading = more();
  const old = pages.refresh();
  const fresh = pages.refresh();
  const latest = page();
  latest.sessions[0].title = '最新';
  newer.resolve(latest);
  await fresh;
  older.resolve(page());
  delayed.resolve(page({ host: 'pi', page: 'pi/50' }));
  await Promise.all([old, loading]);
  assert.equal(store.catalog.sessions.length, 50);
  assert.equal(store.catalog.sessions[0].title, '最新');
  assert.equal(store.catalogPages.size, 0);
  assert.equal(store.catalogRefreshing, false);
});

test('revocation, installation replacement and downgraded workspace grants cannot restore stale titles or bindings', async () => {
  for (const change of ['directory', 'host']) {
    const { pages, store, transport, page, more } = fixture();
    const gate = pending();
    const response = page({ host: 'pi', page: 'pi/50' });
    transport.getCatalog = () => gate.result;
    const load = more();
    if (change === 'directory') store.status.connections.directories[0].offline = true;
    else store.status.agents.pi.hostRef = 'another';
    pages.checkAccess(store.status);
    gate.resolve(response);
    await load;
    assert.equal(store.catalog, null);
    assert.equal(store.catalogPages.size, 0);
  }
  const { store, transport, page, more } = fixture();
  const first = page();
  first.workspaces[0].canContinue = false;
  first.sessions[0].mode = 'read';
  transport.getCatalog = async request => {
    if (!request.page) return first;
    const changed = page(request);
    changed.workspaces[0].canContinue = false;
    return changed;
  };
  await more();
  assert.equal(store.catalog, first);
  assert.equal(store.catalog.sessions.length, 50);
  assert.equal(store.catalog.sessions[0].mode, 'read');
});

test('ephemeral rows repeated on host pages stay unique when they receive native handles', async () => {
  const { store, transport, page, more } = fixture();
  const tmp = { host: 'pi', hostRef: 'ref-pi', workspaceId: 'w', ephemeral: true, boundKey: 'temp', mode: 'continue' };
  store.catalog.sessions.unshift(tmp);
  transport.getCatalog = async request => {
    const result = page(request);
    if (request.page === 'pi/50') result.sessions.unshift(tmp);
    else result.sessions[0].boundKey = tmp.boundKey;
    return result;
  };
  await more();
  assert.equal(store.catalog.sessions.length, 101);
  await more();
  assert.equal(store.catalog.sessions.length, 150);
  assert.deepEqual(store.catalog.sessions.filter(row => row.boundKey === 'temp').map(row => row.nativeHandle), ['n100']);
});

test('a host page failure stays local and the unchanged token can be retried', async () => {
  const { store, transport, page, more } = fixture(['pi', 'codex']);
  const first = store.catalog;
  transport.getCatalog = async () => ({ hosts: { pi: { state: 'error', code: 'backpressure' } }, sessions: [], workspaces: [] });
  await more();
  assert.equal(store.catalog, first);
  assert.equal(store.catalogPages.get('pi'), 'error');
  assert.equal(store.catalogPages.has('codex'), false);
  transport.getCatalog = async request => page(request);
  await more();
  assert.equal(store.catalog.sessions.length, 150);
  assert.equal(store.catalogPages.size, 0);
});

function pagedViewport(t, total = 600) {
  const { root } = useFakeDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const saved = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key === 'rw_sidebar_position_v1' ? JSON.stringify({ workspace: 118.25 }) : null,
    setItem(key, value) { if (key === 'rw_sidebar_position_v1') saved.push(JSON.parse(value)); },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  let hide;
  window.addEventListener = (name, fn) => { if (name === 'pagehide') hide = fn; };
  const { store, more, calls } = fixture(['pi'], total);
  const sidebar = createSidebarView(root, {});
  const scroll = root.querySelector('.sidebar-scroll');
  const list = root.querySelector('.sidebar-list');
  const pager = scroll.querySelector('.sidebar-more-wrap');
  scroll.clientHeight = 320;
  // One workspace heading plus the visible sessions, followed by a pager.
  // A layout read after removing the last pager also clamps the old offset.
  let top = 0;
  const clamp = value => Math.max(0, Math.min(value, list.offsetHeight + 32 * pager.children.length - scroll.clientHeight));
  Object.defineProperty(list.style, 'height', {
    set() { list.offsetHeight = 32 * (store.catalog.sessions.length + 1); },
  });
  Object.defineProperty(scroll, 'scrollTop', {
    get() { top = clamp(top); return top; },
    set(value) { top = clamp(value); },
  });
  sidebar.render(store);
  scroll.dispatchEvent({ type: 'scroll' });
  t.mock.timers.tick(200);
  return { saved, scroll, hide, store, calls, render: () => sidebar.render(store),
    next: async () => { await more(); sidebar.render(store); } };
}

test('a clamped first page keeps its pending scroll through pagination and upgrades a legacy position', async t => {
  const { saved, scroll, hide, next, calls } = pagedViewport(t);
  assert.equal(scroll.scrollTop, 42 * 32);
  hide();
  assert.deepEqual(saved, []);
  await next();
  assert.equal(scroll.scrollTop, 92 * 32);
  hide();
  assert.deepEqual(saved, []);
  await next();
  assert.equal(scroll.scrollTop, 118.25 * 32);
  hide();
  assert.deepEqual(saved, [{ workspace: 118.25, depth: 150 }]);
  assert.deepEqual(calls.map(c => c.page), ['pi/50', 'pi/100']);
});

test('removing the last page button cannot cancel a pending restore before the new rows mount', async t => {
  const { scroll, next } = pagedViewport(t, 140);
  await next();
  await next();
  assert.equal(scroll.querySelector('.sidebar-more-btn'), null);
  assert.equal(scroll.scrollTop, 118.25 * 32);
});

test('manual scrolling while the first page is clamped cancels any later jump', async t => {
  const { saved, scroll, next } = pagedViewport(t);
  scroll.scrollTop = 10.5 * 32;
  scroll.dispatchEvent({ type: 'scroll' });
  t.mock.timers.tick(200);
  assert.deepEqual(saved, [{ workspace: 10.5 }]);
  await next();
  await next();
  assert.equal(scroll.scrollTop, 10.5 * 32);
});

test('choosing a visible session supersedes a deferred position even without a scroll event', async t => {
  const { store, scroll, next, render } = pagedViewport(t);
  store.activeKey = 'chosen';
  store.sessions.set('chosen', { ...store.catalog.sessions[46], key: 'chosen' });
  render();
  await next();
  await next();
  assert.equal(scroll.scrollTop, 42 * 32);
});

test('a search selection outside the virtual window is shown once without stealing focus or pulling later scrolls back', t => {
  const { root, doc } = useFakeDom(t);
  const { store, page } = fixture();
  store.catalog = page({ limit: 550 });
  const sidebar = createSidebarView(root, {});
  const scroll = root.querySelector('.sidebar-scroll');
  scroll.clientHeight = 380;
  sidebar.render(store);
  const focus = root.querySelector('#search-btn');
  focus.focus();
  store.activeKey = 'new-binding';
  store.sessions.set(store.activeKey, { ...store.catalog.sessions[502], key: store.activeKey });
  sidebar.render(store);
  assert.match(root.querySelector('.session-row.is-active').textContent, /会话 502/);
  assert.ok(root.querySelectorAll('.session-row').length < 45);
  assert.equal(doc.activeElement, focus);
  scroll.scrollTop = 430;
  store.catalog = page({ limit: 550 });
  store.catalog.sessions[502].boundKey = store.activeKey;
  sidebar.render(store);
  assert.equal(scroll.scrollTop, 430);
  assert.equal(doc.activeElement, focus);
});

test('both pagination controls announce retry and keep focus through background updates', t => {
  const { root, doc } = useFakeDom(t);
  const { store } = fixture();
  let requests = 0;
  const sidebar = createSidebarView(root, { onLoadMore: () => requests++ });
  const dialog = doc.getElementById('session-search');
  dialog.open = true;
  sidebar.render(store);
  dialog.querySelector('.sidebar-more-btn').focus();
  store.catalogPages.set('pi', 'loading');
  sidebar.render(store);
  doc.activeElement.click();
  assert.equal(requests, 0);
  assert.match(doc.activeElement.textContent, /正在加载/);
  store.catalogPages.set('pi', 'error');
  sidebar.render(store);
  assert.match(root.querySelector('.sidebar-more-btn').textContent, /重试/);
  assert.match(dialog.querySelector('.sidebar-more-btn').textContent, /重试/);
  assert.equal(doc.activeElement, dialog.querySelector('.sidebar-more-btn'));
  doc.activeElement.click();
  assert.equal(requests, 1);
});

test('a row inserted ahead of the selection can push it one page beyond the previous boundary', async () => {
  const { pages, store, transport, page, more } = fixture(['pi', 'codex']);
  await more();
  const current = store.catalog.sessions.find(row => row.host === 'pi' && row.nativeHandle === 'n99');
  store.activeKey = 'opened';
  store.sessions.set(store.activeKey, { ...current, key: store.activeKey });
  const requested = [];
  transport.getCatalog = async request => {
    const data = page(request);
    requested.push([request.host, request.page]);
    for (const row of data.sessions.filter(row => row.host === 'pi')) {
      const index = Number(row.nativeHandle.slice(1));
      row.nativeHandle = index === 0 ? 'added' : 'n' + (index - 1);
      if (row.nativeHandle === 'n99') row.boundKey = 'opened';
    }
    return data;
  };
  await pages.refresh();
  assert.deepEqual(requested, [[undefined, undefined], ['pi', 'pi/50'], ['pi', 'pi/100']]);
  assert.equal(store.catalog.sessions.find(row => row.boundKey === 'opened').nativeHandle, 'n99');
  assert.equal(store.catalog.hosts.codex.next, 'codex/50');
});

test('an expired, repeated or missing cursor rebuilds only the requested host and depth', async () => {
  for (const reason of ['stale_cursor', 'cursor_expired', 'repeated', 'missing']) {
    const { store, transport, page, more, commits } = fixture(['pi', 'codex']);
    const calls = [];
    const other = store.catalog.hosts.codex;
    transport.getCatalog = async request => {
      calls.push([request.host, request.page, request.limit]);
      const data = page(request);
      if (request.page) {
        if (reason === 'stale_cursor') return { hosts: { pi: { state: 'error', code: reason } } };
        if (reason === 'cursor_expired') throw Object.assign(Error('stale'), { code: reason });
        data.hosts.pi.next = reason === 'repeated' ? request.page : undefined;
      } else data.sessions[0].nativeHandle = 'inserted';
      return data;
    };
    await more();
    assert.deepEqual(calls, [['pi', 'pi/50', 50], ['pi', undefined, 100]]);
    assert.equal(commits.length, 1);
    assert.equal(store.catalogPages.size, 0);
    assert.equal(store.catalog.hosts.codex, other);
    assert.equal(store.catalog.hosts.pi.next, 'pi/100');
    const rows = store.catalog.sessions.filter(row => row.host === 'pi');
    assert.equal(rows.length, 100);
    assert.equal(rows[0].nativeHandle, 'inserted');
    assert.ok(!rows.some(row => row.nativeHandle === 'n0'));
  }
});

test('a failed recovery does not loop or ask the host for an expired cursor again', async () => {
  const { store, transport, page, more } = fixture();
  const before = store.catalog;
  const requested = [];
  transport.getCatalog = async request => {
    requested.push(request.page);
    return { hosts: { pi: { state: 'error', code: 'stale_cursor' } } };
  };
  await more();
  assert.deepEqual(requested, ['pi/50', undefined]);
  assert.equal(store.catalog, before);
  assert.equal(store.catalogPages.get('pi'), 'error');
  transport.getCatalog = async request => {
    requested.push(request.page);
    return page(request);
  };
  await more();
  assert.deepEqual(requested, ['pi/50', undefined, undefined]);
  assert.equal(store.catalogPages.size, 0);
  assert.equal(store.catalog.sessions.length, 100);
});

test('a concurrent host append survives recovery and a revoked scope rejects the late page', async () => {
  for (const revoke of [false, true]) {
    const { store, pages, transport, page, more } = fixture(['pi', 'codex']);
    const gate = pending();
    const started = pending();
    transport.getCatalog = async request => {
      if (request.host === 'codex') return page(request);
      if (request.page) throw Error('stale_cursor');
      started.resolve(request);
      return gate.result;
    };
    const loading = more();
    const request = await started.result;
    await more('codex');
    if (revoke) pages.checkAccess({ ...store.status, connections: { directories: [] } });
    gate.resolve(page(request));
    await loading;
    if (revoke) {
      assert.ok(request.signal.aborted);
      assert.equal(store.catalog, null);
    } else {
      assert.equal(store.catalog.hosts.pi.next, 'pi/100');
      assert.equal(store.catalog.hosts.codex.next, 'codex/100');
      assert.equal(store.catalog.sessions.length, 200);
    }
    assert.equal(store.catalogPages.size, 0);
  }
});

test('deep automatic catalog reads recover once with bounded fresh page sizes', async () => {
  const { pages, store, transport, page, commits } = fixture();
  store.catalog = page({ limit: 350 });
  const requested = [];
  transport.getCatalog = async request => {
    requested.push([request.host, request.page, request.limit]);
    if (requested.length === 2) throw Error('stale_cursor');
    const data = page(request);
    if (requested.length === 3) data.sessions[0].title = '更新后的标题';
    return data;
  };
  await pages.refresh();
  assert.deepEqual(requested, [[undefined, undefined, 256], ['pi', 'pi/256', 94],
    ['pi', undefined, 256], ['pi', 'pi/256', 94]]);
  assert.equal(commits.length, 1);
  assert.equal(store.catalog.sessions[0].title, '更新后的标题');
  assert.equal(store.catalog.sessions.length, 350);
  assert.equal(store.catalogPages.size, 0);
});

test('a failed refresh keeps only authorized data and a service replacement cancels an outstanding read', async () => {
  const { pages, store, transport, page } = fixture();
  const previous = store.catalog;
  transport.getCatalog = async () => { throw Error('unreachable'); };
  await pages.refresh();
  assert.equal(store.catalog, previous);
  assert.equal(store.catalogError, true);
  const gate = pending();
  transport.getCatalog = () => gate.result;
  const refresh = pages.refresh();
  pages.checkAccess({ ...store.status, instance: 'two' });
  gate.resolve(page());
  await refresh;
  assert.equal(store.catalog, null);
  assert.equal(store.catalogRefreshing, false);
});

test('a denied host page clears the previous grant even if refreshing the directory also fails', async () => {
  const { store, transport, more } = fixture();
  transport.getCatalog = async request => {
    if (request.page) return { hosts: { pi: { state: 'error', code: 'grant_denied' } }, sessions: [], workspaces: [] };
    throw Error('unreachable');
  };
  await more();
  assert.equal(store.catalog, null);
  assert.equal(store.catalogError, true);
  assert.equal(store.catalogPages.size, 0);
});

test('a late transient refresh failure preserves previously verified slices', async () => {
  const { pages, store, transport, page } = fixture();
  store.catalog = page({ limit: 600 });
  transport.getCatalog = async request => {
    if (request.page === 'pi/512') throw Error('backpressure');
    return page(request);
  };
  await pages.refresh();
  assert.equal(store.catalog.sessions.length, 512);
  assert.equal(store.catalog.hosts.pi.next, 'pi/512');
  assert.equal(store.catalogPages.get('pi'), 'error');
});
