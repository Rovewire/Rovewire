import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConversationView } from './conversation-view.js';
import { canRespondInteraction, createInteractionView, interactionKey } from './interaction-view.js';
import { contextSections, hasContext } from './context-view.js';
import { focusDockTarget } from './workbench.js';
import { createStore, getSessionStatus } from './state.js';
import { useFakeDom } from './test-dom.mjs';

function request(kind, prompt, item = {}) {
  return {
    interaction_id: kind, revision: 'r1', kind, prompt, is_blocking: true, state: 'open',
    available_decisions: [], scope: 'once', ...item,
  };
}

function scenario(t, pending) {
  const { root } = useFakeDom(t);
  const operations = {
    'interaction.claim': { enabled: true },
    'interaction.read': { enabled: true },
    'interaction.respond': { enabled: true },
  };
  const session = {
    key: 's', host: 'h', hostRef: 'h1', workspaceId: 'ws', bindingId: 's', viewId: 'v',
    sessionId: 'sid', epoch: 'e', mode: 'continue', generation: 1, title: 'Test',
    controls: { can_respond: true }, occupancy: 'managed_active', running: true,
    features: Object.keys(operations), capabilities: { operations }, submitModes: [],
    pending, pendingKinds: pending.map(item => item.kind),
    summary: { count: pending.length, kinds: pending.map(item => item.kind),
      blocking: true, claimable: false, unclaimed: false },
    rows: [], drafts: [], liveTools: [], queue: [], expiredQueue: [], cut: '0',
  };
  const store = Object.assign(createStore(), {
    status: { agents: { h: { label: 'H', connected: true } } },
    catalog: { hosts: {}, sessions: [], workspaces: [] },
    sseConnected: true, bindingReady: true, activeKey: session.key,
  });
  store.sessions.set(session.key, session);
  const answers = [];
  const controls = [];
  const callbacks = {
    onRespondInteraction: (key, item, data) => answers.push([key, item.interaction_id, data]),
    onControl: (key, operation) => controls.push([key, operation]),
  };
  return { root, session, store, callbacks, answers, controls, operations };
}

test('R3 value prompts and choice descriptions are visible before sending a typed response', t => {
  const pending = [
    request('confirm', '是否删除 <build>？\n操作无法撤销。', { available_decisions: ['cancel'] }),
    request('select', '切换到哪个分支？', {
      choices: [{ id: 'release', label: '发布', description: '仅修复缺陷' }],
    }),
    request('input', '输入分支名称'),
    request('editor', '填写提交正文'),
  ];
  const { session, store, callbacks, answers } = scenario(t, pending);
  const view = createInteractionView(callbacks);
  assert.equal(view.update(session, store), null);
  const [confirm, select, input, editor] = view.element.children;
  for (const [i, card] of view.element.children.entries()) {
    assert.equal(card.querySelector('.interaction-body').textContent, pending[i].prompt);
  }
  assert.match(select.textContent, /仅修复缺陷/);
  assert.equal(select.querySelector('.btn-ghost'), null);
  confirm.querySelector('.btn-primary').click();
  confirm.querySelector('.btn-secondary').click();
  confirm.querySelector('.btn-ghost').click();
  select.querySelector('.btn-secondary').click();
  for (const [card, value, prompt] of [[input, 'fix-1', pending[2].prompt], [editor, '一\n二', pending[3].prompt]]) {
    const field = card.querySelector('.interaction-input');
    assert.equal(field.getAttribute('aria-label'), prompt);
    field.value = value;
    card.querySelector('.btn-primary').click();
  }
  assert.deepEqual(answers, [
    ['s', 'confirm', { value: true }], ['s', 'confirm', { value: false }],
    ['s', 'confirm', { decision: 'cancel' }], ['s', 'select', { value: 'release' }],
    ['s', 'input', { value: 'fix-1' }], ['s', 'editor', { value: '一\n二' }],
  ]);
});

test('secret questions and unexplained confirmations never offer a blind action', t => {
  const { session, store, callbacks } = scenario(t, [
    request('confirm', '  '), request('command_approval', '', { available_decisions: ['allow_once'] }),
    request('question', '不要显示', {
      questions: [{ id: 'private', is_secret: true, text: '保密内容', options: [] }],
    }),
  ]);
  const view = createInteractionView(callbacks);
  view.update(session, store);
  assert.equal(view.element.childElementCount, 3);
  assert.equal(view.element.querySelector('button, input'), null);
  assert.doesNotMatch(view.element.textContent, /不要显示|保密内容/);
});

test('an answered cached request cannot hide the next pending summary or trigger an automatic claim', t => {
  const a = request('confirm', '确认前一项？');
  const b = request('input', '回答后一项');
  const { root, session, store, callbacks, controls } = scenario(t, [a]);
  const view = createConversationView(root, callbacks);
  view.render(store);
  assert.equal(root.querySelector('.session-ownership button'), null);
  store.answeredInteractions.add(interactionKey(session, a));
  session.summary.kinds = ['input'];
  session.generation++;
  view.render(store);
  assert.equal(root.querySelector('.interaction-card'), null);
  assert.equal(root.querySelector('.composer-dock-cards').hidden, false);
  assert.equal(root.querySelector('.session-ownership button').textContent, '查看待答 · 1');
  session.summary.claimable = true;
  session.controls.can_respond = false;
  view.render(store);
  const claim = root.querySelector('.session-ownership button');
  assert.equal(claim.textContent, '接手作答 · 1');
  assert.deepEqual(controls, []);
  claim.click();
  assert.deepEqual(controls, [['s', 'pending']]);
  session.pending = [b];
  session.controls.can_respond = true;
  session.summary.claimable = false;
  view.render(store);
  assert.equal(root.querySelector('.session-ownership button'), null);
  assert.match(root.querySelector('.interaction-card').textContent, /回答后一项/);
  session.summary.count = 2;
  view.render(store);
  assert.equal(root.querySelector('.session-ownership button').textContent, '查看待答 · 2');
  assert.equal(controls.length, 1);
});

test('explicit claim stays available only for pending work not covered by answerable cards', t => {
  const { session, store, callbacks, controls } = scenario(t, [
    request('command_approval', '运行检查？', { available_decisions: ['allow_once', 'decline'], scope: 'turn' }),
  ]);
  const view = createInteractionView(callbacks);
  session.summary.claimable = true;
  assert.equal(view.update(session, store), null);
  assert.equal(view.element.querySelector('.interaction-badge').textContent, '请求范围 · 当前回合');
  session.summary.count = 2;
  assert.equal(view.update(session, store).textContent, '接手作答 · 2');
  session.summary.count = 1;
  session.controls.can_respond = false;
  assert.equal(view.update(session, store).textContent, '接手作答 · 1');
  assert.equal(view.element.querySelector('button'), null);
  assert.deepEqual(controls, []);
});

test('unknown pending counts stay actionable only with an available host operation', t => {
  const { session, store, callbacks, operations, controls } = scenario(t, []);
  const view = createInteractionView(callbacks);
  session.summary.count = null;
  session.summary.kinds = ['approval'];
  assert.equal(view.update(session, store).textContent, '查看待答');
  session.summary.claimable = true;
  operations['interaction.claim'].enabled = false;
  const unavailable = view.update(session, store);
  assert.equal(unavailable.disabled, true);
  unavailable.click();
  session.summary.claimable = false;
  operations['interaction.read'].enabled = false;
  assert.equal(view.update(session, store).disabled, true);
  operations['interaction.read'].enabled = true;
  session.mode = 'read';
  assert.equal(view.update(session, store).disabled, true);
  assert.deepEqual(controls, []);
  session.mode = 'continue';
  operations['interaction.respond'].enabled = false;
  session.pending = [request('approval', '允许读取？', { available_decisions: ['allow_once'] })];
  view.update(session, store);
  assert.equal(view.element.querySelector('button'), null);
});

test('in-flight requests remain inert on session return until their own revision finishes', t => {
  const item = request('input', '输入内容');
  const { session, store, callbacks } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  const key = interactionKey(session, item);
  store.respondingInteractions.add(key);
  view.update(session, store);
  assert.equal(view.element.firstChild.inert, true);
  view.update({ ...session, key: 'other' }, store);
  assert.equal(view.element.firstChild.inert, false);
  view.update(session, store);
  const card = view.element.firstChild;
  assert.equal(card.inert, true);
  assert.equal(card.getAttribute('aria-busy'), 'true');
  assert.equal(store.answeredInteractions.size, 0);
  store.respondingInteractions.delete(key);
  view.update(session, store);
  assert.equal(view.element.firstChild, card);
  assert.equal(card.inert, false);
  assert.equal(card.getAttribute('aria-busy'), null);
  store.respondingInteractions.add(key);
  session.pending = [{ ...item, revision: 'r2' }];
  view.update(session, store);
  assert.equal(view.element.firstChild.inert, false);
});

test('elicitation shows the host instructions and sends multi_enum ids as an array only when valid', t => {
  const { session, store, callbacks, answers } = scenario(t, [request('elicitation', '选择授权环境', {
    available_decisions: ['allow_once', 'decline'],
    form: { mode: 'form', message: '同步配置', fields: [{
      id: 'targets', type: 'multi_enum', label: '环境', required: true,
      choices: [{ id: 'a', label: '开发' }, { id: 'b', label: '测试' }],
    }] },
  })]);
  const view = createInteractionView(callbacks);
  view.update(session, store);
  assert.match(view.element.textContent, /同步配置.*选择授权环境/);
  const select = view.element.querySelector('select');
  assert.equal(select.getAttribute('multiple'), '');
  select.reportValidity = () => !!select.value;
  view.element.querySelector('.btn-primary').click();
  assert.equal(answers.length, 0);
  select.value = 'a';
  select.selectedOptions = select.children;
  select.dispatchEvent({ type: 'change' });
  view.element.querySelector('.btn-primary').click();
  assert.deepEqual(answers[0][2].fields.targets, ['a', 'b']);
});

test('pending navigation skips ownership and queue confirmations and never activates a claim', t => {
  const { root, session, store, callbacks, controls } = scenario(t, [request('input', '确认路径')]);
  const view = createConversationView(root, callbacks);
  session.notice = '宿主通知';
  view.render(store);
  const unrelated = document.createElement('div');
  unrelated.className = 'interaction-card queue-confirm-card';
  root.querySelector('.composer-dock-cards').prepend(unrelated);
  focusDockTarget(root, 'interaction');
  assert.equal(document.activeElement, root.querySelector('.interactions-stack [data-interaction-id]'));
  assert.notEqual(document.activeElement, root.querySelector('.interaction-input'));
  session.pending = [];
  session.summary.claimable = true;
  view.render(store);
  focusDockTarget(root, 'interaction');
  assert.equal(document.activeElement, root.querySelector('#pending-interactions-btn'));
  assert.notEqual(document.activeElement.tabIndex, -1);
  assert.deepEqual(controls, []);
  session.mode = 'read';
  view.render(store);
  focusDockTarget(root, 'interaction');
  assert.equal(document.activeElement, root.querySelector('.session-ownership'));
});

test('receipt navigation only appears with the actual enabled lookup in both session modes', t => {
  const { root, session, store, callbacks } = scenario(t, []);
  const view = createConversationView(root, callbacks);
  const receipt = () => contextSections(store).find(section => section.id === 'activity')?.items
    .find(item => item.target.dock === 'receipt');
  store.pendingRequests[session.key] = { requestId: 'waiting' };
  store.sending.add(session.key);
  view.render(store);
  assert.equal(receipt(), undefined);
  assert.equal(root.querySelector('#lookup-btn'), null);
  store.sending.delete(session.key);
  for (const mode of ['continue', 'read']) {
    session.mode = mode;
    view.render(store);
    focusDockTarget(root, receipt().target.dock);
    const lookup = root.querySelector('#lookup-btn');
    assert.equal(lookup.textContent, '查回执');
    assert.equal(document.activeElement, lookup);
    assert.notEqual(lookup.tabIndex, -1);
  }
});

test('a zero summary retires stale approval cards even when the host can still accept a claim', t => {
  const item = request('approval', '允许执行？', { available_decisions: ['allow_once'] });
  const { root, session, store, callbacks } = scenario(t, [item]);
  const view = createConversationView(root, callbacks);
  view.render(store);
  const button = root.querySelector('.interaction-card button');
  assert.equal(canRespondInteraction(session, item), true);
  session.summary = { count: 0, kinds: [], claimable: true, blocking: false };
  view.render(store);
  assert.equal(button.isConnected, false);
  assert.equal(canRespondInteraction(session, item), false);
  assert.equal(root.querySelector('#pending-interactions-btn'), null);
  assert.equal(hasContext(session), false);
  assert.equal(getSessionStatus({}, session).awaiting, false);
  assert.equal(contextSections(store).some(s => s.id === 'activity'), false);
});

test('unknown totals use host hints consistently in the sidebar, context and interaction dock', t => {
  const { session, store, callbacks } = scenario(t, []);
  const view = createInteractionView(callbacks);
  for (const hint of [{ blocking: true }, { claimable: true }, { unclaimed: true }, { kinds: ['confirm'] }]) {
    session.summary = { count: null, ...hint };
    assert.equal(hasContext(session), true);
    assert.equal(getSessionStatus({}, session).awaiting, true);
    assert.equal(contextSections(store)[0].items[0].target.dock, 'interaction');
    assert.equal(view.update(session, store).id, 'pending-interactions-btn');
  }
  session.summary = { count: null, kinds: [], claimable: false, blocking: null };
  assert.equal(hasContext(session), false);
  assert.equal(view.update(session, store), null);
});

test('legacy requests without a summary remain answerable only for the current revision and operation', t => {
  const item = request('input', '填入目录');
  const { session, store, operations, callbacks } = scenario(t, [item]);
  delete session.summary;
  delete session.pendingKinds;
  const view = createInteractionView(callbacks);
  view.update(session, store);
  assert.ok(view.element.querySelector('.interaction-input'));
  assert.equal(canRespondInteraction(session, item), true);
  assert.equal(canRespondInteraction(session, { ...item, revision: 'old' }), false);
  operations['interaction.respond'].enabled = false;
  assert.equal(canRespondInteraction(session, item), false);
});
