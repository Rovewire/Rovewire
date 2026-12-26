import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useFakeDom } from './test-dom.mjs';
import { createWorkspaceTree } from './workspace-tree.js';

const file = path => ({ path, kind: 'file' });
const dir = path => ({ path, kind: 'directory' });
const error = code => Object.assign(Error('/private/path'), { code });
const settled = () => new Promise(resolve => setImmediate(resolve));

function setup(t) {
  const { root, doc } = useFakeDom(t);
  const calls = [], opened = [];
  const view = createWorkspaceTree({
    read(request, signal) {
      const pending = Promise.withResolvers();
      calls.push({ request, signal, ...pending });
      return pending.promise;
    },
    onOpen(path) { opened.push(path); },
  });
  t.after(view.destroy);
  root.append(view.element);
  const tree = root.querySelector('[role="tree"]'), input = root.querySelector('input');
  tree.clientHeight = 240;
  const row = path => [...tree.querySelectorAll('[role="treeitem"]')].find(node => node.title === path);
  const key = (key, target = tree) => target.dispatchEvent({ type: 'keydown', key });
  const filter = value => { input.value = value; input.dispatchEvent({ type: 'input' }); };
  const resolve = async (entries, options) => {
    calls.at(-1).resolve({ entries, ...options });
    await settled();
  };
  const active = () => doc.getElementById(tree.getAttribute('aria-activedescendant'));
  view.open('示例');
  return { root, doc, calls, opened, view, tree, input, row, key, filter, resolve, active };
}

test('lists once, navigates folders by keyboard and selects without opening on external changes', async t => {
  const { view, calls, row, key, active, resolve, opened, tree } = setup(t);
  view.open('示例项目');
  assert.equal(tree.getAttribute('aria-label'), '示例项目');
  assert.deepEqual(calls.map(c => c.request), [{ action: 'list', path: '' }]);
  await resolve([dir('src'), file('构建.md')]);
  key('ArrowRight');
  assert.equal(row('src').getAttribute('aria-expanded'), 'true');
  row('src').click();
  row('src').click();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].request, { action: 'list', path: 'src' });
  await resolve([file('src/main.ts'), file('wrong.txt'), file('src/../secret'), file('src/main.ts')]);
  assert.equal(tree.querySelectorAll('[role="treeitem"]').length, 3);
  key('ArrowRight');
  assert.equal(active(), row('src/main.ts'));
  assert.equal(active().getAttribute('aria-level'), '2');
  key('Enter');
  assert.deepEqual(opened, ['src/main.ts']);
  assert.equal(active().getAttribute('aria-selected'), 'true');
  view.select('构建.md');
  assert.equal(active().getAttribute('aria-selected'), 'false');
  assert.equal(row('构建.md').getAttribute('aria-selected'), 'true');
  assert.deepEqual(opened, ['src/main.ts']);
  key('ArrowLeft');
  assert.equal(active(), row('src'));
  key('ArrowLeft');
  assert.equal(row('src/main.ts'), undefined);
  key('End');
  assert.equal(active(), row('构建.md'));
});

test('a narrow pane keeps the selected preview unless navigation or filtering is in progress', async t => {
  const { view, resolve, row, key, input } = setup(t);
  await resolve([file('readme.md'), file('index.ts')]);
  row('readme.md').click();
  assert.equal(view.browsing(), false);
  key('ArrowDown');
  assert.equal(view.browsing(), true);
  key('ArrowUp');
  assert.equal(view.browsing(), false);
  input.focus();
  assert.equal(view.browsing(), true);
  input.blur();
  assert.equal(view.browsing(), false);
});

test('composition commits once, same names keep parent paths and clearing restores the original tree', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { input, tree, calls, view, doc, opened, filter, row, key, resolve } = setup(t);
  await resolve([dir('src'), ...Array.from({ length: 20 }, (_, i) => file('file-' + i))]);
  row('src').click();
  await resolve([file('src/a.txt')]);
  tree.scrollTop = 112;
  view.focusSearch();
  assert.equal(doc.activeElement, input);
  input.dispatchEvent({ type: 'compositionstart' });
  filter('w');
  key('Enter', input);
  t.mock.timers.tick(500);
  assert.equal(calls.length, 2);
  input.value = '文档';
  input.dispatchEvent({ type: 'compositionend' });
  filter('文档');
  t.mock.timers.tick(500);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].request, { action: 'search', query: '文档' });
  await resolve([file('a/文档.md'), file('b/文档.md')], { partial: true });
  assert.equal(row('a/文档.md').querySelector('.workspace-tree-path').textContent, 'a');
  assert.match(tree.textContent, /部分/);
  row('b/文档.md').click();
  assert.deepEqual(opened, ['b/文档.md']);
  key('Escape');
  assert.equal(input.value, '');
  assert.equal(tree.scrollTop, 112);
  assert.equal(row('src').getAttribute('aria-expanded'), 'true');
  assert.ok(row('src/a.txt'));
  assert.equal(calls.length, 3);
});

test('a matching directory and its nested search hits have only one selectable row per path', async t => {
  const { calls, tree, input, row, key, filter, resolve } = setup(t);
  await resolve([dir('src')]);
  filter('src');
  key('Enter', input);
  await resolve([file('src/ui/a.ts'), dir('src/ui'), dir('src')]);
  row('src/ui').click();
  await resolve([file('src/ui/a.ts')]);
  row('src').click();
  await resolve([dir('src/ui')]);
  row('src/ui/a.ts').click();
  assert.equal(tree.querySelectorAll('[role="treeitem"]').length, 3);
  assert.equal(tree.querySelectorAll('[aria-selected="true"]').length, 1);
  assert.equal(row('src/ui/a.ts').getAttribute('aria-level'), '3');
  assert.equal(row('src').getAttribute('aria-setsize'), '1');
  row('src').click();
  assert.equal(row('src/ui/a.ts').getAttribute('aria-level'), '2');
  row('src/ui').click();
  assert.equal(row('src/ui/a.ts').getAttribute('aria-level'), '1');
  assert.equal(row('src/ui/a.ts').getAttribute('aria-selected'), 'true');
  assert.equal(calls.length, 4);
});

test('clearing a filter after a slow folder expands restores the same file and scroll anchor', async t => {
  const { calls, tree, input, key, opened, active, filter, resolve } = setup(t);
  await resolve([dir('src'), ...Array.from({ length: 22 }, (_, i) => file('note-' + i))]);
  key('ArrowRight');
  key('End');
  const top = tree.scrollTop;
  const earlier = calls.at(-1);
  filter('check');
  key('Enter', input);
  await resolve([file('check.md')]);
  earlier.resolve({ entries: [file('src/a'), file('src/b'), file('src/c')] });
  await settled();
  key('Escape', input);
  assert.equal(active().title, 'note-21');
  assert.ok(tree.scrollTop > top);
  key('Enter');
  assert.deepEqual(opened, ['note-21']);
});

test('a delayed expansion keeps the currently focused file visible after keyboard navigation', async t => {
  const { tree, resolve, key, active, opened } = setup(t);
  await resolve([dir('src'), file('next.md'), file('other.md')]);
  tree.focus();
  key('ArrowRight');
  key('ArrowDown');
  key('ArrowDown');
  assert.equal(active().title, 'next.md');
  await resolve(Array.from({ length: 100 }, (_, i) => file('src/file-' + i)));
  assert.equal(active().title, 'next.md');
  assert.equal(tree.scrollTop, 102 * 30 - tree.clientHeight);
  key('Enter');
  assert.deepEqual(opened, ['next.md']);
});

test('expansion above a manually scrolled tree preserves its fractional anchor without following offscreen focus', async t => {
  const { tree, resolve, key, active } = setup(t);
  await resolve([dir('src'), ...Array.from({ length: 70 }, (_, i) => file('note-' + i))]);
  tree.focus();
  key('ArrowRight');
  key('End');
  tree.scrollTop = 31.5 * 30;
  await resolve(Array.from({ length: 100 }, (_, i) => file('src/file-' + i)));
  assert.equal(active().title, 'note-69');
  assert.equal(tree.scrollTop, (31.5 + 99) * 30);
});

test('Windows separators search relative paths and invalid filters stay local across refresh and Enter', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tree, root, input, resolve, calls, key, filter, row } = setup(t);
  await resolve([file('work.md')]);
  input.focus();
  filter('src\\ui\\main.ts');
  key('Enter', input);
  assert.deepEqual(calls[1].request, { action: 'search', query: 'src/ui/main.ts' });
  for (const [value, reason] of [
    ['C:\\private\\file.ts', /相对路径/], ['\\\\server\\root', /相对路径/], ['/absolute', /相对路径/],
    ['src\\..\\next', /上级目录/], ['../nested', /上级目录/], ['a'.repeat(257), /256/], ['*.ts', /字符/],
  ]) {
    filter(value);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.match(tree.textContent, reason);
    key('Enter', input);
    root.querySelector('[aria-label="刷新"]').click();
    t.mock.timers.tick(500);
    assert.equal(calls.length, 2);
  }
  assert.equal(calls[1].signal.aborted, true);
  await resolve([file('src/ui/main.ts')]);
  assert.equal(row('src/ui/main.ts'), undefined);
  filter('中文 目录\\入口.ts');
  t.mock.timers.tick(200);
  assert.equal(input.hasAttribute('aria-invalid'), false);
  assert.deepEqual(calls[2].request, { action: 'search', query: '中文 目录/入口.ts' });
  filter('/invalid');
  key('Escape', input);
  assert.equal(input.hasAttribute('aria-invalid'), false);
  assert.ok(row('work.md'));
});

test('an inactive document pauses deferred filters and reissues interrupted reads once on resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { view, row, calls, input, filter, resolve } = setup(t);
  await resolve([dir('src')]);
  row('src').click();
  const first = calls.at(-1);
  filter('work');
  view.pause();
  t.mock.timers.tick(500);
  assert.equal(first.signal.aborted, true);
  assert.equal(calls.length, 2);
  view.open();
  view.open();
  assert.deepEqual(calls.slice(2).map(c => c.request), [
    { action: 'list', path: 'src' }, { action: 'search', query: 'work' },
  ]);
  first.reject(error('grant_denied'));
  calls[2].resolve({ entries: [file('src/old.md')] });
  await resolve([file('work.md')]);
  assert.equal(input.value, 'work');
  assert.ok(row('work.md'));
  view.pause();
  view.open();
  assert.equal(calls.length, 4);
});

test('late searches and late reads after teardown cannot update the active view', async t => {
  const { calls, view, filter, input, row, key, resolve, tree } = setup(t);
  await resolve([file('original')]);
  filter('old');
  key('Enter', input);
  filter('new');
  key('Enter', input);
  assert.ok(calls[1].signal.aborted);
  await resolve([dir('new')]);
  calls[1].resolve({ entries: [file('old')] });
  await settled();
  assert.equal(row('old'), undefined);
  row('new').click();
  view.destroy();
  assert.ok(calls[3].signal.aborted);
  await resolve([file('new/late')]);
  assert.equal(tree.textContent, '');
  assert.equal(view.element.textContent, '');
});

test('pages on demand, skips repeats, restarts an expired cursor and bounds mounted rows', async t => {
  const { resolve, tree, key, active, calls } = setup(t);
  await resolve(Array.from({ length: 4000 }, (_, i) => file(i + '.ts')), { next: 'first' });
  assert.ok(tree.querySelectorAll('[role="treeitem"]').length < 40);
  key('End');
  assert.equal(active().textContent, '加载更多');
  key('Enter');
  assert.deepEqual(calls[1].request, { action: 'list', path: '', cursor: 'first' });
  calls[1].reject(error('stale_cursor'));
  await settled();
  assert.deepEqual(calls[2].request, { action: 'list', path: '' });
  await resolve([file('one')], { next: 'again' });
  key('End');
  key('Enter');
  await resolve([file('one'), file('two')], { next: 'again' });
  assert.match(tree.textContent, /部分/);
  assert.equal(tree.querySelectorAll('[aria-selected]').length, 2);
  assert.equal(calls.length, 4);
});

test('revoked permissions clear filtered and cached rows and abort pending reads', async t => {
  const { calls, tree, root, input, filter, row, key, resolve } = setup(t);
  await resolve([dir('src'), file('before')]);
  row('src').click();
  filter('secret');
  key('Enter', input);
  calls[2].reject(error('grant_denied'));
  await settled();
  assert.ok(calls[1].signal.aborted);
  assert.match(tree.textContent, /工作区暂不可用/);
  assert.equal(input.value, '');
  calls[1].resolve({ entries: [file('src/secret')] });
  await settled();
  assert.doesNotMatch(tree.textContent, /src|secret|before|private/);
  root.querySelector('[aria-label="刷新"]').click();
  await resolve([file('after')]);
  assert.ok(row('after'));
});

test('refresh reopens only folders that are still present and retries without surfacing host details', async t => {
  const { calls, row, root, tree, key, resolve } = setup(t);
  await resolve([dir('source'), dir('old'), dir('never-opened')]);
  row('source').click();
  await resolve([file('source/old.ts')]);
  row('old').click();
  await resolve([]);
  const refresh = root.querySelector('[aria-label="刷新"]');
  refresh.click();
  refresh.click();
  assert.equal(calls.length, 4);
  await resolve([dir('source'), dir('never-opened')]);
  assert.deepEqual(calls[4].request, { action: 'list', path: 'source' });
  calls[4].reject(error('offline'));
  await settled();
  assert.doesNotMatch(tree.textContent, /private|old/);
  assert.match(tree.textContent, /重试/);
  key('Home');
  key('ArrowRight');
  key('Enter');
  assert.deepEqual(calls[5].request, { action: 'list', path: 'source' });
  await resolve([file('source/new.ts')]);
  assert.ok(row('source/new.ts'));
  assert.equal(calls.length, 6);
});

test('starting composition pauses a queued filter and clearing an in-flight folder search cancels it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, input, root, row, filter, resolve } = setup(t);
  await resolve([dir('root')]);
  filter('pending');
  input.dispatchEvent({ type: 'compositionstart' });
  t.mock.timers.tick(400);
  assert.equal(calls.length, 1);
  input.value = '目录';
  input.dispatchEvent({ type: 'compositionend' });
  t.mock.timers.tick(400);
  assert.deepEqual(calls[1].request, { action: 'search', query: '目录' });
  await resolve([dir('a/目录')]);
  row('a/目录').click();
  assert.deepEqual(calls[2].request, { action: 'list', path: 'a/目录' });
  root.querySelector('[aria-label="清除筛选"]').click();
  assert.ok(calls[2].signal.aborted);
  await resolve([file('a/目录/late')]);
  assert.ok(row('root'));
  assert.equal(row('a/目录/late'), undefined);
});
