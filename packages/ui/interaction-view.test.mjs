import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConversationView } from './conversation-view.js';
import { canRespondInteraction, createInteractionView, interactionKey } from './interaction-view.js';
import { createInteractionReplies } from './session-actions.js';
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

function replyFixture(t) {
  const item = request('input', '输入回答');
  const { root, session, store, callbacks, operations } = scenario(t, [item]);
  store.status.instance = 'one';
  store.status.agents.h.hostRef = session.hostRef;
  const writes = [], lookups = [], snapshots = [], installed = [];
  const transport = {
    async respondInteraction(key, body) {
      writes.push([key, body]);
      throw Object.assign(new Error(), { code: 'outcome_unknown', effect: 'unknown' });
    },
    async lookupRequest(key, body) {
      lookups.push([key, body]);
      return { lookup: { found: false }, snapshot: { ...session } };
    },
    async getSnapshot(key) {
      snapshots.push(key);
      return { session: { ...session } };
    },
  };
  const render = () => view.update(store.sessions.get(store.activeKey), store);
  const replies = createInteractionReplies({
    store, transport, render,
    sync: () => transport.getSnapshot(store.activeKey),
    install(snapshot) {
      installed.push(snapshot);
      store.sessions.set(snapshot.key, snapshot);
    },
  });
  callbacks.interactionReplies = replies;
  callbacks.onRespondInteraction = replies.respond;
  const view = createInteractionView(callbacks);
  root.append(view.element);
  render();
  const submit = () => replies.respond(session.key, item, { value: 'private answer' });
  const waiting = () => [...replies.pending(session.key).values()][0];
  return { store, session, item, root, operations, transport, replies, render, submit, waiting,
    writes, lookups, snapshots, installed };
}

test('a lost answer reply checks its original request once and a confirmed admission cannot be repeated', async t => {
  const f = replyFixture(t);
  f.store.drafts.s = 'other text';
  f.store.pendingRequests.s = 'unrelated message';
  f.transport.lookupRequest = async (key, body) => {
    f.lookups.push([key, body]);
    return { lookup: { found: true, outcome: { state: 'accepted', effect: 'admitted', receipt_id: body.requestId } },
      snapshot: { ...f.session } };
  };
  await f.submit();
  await f.submit();
  assert.equal(f.writes.length, 1);
  const id = f.writes[0][1].requestId;
  assert.ok(id);
  assert.deepEqual(f.lookups, [['s', { requestId: id }]]);
  assert.equal(f.waiting(), undefined);
  assert.equal(f.root.querySelector('.interaction-card'), null);
  assert.equal(f.store.notice.kind, 'good');
  assert.equal(f.store.drafts.s, 'other text');
  assert.equal(f.store.pendingRequests.s, 'unrelated message');
});

test('no receipt preserves the editor but requires a deliberate unlock and a separate answer action', async t => {
  const f = replyFixture(t);
  f.transport.respondInteraction = async (key, body) => {
    f.writes.push([key, body]);
    throw new TypeError('network');
  };
  const field = f.root.querySelector('.interaction-input');
  field.value = 'private answer';
  await f.submit();
  assert.equal(f.lookups.length, 1);
  const panel = f.root.querySelector('.interaction-receipt');
  const card = f.root.querySelector('.interaction-card');
  assert.match(panel.textContent, /尚未确认/);
  assert.equal(card.inert, true);
  assert.doesNotMatch(JSON.stringify(f.waiting()), /private answer/);
  focusDockTarget(f.root, 'interaction');
  assert.equal(document.activeElement, panel);
  await f.submit();
  panel.querySelector('.btn-ghost').click();
  assert.equal(f.writes.length, 1);
  assert.equal(f.waiting(), undefined);
  assert.equal(card.inert, false);
  assert.equal(document.activeElement, card);
  assert.equal(f.root.querySelector('.interaction-input'), field);
  assert.equal(field.value, 'private answer');
  await f.submit();
  assert.equal(f.writes.length, 2);
  assert.notEqual(f.writes[0][1].requestId, f.writes[1][1].requestId);
});

test('a manual answer check is single-flight and effect none allows editing without replay', async t => {
  const f = replyFixture(t);
  await f.submit();
  const entry = f.waiting();
  const late = Promise.withResolvers();
  f.transport.lookupRequest = (key, body) => {
    f.lookups.push([key, body]);
    return late.promise;
  };
  const checking = f.replies.check(entry);
  await f.replies.check(entry);
  assert.deepEqual(f.lookups, [f.lookups[0], f.lookups[0]]);
  late.resolve({ lookup: { found: true, error: { effect: 'none' } }, snapshot: { ...f.session } });
  await checking;
  assert.equal(f.waiting(), undefined);
  assert.equal(f.root.querySelector('.interaction-card').inert, false);
  assert.equal(f.writes.length, 1);
});

test('a missing lookup capability falls back to a read without claiming or resending', async t => {
  const f = replyFixture(t);
  f.operations['request.lookup'] = { enabled: false };
  await f.submit();
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.snapshots, ['s']);
  assert.equal(f.waiting().canEdit, true);
  assert.equal(f.writes.length, 1);
});

test('a truncated answer and a receipt from another binding never count as success', async t => {
  const f = replyFixture(t);
  f.transport.respondInteraction = async () => ({});
  f.transport.lookupRequest = async () => ({ lookup: { found: true, outcome: { effect: 'applied' } },
    snapshot: { ...f.session, bindingId: 'other' } });
  await f.submit();
  assert.equal(f.installed.length, 0);
  assert.equal(f.waiting().error, true);
  assert.equal(f.store.answeredInteractions.size, 0);
  assert.match(f.root.querySelector('.interaction-receipt').textContent, /同步会话/);
});

test('an explicit rejection allows corrections and a direct success needs no receipt query', async t => {
  const f = replyFixture(t);
  f.transport.respondInteraction = async () => {
    throw Object.assign(new Error('无效输入'), { code: 'invalid_request', effect: 'none' });
  };
  await f.submit();
  assert.equal(f.store.notice.kind, 'error');
  assert.equal(f.root.querySelector('.interaction-card').inert, false);
  f.transport.respondInteraction = async (key, body) => ({ requestId: body.requestId, snapshot: { ...f.session } });
  await f.submit();
  assert.equal(f.store.notice.kind, 'good');
  assert.equal(f.root.querySelector('.interaction-card'), null);
  assert.deepEqual(f.lookups, []);
});

test('a new question clears the previous answer acknowledgement without consuming unrelated notices', async t => {
  const f = replyFixture(t);
  f.transport.respondInteraction = async (key, body) => ({ requestId: body.requestId, snapshot: { ...f.session } });
  await f.submit();
  assert.equal(f.store.notice.kind, 'good');
  const next = { ...f.item, revision: 'next' };
  f.store.sessions.set(f.session.key, { ...f.session, pending: [next] });
  f.render();
  assert.equal(f.store.notice, null);
  f.store.notice = { kind: 'warn', text: '其他状态' };
  f.render();
  assert.equal(f.store.notice.text, '其他状态');
});

test('a failed receipt read stays checkable after the host dropped pending details', async t => {
  const f = replyFixture(t);
  f.transport.lookupRequest = async () => { throw new TypeError('network'); };
  await f.submit();
  assert.deepEqual(f.snapshots, []);
  f.session.pending = [];
  assert.match(f.render().textContent, /查看待答/);
  await f.replies.check(f.waiting());
  assert.deepEqual(f.snapshots, ['s']);
  assert.equal(f.root.querySelector('.interaction-receipt .btn-ghost').hidden, true);
  f.session.summary.count = 0;
  f.render();
  assert.equal(f.waiting(), undefined);
  assert.equal(f.root.querySelector('.interaction-receipt'), null);
});

test('a late receipt cannot replace a newer revision or disable its answer controls', async t => {
  const f = replyFixture(t);
  await f.submit();
  const entry = f.waiting();
  const late = Promise.withResolvers();
  f.transport.lookupRequest = () => late.promise;
  const checking = f.replies.check(entry);
  const changed = { ...f.session, generation: 2, pending: [{ ...f.item, revision: 'r2' }] };
  f.store.sessions.set('s', changed);
  f.render();
  f.replies.edit(entry);
  late.resolve({ lookup: { found: true, outcome: { effect: 'admitted' } }, snapshot: { ...f.session } });
  await checking;
  assert.equal(f.waiting(), undefined);
  assert.equal(f.store.sessions.get('s'), changed);
  assert.equal(f.installed.length, 1);
  assert.equal(f.root.querySelector('.interaction-card').inert, false);
  assert.equal(f.store.answeredInteractions.size, 0);
});

test('an interrupted answer stays with its session and never queries another instance', async t => {
  const f = replyFixture(t);
  const late = Promise.withResolvers();
  f.transport.respondInteraction = () => late.promise;
  const submitting = f.submit();
  f.store.sessions.set('other', { ...f.session, key: 'other', sessionId: 'other', bindingId: 'other' });
  f.store.activeKey = 'other';
  f.render();
  late.reject(new TypeError('network'));
  await submitting;
  assert.equal(f.root.querySelector('.interaction-receipt'), null);
  assert.equal(f.root.querySelector('.interaction-card').inert, false);
  f.store.activeKey = 's';
  f.render();
  const entry = f.waiting();
  assert.ok(f.root.querySelector('.interaction-receipt'));
  f.store.status.instance = 'two';
  f.render();
  await f.replies.check(entry);
  assert.deepEqual(f.lookups, []);
  assert.equal(f.waiting(), undefined);
});

test('revoking directory access drops the receipt and prevents a stale answer check', async t => {
  const f = replyFixture(t);
  await f.submit();
  const entry = f.waiting();
  f.store.status.connections = { directories: [] };
  f.render();
  await f.replies.check(entry);
  await f.submit();
  assert.equal(f.waiting(), undefined);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.writes.length, 1);
});

test('stale revisions are retired and refreshed once, without retrying the answer', async t => {
  const f = replyFixture(t);
  f.transport.respondInteraction = async (key, body) => {
    f.writes.push([key, body]);
    throw Object.assign(new Error(), { code: 'stale_revision', effect: 'none' });
  };
  await f.submit();
  await f.submit();
  assert.match(f.store.notice.text, /问题已更新/);
  assert.deepEqual(f.snapshots, ['s']);
  assert.deepEqual(f.lookups, []);
  assert.equal(f.writes.length, 1);
  assert.equal(f.root.querySelector('.interaction-card'), null);
  f.session.pending = [{ ...f.item, revision: 'r2' }];
  f.render();
  assert.equal(f.root.querySelector('.interaction-card').inert, false);
});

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
