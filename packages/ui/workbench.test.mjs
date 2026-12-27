import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutFor } from './workbench-layout.js';
import { contextSections, createContextView, fileModules, hasContext, indexContext } from './context-view.js';
import { createStore } from './state.js';
import { buildTimelineSegments } from './timeline-model.js';
import { useFakeDom } from './test-dom.mjs';

const context = { session: true, useful: true };

test('a summary opens automatically only with relevant data and enough room for the reader', () => {
  const desktop = layoutFor(1440, {}, context);
  assert.equal(desktop.context, 'docked');
  assert.deepEqual([desktop.left, desktop.right], [304, 268]);
  assert.equal(layoutFor(1440, { context: 'closed' }, context).context, 'closed');
  assert.equal(layoutFor(1440, {}, { session: true }).context, 'closed');
  assert.equal(layoutFor(1440, { context: 'open' }, { session: true }).context, 'closed');
  assert.equal(layoutFor(1440, {}, { session: true, manual: true }).context, 'docked');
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
  assert.equal(layoutFor(1366, { left: '300px', right: Infinity }, context).left, 293);
});

test('default list keeps room for device labels while manual sizing remains authoritative', () => {
  for (const [width, left] of [[900,264],[1024,264],[1280,280],[1366,293],[1440,304],[1920,336]]) {
    const layout = layoutFor(width, {}, context);
    assert.equal(layout.left,left);
    assert.equal(layoutFor(width, {left:232}, context).left,232);
    assert.equal(layoutFor(width).left,layout.left);
  }
  assert.equal(layoutFor(1024,{},context).context,'closed');
  assert.equal(layoutFor(1024,{}, {...context,manual:true}).context,'docked');
  assert.equal(layoutFor(780,{},context).inset,0);
  assert.equal(layoutFor(1024,{}, {textSize:20}).left,314);
  assert.equal(layoutFor(1024,{left:277}, {textSize:20}).left,277);
  for (let width=781;width<=1366;width++) {
    const layout = layoutFor(width,{}, {...context,textSize:20});
    assert.ok(width-layout.inset-(layout.context==='docked'?layout.right:0)>=480);
  }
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
  assert.equal(hasContext(session), false);
  assert.ok(contextSections(store)[0].items.some(item => item.meta === '外部占用'));
  const details = () => contextSections(store).find(section => section.id === 'details').items;
  assert.ok(!details().some(item => item.meta === '可续聊'));
  session.occupancy = 'detached_idle';
  assert.ok(details().some(item => item.meta === '可续聊'));
});

function mountedContext(t, data, modules) {
  const { root, doc } = useFakeDom(t);
  const { store, session } = setup(data);
  const locations = [];
  const view = createContextView({ onLocate: target => locations.push(target) }, modules);
  const panel = view.render({ sessions: new Map() });
  panel.insertBefore = (node, next) => next ? next.before(node) : panel.append(node);
  root.setAttribute('role', 'tabpanel');
  root.tabIndex = 0;
  root.append(panel);
  const render = () => view.render(store);
  return { root, doc, store, session, render, locations };
}

const operations = { 'agent.list': { enabled: true }, 'job.list': { enabled: true } };

test('the overview reads only authorized task data and puts active work before past jobs', t => {
  const { root, store, session, render, doc } = mountedContext(t, { capabilities: { operations } });
  store.backgroundTasks = { key: 'key', partialAgents: true, agents: [
    { state: 'inactive' }, { label: '检查页面', state: 'resident' },
  ], jobs: [
    { state: 'completed', kind: '打包' }, { state: 'running', kind: '测试', progress: '12 / 36' },
  ] };
  assert.equal(hasContext(session, store.backgroundTasks), true);
  const panel = render();
  assert.match(root.textContent, /子代理.*部分.*检查页面.*驻留/);
  assert.match(root.textContent, /后台任务.*测试.*12 \/ 36.*运行中/);
  assert.doesNotMatch(root.textContent, /打包|未活跃|会话诊断/);
  const more = panel.querySelector('#context-items-jobs .context-more');
  more.click();
  assert.match(root.textContent, /打包.*已完成/);
  store.backgroundTasks.jobs[1].progress = '23 / 36';
  render();
  assert.match(root.textContent, /23 \/ 36/);
  assert.equal(doc.activeElement.textContent, '收起');
  session.capabilities = { operations: { 'agent.list': { enabled: true } } };
  render();
  assert.equal(doc.activeElement, root);
  assert.doesNotMatch(root.textContent, /测试|打包/);
  store.backgroundTasks.key = 'another';
  assert.equal(hasContext(session, store.backgroundTasks), false);
  render();
  assert.doesNotMatch(root.textContent, /子代理|后台任务|检查页面/);
});

test('a refreshed summary preserves focus on the same file, never the previous file index', t => {
  const { doc, store, render, locations } = mountedContext(t, {
    features: ['changes.summary'], rows: [{ kind: 'event', eventKey: 'workspace.changes', cursor: '8' }],
  }, fileModules);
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

test('outputs from one message have distinct keyboard targets even with the same cursor', t => {
  const media = ['draft.md', 'report.md'].map(name => ({
    type: 'file', availability: 'available', resourceId: name, name,
  }));
  const { doc, render, session } = mountedContext(t, { rows: [{ kind: 'assistant', cursor: '9', media }] }, fileModules);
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

test('files link to the correct message without entering the overview or disclosing hidden data', () => {
  const { store, session } = setup({ rows: [
    { kind: 'user', text: '检查工作区', cursor: '1' },
    { kind: 'assistant', text: '见 [rovewire-ref:/src/feature.ts:12]', cursor: '2',
      reasoning: 'private', media: [{ type: 'file', availability: 'restricted', resourceId: 'secret' },
        { type: 'file', name: 'results.csv', availability: 'available', resourceId: 'file' }] },
    { kind: 'tool', name: 'read', cursor: '3', callId: 'read1', status: 'completed',
      output: 'private', arguments: { command: 'private' } },
    { kind: 'user', text: '再确认一次', cursor: '4' },
  ], liveTools: [{ callId: 'read1', status: 'running' }, { callId: 'run', status: 'running', name: 'test' }] });
  const sections = Object.fromEntries(contextSections(store, fileModules).map(section => [section.id, section.items]));
  assert.equal(hasContext(session), false);
  assert.doesNotMatch(JSON.stringify(contextSections(store)), /feature.ts|results.csv|检查工作区/);
  assert.equal(sections.sources[0].target.cursor, '2');
  assert.equal(sections.sources[0].label, 'feature.ts');
  assert.equal(sections.outputs[0].label, 'results.csv');
  assert.equal(sections.tools, undefined);
  assert.doesNotMatch(JSON.stringify(sections), /private|secret/);
  assert.equal(indexContext(session.rows), indexContext(session.rows));
  session.rows = [{ kind: 'user', cursor: '1', text: '普通对话' }];
  session.liveTools = [];
  assert.equal(hasContext(session), false);
});

test('the transcript updates a restricted call and never exposes it in the overview', () => {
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
    assert.equal(section, undefined);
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
    assert.equal(tools, undefined);
  }
});

test('a long tool history cannot trigger, fill or change the overview', () => {
  const { store, session } = setup({ capabilities: { operations }, liveTools: [
    { callId: 'x', name: 'spawn_agent', status: 'running' },
  ] });
  // A reader focused on background tasks must not index even a single event.
  const rows = new Array(100000);
  Object.defineProperty(rows, 500, { get() { assert.fail('task overview read transcript'); } });
  session.rows = rows;
  assert.equal(hasContext(session), false);
  assert.deepEqual(contextSections(store).map(s => s.id), ['details']);
  store.backgroundTasks = { key: session.key, agents: [], jobs: [{ kind: '构建', state: 'running' }] };
  const initial = contextSections(store);
  session.liveTools = [{ callId: 'y', name: 'job.list', status: 'failed' }];
  assert.deepEqual(initial.map(s => s.id), ['jobs']);
  assert.deepEqual(contextSections(store), initial);
});

test('recent file totals belong to a single authorized summary and preserve file indices', () => {
  const { store, session } = setup({ rows: ['old', 'new'].map(seq => ({
    kind: 'event', eventKey: 'workspace.changes', value: { seq },
  })) });
  for (const seq of ['old', 'new']) store.changesCache.set('key:' + seq, {
    availability: 'available', data: { has_more: true, files: [{}, { display: seq + '.js' }], added: 4, deleted: 1 },
  });
  const files = () => contextSections(store, fileModules).find(section => section.id === 'changes');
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
  assert.equal(hasContext(session), false);
  assert.deepEqual(contextSections(store)[0].items.slice(0, 2).map(item => item.target.dock), ['interaction', 'queue']);
  const example = [['plan', ({ session }) => session.plan && { title: '计划', items: session.plan }]];
  assert.deepEqual(contextSections(store, example), []);
  session.plan = [{ label: '检查结果' }];
  assert.equal(contextSections(store, example)[0].items[0].label, '检查结果');
});
