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

function choose(field, checked = true) {
  field.checked = checked;
  field.dispatchEvent({ type: 'change' });
}

function edit(field, value) {
  field.value = value;
  field.dispatchEvent({ type: 'input' });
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
  const current = () => view.element.querySelector('.interaction-card');
  const advance = () => view.element.querySelector('[aria-label="下一项请求"]').click();
  const confirm = current();
  assert.match(confirm.textContent, /是否删除 <build>？/);
  confirm.querySelector('.btn-primary').click();
  confirm.querySelector('.btn-secondary').click();
  confirm.querySelector('.btn-ghost').click();
  advance();
  const select = current();
  assert.match(select.textContent, /切换到哪个分支？/);
  assert.match(select.textContent, /仅修复缺陷/);
  assert.equal(select.querySelector('.btn-ghost'), null);
  assert.equal(select.querySelector('.btn-primary').disabled, true);
  choose(select.querySelector('input'));
  assert.equal(answers.length, 3, 'selecting a choice does not send it');
  select.querySelector('.btn-primary').click();
  for (const [value, prompt] of [['fix-1', pending[2].prompt], ['一\n二', pending[3].prompt]]) {
    advance();
    const field = current().querySelector('.interaction-input');
    assert.equal(field.getAttribute('aria-label'), prompt);
    edit(field, value);
    current().querySelector('.btn-primary').click();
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
  for (let i = 0; i < 3; i++) {
    const card = view.element.querySelector('.interaction-card');
    assert.equal(card.querySelector('button, input, textarea'), null);
    assert.doesNotMatch(view.element.textContent, /不要显示|保密内容/);
    if (i < 2) view.element.querySelector('[aria-label="下一项请求"]').click();
  }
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
  assert.equal(root.querySelector('.session-ownership button').textContent, '查看请求');
  session.summary.claimable = true;
  session.controls.can_respond = false;
  view.render(store);
  const claim = root.querySelector('.session-ownership button');
  assert.equal(claim.textContent, '接手作答');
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
  assert.equal(root.querySelector('.session-ownership button').textContent, '查看请求 · 2');
  assert.equal(controls.length, 1);
});

test('explicit claim stays available only for pending work not covered by answerable cards', t => {
  const { session, store, callbacks, controls } = scenario(t, [
    request('command_approval', '运行检查？', { available_decisions: ['allow_once', 'decline'], scope: 'turn' }),
  ]);
  const view = createInteractionView(callbacks);
  session.summary.claimable = true;
  assert.equal(view.update(session, store), null);
  assert.equal(view.element.querySelector('.interaction-badge').textContent, '当前回合');
  session.summary.count = 2;
  assert.equal(view.update(session, store).textContent, '接手作答 · 2');
  session.summary.count = 1;
  session.controls.can_respond = false;
  assert.equal(view.update(session, store).textContent, '接手作答');
  assert.equal(view.element.querySelector('.interaction-card button'), null);
  assert.deepEqual(controls, []);
});

test('unknown pending counts stay actionable only with an available host operation', t => {
  const { session, store, callbacks, operations, controls } = scenario(t, []);
  const view = createInteractionView(callbacks);
  session.summary.count = null;
  session.summary.kinds = ['approval'];
  assert.equal(view.update(session, store).textContent, '查看请求');
  session.summary.claimable = true;
  operations['interaction.claim'].enabled = false;
  const unavailable = view.update(session, store);
  assert.equal(unavailable.disabled, true);
  unavailable.click();
  delete operations['interaction.claim'];
  session.features = Object.keys(operations);
  const missing = view.update(session, store);
  assert.equal(missing.disabled, true);
  assert.equal(missing.textContent, '请在原应用中处理');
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
  assert.equal(view.element.querySelector('.interaction-card button'), null);
});

test('in-flight requests remain inert on session return until their own revision finishes', t => {
  const item = request('input', '输入内容');
  const { session, store, callbacks } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  const key = interactionKey(session, item);
  store.respondingInteractions.add(key);
  view.update(session, store);
  assert.equal(view.element.querySelector('.interaction-card').inert, true);
  view.update({ ...session, key: 'other' }, store);
  assert.equal(view.element.querySelector('.interaction-card').inert, false);
  view.update(session, store);
  const card = view.element.querySelector('.interaction-card');
  assert.equal(card.inert, true);
  assert.equal(card.getAttribute('aria-busy'), 'true');
  assert.equal(store.answeredInteractions.size, 0);
  store.respondingInteractions.delete(key);
  view.update(session, store);
  assert.equal(view.element.querySelector('.interaction-card'), card);
  assert.equal(card.inert, false);
  assert.equal(card.getAttribute('aria-busy'), null);
  store.respondingInteractions.add(key);
  session.pending = [{ ...item, revision: 'r2' }];
  view.update(session, store);
  assert.equal(view.element.querySelector('.interaction-card').inert, false);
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
  const items = view.element.querySelectorAll('.answer-field input');
  const submit = view.element.querySelector('.btn-primary');
  assert.equal(items.length, 2);
  assert.equal(submit.disabled, true);
  submit.click();
  assert.equal(answers.length, 0);
  choose(items[0]);
  choose(items[1]);
  submit.click();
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

test('uncertain messages never require a manual lookup in chat, read-only mode or context', t => {
  const { root, session, store, callbacks } = scenario(t, []);
  const view = createConversationView(root, callbacks);
  store.pendingRequests[session.key] = { requestId: 'waiting' };
  for (const mode of ['continue', 'read']) {
    session.mode = mode;
    for (const sending of [true, false]) {
      if (sending) store.sending.add(session.key);
      else store.sending.delete(session.key);
      view.render(store);
      assert.equal(root.querySelector('#lookup-btn'), null);
      assert.doesNotMatch(root.textContent, /回执/);
      assert.doesNotMatch(JSON.stringify(contextSections(store)), /回执|"dock":"receipt"/);
    }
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
    assert.equal(hasContext(session), false);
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

function question(multiple, options = [{ id: 'a', label: '代码' }, { id: 'b', label: '说明' }]) {
  return { id: 'parts', header: '输出', text: '保留哪些内容？', allow_custom: true, multiple, options };
}

test('the visible supplementary editor selects itself and never discards other choices', t => {
  const item = request('question', '', { questions: [question(true)] });
  const { root, session, store, callbacks, answers } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  root.append(view.element);
  view.update(session, store);
  const [a, b, other] = root.querySelectorAll('.answer-mark input');
  const extra = root.querySelector('.answer-other');
  const editor = extra.querySelector('textarea');
  const post = root.querySelector('.answer-submit');
  assert.equal(editor.hidden, false);
  assert.equal(post.disabled, true);
  choose(a);
  choose(b);
  extra.click();
  assert.equal(document.activeElement, editor);
  assert.equal(other.checked, true);
  edit(editor, '备注');
  edit(editor, '');
  assert.deepEqual([a.checked, b.checked, other.checked], [true, true, false]);
  assert.equal(post.disabled, false);
  edit(editor, '  保留缩进\n第二行  ');
  assert.deepEqual([a.checked, b.checked, other.checked], [true, true, true]);
  post.click();
  assert.deepEqual(answers[0][2], { answers: [{ id: 'parts', selected_ids: ['a', 'b'], custom: editor.value }] });
  choose(other, false);
  // A click on the label padding is followed by the native checkbox click.
  // Neither should be mistaken for a click on the text editing lane.
  const toggle = extra.querySelector('label');
  assert.equal(toggle.contains(other), true);
  extra.dispatchEvent({ type: 'click', target: toggle });
  assert.equal(other.checked, false);
  extra.dispatchEvent({ type: 'click', target: other });
  assert.equal(other.checked, false);
  post.click();
  assert.deepEqual(answers[1][2], { answers: [{ id: 'parts', selected_ids: ['a', 'b'] }] });
});

test('canceling IME preedit leaves the current radio choice and any retained draft alone', t => {
  const item = request('question', '', { questions: [question(false)] });
  const { session, store, callbacks, answers } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  view.update(session, store);
  const [a, , other] = view.element.querySelectorAll('.answer-mark input');
  const editor = view.element.querySelector('textarea');
  const submit = view.element.querySelector('.answer-submit');
  for (const original of ['', '原来的回答']) {
    edit(editor, original);
    choose(a);
    editor.focus();
    editor.dispatchEvent({ type: 'compositionstart' });
    editor.value = 'jian';
    editor.dispatchEvent({ type: 'input', isComposing: true });
    assert.deepEqual([a.checked, other.checked], [true, false]);
    editor.value = original;
    editor.dispatchEvent({ type: 'compositionend', data: '' });
    editor.dispatchEvent({ type: 'input' });
    assert.deepEqual([a.checked, other.checked, submit.disabled], [true, false, false]);
  }
  editor.dispatchEvent({ type: 'compositionstart' });
  editor.value = '简洁';
  editor.dispatchEvent({ type: 'compositionend', data: '简洁' });
  assert.deepEqual([a.checked, other.checked], [false, true]);
  assert.equal(answers.length, 0);
  submit.click();
  assert.deepEqual(answers[0][2], { answers: [{ id: 'parts', selected_ids: [], custom: '简洁' }] });
});

test('only a deliberate last step sends all answers, including a typed alternative to one choice', t => {
  const item = request('request_user_input', '', {
    questions: [question(false), { ...question(false, []), id: 'name', text: '名称' }],
    available_decisions: ['decline', 'cancel'],
  });
  const { session, store, callbacks, answers } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  view.update(session, store);
  const [a, b, other] = view.element.querySelectorAll('.answer-mark input');
  const [editor, name] = view.element.querySelectorAll('textarea');
  const submit = view.element.querySelector('.answer-submit');
  choose(a);
  edit(editor, '仅保留变更');
  assert.deepEqual([a.checked, other.checked], [false, true]);
  choose(b);
  assert.deepEqual([b.checked, other.checked], [true, false]);
  assert.equal(editor.value, '仅保留变更');
  submit.click();
  assert.equal(submit.disabled, true);
  edit(name, '测试报告');
  view.element.querySelector('.answer-back').click();
  assert.equal(b.checked, true);
  assert.equal(answers.length, 0);
  submit.click();
  submit.click();
  assert.deepEqual(answers[0][2], { answers: [
    { id: 'parts', selected_ids: ['b'] }, { id: 'name', selected_ids: [], custom: '测试报告' },
  ] });
  view.element.querySelector('.answer-alternatives .btn-secondary').click();
  view.element.querySelector('.answer-alternatives .btn-ghost').click();
  assert.deepEqual(answers.slice(1).map(row => row[2]), [{ decision: 'decline' }, { decision: 'cancel' }]);
});

test('a reordered sibling and a temporary details gap keep the draft, but replacement authority never does', t => {
  const item = request('request_user_input', '', { questions: [question(false)] });
  const sibling = request('input', '另一个问题');
  const { root, session, store, callbacks } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  root.append(view.element);
  const field = () => root.querySelector('.answer-other textarea');
  view.update(session, store);
  const original = field();
  edit(original, '不落盘的回答');
  original.focus();
  session.pending = [sibling, { ...item }];
  session.summary.count = 2;
  view.update(session, store);
  assert.equal(document.activeElement, original);
  assert.equal(field(), original);
  session.pending = [];
  view.update(session, store);
  session.pending = [item];
  session.summary.count = 1;
  view.update(session, store);
  assert.equal(field(), original);
  const other = { ...session, key: 'other' };
  store.sessions.set(other.key, other);
  view.update(other, store);
  assert.equal(field().value, '');
  view.update(session, store);
  assert.equal(field().value, '不落盘的回答');
  assert.deepEqual(Object.keys(store.drafts), []);
  store.status.instance = 'replacement';
  view.update(session, store);
  assert.notEqual(field(), original);
  assert.equal(field().value, '');
  session.pending = [{ ...item, questions: [{ ...question(false), is_secret: true }] }];
  view.update(session, store);
  assert.equal(field(), null);
});

test('in-flight and failed replies have independent accessible feedback outside the inert form', t => {
  const first = request('input', '第一项');
  const last = request('editor', '后一项');
  const { session, store, callbacks, answers } = scenario(t, [first, last]);
  const pending = new Map();
  const view = createInteractionView({ ...callbacks, interactionReplies: { pending: () => pending } });
  view.update(session, store);
  const field = view.element.querySelector('.interaction-input');
  edit(field, '可保留的文本');
  pending.set(interactionKey(session, first), { busy: true, text: '正在提交…' });
  pending.set(interactionKey(session, last), { busy: false, text: '这次回答没有生效。' });
  view.update(session, store);
  const status = view.element.querySelector('[role="status"]');
  assert.equal(status.textContent, '正在提交…');
  assert.equal(status.closest('.interaction-card'), null);
  assert.equal(view.element.querySelector('.interaction-card').inert, true);
  view.element.querySelector('.answer-submit').click();
  assert.equal(answers.length, 0);
  view.element.querySelector('[aria-label="下一项请求"]').click();
  assert.equal(status.textContent, '这次回答没有生效。');
  edit(view.element.querySelector('.interaction-input'), '更正');
  view.element.querySelector('.answer-submit').click();
  assert.deepEqual(answers, [['s', 'editor', { value: '更正' }]]);
  view.element.querySelector('[aria-label="上一项请求"]').click();
  assert.equal(view.element.querySelector('.interaction-input'), field);
  assert.equal(field.value, '可保留的文本');
  assert.doesNotMatch(view.element.textContent, /回执|同步|查收|重新作答/);
});

test('a keyboard reply hands focus to feedback and the next request without activating an editor', t => {
  const first = request('input', '第一项');
  const second = request('editor', '第二项');
  const { root, session, store, callbacks } = scenario(t, [first, second]);
  const pending = new Map();
  const key = interactionKey(session, first);
  const view = createInteractionView({ ...callbacks, interactionReplies: { pending: () => pending } });
  root.append(view.element);
  const draft = document.createElement('textarea');
  root.append(draft);
  view.update(session, store);
  const submit = root.querySelector('.answer-submit');
  const status = root.querySelector('.answer-status');
  edit(root.querySelector('.interaction-input'), '答案');
  submit.focus();
  pending.set(key, { busy: true });
  view.update(session, store);
  assert.equal(document.activeElement, status);
  pending.set(key, { busy: false, text: '回答没有生效。' });
  view.update(session, store);
  assert.equal(document.activeElement, root.querySelector('.interaction-card'));
  submit.focus();
  pending.set(key, { busy: true });
  view.update(session, store);
  draft.focus();
  pending.clear();
  view.update(session, store);
  assert.equal(document.activeElement, draft);
  submit.focus();
  pending.set(key, { busy: true });
  view.update(session, store);
  pending.clear();
  session.pending = [second];
  session.summary.count = 1;
  view.update(session, store);
  assert.equal(document.activeElement, root.querySelector('.interaction-card'));
  assert.equal(document.activeElement.dataset.interactionId, 'editor');
});

test('permissions show actual paths, require a checked grant, and never expand the scope implicitly', t => {
  const item = request('permissions', '', { scope: 'turn', available_decisions: ['allow_once', 'allow_session', 'decline'],
    permissions: [
      { kind: 'filesystem', id: 'files', display: JSON.stringify({ read: ['/app/a'], write: ['/app/b'] }) },
      { kind: 'network', id: 'net', display: '{"enabled":true}' },
    ] });
  const { session, store, callbacks, answers } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  view.update(session, store);
  const submit = view.element.querySelector('.answer-submit');
  assert.equal(submit.disabled, true);
  assert.match(view.element.textContent, /读取 \/app\/a\n写入 \/app\/b/);
  assert.doesNotMatch(view.element.textContent, /enabled|filesystem|grant_ids/);
  const [files, network, once, always] = view.element.querySelectorAll('.answer-mark input');
  assert.equal(once.checked, true);
  assert.equal(network.checked, false);
  choose(files);
  assert.equal(submit.textContent, '本轮允许');
  submit.click();
  choose(always);
  assert.equal(answers.length, 1);
  assert.equal(submit.textContent, '本会话允许');
  submit.click();
  assert.deepEqual(answers.map(row => row[2]), [
    { decision: 'allow_once', grant_ids: ['files'] }, { decision: 'allow_session', grant_ids: ['files'] },
  ]);
  session.pending = [{ ...item, permissions: [{ id: 'other', kind: 'network', display: '{"unknown":true}' }] }];
  view.update(session, store);
  assert.equal(view.element.querySelector('.answer-submit'), null);
});

test('a rule is distinct from a one-time allowance and never drops a network denial', t => {
  const rule = { kind: 'network', action: 'deny', id: 'block',
    display: JSON.stringify({ applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'deny', host: 'example.test' } } }) };
  const item = request('command_approval', 'git fetch', { available_decisions: ['allow_rule', 'decline'], rules: [rule] });
  const { session, store, callbacks, answers } = scenario(t, [item]);
  const view = createInteractionView(callbacks);
  view.update(session, store);
  assert.match(view.element.textContent, /阻止规则.*example\.test/);
  const submit = view.element.querySelector('.answer-submit');
  assert.equal(submit.disabled, true);
  const scope = view.element.querySelector('input');
  assert.equal(scope.getAttribute('type'), 'checkbox');
  choose(scope);
  assert.equal(submit.disabled, false);
  choose(scope, false);
  assert.equal(submit.disabled, true);
  assert.equal(answers.length, 0);
  choose(scope);
  submit.click();
  assert.deepEqual(answers[0][2], { decision: 'allow_rule', rule_id: 'block' });
});
