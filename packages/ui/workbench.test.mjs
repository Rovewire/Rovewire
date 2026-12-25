import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutFor } from './workbench-layout.js';
import { contextSections, createContextView, hasContext, indexContext } from './context-view.js';
import { createStore } from './state.js';
import { buildTimelineSegments } from './timeline-model.js';
import { useFakeDom } from './test-dom.mjs';

const context = { session: true, useful: true };

test('a summary opens automatically only with relevant data and enough room for the reader', () => {
  const desktop = layoutFor(1440, {}, context);
  assert.equal(desktop.context, 'docked');
  assert.deepEqual([desktop.left, desktop.right], [248, 268]);
  assert.equal(layoutFor(1440, { context: 'closed' }, context).context, 'closed');
  assert.equal(layoutFor(1440, {}, { session: true }).context, 'closed');
  assert.equal(layoutFor(1440, { context: 'open' }, { session: true }).context, 'docked');
  assert.equal(layoutFor(1440, { context: 'open' }).context, 'closed');
  assert.equal(layoutFor(920, {}, context).context, 'closed');
  assert.equal(layoutFor(920, {}, { ...context, overlay: true }).context, 'overlay');
  assert.equal(layoutFor(920, { collapsed: true }, context).context, 'docked');
  assert.equal(layoutFor(390, {}, { ...context, overlay: true }).context, 'overlay');
});

test('continuous resizes enforce the center minimum without erasing the preferred widths', () => {
  const prefs = { left: 400, right: 450 };
  for (let width = 340; width <= 3440; width++) {
    const layout = layoutFor(width, prefs, context);
    if (layout.compact) assert.equal(layout.inset, 0);
    else if (layout.context === 'docked') {
      assert.ok(layout.left >= 224 && layout.right >= 244);
      assert.ok(width - layout.inset - layout.right >= 540);
    } else assert.ok(width - layout.inset >= 480);
  }
  const wide = layoutFor(1920, prefs, context);
  assert.deepEqual([wide.left, wide.right], [400, 450]);
  assert.equal(layoutFor(1366, { left: '300px', right: Infinity }, context).left, 235);
});

function setup(extra) {
  const store = createStore();
  store.activeKey = 'key';
  const session = { key: 'key', host: 'test', rows: [], ...extra };
  store.sessions.set('key', session);
  return { store, session };
}

test('a locked session uses a short state and never advertises an immediately available continuation', () => {
  const { store, session } = setup({ mode: 'continue', workspaceId: 'ws', occupancy: 'external_locked',
    rows: [{ kind: 'user', text: 'question', cursor: '1' }] });
  store.catalog = { workspaces: [{ workspaceId: 'ws', host: 'test', label: 'project' }] };
  const sections = contextSections(store);
  assert.equal(sections.find(section => section.id === 'activity').meta, '外部占用');
  const details = () => contextSections(store).find(section => section.id === 'details').items;
  assert.ok(!details().some(item => item.meta === '可续聊'));
  session.occupancy = 'detached_idle';
  assert.ok(details().some(item => item.meta === '可续聊'));
});

function mountedContext(t, data) {
  const { root, doc } = useFakeDom(t);
  const { store, session } = setup(data);
  const locations = [];
  const view = createContextView({ onLocate: target => locations.push(target) });
  const panel = view.render({ sessions: new Map() });
  panel.insertBefore = (node, next) => next ? next.before(node) : panel.append(node);
  root.setAttribute('role', 'tabpanel');
  root.tabIndex = 0;
  root.append(panel);
  const render = () => view.render(store);
  return { root, doc, store, session, render, locations };
}

test('a new live tool does not redirect keyboard activation of an earlier call', t => {
  const call = { callId: 'a', name: 'read', status: 'running' };
  const { doc, root, session, render, locations } = mountedContext(t, { liveTools: [call] });
  render().querySelector('#context-items-tools button').focus();
  session.liveTools = [{ ...call, callId: 'b' }];
  session.rows = [{ ...call, kind: 'tool', status: 'completed', cursor: '7' }];
  render();
  doc.activeElement.click();
  assert.deepEqual(locations, [{ callId: 'a', cursor: '7' }]);
  session.rows = [];
  render();
  assert.equal(doc.activeElement.getAttribute('aria-controls'), 'context-items-tools');
  session.liveTools = [];
  render();
  assert.equal(doc.activeElement, root);
});

test('a refreshed summary preserves focus on the same file, never the previous file index', t => {
  const { doc, store, render, locations } = mountedContext(t, {
    features: ['changes.summary'], rows: [{ kind: 'event', eventKey: 'workspace.changes', cursor: '8' }],
  });
  const files = [{ file_id: 'a', path: '/one/index.js' }, { file_id: 'b', path: '/two/index.js' }];
  store.changesCache.set('key:8', { availability: 'available', data: { files } });
  render().querySelector('#context-items-changes button').focus();
  files.reverse();
  render();
  doc.activeElement.click();
  assert.equal(locations[0].fileIndex, 1);
  files[1] = { file_id: 'c', path: '/one/index.js' };
  render();
  assert.equal(doc.activeElement.getAttribute('aria-controls'), 'context-items-changes');
});

test('tools grouping control keeps focus when a new call inserts a pagination button', t => {
  const rows = ['read', 'read', 'edit', 'build', 'check', 'list'].map((name, i) => ({
    kind: 'tool', name, callId: 'call' + i, cursor: String(i), status: 'completed',
  }));
  const { doc, session, render } = mountedContext(t, { rows });
  render().querySelector('#context-items-tools .context-more').focus();
  session.liveTools = [{ callId: 'new', name: 'search', status: 'running' }];
  render();
  assert.equal(doc.activeElement.textContent, '按执行顺序查看');
  doc.activeElement.click();
  assert.equal(doc.activeElement.textContent, '按工具归纳');
});

test('outputs from one message have distinct keyboard targets even with the same cursor', t => {
  const media = ['draft.md', 'report.md'].map(name => ({
    type: 'file', availability: 'available', resourceId: name, name,
  }));
  const { doc, render, session } = mountedContext(t, { rows: [{ kind: 'assistant', cursor: '9', media }] });
  render().querySelector('#context-items-outputs button').focus();
  session.rows = [{ kind: 'assistant', cursor: '9', media: [...media].reverse() }];
  render();
  assert.match(doc.activeElement.textContent, /draft\.md/);
});

test('plan pagination gives keyboard and assistive technology a focusable first new step', t => {
  const items = Array.from({ length: 8 }, (_, i) => ({ text: 'Step ' + i, state: 'pending' }));
  const { doc, render } = mountedContext(t, { plan: { items } });
  const more = render().querySelector('#context-items-plan .context-more');
  more.focus();
  more.click();
  assert.match(doc.activeElement.textContent, /Step 6/);
  assert.equal(doc.activeElement.tabIndex, -1);
});

test('show only a complete host plan and keep the next step visible in long plans', () => {
  const { store, session } = setup({});
  const plan = () => contextSections(store).find(section => section.id === 'plan');
  for (const items of [null, [], [{ text: ' ', state: 'completed' }], [{ text: '测试', state: 'other' }]]) {
    session.plan = { items };
    assert.equal(hasContext(session), false);
    assert.equal(plan(), undefined);
  }
  session.plan = { revision: 'p1', plan_id: 'p', items: Array.from({ length: 9 }, (_, i) => ({
    text: '步骤 ' + i, state: i < 7 ? 'completed' : i === 7 ? 'in_progress' : 'pending',
  })) };
  assert.equal(hasContext(session), true);
  assert.equal(plan().meta, '7 / 9');
  assert.equal(plan().items.length, 9);
  assert.equal(plan().grouped[0].label, '步骤 7');
  assert.equal(plan().grouped[0].status, '进行中');
  session.plan.items.forEach(item => item.state = 'completed');
  assert.equal(plan().meta, '9 / 9');
  assert.equal(plan().grouped, null);
  delete session.plan;
  assert.equal(hasContext(session), false);
});

test('summary excludes hidden data and links available sources to the correct message', () => {
  const { store, session } = setup({ rows: [
    { kind: 'user', text: '检查工作区', cursor: '1' },
    { kind: 'assistant', text: '见 [rovewire-ref:/src/feature.ts:12]', cursor: '2',
      reasoning: 'private', media: [{ type: 'file', availability: 'restricted', resourceId: 'secret' },
        { type: 'file', name: 'results.csv', availability: 'available', resourceId: 'file' }] },
    { kind: 'tool', name: 'read', cursor: '3', callId: 'read1', status: 'completed',
      output: 'private', arguments: { command: 'private' } },
    { kind: 'user', text: '再确认一次', cursor: '4' },
  ], liveTools: [{ callId: 'read1', status: 'running' }, { callId: 'run', status: 'running', name: 'test' }] });
  const sections = Object.fromEntries(contextSections(store).map(section => [section.id, section.items]));
  assert.equal(hasContext(session), true);
  assert.equal(sections.activity[0].target.cursor, '4');
  assert.equal(sections.sources[0].label, 'feature.ts');
  assert.equal(sections.outputs[0].label, 'results.csv');
  assert.deepEqual(sections.tools.map(item => item.target.callId), ['run', 'read1']);
  assert.doesNotMatch(JSON.stringify(sections), /private|secret/);
  assert.equal(indexContext(session.rows), indexContext(session.rows));
  session.rows = [{ kind: 'user', cursor: '1', text: '普通对话' }];
  session.liveTools = [];
  assert.equal(hasContext(session), false);
});

test('the transcript and inspector follow the same live call without importing its details', () => {
  const saved = { kind: 'tool', cursor: '7', callId: 'x', name: 'read', status: 'proposed',
    argumentsState: 'restricted', availability: 'restricted' };
  const { store, session } = setup({ rows: [saved] });
  const live = { call_id: 'x', name: 'read', arguments: 'private input', output: 'private output',
    availability: 'available', argumentsState: 'available' };
  for (const [update, label] of [
    [{ status: 'awaiting_approval' }, '等待确认'], [{ status: 'running' }, '运行中'],
    [{ status: 'failed' }, '失败'], [{ status: 'cancelled' }, '已取消'],
    [{ phase: 'tool_execution_end' }, '状态未知'], [{ phase: 'end' }, '状态未知'],
  ]) {
    session.liveTools = [{ ...live, ...update }];
    const { segments, unmatchedLiveTools } = buildTimelineSegments(session.rows, [], session);
    const [step] = segments[0].steps;
    const section = contextSections(store).find(s => s.id === 'tools');
    assert.equal(step.statusLabel, label);
    assert.deepEqual(section.items.map(item => item.meta), [label]);
    assert.equal(section.items[0].target.callId, saved.callId);
    assert.deepEqual(unmatchedLiveTools, []);
    assert.equal(step.hasDetail, false);
    assert.doesNotMatch(JSON.stringify([section, step, step.summary, step.argsFormatted]), /private/);
  }
});

test('a replayed proposal cannot reopen a terminal call in either view', () => {
  const pending = { kind: 'tool', cursor: '1', callId: 'x', name: 'edit', status: 'proposed' };
  const done = { ...pending, cursor: '2', status: 'completed' };
  const result = { ...done, name: 'tool' };
  for (const [rows, liveTools] of [
    [[result, pending], [pending]], [[pending, result], [{ ...pending, status: 'running' }]],
    [[pending], [done, pending]], [[], [done, pending]],
  ]) {
    const { store, session } = setup({ rows, liveTools });
    const { segments, unmatchedLiveTools } = buildTimelineSegments(rows, [], session);
    const statuses = [...segments.flatMap(group => group.steps), ...unmatchedLiveTools].map(item => item.status);
    assert.deepEqual(statuses, ['completed']);
    const tools = contextSections(store).find(s => s.id === 'tools');
    assert.deepEqual(tools.items.map(item => item.meta), ['已完成']);
    assert.equal(tools.items[0].label, '编辑');
  }
});

test('repeated completed tools share a latest target while failures and live steps remain actionable', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    kind: 'tool', cursor: String(i), callId: 'c' + i, name: 'edit', status: i === 10 ? 'failed' : 'completed',
  }));
  const { store, session } = setup({ rows, liveTools: [{ callId: 'live', name: 'edit', status: 'running' }] });
  const tools = () => contextSections(store).find(s => s.id === 'tools');
  const { grouped, items } = tools();
  assert.equal(items.length, 1001);
  assert.equal(tools().items, items);
  assert.deepEqual(grouped.map(item => item.target.callId), ['live', 'c999', 'c10']);
  assert.equal(grouped[1].repetitions, 999);
  assert.equal(grouped[2].tone, 'danger');
  session.liveTools[0].status = 'completed';
  assert.notEqual(tools().items, items);
  assert.equal(tools().grouped[0].repetitions, 1000);
});

test('recent file totals belong to a single authorized summary and preserve file indices', () => {
  const { store, session } = setup({ rows: ['old', 'new'].map(seq => ({
    kind: 'event', eventKey: 'workspace.changes', value: { seq },
  })) });
  for (const seq of ['old', 'new']) store.changesCache.set('key:' + seq, {
    availability: 'available', data: { has_more: true, files: [{}, { display: seq + '.js' }], added: 4, deleted: 1 },
  });
  const files = () => contextSections(store).find(section => section.id === 'changes');
  assert.equal(files(), undefined);
  session.features = ['changes.summary'];
  assert.equal(files().added, 4);
  assert.equal(files().items[0].label, 'new.js');
  assert.equal(files().items[0].target.fileIndex, 1);
  assert.match(files().title, /部分/);
  session.capabilities = { operations: { 'changes.summary': { enabled: false } } };
  assert.equal(files(), undefined);
});

test('pending actions precede optional modules and absent capabilities contribute no placeholder', () => {
  const { store, session } = setup({ summary: { count: 2 }, queue: [{ id: 'queued' }] });
  assert.equal(hasContext(session), true);
  assert.deepEqual(contextSections(store)[0].items.map(item => item.target.dock), ['interaction', 'queue']);
  const example = [['plan', ({ session }) => session.plan && { title: '计划', items: session.plan }]];
  assert.deepEqual(contextSections(store, example), []);
  session.plan = [{ label: '检查结果' }];
  assert.equal(contextSections(store, example)[0].items[0].label, '检查结果');
});
