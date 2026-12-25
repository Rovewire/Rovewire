import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamingMarkdown, parseInlineTokens, parseMarkdownBlocks, renderMarkdown } from './markdown.js';
import { createStore } from './state.js';
import { useFakeDom } from './test-dom.mjs';
import { createTimelineView } from './timeline-view.js';
import { buildTimelineSegments, findTimelineEvent, historyPages } from './timeline-model.js';

test('event navigation targets a loaded page, a specific tool or the latest change summary', () => {
  const rows = [];
  for (let i = 0; i < 50; i++) {
    rows.push({ kind: 'user', cursor: String(i * 3 + 1), text: '工作区 ' + i });
    rows.push({ kind: 'assistant', cursor: String(i * 3 + 2), text: '回复 ' + i, reasoning: '检查 ' + i });
    rows.push({ kind: 'tool', cursor: String(i * 3 + 3), callId: 'call-[' + i + ']', name: 'read' });
  }
  rows.push({ kind: 'event', cursor: '151', eventKey: 'workspace.changes', value: { seq: 'turn-1' } });
  rows.push({ kind: 'event', cursor: '152', eventKey: 'workspace.changes', value: { seq: 'turn-1' } });
  const { segments } = buildTimelineSegments(rows);
  const page = historyPages(segments)[1];
  const hit = findTimelineEvent(segments, { callId: 'call-[17]' });
  assert.ok(hit.index >= page.start && hit.index < page.end);
  assert.equal(hit.step.name, 'read');
  assert.equal(findTimelineEvent(segments, { cursor: '54' }).step, hit.step);
  assert.equal(findTimelineEvent(segments, { cursor: '53' }).segment.text, '回复 17');
  assert.equal(findTimelineEvent(segments, { seq: 'turn-1' }).segment.cursor, '152');
  assert.equal(findTimelineEvent(segments, { callId: 'missing', cursor: '53' }), null);
  assert.equal(findTimelineEvent(segments, {}), null);
});

test('collapsed tool and event details defer serialization and respect restricted input and output', () => {
  let formatted = 0;
  const args = { command: 'pwd', toJSON() { formatted++; return { command: this.command }; } };
  const { segments } = buildTimelineSegments([
    { kind: 'tool', callId: 'first', name: 'sh', arguments: args },
    { kind: 'event', cursor: '2', eventKey: 'command', value: args },
    { kind: 'tool', callId: 'second', name: 'read', arguments: args, output: 'restricted output',
      availability: 'restricted', argumentsState: 'restricted' },
  ]);
  const [tool, event, restricted] = segments[0].steps;
  assert.equal(segments[0].autoCollapsed, true);
  assert.equal(tool.summary, 'sh · pwd');
  assert.equal(restricted.hasDetail, false);
  assert.equal(restricted.argsFormatted, '');
  assert.equal(restricted.output, '');
  assert.doesNotMatch(restricted.summary, /pwd/);
  assert.equal(formatted, 0);
  assert.match(tool.argsFormatted, /pwd/);
  assert.match(tool.argsFormatted, /pwd/);
  assert.equal(formatted, 1);
  assert.match(event.detail, /pwd/);
  assert.equal(formatted, 2);
});

test('incremental Markdown matches full rendering across incomplete lines, escapes and corrections', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  const shape = node => [node.tagName, node.className, node.textContent, ...(node.children || []).map(shape)];
  const input = [
    '   前文 *测试* **内容**', '> 引用', '', '结论', 'x|y', '---|---', 'a\\|b|`x|y`',
    '', '- 第一个', '- 第二个', '  补充', '', '```js', 'const value = "<button>";', '```', '下一段',
  ].join('\r\n');
  for (let i = 1; i <= input.length; i++) {
    const part = input.slice(0, i);
    render(part);
    assert.deepEqual(root.children.map(shape), renderMarkdown(part).children.map(shape), part);
  }
  assert.equal(root.querySelector('td').textContent, 'a|b');
  assert.equal(root.querySelector('.md-token-string').textContent, '"<button>"');
  assert.equal(root.querySelector('pre button'), null);
  const corrected = '修正了前缀\n\n```\n未闭合';
  render(corrected);
  assert.deepEqual(root.children.map(shape), renderMarkdown(corrected).children.map(shape));
  assert.equal(render(corrected), false);
  render('');
  assert.equal(root.textContent, '');
});

test('large code keeps its prefix and exact text while the last block grows', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  const prefix = '# 任务\n\n已完成前半段。\n\n```js\n';
  const code = 'const text = "位置";\n'.repeat(4200);
  render(prefix + code);
  const heading = root.firstElementChild;
  const frame = root.querySelector('pre');
  const firstChunk = root.querySelector('.md-code-lines');
  assert.ok(firstChunk);
  assert.equal(frame.textContent, code);
  assert.ok(frame.querySelectorAll('.md-code-lines').length < 60);
  render(prefix + code + 'return text;');
  assert.equal(root.firstElementChild, heading);
  assert.equal(root.querySelector('pre'), frame);
  assert.equal(root.querySelector('.md-code-lines'), firstChunk);
  assert.equal(frame.textContent, code + 'return text;');
  render(prefix + code + 'return text;\n```\n\n后文');
  assert.equal(root.querySelector('pre'), frame);
  assert.equal(frame.textContent, code + 'return text;');
});

test('unclosed delimiters and extremely nested quotes preserve their content', () => {
  const text = '没有标记。'.repeat(20000) + '['.repeat(12000);
  assert.deepEqual(parseInlineTokens(text), [{ type: 'text', value: text }]);
  assert.deepEqual(parseInlineTokens('\\*保留星号\\*'), [{ type: 'text', value: '*保留星号*' }]);
  const quote = parseMarkdownBlocks('>'.repeat(5000) + '原文');
  assert.match(JSON.stringify(quote), /原文/);
});

function transcript(t, overrides = {}) {
  const { root } = useFakeDom(t);
  const store = createStore();
  const session = {
    key: 'bound', viewId: 'one', epoch: 'e', mode: 'continue', host: 'agent', features: [],
    rows: [{ kind: 'user', cursor: '1', text: '检查' }, { kind: 'assistant', cursor: '2', text: '第一段' }],
    ...overrides,
  };
  store.bindingReady = true;
  store.activeKey = session.key;
  store.sessions.set(session.key, session);
  const render = (liveOnly = false) => view.update(store.sessions.get(store.activeKey), store, liveOnly);
  const toggle = map => (key, value) => { map.set(key, value); render(); };
  const callbacks = {
    onToggleGroupSteps: toggle(store.expandedGroups),
    onToggleStep: toggle(store.expandedSteps),
    onToggleChangesCard: toggle(store.expandedChanges),
    onToggleChangeFileDiff: (key, seq, index, open) => toggle(store.expandedChangeFiles)(`${key}:${seq}:${index}`, open),
  };
  const view = createTimelineView(callbacks, { close() {}, row() {} }, new Map());
  root.append(view.element);
  render();
  t.after(view.disconnect);
  return { root, store, session, view, render };
}

test('streaming retains adjacent articles and live tools, and resets at access boundaries', t => {
  const { root, store, session, render } = transcript(t, {
    running: true, drafts: [{ kind: 'text', text: '第一行\n\n继续' }],
    liveTools: [{ callId: 't1', name: 'read', status: 'running' }],
  });
  const history = root.querySelector('article');
  const tool = root.querySelector('[data-live-call-id]');
  const paragraph = root.querySelector('#live-slot .md-p');
  const next = { ...session, drafts: [{ kind: 'text', text: '第一行\n\n继续检查' }] };
  store.sessions.set(session.key, next);
  render(true);
  assert.equal(root.querySelector('article'), history);
  assert.equal(root.querySelector('[data-live-call-id]'), tool);
  assert.equal(root.querySelector('#live-slot .md-p'), paragraph);
  assert.match(root.textContent, /继续检查/);
  next.rows = [session.rows[0], { ...session.rows[1], text: '第二段' }];
  render();
  assert.match(root.textContent, /第二段/);
  assert.equal(history.isConnected, false);
  const revised = root.querySelector('article');
  next.mode = 'read';
  next.drafts[0].availability = 'restricted';
  render(true);
  assert.equal(revised.isConnected, false);
  assert.equal(paragraph.isConnected, false);
  assert.doesNotMatch(root.textContent, /继续检查/);
});

test('a cold history page mounts on demand and disclosing one tool preserves the adjacent answer', t => {
  const rows = [];
  for (let i = 0; i < 50; i++) {
    rows.push({ kind: 'user', cursor: String(i * 3 + 1), text: '第 ' + i + ' 轮' },
      { kind: 'tool', callId: 't' + i, name: 'read', status: 'completed', output: '文件内容 ' + i },
      { kind: 'assistant', cursor: String(i * 3 + 3), text: '回复 ' + i });
  }
  const { root, view } = transcript(t, { rows });
  assert.equal(root.querySelectorAll('article').length, 2);
  assert.equal(view.locateEvent({ cursor: '1' }), true);
  const first = root.querySelector('article');
  assert.equal(first.textContent, '回复 0');
  assert.equal(root.querySelector('.step-detail-box'), null);
  assert.equal(view.locateEvent({ callId: 't0' }), true);
  assert.equal(root.querySelector('article'), first);
  assert.match(root.querySelector('.step-detail-box').textContent, /文件内容 0/);
  assert.equal(view.locateEvent({ callId: 'missing' }), false);
});

test('summary-only files never open a spinner, and absent or truncated data is not invented', t => {
  const { root, store, session, view, render } = transcript(t, {
    rows: [{ kind: 'event', cursor: '1', eventKey: 'workspace.changes', value: { seq: 'ch' } }],
    features: ['changes.summary'],
  });
  const data = { files: [{ path: 'src/index.js' }], has_more: true };
  const entry = { availability: 'available', data, diffs: new Map() };
  store.changesCache.set('bound:ch', entry);
  render();
  assert.equal(view.locateEvent({ seq: 'ch', fileIndex: 0 }), true);
  assert.ok(root.querySelector('.file-changes-item-btn').disabled);
  assert.match(root.textContent, /仅提供摘要/);
  assert.doesNotMatch(root.textContent, /加载单文件|\+0/);
  session.features.push('changes.diff');
  render();
  assert.equal(view.locateEvent({ seq: 'ch', fileIndex: 0 }), true);
  entry.diffs.set(0, { availability: 'available', data: { diff: '+line\n'.repeat(1000), truncated: true } });
  render();
  assert.ok(root.querySelectorAll('.diff-line').length < 20);
  assert.match(root.textContent, /仅返回了部分差异/);
  session.capabilities = { operations: { 'changes.diff': { enabled: false } } };
  render();
  assert.equal(root.querySelector('.diff-code-view'), null);
  assert.doesNotMatch(root.textContent, /加载单文件/);
});
