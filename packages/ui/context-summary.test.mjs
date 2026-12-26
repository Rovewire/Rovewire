import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useFakeDom } from './test-dom.mjs';
import { createStore } from './state.js';
import { partitionTimelineRows } from './timeline-model.js';
import { reconcileHistory } from './session-stream.js';
import { contextSections, createContextView, fileModules, indexContext, summaryModules } from './context-view.js';

const file = name => ({ type: 'file', availability: 'available', resourceId: name, name });
const change = seq => ({ kind: 'event', eventKey: 'workspace.changes', cursor: 'c' + seq,
  value: { seq, turn_id: seq } });
const snapshot = name => ({ availability: 'available', data: { files: [{ path: name }], added: 3, deleted: 1 } });

function setup(rows = []) {
  const store = createStore();
  const session = { key: 's', sessionId: 'session', viewId: 'v', cut: '4', host: 'h', workspaceId: 'w', rows,
    capabilities: { operations: { 'agent.list': { enabled: true }, 'job.list': { enabled: true },
      'changes.summary': { enabled: true } } } };
  store.activeKey = session.key;
  store.sessions.set(session.key, session);
  return { store, session, sections: () => contextSections(store, summaryModules) };
}

function mount(t, store) {
  const { root, doc } = useFakeDom(t);
  const located = [];
  const view = createContextView({ onLocate: target => located.push(target) }, summaryModules);
  const panel = view.render({ sessions: new Map() });
  panel.insertBefore = (node, next) => next ? next.before(node) : panel.append(node);
  root.append(panel);
  view.render(store);
  return { root, doc, located, render: () => view.render(store) };
}

test('summary orders real outputs, tasks, plan, sources and only this turn’s cached change', () => {
  const { store, session, sections } = setup([
    change('before'), { kind: 'user', cursor: '2', media: [file('source.md')] },
    { kind: 'assistant', cursor: '3', text: '参考 [rovewire-ref:/src/index.js:22]',
      media: [file('report.md'), { ...file('private'), availability: 'restricted' }] },
    { kind: 'tool', name: 'spawn_agent', output: 'private' }, change('now'),
  ]);
  partitionTimelineRows(session.rows);
  store.changesCache.set('s:before', snapshot('old.js'));
  store.changesCache.set('s:now', snapshot('current.js'));
  store.backgroundTasks = { key: 's', agents: [{ state: 'resident' }], jobs: [{ state: 'running', kind: '构建' }] };
  session.plan = { items: [{ text: '整理结果', state: 'in_progress' }] };
  const list = sections();
  assert.deepEqual(list.map(s => s.id), ['outputs', 'agents', 'jobs', 'plan', 'sources', 'changes']);
  assert.equal(list[0].items[0].label, 'report.md');
  assert.equal(list[4].title, '来源');
  assert.deepEqual(list[4].items.map(item => item.target.cursor), ['2', '3']);
  assert.deepEqual(list[5].items[0].target, { seq: 'now', fileIndex: 0, cursor: 'cnow' });
  assert.doesNotMatch(JSON.stringify(list), /private|old\.js|spawn_agent/);
  session.controls = { turn_id: 'new' };
  assert.ok(!sections().some(s => s.id === 'changes'));
  delete session.controls;
  store.changesCache.delete('s:now');
  assert.ok(!sections().some(s => s.id === 'changes'));
  assert.equal(contextSections(store, fileModules)[0].items[0].label, 'old.js');
});

test('an unprimed task summary never accesses history, even for a pending plan', () => {
  const rows = new Array(100000);
  Object.defineProperty(rows, 500, { get() { assert.fail('history access'); } });
  const { store, session, sections } = setup(rows);
  store.backgroundTasks = { key: 's', agents: [], jobs: [{ kind: '检查', state: 'running' }] };
  assert.deepEqual(sections().map(s => s.id), ['jobs']);
  store.backgroundTasks = null;
  session.plan = { items: [{ text: '检查', state: 'pending' }] };
  assert.deepEqual(sections().map(s => s.id), ['plan']);
});

test('inbox metadata is reused through task updates and replaced with the latest authorized snapshot', () => {
  const { store, session, sections } = setup([
    { kind: 'assistant', cursor: '1', media: [file('media')] },
    { kind: 'user', cursor: '2', availability: 'restricted',
      get text() { assert.fail('redacted text'); }, media: [file('private')] },
  ]);
  partitionTimelineRows(session.rows);
  let reads = 0;
  store.inbox = [{ resource_id: 'media', kind: 'file', get name() { reads++; return 'draft.md'; } }];
  const outputs = sections()[0].items;
  assert.equal(outputs[0].label, 'draft.md');
  store.backgroundTasks = { key: 's', agents: [{ state: 'resident' }], jobs: [] };
  assert.equal(sections()[0].items, outputs);
  assert.equal(reads, 1);
  assert.deepEqual(sections().map(s => s.id), ['outputs', 'agents']);
  store.inbox = [{ resource_id: 'media', kind: 'file', name: 'report.md' }];
  assert.equal(sections()[0].items[0].label, 'report.md');
});

test('one timeline pass collects committed pointers, reuses no-op sync and discards redactions', () => {
  let reads = 0;
  const tool = { kind: 'tool', get arguments() { assert.fail('tool payload'); } };
  const message = { kind: 'assistant', cursor: '1', media: [file('first.md')],
    get text() { reads++; return 'x'.repeat(150000); } };
  const { store, session, sections } = setup([tool, message]);
  store.backgroundTasks = { key: 's', agents: [{ state: 'resident' }], jobs: [] };
  partitionTimelineRows(session.rows);
  const first = indexContext(session.rows);
  const sync = { ...session, rows: [...session.rows], live: { after: '9' } };
  reconcileHistory(session, sync);
  assert.equal(indexContext(sync.rows), first);
  for (let i = 0; i < 20; i++) {
    partitionTimelineRows(sync.rows);
    assert.equal(sections()[0].items[0].label, 'first.md');
  }
  assert.equal(reads, 1);
  const updated = { ...session, rows: [tool, { kind: 'assistant', cursor: '1',
    media: [{ ...file('first.md'), availability: 'restricted' }] }] };
  reconcileHistory(session, updated);
  store.sessions.set('s', updated);
  partitionTimelineRows(updated.rows);
  assert.deepEqual(sections().map(s => s.id), ['agents']);
});

test('long-running workers collapse to accurate counts and retain keyboard focus on refresh', t => {
  const { store, session } = setup();
  store.backgroundTasks = { key: session.key, partialAgents: true, agents: [
    { state: 'accepted' }, { state: 'resident', label: '检查文档' }, { state: 'inactive' }, { state: 'inactive' },
  ], jobs: Array.from({ length: 10 }, (_, i) => ({ kind: '任务' + i, state: i ? 'completed' : 'failed' })) };
  const { root, doc, render } = mount(t, store);
  const agents = root.querySelector('#summary-items-agents');
  assert.match(agents.textContent, /1 启动中.*1 驻留.*2 未活跃/);
  assert.doesNotMatch(agents.textContent, /完成|检查文档/);
  agents.querySelector('.context-digest').click();
  assert.match(agents.textContent, /检查文档/);
  store.backgroundTasks.agents[1].state = 'inactive';
  render();
  assert.equal(doc.activeElement.getAttribute('aria-expanded'), 'true');
  const jobs = root.querySelector('#summary-items-jobs');
  assert.match(jobs.textContent, /1 失败.*9 已完成/);
  jobs.querySelector('.context-digest').click();
  jobs.querySelector('.context-more').click();
  assert.match(doc.activeElement.textContent, /任务6/);
  session.capabilities.operations['agent.list'].enabled = false;
  render();
  assert.equal(root.querySelector('#summary-items-agents'), null);
});

test('a live task replacing focused details returns focus to the summary region', t => {
  const { store } = setup();
  const { root, doc, render } = mount(t, store);
  root.setAttribute('role', 'region');
  root.setAttribute('tabindex', '0');
  root.querySelector('#summary-items-details .context-row').focus();
  store.backgroundTasks = { key: 's', agents: [], jobs: [{ kind: '导出', state: 'running' }] };
  render();
  assert.equal(root.querySelector('#summary-items-details'), null);
  assert.equal(doc.activeElement, root);
});

test('file groups show three clickable rows, while an empty overview falls back to session details', t => {
  const { store, session, sections } = setup([change('old'), { kind: 'user', cursor: '2' }]);
  store.changesCache.set('s:old', snapshot('old.js'));
  assert.deepEqual(sections().map(s => s.id), ['details']);
  session.rows = [{ kind: 'assistant', cursor: '3', media: ['a', 'b', 'c', 'd'].map(file) }];
  const { root, located } = mount(t, store);
  assert.deepEqual(sections().map(s => s.id), ['outputs']);
  const files = root.querySelector('#summary-items-outputs');
  assert.equal(files.querySelectorAll('.context-row').length, 3);
  files.querySelector('.context-more').click();
  const all = files.querySelectorAll('.context-row');
  assert.equal(all.length, 4);
  all[3].click();
  assert.deepEqual(located, [{ cursor: '3' }]);
});
