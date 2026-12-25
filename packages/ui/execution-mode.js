import { el, reveal } from './dom.js';
import { checkIcon, closeIcon, modeIcon } from './icons.js';
import { featureEnabled } from './session-stream.js';
import { sameScope } from './session-refresh.js';
import { nextTurnSettings } from './state.js';

const text = v => typeof v === 'string' && v.trim() ? v.trim() : '';

// Execution mode is distinct from read/continue access and the permission
// preset. A host can advertise its current mode without allowing changes.
export function modeLabel(session) {
  const mode = session?.executionMode;
  const id = text(mode?.mode_id);
  return id && mode.source === 'cached' ? id + '（缓存）' : id;
}

export function canSelectMode(session) {
  const scopes = session?.capabilities?.operations?.['mode.select']?.scopes;
  return Boolean(session?.mode === 'continue' && !session.running && session.occupancy !== 'external_locked' &&
    session.executionMode?.revision && featureEnabled(session, 'mode.list') && featureEnabled(session, 'mode.select') &&
    Array.isArray(scopes) && scopes.includes('session'));
}

export function modeControl(session, open) {
  if (!canSelectMode(session)) return;
  const label = modeLabel(session);
  const title = label ? '执行模式 · ' + label : '执行模式';
  return el('button', { type: 'button', class: 'btn-ghost compact model-capsule', id: 'mode-selector-btn',
    'aria-label': title, title, 'aria-haspopup': 'dialog', onclick: open },
  modeIcon(17), el('span', { class: 'model-chip-text', text: label || '执行模式' }));
}

export function matchesMode(current, expected) {
  return Boolean(current?.revision && current.revision === expected?.revision && current.mode_id === expected.mode_id);
}

export function confirmedMode(result, session, id) {
  return Boolean(result?.receipt?.state === 'completed' && result.receipt.effect === 'applied' &&
    result.scope_effect === 'session' && result.current?.mode_id === id &&
    result.revision === result.current.revision && matchesMode(session?.executionMode, result.current));
}

// Keep the catalog local to the open dialog. Closing, changing sessions or
// receiving a new host revision invalidates every pending page and choice.
export function createModePicker({ store, control, install, notify, sync }) {
  let active;
  const pending = new Set();
  const current = () => store.sessions.get(store.activeKey);

  function validate() {
    if (active && !active.valid()) active.dialog.close();
  }

  function open() {
    const session = current();
    if (!canSelectMode(session) || active?.dialog.open) return;
    const { key, executionMode } = session;
    const instance = store.status?.instance;
    const selection = store.selectionGen;
    const bound = () => store.activeKey === key && store.bindingReady && store.sseConnected &&
      !store.selectingSession && instance === store.status?.instance && selection === store.selectionGen &&
      sameScope(current(), session);
    if (!bound() || pending.has(key)) return;
    const pendingMode = nextTurnSettings(session).modeId;
    const valid = () => bound() && !store.settingsOpen && canSelectMode(current()) &&
      nextTurnSettings(current()).modeId === pendingMode && matchesMode(current().executionMode, executionMode);
    const items = new Map(), cursors = new Set();
    const list = el('div', { class: 'mode-list' });
    const status = el('div', { class: 'mode-note', role: 'status' });
    const button = (label, run, cls = 'btn-ghost') =>
      el('button', { type: 'button', class: cls, text: label, onclick: run });
    const apply = button('确认切换', submit, 'btn-primary');
    const cancel = button('取消', () => dialog.close());
    const more = button('加载更多', () => load(next));
    const dismiss = el('button', { type: 'button', class: 'btn-ghost icon-only compact',
      'aria-label': '关闭', onclick: () => dialog.close() }, closeIcon(18));
    const currentLabel = modeLabel(session);
    const dialog = el('dialog', { class: 'mode-picker', 'aria-labelledby': 'mode-heading',
      onclose: () => {
        dialog.remove();
        if (active?.dialog !== dialog) return;
        active = null;
        if (bound()) document.getElementById('mode-selector-btn')?.focus({ preventScroll: true });
      },
    }, el('header', {}, el('h2', { id: 'mode-heading', text: '执行模式' }), dismiss),
    el('p', { text: currentLabel ? '当前 · ' + currentLabel : '当前模式未报告', title: currentLabel }),
    list, more, status, el('footer', {}, cancel, apply));
    let next, selected;
    function choose(item) {
      if (!dialog.open || !valid()) return;
      selected = item;
      for (const node of list.children) node.setAttribute('aria-pressed', String(node.dataset.mode === item.id));
      apply.disabled = false;
    }

    async function load(page) {
      more.disabled = true;
      more.hidden = !page;
      status.textContent = '正在读取可用模式…';
      try {
        const { result } = await control(key, { action: 'list', ...(page && { page }) });
        if (!dialog.open || !valid()) return;
        if (!matchesMode(result?.current, executionMode)) {
          list.replaceChildren();
          apply.disabled = more.hidden = true;
          status.replaceChildren('执行模式已变化。', button('同步会话', () => { dialog.close(); sync(); }));
          return;
        }
        const count = list.childElementCount;
        for (const item of result.items || []) {
          if (!text(item?.id) || items.has(item.id)) continue;
          const chosen = item.id === (pendingMode || executionMode.mode_id);
          items.set(item.id, item);
          list.append(el('button', {
            type: 'button', class: 'popover-option', disabled: chosen || item.selectable !== true,
            dataset: { mode: item.id }, 'aria-pressed': 'false', onclick: () => choose(item),
          }, el('span', {}, el('bdi', { text: text(item.label) || item.id }),
            text(item.description) && el('small', { text: item.description })),
          item.id === pendingMode ? '下次发送' : item.id === executionMode.mode_id ? '当前' : !item.selectable ? '不可选' : checkIcon(16)));
        }
        if (page) cursors.add(page);
        next = result.has_more && text(result.next) && !cursors.has(result.next) ? result.next : null;
        more.hidden = !next;
        status.textContent = items.size || next ? '仅更改当前会话的执行模式。' : '当前没有可用的模式。';
        if (page) (Array.from(list.children).slice(count).find(node => !node.disabled) || cancel).focus();
      } catch (error) {
        if (dialog.open && valid()) status.replaceChildren('读取失败。', button('重试', () => load(page)));
      } finally {
        more.disabled = false;
      }
    }

    async function submit() {
      if (!dialog.open || !valid() || pending.has(key) || !selected || items.get(selected.id) !== selected) return;
      dialog.close();
      pending.add(key);
      notify('info', '正在切换执行模式…');
      try {
        const { result, snapshot } = await control(key, { action: 'select', scope: 'session', id: selected.id, confirm: true });
        if (!bound()) return;
        if (snapshot && sameScope(snapshot, session)) install(snapshot);
        if (confirmedMode(result, current(), selected.id) ||
          (result?.receipt?.state === 'accepted' && nextTurnSettings(current()).modeId === selected.id)) notify(null, '');
        else notify('warn', '未确认当前执行模式，请同步会话查看。');
      } catch (error) {
        if (bound()) notify('warn', '执行模式切换未确认，请同步会话查看。');
      } finally {
        pending.delete(key);
      }
    }
    apply.disabled = true;
    active = { valid, dialog };
    document.body.append(dialog);
    dialog.showModal();
    reveal(dialog, 'translateY(5px)', true);
    void load();
  }

  return { open, validate };
}
