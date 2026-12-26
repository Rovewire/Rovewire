import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from './state.js';
import { useFakeDom } from './test-dom.mjs';
import { createTimelineView } from './timeline-view.js';

// Exercise the same expanded, authorized file detail as a user would see.
function openDiff(t, diff) {
  const { root } = useFakeDom(t);
  const store = createStore();
  const session = { key: 's', host: 'test', viewId: 'one', features: ['changes.summary', 'changes.diff'],
    rows: [{ kind: 'event', cursor: '1', eventKey: 'workspace.changes', value: { seq: 'turn' } }] };
  store.activeKey = 's';
  store.sessions.set('s', session);
  store.bindingReady = true;
  store.expandedChanges.set('s:turn', true);
  store.expandedChangeFiles.set('s:turn:0', true);
  store.changesCache.set('s:turn', {
    availability: 'available', data: { files: [{ path: 'src/code.js' }] },
    diffs: new Map([[0, { availability: 'available', data: { diff } }]]),
  });
  const transcript = createTimelineView({}, { close() {} }, new Map());
  root.append(transcript.element);
  const render = () => transcript.update(session, store);
  render();
  t.after(transcript.disconnect);
  const scroll = root.querySelector('.diff-code-view');
  scroll.clientHeight = 280;
  scroll.scrollHeight = diff.split('\n').length * 18;
  const move = fraction => {
    scroll.scrollTop = fraction * (scroll.scrollHeight - scroll.clientHeight);
    scroll.dispatchEvent({ type: 'scroll' });
  };
  return { root, scroll, move, store, render };
}

test('normal diffs preserve colors, blank lines and real newlines between chunks', t => {
  const text = '--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-a\n+b\n\n' + '+连续\n'.repeat(210) + ' 末行';
  const { scroll } = openDiff(t, text.replaceAll('\n', '\r\n'));
  assert.equal(scroll.textContent, text);
  assert.equal(scroll.querySelector('.is-meta').textContent, '--- a/a.js\n+++ b/a.js\n');
  assert.equal(scroll.querySelector('.is-hunk').textContent, '@@ -1 +1 @@\n');
  assert.equal(scroll.querySelector('.is-del').textContent, '-a\n');
  assert.equal(scroll.querySelector('.is-add').textContent, '+b\n');
  assert.equal(scroll.querySelectorAll('.diff-line.is-add').length, 4);
  assert.equal(scroll.querySelector('.diff-ink'), null);
});

test('highly fragmented diffs retain every line and bound active coloring as the user scrolls', t => {
  const text = '@@ -1 +1 @@\n-old\n+new\n'.repeat(5000);
  const { scroll, move } = openDiff(t, text);
  const chunks = scroll.querySelectorAll('.diff-line');
  assert.equal(chunks.length, Math.ceil(15000 / 80));
  assert.equal(scroll.textContent, text);
  for (const fraction of [0, .5, 1, .2, 0]) {
    move(fraction);
    const visible = chunks[Math.floor(fraction * (chunks.length - 1))];
    assert.ok(visible.querySelector('.diff-ink.is-add'));
    assert.ok(visible.querySelector('.diff-ink.is-del'));
    assert.ok(visible.querySelector('.diff-ink.is-hunk'));
    assert.ok(scroll.querySelectorAll('.diff-ink').length <= 3 * 80);
    assert.equal(scroll.textContent, text);
  }
});

test('copy a source range including offscreen chunks and the final newline, without taking over mixed selections', t => {
  const text = '-old\n+new\n'.repeat(3000);
  const { scroll, root } = openDiff(t, text);
  const content = scroll.querySelector('.diff-code-lines');
  const clipboard = new Map();
  const range = { commonAncestorContainer: content, toString: () => content.textContent.slice(5) };
  document.getSelection = () => ({
    rangeCount: 1, isCollapsed: false, getRangeAt: () => range, toString: () => '+new',
  });
  let handled = 0;
  const copy = () => scroll.dispatchEvent({
    type: 'copy', clipboardData: { setData: (k, v) => clipboard.set(k, v) }, preventDefault() { handled++; },
  });
  copy();
  assert.equal(clipboard.get('text/plain'), text.slice(5));
  assert.equal(handled, 1);
  range.commonAncestorContainer = root;
  copy();
  assert.equal(handled, 1);
});

test('coloring leaves active selection endpoints in place and stops when the file is closed', t => {
  const text = '-old\n+new\n'.repeat(3000);
  const { scroll, root, move, store, render } = openDiff(t, text);
  const chunks = scroll.querySelectorAll('.diff-line');
  const first = chunks[0].querySelector('.diff-ink.is-del');
  const second = chunks[1].querySelector('.diff-ink.is-add');
  document.getSelection = () => ({ isCollapsed: false, anchorNode: first, focusNode: second });
  move(.6);
  move(1);
  assert.equal(chunks[0].querySelector('.diff-ink.is-del'), first);
  assert.equal(chunks[1].querySelector('.diff-ink.is-add'), second);
  assert.ok(scroll.querySelectorAll('.diff-ink').length <= 5 * 80);
  document.getSelection = () => ({ isCollapsed: true });
  move(.4);
  assert.equal(chunks[0].querySelector('.diff-ink'), null);
  assert.equal(chunks[1].querySelector('.diff-ink'), null);
  assert.equal(scroll.textContent, text);
  store.expandedChangeFiles.set('s:turn:0', false);
  render();
  assert.equal(root.querySelector('.diff-code-view'), null);
  move(0);
  assert.equal(chunks[0].querySelector('.diff-ink'), null);
});
