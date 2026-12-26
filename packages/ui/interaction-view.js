import { el, reveal } from './dom.js';
import { chevronIcon, conversationIcon, shieldIcon } from './icons.js';
import { hasPendingInteractions } from './state.js';
import { canRespondInteraction, interactionKey } from './session-actions.js';
import { canReadPending } from './session-controls.js';
import { createInteractionForm } from './interaction-form.js';

export { canRespondInteraction, interactionKey };

function pendingButton(session, pending, callbacks) {
  if (!hasPendingInteractions(session)) return null;
  const { count, claimable, kinds = session.pendingKinds || [] } = session.summary ?? {};
  const covered = pending.size && (count == null || count <= pending.size) &&
    (!claimable || [...pending.values()].every(record => record.answerable)) &&
    kinds.every(kind => [...pending.values()].some(record => record.item.kind === kind));
  if (covered) return null;
  const readback = callbacks.readback;
  const status = readback?.status(session);
  const claim = claimable || status === 'explicit';
  const canRead = status !== 'unavailable' && status !== 'loading' && canReadPending(session);
  const label = status === 'loading' ? '正在加载请求…' : !canRead ? '请在原应用中处理' : claim ? '接手作答' : '查看请求';
  // The service's /pending endpoint can claim a request. Never invoke it
  // from render, focus, a retry, or a background task.
  return el('button', {
    id: 'pending-interactions-btn', class: 'btn-secondary', type: 'button',
    disabled: !canRead || callbacks.sessionControls?.pending(session.key, 'pending'),
    text: count > 1 && canRead ? label + ' · ' + count : label,
    onclick: () => {
      if (!canRead) return;
      if (claim || !readback) callbacks.onControl?.(session.key, 'pending', session);
      else readback.retry(session);
    },
  });
}

function hostOnly(item) {
  const node = el('div', { class: 'interaction-card answer-handoff', 'data-interaction-id': item.interaction_id,
    tabindex: '-1', text: '请在原应用中处理此请求。' });
  return { node, title: '待处理请求', preview: node.textContent };
}

// One surface hosts either the next message or the selected request. Keep
// forms in memory only while their exact session, grant and revision exist.
// Only one request is mounted, so a newly arriving sibling cannot blur an
// editor or move a confirmation button underneath a finger.
export function createInteractionView(callbacks, changeMode = () => {}) {
  const records = new Map();
  const selections = new Map();
  let visible = [];
  let current, owner, selection, expanded = false, readOnly = false;

  const previous = el('button', { type: 'button', class: 'btn-ghost icon-only answer-previous',
    'aria-label': '上一项请求', onclick: () => step(-1) }, chevronIcon(17));
  const next = el('button', { type: 'button', class: 'btn-ghost icon-only',
    'aria-label': '下一项请求', onclick: () => step(1) }, chevronIcon(17));
  const count = el('span', { class: 'answer-count' });
  const pager = el('div', { class: 'answer-pager', role: 'group', 'aria-label': '待处理请求' }, previous, count, next);
  const label = el('div', { class: 'answer-label' });
  const write = el('button', { class: 'btn-ghost answer-write', type: 'button',
    onclick: () => showDraft(!readOnly) });
  const bar = el('div', { class: 'answer-bar' }, label, pager, write);
  const pages = el('div', { class: 'answer-pages' });
  const status = el('div', { class: 'answer-status', role: 'status', 'aria-atomic': 'true' });
  const sheet = el('div', { class: 'answer-sheet' }, bar, pages, status);
  const summary = el('span', { class: 'answer-summary' });
  const resume = el('button', { type: 'button', class: 'btn-ghost answer-resume', 'aria-expanded': 'false',
    onclick: () => showRequest(true) }, conversationIcon(16), summary, chevronIcon(16));
  const element = el('div', { class: 'interactions-stack', hidden: true }, sheet, resume);

  function step(direction) {
    const record = visible[visible.indexOf(current) + direction];
    if (!record) return;
    selection.key = record.key;
    display(record, direction);
    focus();
  }

  function focus() {
    const target = current?.form.node.inert ? status : current?.form.node;
    if (target) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
  }

  function display(record, direction = 0) {
    const index = visible.indexOf(record);
    const { form, item, busy, feedback } = record;
    const changed = record !== current;
    current = record;
    if (changed) {
      const approval = ['approval', 'command_approval', 'file_approval', 'permissions', 'confirm'].includes(item.kind);
      label.replaceChildren(approval ? shieldIcon(16) : conversationIcon(16), form.heading || form.title);
      if (form.meta) label.append(form.meta);
      pages.replaceChildren(form.node);
      if (direction) reveal(pages, 'translateX(' + (direction * 10) + 'px)', true);
    }
    const number = (index + 1) + ' / ' + visible.length;
    if (count.textContent !== number) count.textContent = number;
    pager.hidden = visible.length === 1;
    previous.disabled = index <= 0;
    next.disabled = index >= visible.length - 1;
    if (form.node.inert !== busy) form.node.inert = busy;
    if (busy) form.node.setAttribute('aria-busy', 'true');
    else form.node.removeAttribute('aria-busy');
    if (feedback !== status.textContent) status.textContent = feedback;
    status.hidden = !feedback;
    status.classList.toggle('is-error', !busy);
    sheet.hidden = !expanded;
    resume.hidden = expanded;
    if (!expanded) {
      const preview = [feedback || form.title, form.preview].filter(Boolean).join(' · ');
      if (summary.textContent !== preview) summary.textContent = preview;
    }
  }

  function showDraft(edit = false) {
    if (!current || !expanded) return false;
    expanded = false;
    selection.collapsed = true;
    display(current);
    changeMode(false, edit);
    if (!edit) resume.focus({ preventScroll: true });
    return true;
  }

  function showRequest(moveFocus = false) {
    if (!current) return false;
    if (!expanded) {
      expanded = true;
      selection.collapsed = false;
      display(current);
      changeMode(true);
      reveal(sheet, 'translateY(5px)', true);
    }
    if (moveFocus) focus();
    return true;
  }

  function prune(store) {
    for (const [key, record] of records) {
      const session = store.sessions.get(record.owner);
      if (!session || record.instance !== store.status?.instance || !hasPendingInteractions(session) ||
          key !== interactionKey(session, record.item) || store.answeredInteractions.has(key)) {
        records.delete(key);
      }
    }
    for (const key of selections.keys()) {
      if (!hasPendingInteractions(store.sessions.get(key))) selections.delete(key);
    }
  }

  function update(session, store, { editing = false, hasDraft = false } = {}) {
    prune(store);
    const sessionKey = session.key;
    const pending = new Map();
    const waiting = callbacks.interactionReplies?.pending(session.key) ?? new Map();
    const requests = hasPendingInteractions(session) ? session.pending : [];
    for (const item of requests || []) {
      if (item.state && item.state !== 'open') continue;
      const key = interactionKey(session, item);
      if (store.answeredInteractions.has(key)) continue;
      const writable = canRespondInteraction(session, item);
      const version = JSON.stringify([writable, item]);
      let record = records.get(key);
      if (record?.version !== version) {
        const send = (payload, button) => {
          if (current !== record || !expanded || record.busy || button.disabled) return;
          callbacks.onRespondInteraction?.(sessionKey, item, payload, button);
        };
        const form = writable && createInteractionForm(item, send);
        record = { key, version, owner: session.key, instance: store.status?.instance, item,
          form: form || hostOnly(item), answerable: Boolean(form) };
        records.set(key, record);
      }
      pending.set(key, record);
    }
    // The summary may precede the details after a reconnect. Lock any
    // unanswered form until the same question is authoritatively available.
    for (const [key, entry] of waiting) {
      if (pending.has(key) || !entry.busy) continue;
      const record = records.get(key);
      pending.set(key, record || { key, item: entry.item, form: hostOnly(entry.item) });
    }
    const full = !hasPendingInteractions(session) ||
      (session.summary?.count != null && pending.size >= session.summary.count);
    for (const [key, record] of records) {
      if (record.owner !== session.key || pending.has(key)) continue;
      if (full || requests?.some(item => item.interaction_id === record.item.interaction_id)) records.delete(key);
    }
    visible = [...pending.values()];
    for (const record of visible) {
      const entry = waiting.get(record.key);
      record.busy = Boolean(store.respondingInteractions?.has(record.key) || entry?.busy);
      record.feedback = entry?.text || (record.busy ? '正在提交…' : '');
    }
    element.hidden = !visible.length;
    const button = pendingButton(session, pending, callbacks);
    if (!visible.length) {
      if (current) pages.replaceChildren();
      current = null;
      expanded = false;
      return button;
    }

    const firstVisit = owner !== session.key || !current;
    owner = session.key;
    selection = selections.get(owner);
    if (!selection || !pending.has(selection.key)) {
      const preserve = editing || Boolean(store.queueConfirm) || (!firstVisit && selection?.collapsed) ||
        Boolean(button && !button.disabled && !visible[0].answerable && !visible[0].busy);
      selection = { key: visible[0].key, collapsed: preserve };
      selections.set(owner, selection);
    }
    const record = pending.get(selection.key);
    const opening = (firstVisit || current !== record) && !selection.collapsed;
    expanded = !selection.collapsed;
    readOnly = session.mode === 'read';
    const title = readOnly ? '收起' : hasDraft ? '继续草稿' : '写消息';
    if (write.textContent !== title) write.replaceChildren(title, chevronIcon(14, 'is-open'));
    // Only follow focus that would be lost to a disabled or replaced form.
    // Never move it out of a draft or open an input method on refresh.
    const active = document.activeElement;
    const retainFocus = !firstVisit && expanded && (current !== record || current.form.node.inert !== record.busy) &&
      (active === status || current.form.node.contains(active));
    display(record);
    if (retainFocus) focus();
    if (opening) reveal(sheet, 'translateY(5px)', true);
    return button;
  }

  return { element, update, showDraft, showRequest, get expanded() { return expanded; } };
}
