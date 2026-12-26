import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamingMarkdown, parseInlineTokens, parseMarkdownBlocks, renderMarkdown } from './markdown.js';
import { createStore } from './state.js';
import { useFakeDom } from './test-dom.mjs';
import { createTimelineView } from './timeline-view.js';
import { buildTimelineSegments, buildTurnIndex, findTimelineEvent, historyPages, toolKind } from './timeline-model.js';

test('operation summaries and inspector kinds use tool names without guessing from arguments', () => {
  assert.deepEqual(['Read', 'view_file', 'apply_patch', 'MultiEdit', 'Grep', 'exec_command', 'custom'].map(toolKind),
    ['read', 'read', 'edit', 'edit', 'search', 'command', 'tool']);
  const rows = ['edit', 'write_file', 'bash', 'inspect'].map(name => ({ kind: 'tool', name,
    arguments: { command: 'cat file' }, argumentsState: 'restricted' }));
  const [group] = buildTimelineSegments(rows).segments;
  assert.equal(group.summary, '2 次编辑 · 1 条命令 · 1 次工具调用');
  assert.deepEqual(group.steps.map(s => s.toolKind), rows.map(row => toolKind(row.name)));
});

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
  assert.equal(segments.filter(s => s.type === 'file-changes').length, 1);
  assert.equal(findTimelineEvent(segments, { cursor: '151' }).segment.cursor, '152');
  assert.equal(findTimelineEvent(segments, { callId: 'missing', cursor: '53' }), null);
  assert.equal(findTimelineEvent(segments, {}), null);
});

test('repeated turn updates expose one current summary without displacing public replies', () => {
  const update = (cursor, seq) => ({ kind: 'event', eventKey: 'workspace.changes', cursor, value: { seq } });
  const { segments } = buildTimelineSegments([
    update('1', 'alpha'),
    { kind: 'assistant', cursor: '2', text: '说明' },
    update('3', 'alpha'), update('4', 'alpha'),
    { kind: 'assistant', cursor: '5', text: '结果' },
    update('9007199254740993'),
  ]);
  assert.deepEqual(segments.map(s => s.text ?? s.seq), ['说明', 'alpha', '结果', '9007199254740993']);
  assert.equal(findTimelineEvent(segments, { cursor: '1' }).segment.cursor, '4');
  assert.equal(findTimelineEvent(segments, { cursor: '3' }).segment.cursor, '4');
});

test('tools defer serialization and command events never serialize the underlying record', () => {
  let formatted = 0;
  const args = { command: 'pwd', toJSON() { formatted++; return { command: this.command }; } };
  const { segments } = buildTimelineSegments([
    { kind: 'tool', callId: 'first', name: 'sh', status: 'completed', arguments: args },
    { kind: 'event', cursor: '2', eventKey: 'command', value: args },
    { kind: 'tool', callId: 'second', name: 'read', status: 'completed', arguments: args, output: 'restricted output',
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
  assert.equal(event.detail, 'pwd');
  assert.equal(formatted, 1);
});

test('tool outcomes stay distinct from restricted or unrecorded details', t => {
  const row = { kind: 'tool', name: 'read', callId: 'pi', status: 'completed',
    argumentsState: 'restricted', availability: 'restricted', restricted: true,
    arguments: { path: 'private.txt' }, output: 'private output', error: 'private error', details: { diff: '+private' } };
  const { root, session, render } = transcript(t, { rows: [row] });
  const step = () => root.querySelector('.process-step');
  assert.equal(step().querySelector('.process-step-label').textContent, '读取已完成');
  assert.equal(step().querySelector('.process-step-note').textContent, '· 详情受限');
  assert.equal(step().tagName, 'DIV');
  assert.doesNotMatch(root.textContent, /private/);
  for (const [status, label] of [['failed', '失败'], ['unknown', '状态未知'], [undefined, '状态未知']]) {
    session.rows = [{ ...row, status, restricted: undefined, argumentsState: undefined }];
    render();
    assert.equal(step().querySelector('.process-step-status').textContent, label);
    assert.doesNotMatch(step().textContent, /private|已完成/);
  }
  session.rows = [{ ...row, argumentsState: 'not_recorded', availability: 'not_recorded', restricted: false }];
  render();
  assert.match(step().textContent, /读取已完成.*未记录详情/);
  assert.doesNotMatch(step().textContent, /受限|private/);
  const liveTools = [{ call_id: 'pi', phase: 'tool_execution_end' }];
  const [group] = buildTimelineSegments([{ ...row, status: 'running' }], [], { liveTools }).segments;
  assert.equal(group.steps[0].status, 'unknown');
});

test('partially restricted tools expose only the separately authorized arguments or output', t => {
  const row = { kind: 'tool', name: 'read', callId: 'pi', status: 'completed',
    argumentsState: 'available', arguments: { path: 'original.txt' },
    availability: 'restricted', restricted: true, output: 'file contents', error: 'private error' };
  const { root, session, render, view } = transcript(t, { rows: [row] });
  assert.equal(view.locateEvent({ callId: 'pi' }), true);
  assert.match(root.textContent, /original\.txt/);
  assert.match(root.textContent, /输出受限/);
  assert.doesNotMatch(root.textContent, /file contents|private error/);
  session.rows = [{ ...row, argumentsState: 'restricted', availability: 'available', restricted: false, error: null }];
  render();
  assert.equal(view.locateEvent({ callId: 'pi' }), true);
  assert.match(root.textContent, /参数受限/);
  assert.match(root.textContent, /file contents/);
  assert.doesNotMatch(root.textContent, /original\.txt|输出受限/);
});

test('inline tool positions and flat-only calls are both honored without duplicating a shell argument', t => {
  const { root, view } = transcript(t, {
    rows: [
      { kind: 'tool', callId: 'early', name: 'bash', arguments: '{"command":"pwd"}' },
      { kind: 'assistant', cursor: '2', blocks: [
        { kind: 'text', text: '起始' }, { kind: 'tool', callId: 'early' }, { kind: 'text', text: '后续' },
      ], toolCalls: ['late'] },
      { kind: 'tool', callId: 'late', name: 'bash', arguments: { command: 'echo', cwd: 'src' },
        output: '首行', truncated: true },
    ],
  });
  const history = root.querySelector('#timeline-history');
  assert.deepEqual(history.children.map(node => node.className),
    ['turn-assistant', 'process-layer', 'turn-assistant', 'process-layer']);
  assert.equal(view.locateEvent({ callId: 'early' }), true);
  assert.equal(history.querySelector('.step-detail-cmd').textContent, '$ pwd');
  assert.equal(history.querySelector('.step-detail-pre'), null);
  assert.equal(view.locateEvent({ callId: 'late' }), true);
  assert.match(history.querySelector('.step-detail-pre').textContent, /"cwd": "src"/);
  assert.match(history.textContent, /部分输出/);
});

test('a tool split across history pages keeps its command and final result in either arrival order', () => {
  const start = { kind: 'tool', cursor: '1', callId: 'run', name: 'bash', status: 'running',
    argumentsState: 'available', arguments: '{"command":"pwd"}', output: undefined };
  const result = { kind: 'tool', cursor: '2', callId: 'run', name: 'tool', status: 'completed',
    argumentsState: 'not_recorded', arguments: undefined, availability: 'available', output: 'src' };
  for (const rows of [[start, result], [result, start]]) {
    const [group] = buildTimelineSegments(rows).segments;
    assert.equal(group.steps.length, 1);
    const [step] = group.steps;
    assert.equal(step.status, 'completed');
    assert.equal(step.name, 'bash');
    assert.equal(step.commandLine, 'pwd');
    assert.equal(step.output, 'src');
  }
  const restricted = { ...start, argumentsState: 'restricted', availability: 'restricted' };
  const [group] = buildTimelineSegments([start, result, restricted]).segments;
  assert.equal(group.steps[0].status, 'completed');
  assert.equal(group.steps[0].hasDetail, false);
  assert.equal(group.steps[0].output, '');
  assert.doesNotMatch(group.steps[0].summary, /pwd/);
  const [redacted] = buildTimelineSegments([
    { ...start, restricted: true, argumentsState: undefined, output: 'restricted' },
    { kind: 'tool', callId: 'run', status: 'completed', availability: 'available' },
  ]).segments;
  assert.equal(redacted.steps[0].hasDetail, false);
  assert.doesNotMatch(redacted.steps[0].summary, /pwd/);
});

test('heading closing markers leave language names ending in a hash intact', () => {
  const blocks = parseMarkdownBlocks('# 完成 C#\n## F# ##\n### 结论 ###\n#### 井号\\#');
  assert.deepEqual(blocks.map(b => b.text), ['完成 C#', 'F#', '结论', '井号\\#']);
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
  assert.equal(root.querySelector('.md-code-lines'), firstChunk);
});

test('a growing fence retains the selected text through the chunk threshold and closing marker', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  const fence = '```js\n';
  render(fence + 'const key');
  const source = root.querySelector('code');
  const first = source.firstChild;
  render(fence + 'const key = 1;');
  assert.equal(source.firstChild, first);
  assert.equal(root.querySelector('code'), source);
  document.getSelection = () => ({ isCollapsed: false, containsNode: node => node.contains(first) });
  const code = 'const key = 1;' + '\nconsole.log(key);'.repeat(180);
  render(fence + code);
  render(fence + code + '\n``');
  render(fence + code + '\n```');
  assert.equal(root.querySelector('code').firstChild, first);
  assert.equal(first.textContent, code);
  assert.equal(root.querySelector('pre').textContent, code);
  assert.ok(!root.querySelector('.md-code-block').classList.contains('is-streaming'));
});

test('an open code chunk stays in place when a split closing fence falls on the next chunk', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  const fence = '~~~text\n';
  const code = 'first\n'.repeat(239) + 'last';
  render(fence + code);
  const chunk = root.querySelectorAll('.md-code-lines').at(-1);
  const tail = chunk.firstChild;
  render(fence + code + '\n~~');
  assert.equal(root.querySelectorAll('.md-code-lines').length, 4);
  assert.equal(root.querySelector('pre').textContent, code + '\n~~');
  render(fence + code + '\n~~~');
  assert.equal(root.querySelectorAll('.md-code-lines').at(-1), chunk);
  assert.equal(chunk.firstChild, tail);
  assert.equal(root.querySelector('pre').textContent, code);
});

test('adding Markdown in the current paragraph preserves existing emphasis, text, links and list items', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  let text = '**工作区** [说明](https://example.test) 内容';
  render(text);
  const paragraph = root.querySelector('.md-p');
  const emphasis = paragraph.querySelector('strong');
  const link = paragraph.querySelector('a');
  const suffix = paragraph.childNodes.at(-1);
  for (const delta of ['继续', ' **测', '试**', ' 末尾', '\n\n- 第一项']) {
    text += delta;
    render(text);
    assert.equal(root.querySelector('.md-p'), paragraph);
    assert.equal(paragraph.querySelector('strong'), emphasis);
    assert.equal(paragraph.querySelector('a'), link);
    assert.equal(suffix.parentNode, paragraph);
  }
  const first = root.querySelector('li');
  render(text + '\n- 第二项');
  assert.equal(root.querySelector('li'), first);
  assert.equal(paragraph.textContent, '工作区 说明 内容继续 测试 末尾');
});

test('long CJK prose keeps exact sentences and extends only the trailing run', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  const sentence = '“逐句核对𠮷字与表情🥭，确认复制后的内容没有变化。”';
  const text = sentence.repeat(400);
  render(text);
  const run = root.querySelector('.md-run');
  assert.ok(run);
  assert.ok(run.textContent.endsWith('。”'));
  assert.equal(root.textContent, text);
  const more = sentence.repeat(180);
  render(text + more);
  assert.equal(root.querySelector('.md-run'), run);
  assert.equal(root.textContent, text + more);
  render(text + more + '尾部 **已完成**');
  assert.equal(root.querySelector('.md-run'), run);
  assert.equal(root.querySelector('strong').textContent, '已完成');
  assert.equal(root.textContent, text + more + '尾部 已完成');
  const unbroken = '𠮷'.repeat(5000);
  render(unbroken);
  assert.equal(root.querySelector('.md-run'), null);
  assert.equal(root.textContent, unbroken);
});

test('an active text selection defers splitting and settled CJK runs survive later inline markup', t => {
  const { root } = useFakeDom(t);
  const render = createStreamingMarkdown(root);
  const prefix = '句'.repeat(2047);
  render(prefix);
  const original = root.querySelector('.md-p').firstChild;
  document.getSelection = () => ({ isCollapsed: false, containsNode: node => node === original });
  render(prefix + '。下一句');
  assert.equal(root.querySelector('.md-p').firstChild, original);
  assert.equal(original.textContent, prefix + '。下一句');
  document.getSelection = () => ({ isCollapsed: true });
  render(prefix + '。下一句。');
  const settled = root.querySelector('.md-run');
  assert.equal(settled.textContent, prefix + '。');
  const text = prefix + '。下一句。';
  render(text + ' **加粗**');
  render(text + ' **加粗** [资料](https://example.test)');
  assert.equal(root.querySelector('.md-run'), settled);
  assert.equal(root.querySelector('.md-p').childNodes[1], original);
  assert.equal(root.textContent, text + ' 加粗 资料');
  assert.equal(root.querySelector('a').textContent, '资料');
});

test('unclosed delimiters and extremely nested quotes preserve their content', () => {
  const text = '没有标记。'.repeat(20000) + '['.repeat(12000);
  assert.deepEqual(parseInlineTokens(text), [{ type: 'text', value: text }]);
  assert.deepEqual(parseInlineTokens('\\*保留星号\\*'), [{ type: 'text', value: '*保留星号*' }]);
  const quote = parseMarkdownBlocks('>'.repeat(5000) + '原文');
  assert.match(JSON.stringify(quote), /原文/);
});

function transcript(t, overrides = {}, setup) {
  const { root } = useFakeDom(t);
  setup?.();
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
  const toggle = map => (key, value) => map.set(key, value);
  const callbacks = {
    onToggleGroupSteps: toggle(store.expandedGroups),
    onToggleStep: toggle(store.expandedSteps),
    onToggleChangesCard: toggle(store.expandedChanges),
    onToggleChangeFileDiff: (key, seq, index, open) => {
      store.expandedChangeFiles.set(`${key}:${seq}:${index}`, open);
      if (open) {
        const { diffs } = store.changesCache.get(`${key}:${seq}`);
        if (!diffs.has(index)) diffs.set(index, { loading: true });
      }
      render();
    },
  };
  const view = createTimelineView(callbacks, { close() {}, row() {} }, new Map());
  root.append(view.element);
  render();
  t.after(view.disconnect);
  return { root, store, session, view, render, callbacks };
}

test('admission without an echo keeps the submitted text and copy action stable until there is a matching outcome', t => {
  const { root, store, session, render } = transcript(t, { rows: [], running: false });
  const send = { text: '已提交的原文', attemptId: 'current', requestId: 'one', files: [], acceptedScope: {} };
  store.outgoing.set(session.key, send);
  store.drafts[session.key] = '不同的草稿';
  render();
  const label = () => root.querySelector('.send-status').textContent;
  assert.match(label(), /暂未收到回复/);
  const original = root.querySelector('.user-bubble-text');
  const copy = root.querySelector('.admission-actions button');
  assert.equal(copy.textContent, '复制原文');
  copy.focus();
  store.sessions.set(session.key, { ...session, rows: [{ kind: 'turn', status: 'failed', attemptId: 'other' }] });
  render();
  assert.match(label(), /暂未收到回复/);
  assert.equal(root.querySelector('.user-bubble-text'), original);
  assert.equal(root.querySelector('.admission-actions button'), copy);
  assert.equal(store.drafts[session.key], '不同的草稿');
  store.sessions.set(session.key, { ...session, rows: [{ kind: 'turn', status: 'failed', attemptId: 'current' }] });
  render();
  assert.match(label(), /执行失败/);
  assert.equal(root.querySelector('.user-bubble-text'), original);
  store.sessions.set(session.key, { ...session, running: true });
  render();
  assert.equal(root.querySelector('.admission-actions'), null);
  store.outgoing.delete(session.key);
  render();
  assert.equal(root.querySelector('.send-status'), null);
});

test('a delivery followed by execution failure retains local copy controls without asking for a refresh', t => {
  const { root, store, session, render } = transcript(t, { rows: [], running: false });
  store.outgoing.set(session.key, { text: '原文', requestId: 'A', files: [], acceptedScope: {}, executionFailed: true });
  render();
  assert.equal(root.querySelector('.send-status').textContent, '消息已送达，但执行失败');
  const actions = root.querySelector('.admission-actions');
  assert.deepEqual(actions.querySelectorAll('button').map(button => button.textContent), ['复制原文', '移除副本']);
  assert.equal(store.drafts[session.key], undefined);
});

test('admitted and rejected bubbles retain independent selection and removal targets', t => {
  const { root, store, session, render, callbacks } = transcript(t, { rows: [], running: false });
  const removed = [];
  callbacks.onDismissAdmission = (key, id) => removed.push([key, id]);
  const rejected = { requestId: 'B', text: '未发送的原文', files: [], unsent: true, at: 2 };
  const admitted = { requestId: 'A', text: '之前的原文', files: [], acceptedScope: {}, at: 1 };
  store.outgoing.set(session.key, admitted);
  store.messageCopies.set(session.key, [rejected]);
  store.drafts[session.key] = 'C';
  store.selectedFiles[session.key] = ['Y'];
  render();
  const [a, b] = root.querySelectorAll('.admission-actions');
  assert.doesNotMatch(a.textContent, /同步|回执/);
  assert.doesNotMatch(b.textContent, /同步会话/);
  assert.deepEqual(root.querySelectorAll('.user-bubble-text').map(node => node.textContent), [admitted.text, rejected.text]);
  assert.equal(b.previousElementSibling.querySelector('.send-status').textContent, '未发送');
  const selected = [];
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  t.after(() => {
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
    else delete globalThis.navigator;
  });
  document.getSelection = () => ({ selectAllChildren: node => selected.push(node.textContent) });
  b.querySelector('button').click();
  assert.deepEqual(selected, [rejected.text]);
  a.querySelectorAll('button').at(-1).click();
  store.outgoing.delete(session.key);
  render();
  assert.equal(root.querySelector('.admission-actions'), b);
  b.querySelectorAll('button').at(-1).click();
  assert.deepEqual(removed, [[session.key, 'A'], [session.key, 'B']]);
  assert.equal(store.drafts[session.key], 'C');
  assert.deepEqual(store.selectedFiles[session.key], ['Y']);
});

test('inbox deliveries refresh the matching media and leave other previews mounted', t => {
  const { root, store, render } = transcript(t, { rows: [
    { kind: 'assistant', cursor: '1', text: '附件', media: [{ type: 'image', resourceId: 'picture' }] },
  ] });
  const article = root.querySelector('article');
  assert.ok(article);
  store.inbox = [{ resource_id: 'separate' }];
  render();
  assert.equal(root.querySelector('article'), article);
  store.inbox = [{ resource_id: 'picture' }, ...store.inbox];
  render();
  assert.notEqual(root.querySelector('article'), article);
});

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

test('a fence spanning adjacent text blocks stays intact when the reply commits', t => {
  const parts = ['```ts\nexport', ' ', 'const x = true;\n```\n\n完成'].map(text => ({ kind: 'text', text }));
  const { root, session, render } = transcript(t, { rows: [], running: true, drafts: parts });
  const code = 'export const x = true;';
  assert.equal(root.querySelector('#live-slot pre').textContent, code);
  session.drafts = [];
  session.running = false;
  session.rows = [{ kind: 'assistant', cursor: '1', blocks: parts }];
  render();
  const history = root.querySelector('#timeline-history');
  assert.equal(history.querySelectorAll('article').length, 1);
  assert.equal(history.querySelector('pre').textContent, code);
  assert.equal(history.querySelector('.md-p').textContent, '完成');
  assert.equal(parts[0].text, '```ts\nexport');
});

test('streaming reports an incomplete live window outside the copyable response', t => {
  const draft = { kind: 'text', text: '```js\npart', truncated: true };
  const { root, session, render } = transcript(t, { rows: [], running: true, drafts: [draft] });
  const live = root.querySelector('#live-slot');
  assert.match(live.textContent, /仅显示部分/);
  assert.equal(live.querySelector('pre').textContent, 'part');
  draft.truncated = false;
  render(true);
  assert.doesNotMatch(live.textContent, /仅显示部分/);
  session.rows = [{ kind: 'gap', code: 'window_limit', cursor: '2' }];
  session.drafts = [];
  render();
  assert.match(live.textContent, /仅显示部分/);
  assert.doesNotMatch(live.textContent, /等待回复/);
});

test('a new permission preset invalidates exposed tool details and rich text even at the same cursor', t => {
  const tool = { kind: 'tool', cursor: '2', callId: 'check', name: 'read',
    argumentsState: 'available', arguments: { path: 'example.md' }, availability: 'available', output: '原文件内容' };
  const { root, view, session, render } = transcript(t, {
    permissions: { current: 'full' },
    rows: [{ kind: 'assistant', cursor: '1', text: '**检查**' }, tool],
    drafts: [{ kind: 'text', text: '正在继续' }], running: true,
  });
  assert.equal(view.locateEvent({ callId: 'check' }), true);
  const oldNodes = ['.step-detail-box', '.turn-assistant strong', '#live-slot .md-p'].map(s => root.querySelector(s));
  assert.ok(oldNodes.every(node => node?.isConnected));
  assert.match(root.textContent, /原文件内容/);
  session.permissions.current = 'read';
  tool.argumentsState = tool.availability = 'restricted';
  render(true);
  assert.ok(oldNodes.every(node => !node.isConnected));
  assert.doesNotMatch(root.textContent, /原文件内容|example\.md/);
  assert.match(root.textContent, /详情受限/);
});

test('a replaced reply leaves no stale turn preview or accessible description after reflow', t => {
  const { root, view, session, render } = transcript(t);
  const scroll = root.querySelector('#timeline-wrap');
  view.element.clientHeight = scroll.clientHeight = 400;
  scroll.scrollHeight = 900;
  view.afterLayout(false);
  root.querySelector('.turn-mark').dispatchEvent({ type: 'pointerenter' });
  const preview = root.querySelector('.turn-preview');
  assert.match(preview.textContent, /第一段/);
  session.rows = [session.rows[0], { ...session.rows[1], text: '更新后的回复' }];
  scroll.scrollHeight = scroll.clientHeight;
  render();
  assert.ok(preview.hidden);
  assert.doesNotMatch(root.textContent, /第一段/);
  scroll.scrollHeight = 900;
  view.afterLayout(false);
  assert.equal(root.querySelector('.turn-mark').getAttribute('aria-description'), '更新后的回复');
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

test('offscreen history with a selection stays mounted only while the selection is active', t => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ kind: 'user', cursor: String(i + 1), text: '第 ' + i + ' 轮' }));
  let observe;
  const { root } = transcript(t, { rows }, () => {
    globalThis.IntersectionObserver = class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() {}
    };
  });
  const scroll = root.querySelector('#timeline-wrap');
  scroll.clientHeight = 600;
  scroll.scrollHeight = 16000;
  const pages = root.querySelectorAll('.history-page');
  const tail = pages.at(-1);
  document.getSelection = () => ({ isCollapsed: false, containsNode: node => node === tail });
  observe([{ target: tail, isIntersecting: false }, { target: pages[0], isIntersecting: true }]);
  assert.equal(tail.querySelectorAll('.turn-user').length, 2);
  document.getSelection = () => ({ isCollapsed: true });
  observe([{ target: pages[1], isIntersecting: true }]);
  assert.equal(tail.childElementCount, 0);
  assert.equal(pages[1].querySelectorAll('.turn-user').length, 12);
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
  assert.equal(root.querySelector('.file-changes-item-btn').getAttribute('title'), 'src/index.js');
  assert.equal(root.querySelector('.file-changes-short').textContent, 'index.js');
  assert.equal(root.querySelector('.file-changes-subpath').textContent, 'src/');
  assert.match(root.textContent, /仅提供摘要/);
  assert.doesNotMatch(root.textContent, /正在加载|\+0/);
  session.features.push('changes.diff');
  render();
  assert.equal(view.locateEvent({ seq: 'ch', fileIndex: 0 }), true);
  assert.match(root.textContent, /正在加载文件差异/);
  entry.diffs.set(0, { availability: 'available', data: { diff: '+line\n'.repeat(1000), truncated: true } });
  render();
  assert.ok(root.querySelectorAll('.diff-line').length < 20);
  assert.match(root.textContent, /仅显示部分差异/);
  const fresh = { availability: 'available', data: { files: [{ path: 'src/next.js' }, { path: 'a.bin', binary: true },
    { path: 'big.txt', oversized: true }] }, diffs: new Map() };
  store.changesCache.set('bound:ch', fresh);
  render();
  assert.doesNotMatch(root.textContent, /正在加载|仅显示部分差异/);
  assert.equal(root.querySelector('.file-changes-item-btn').getAttribute('aria-expanded'), 'false');
  assert.equal(view.locateEvent({ seq: 'ch', fileIndex: 1 }), true);
  assert.equal(view.locateEvent({ seq: 'ch', fileIndex: 2 }), true);
  assert.equal(fresh.diffs.size, 0);
  assert.equal(view.locateEvent({ seq: 'ch', fileIndex: 0 }), true);
  assert.match(root.textContent, /正在加载文件差异/);
  assert.equal(fresh.diffs.size, 1);
  session.capabilities = { operations: { 'changes.diff': { enabled: false } } };
  render();
  assert.equal(root.querySelector('.diff-code-view'), null);
  assert.doesNotMatch(root.textContent, /正在加载/);
});

test('long process groups preserve chronology, attention rows, focus and direct navigation across pages', t => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    kind: 'tool', callId: 't' + i, name: i < 2 ? 'edit' : 'bash', cursor: String(i + 1),
    status: i === 75 ? 'awaiting_approval' : 'completed',
    arguments: { command: 'check ' + i }, output: '结果 ' + i,
  }));
  const { root, view, store } = transcript(t, { rows });
  const label = () => root.querySelector('.process-group-summary');
  const steps = () => root.querySelectorAll('.process-step');
  assert.match(label().textContent, /2 次编辑 · 998 条命令/);
  assert.equal(steps().length, 1);
  assert.match(steps()[0].textContent, /等待确认/);
  label().focus();
  label().click();
  assert.equal(document.activeElement, label());
  assert.equal(steps().length, 32);
  assert.equal(steps()[0].dataset.callId, 't0');
  const next = root.querySelectorAll('.process-pager button')[1];
  next.focus();
  next.click();
  assert.equal(document.activeElement, root.querySelectorAll('.process-pager button')[1]);
  assert.equal(steps()[0].dataset.callId, 't32');
  steps()[0].click();
  assert.match(root.querySelector('.step-detail-box').textContent, /结果 32/);
  assert.equal(view.locateEvent({ callId: 't999' }), true);
  assert.equal(steps().length, 8);
  assert.match(root.querySelector('.step-detail-box').textContent, /结果 999/);
  assert.equal(view.locateEvent({ cursor: '33' }), true);
  assert.equal(steps()[0].dataset.callId, 't32');
  assert.match(root.querySelector('.step-detail-box').textContent, /结果 32/);
  assert.ok([...store.expandedSteps.keys()].every(key => key.startsWith('bound:')));
  label().click();
  assert.equal(steps().length, 0);
});

test('a browser scroll during rewrap keeps a pinned history until the new width settles', t => {
  const { root, view } = transcript(t);
  const scroller = root.querySelector('#timeline-wrap');
  const column = root.querySelector('#timeline');
  column.clientWidth = 768;
  Object.assign(scroller, { clientHeight: 454, scrollHeight: 615, scrollTop: 161 });
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(view.pinned, true);
  // The browser anchors content before delivering the resize observation.
  column.clientWidth = 358;
  Object.assign(scroller, { clientHeight: 476, scrollHeight: 746, scrollTop: 71 });
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(view.pinned, true);
  view.afterLayout(false);
  assert.ok(scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = 71;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(view.pinned, false);
});

test('reflow keeps the active draft paragraph in place and preserves bottom following', t => {
  const { root, view } = transcript(t, { running: true, drafts: [{ kind: 'text', text: '长段落\n\n正在阅读' }] });
  const scroller = root.querySelector('#timeline-wrap');
  const column = root.querySelector('#timeline');
  const line = root.querySelectorAll('#timeline-live .md-p')[1];
  let lineOffset = 1200;
  line.getBoundingClientRect = () => ({ top: lineOffset - scroller.scrollTop, height: 40 });
  scroller.clientHeight = 600;
  scroller.scrollHeight = 3600;
  column.clientWidth = 768;
  scroller.scrollTop = lineOffset - 34;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(view.pinned, false);
  lineOffset = 2200;
  column.clientWidth = 340;
  view.afterLayout(false);
  assert.equal(line.getBoundingClientRect().top, 34);
  scroller.scrollTop = 3000;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(view.pinned, true);
  column.clientWidth = 768;
  view.afterLayout(false);
  assert.equal(view.pinned, true);
});

test('turn previews preserve whitespace boundaries, split replies and Unicode in a long unbroken line', () => {
  const rows = [
    { kind: 'user', cursor: '1', text: '  归纳\n\n结果  ' },
    { kind: 'assistant', cursor: '2', text: ' 第一部分  ' },
    { kind: 'assistant', cursor: '3', text: '  第二部分\t末尾' },
    { kind: 'user', cursor: '4', text: 'a'.repeat(179) + '𠮷'.repeat(50000) },
    { kind: 'assistant', cursor: '5', text: '检验'.repeat(100000) },
  ];
  const turns = buildTurnIndex(buildTimelineSegments(rows).segments);
  assert.equal(turns[0].prompt, '归纳 结果');
  assert.equal(turns[0].reply, '第一部分 第二部分 末尾');
  assert.equal(turns[1].prompt, 'a'.repeat(179) + '…');
  assert.equal(turns[1].reply, '检验'.repeat(90) + '…');
});

test('projection updates do not measure the turn rail before the live tail and composer are ready', t => {
  const { root, view, session, render } = transcript(t, {
    running: true, drafts: [{ kind: 'text', text: '## 当前任务\n\n继续检查。\n\n'.repeat(80) }],
  });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.scrollHeight = 12000;
  let reads = 0;
  for (const node of [scroller, view.element, root.querySelector('.turn-index')]) {
    Object.defineProperty(node, 'clientHeight', { get() { reads++; return 400; } });
  }
  session.rows = [...session.rows, { kind: 'user', cursor: '3', text: '核对' }];
  render();
  assert.equal(reads, 0);
  view.afterLayout(false);
  assert.ok(reads > 0);
  assert.equal(root.querySelector('.turn-mark[aria-current]').getAttribute('aria-label'), '第 2 轮，核对');
});

test('new turns appear on the rail while the focused earlier turn remains at the reading line', t => {
  const rows = [1, 2].map(i => ({ kind: 'user', cursor: String(i), text: '核对 ' + i }));
  const { root, view, session, render } = transcript(t, { rows });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 400;
  scroller.scrollHeight = 2100;
  const rail = root.querySelector('.turn-index');
  rail.clientHeight = 300;
  const position = () => root.querySelectorAll('.turn-user').forEach((node, i) => {
    node.getBoundingClientRect = () => ({ top: i * 500 - scroller.scrollTop, height: 50 });
  });
  position();
  view.afterLayout(false);
  scroller.scrollTop = 0;
  scroller.dispatchEvent({ type: 'scroll' });
  const mark = rail.querySelector('.turn-mark[aria-current]');
  mark.focus();
  assert.equal(mark.getAttribute('aria-label'), '第 1 轮，核对 1');
  session.rows = [...rows, { kind: 'user', cursor: '3', text: '核对 3' }];
  render();
  position();
  view.afterLayout(false);
  assert.equal(rail.querySelectorAll('.turn-mark').length, 3);
  assert.equal(rail.querySelector('.turn-mark[aria-current]'), mark);
  assert.equal(document.activeElement, mark);
  assert.equal(scroller.scrollTop, 0);
});

test('recycled rail controls follow the new target and retain the focused preview', t => {
  const rows = Array.from({ length: 36 }, (_, i) => ({ kind: 'user', cursor: String(i + 1), text: '核对 ' + i }));
  const { root, view } = transcript(t, { rows });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 400;
  scroller.scrollHeight = rows.length * 200;
  const rail = root.querySelector('.turn-index');
  rail.clientHeight = 102;
  root.querySelectorAll('.turn-user').forEach((node, index) => {
    node.getBoundingClientRect = () => ({ top: index * 200 - scroller.scrollTop, height: 60 });
  });
  view.afterLayout(false);
  const initial = new Set(rail.querySelectorAll('.turn-mark'));
  const focused = rail.querySelector('[aria-current]');
  focused.focus();
  scroller.scrollTop = 200;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(document.activeElement, focused);
  assert.ok(focused.isConnected);
  const current = rail.querySelector('[aria-current]');
  assert.equal(current.getAttribute('aria-label'), '第 2 轮，核对 1');
  const recycled = rail.querySelectorAll('.turn-mark').find(mark => initial.has(mark) && mark !== focused);
  assert.ok(recycled);
  const number = Number(recycled.getAttribute('aria-label').match(/第 (\d+)/)[1]);
  recycled.click();
  assert.equal(scroller.scrollTop, (number - 1) * 200 - 16);
  assert.equal(rail.querySelector('[aria-current]'), recycled);
});

test('a pending reading position survives a session switch before layout', t => {
  const { root, view, render, store, session } = transcript(t);
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 480;
  scroller.scrollHeight = 4000;
  const position = () => {
    root.querySelector('.turn-user').getBoundingClientRect = () => ({ top: 18 - scroller.scrollTop, height: 50 });
  };
  position();
  scroller.scrollTop = 537;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(view.pinned, false);
  store.sessions.set('other', { ...session, key: 'other' });
  const switchTo = key => {
    store.activeKey = key;
    render();
    position();
  };
  switchTo('other');
  view.afterLayout(false);
  assert.equal(view.pinned, true);
  switchTo(session.key);
  switchTo('other');
  switchTo(session.key);
  view.afterLayout(false);
  assert.equal(scroller.scrollTop, 537);
  assert.equal(view.pinned, false);
});

test('the first pinned layout samples complete turns once and ignores a tall outlier', t => {
  const rows = Array.from({ length: 56 }, (_, i) => ({ kind: 'user', cursor: String(i + 1), text: '回合 ' + i }));
  const { root, view } = transcript(t, { rows });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 480;
  scroller.scrollHeight = 18000;
  const pages = root.querySelectorAll('.history-page');
  const tail = pages.at(-1);
  const positions = [0, 320, 640, 2900, 3220, 3540, 3860, 4180];
  tail.getBoundingClientRect = () => ({ top: 11000 });
  pages.at(-2).getBoundingClientRect = () => ({ bottom: 10980 });
  tail.querySelectorAll('.turn-user').forEach((node, i) => {
    node.getBoundingClientRect = () => ({ top: positions[i] });
  });
  view.afterLayout(false);
  assert.equal(pages[0].style.height, (12 * 320 - 20) + 'px');
  positions.forEach((y, i) => { positions[i] = y * 2; });
  view.afterLayout(false);
  assert.equal(pages[0].style.height, (12 * 320 - 20) + 'px');
  assert.equal(view.pinned, true);
});

test('a scrollbar jump fills visible history before the next intersection notification', t => {
  const rows = Array.from({ length: 72 }, (_, i) => ({ kind: 'user', cursor: String(i + 1), text: '回合 ' + i }));
  const { root } = transcript(t, { rows });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 480;
  scroller.scrollHeight = 18000;
  scroller.getBoundingClientRect = () => ({ top: 60, bottom: 540, height: 480 });
  const pages = root.querySelectorAll('.history-page');
  pages.forEach((page, index) => {
    page.getBoundingClientRect = () => {
      const top = 60 + index * 3000 - scroller.scrollTop;
      return { top, bottom: top + 3000, height: 3000 };
    };
  });
  assert.equal(pages[1].childElementCount, 0);
  scroller.scrollTop = 5800;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.deepEqual(pages.map(page => page.childElementCount), [0, 12, 12, 0, 0, 12]);
  assert.equal(pages[1].querySelector('.turn-user').textContent, '回合 12');
  assert.equal(pages[2].querySelector('.turn-user').textContent, '回合 24');
});

test('a shorter than estimated page preserves its relative offset and fills the rest of the viewport', t => {
  const rows = Array.from({ length: 72 }, (_, i) => ({ kind: 'user', cursor: String(i + 1), text: '回合 ' + i }));
  const { root } = transcript(t, { rows });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 480;
  scroller.scrollHeight = 36000;
  scroller.getBoundingClientRect = () => ({ top: 60, bottom: 540, height: 480 });
  const pages = root.querySelectorAll('.history-page');
  const height = page => page.childElementCount ? 1200 : 6000;
  pages.forEach((page, index) => {
    page.getBoundingClientRect = () => {
      const top = 60 + pages.slice(0, index).reduce((sum, item) => sum + height(item), 0) - scroller.scrollTop;
      return { top, bottom: top + height(page), height: height(page) };
    };
  });
  scroller.scrollTop = 6000 + 4500;
  scroller.dispatchEvent({ type: 'scroll' });
  assert.equal(scroller.scrollTop, 6000 + 900);
  assert.deepEqual(pages.map(page => page.childElementCount), [0, 12, 12, 0, 0, 12]);
});

test('mounting an earlier page keeps the visible turn aligned and keeps keyboard focus when it leaves', t => {
  const rows = [];
  for (let i = 0; i < 60; i++) {
    rows.push({ kind: 'user', cursor: String(2 * i + 1), text: '回合 ' + i },
      { kind: 'tool', cursor: String(2 * i + 2), name: 'read', callId: 'item' + i, output: '记录 ' + i });
  }
  let observe;
  const { root, view } = transcript(t, { rows }, () => {
    globalThis.IntersectionObserver = class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() {}
    };
  });
  const scroller = root.querySelector('#timeline-wrap');
  scroller.clientHeight = 420;
  scroller.scrollHeight = 16000;
  const pages = root.querySelectorAll('.history-page');
  const height = page => page.childElementCount ? 3000 : parseFloat(page.style.height);
  pages.forEach((page, index) => {
    page.getBoundingClientRect = () => {
      const top = pages.slice(0, index).reduce((sum, p) => sum + height(p), 0) - scroller.scrollTop;
      return { top, height: height(page), bottom: top + height(page) };
    };
  });
  observe([{ target: pages[2], isIntersecting: true }]);
  pages[2].querySelectorAll('.turn-user').forEach((node, i) => {
    node.getBoundingClientRect = () => {
      const top = pages[2].getBoundingClientRect().top + i * 250;
      return { top, bottom: top + 50, height: 50 };
    };
  });
  scroller.scrollTop = height(pages[0]) + height(pages[1]) + 480;
  scroller.dispatchEvent({ type: 'scroll' });
  const top = pages[2].getBoundingClientRect().top;
  const mark = () => root.querySelector('.turn-mark[aria-current]').getAttribute('aria-label');
  assert.equal(mark(), '第 27 轮，回合 26');
  observe([{ target: pages[1], isIntersecting: true }]);
  assert.equal(pages[2].getBoundingClientRect().top, top);
  assert.equal(mark(), '第 27 轮，回合 26');
  const button = pages[2].querySelector('.process-step');
  button.focus();
  observe([{ target: pages[2], isIntersecting: false }]);
  assert.equal(button.isConnected, true);
  assert.equal(document.activeElement, button);
  button.blur();
  observe([{ target: pages[1], isIntersecting: false }]);
  assert.equal(button.isConnected, false);
  assert.equal(view.pinned, false);
});

test('delivery checks keep the original selectable and expose only local copy controls after uncertainty', t => {
  const { root, store, session, render } = transcript(t, { rows: [], running: false });
  const send = { text: '原消息', requestId: 'A', files: [] };
  store.outgoing.set(session.key, send);
  store.pendingRequests[session.key] = send;
  store.sending.add(session.key);
  render();
  const original = root.querySelector('.user-bubble-text');
  store.sending.delete(session.key);
  render();
  assert.equal(root.querySelector('.user-bubble-text'), original);
  assert.match(root.querySelector('.send-status').textContent, /确认消息是否送达/);
  assert.equal(root.querySelector('.admission-actions'), null);
  delete store.pendingRequests[session.key];
  store.outgoing.delete(session.key);
  store.messageCopies.set(session.key, [{ ...send, deliveryUnknown: true }]);
  render();
  assert.match(root.querySelector('.send-status').textContent, /暂时无法确认/);
  assert.deepEqual(root.querySelectorAll('.admission-actions button').map(b => b.textContent), ['复制原文', '移除副本']);
  assert.doesNotMatch(root.textContent, /重发|回执|同步|宿主|查阅/);
  const copy = root.querySelector('.user-bubble-text');
  const next = { ...send, requestId: 'B', text: '下一条' };
  store.outgoing.set(session.key, next);
  store.pendingRequests[session.key] = next;
  render();
  assert.equal(root.querySelector('.user-bubble-text'), copy);
  assert.deepEqual(root.querySelectorAll('.user-bubble-text').map(node => node.textContent), ['原消息', '下一条']);
  assert.equal(root.querySelectorAll('.admission-actions').length, 1);
});

test('interaction history uses known decisions, with no disclosure for raw routing fields or private answers', t => {
  const val = { kind: 'command_approval', decision: 'allow_once', request_id: 'private-id',
    get answers() { throw Error('private answers were read'); } };
  const row = { kind: 'event', cursor: '2', eventKey: 'interaction.history', value: val };
  const { root, session, render } = transcript(t, { rows: [row] });
  const label = () => root.querySelector('.process-step-label').textContent;
  assert.equal(label(), '命令执行 · 已允许一次');
  for (const [change, expected] of [
    [{ kind: 'file_approval', decision: 'decline' }, '文件修改 · 已拒绝'],
    [{ kind: 'question', reason: 'answered' }, '问题 · 已答复'],
    [{ kind: 'new-private-kind', decision: 'internal_decision' }, '交互记录'],
    [{ restricted: true, kind: 'permissions', decision: 'allow_session' }, '交互记录'],
  ]) {
    session.rows = [{ ...row, value: { ...change, task_id: 'private', answers: 'private' } }];
    render();
    assert.equal(label(), expected);
    assert.equal(root.querySelector('.process-step').tagName, 'DIV');
    assert.doesNotMatch(root.textContent, /task_id|request_id|private|internal_decision|allow_|工具详情/);
  }
  session.rows = [{ ...row, eventKey: 'compaction', value: { request_id: 'internal' } }];
  render();
  assert.equal(label(), '已压缩会话上下文');
  assert.equal(root.querySelector('.process-step').tagName, 'DIV');
});

test('command projections and legacy command entries expose only readable command content', t => {
  const cmd = { commandId: 'compact', arguments: '保留文件路径', requestId: 'private', taskId: 'internal', state: 'failed' };
  const event = value => ({ kind: 'event', cursor: '1', eventKey: 'command', value });
  const { root, session, store, render } = transcript(t, { rows: [event({ command: 'git status', request_id: 'private' })] });
  store.expandedSteps.set('bound:event:1', true);
  render();
  assert.equal(root.querySelector('.step-detail-title').textContent, '命令内容');
  assert.equal(root.querySelector('.step-detail-pre').textContent, 'git status');
  assert.doesNotMatch(root.textContent, /工具详情|宿主命令|request_id|private/);
  session.rows = [];
  session.commands = [cmd];
  store.expandedSteps.set('bound:cmd:private', true);
  render();
  assert.equal(root.querySelector('.step-detail-pre').textContent, '/compact 保留文件路径');
  assert.match(root.textContent, /失败/);
  assert.doesNotMatch(root.textContent, /task_id|request_id|internal|private|failed|state/);
  session.commands = [{ ...cmd, arguments: '' }];
  render();
  assert.equal(root.querySelector('.process-step').tagName, 'DIV');
  const hidden = { arguments_state: 'restricted', command_id: 'compact',
    get arguments() { throw Error('restricted arguments were read'); },
    get command() { throw Error('restricted command was read'); } };
  const [group] = buildTimelineSegments([
    event(hidden), event({ task_id: 'internal' }),
    { ...event(null), restricted: true, get value() { throw Error('hidden event read'); } },
    { kind: 'tool', callId: 'opaque', name: 'read', status: 'failed', error: { request_id: 'private' } },
  ]).segments;
  assert.ok(group.steps.every(step => !step.hasDetail && !step.detail));
});

test('file errors show bounded explanations even if a stale cache holds a raw transport exception', t => {
  const { root, store, render } = transcript(t, {
    rows: [{ kind: 'event', cursor: '1', eventKey: 'workspace.changes', value: { seq: 'ch' } }],
    features: ['changes.summary', 'changes.diff'],
  });
  const raw = 'failed: request_id=/private/path';
  store.changesCache.set('bound:ch', { availability: 'error', error: raw });
  render();
  assert.match(root.textContent, /暂时无法显示文件变更摘要/);
  assert.doesNotMatch(root.textContent, /request_id|private/);
  store.expandedChanges.set('bound:ch', true);
  store.expandedChangeFiles.set('bound:ch:0', true);
  for (const [error, text] of [[raw, /暂时无法显示文件差异/], ['denied', /没有权限查看文件差异/], ['oversized', /文件差异过大/]]) {
    store.changesCache.set('bound:ch', { availability: 'available', data: { files: [{ path: 'script.js' }] },
      diffs: new Map([[0, { availability: 'error', error }]]) });
    render();
    assert.match(root.textContent, text);
    assert.doesNotMatch(root.textContent, /request_id|private|oversized|denied/);
  }
});
