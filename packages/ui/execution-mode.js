import { el, reveal } from './dom.js';
import { checkIcon, closeIcon, modeIcon } from './icons.js';
import { featureEnabled } from './session-stream.js';
import { sameScope } from './session-refresh.js';
import { nextTurnSettings } from './state.js';

const text = v => typeof v === 'string' && v.trim() ? v.trim() : '';

// Execution mode is distinct from read/continue access and the permission
// preset. A host can advertise its current mode without allowing changes.
export function modeLabel(session, items) {
  const mode = session?.executionMode;
  const name = text(mode?.label) || text(items?.get(mode?.mode_id)?.label) || text(mode?.mode_id);
  return name && mode.source === 'cached' ? name + '（上次记录）' : name;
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
    const { key } = session;
    let { executionMode } = session;
    const instance = store.status?.instance;
    const selection = store.selectionGen;
    const bound = () => store.activeKey === key && store.bindingReady && store.sseConnected &&
      !store.selectingSession && instance === store.status?.instance && selection === store.selectionGen &&
      sameScope(current(), session);
    if (!bound() || pending.has(key)) return;
    let pendingMode = nextTurnSettings(session).modeId;
    let refreshing = false;
    const unchanged = () => nextTurnSettings(current()).modeId === pendingMode &&
      matchesMode(current().executionMode, executionMode);
    const available = () => bound() && !store.settingsOpen && canSelectMode(current());
    const valid = () => !refreshing && available() && unchanged();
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
    const currentLabel = el('p');
    function showCurrent() {
      const label = modeLabel(current(), items);
      currentLabel.title = label;
      currentLabel.textContent = label ? '当前 · ' + label : '当前模式未知';
    }
    const dialog = el('dialog', { class: 'mode-picker', 'aria-labelledby': 'mode-heading',
      onclose: () => {
        dialog.remove();
        if (active?.dialog !== dialog) return;
        active = null;
        if (bound()) document.getElementById('mode-selector-btn')?.focus({ preventScroll: true });
      },
    }, el('header', {}, el('h2', { id: 'mode-heading', text: '执行模式' }), dismiss),
    currentLabel,
    list, more, status, el('footer', {}, cancel, apply));
    let next, selected;
    function choose(item) {
      if (!dialog.open || !valid() || items.get(item.id) !== item || item.selectable !== true) return;
      selected = item;
      for (const node of list.children) node.setAttribute('aria-pressed', String(node.dataset.mode === item.id));
      apply.disabled = false;
    }

    async function readCurrent() {
      try {
        const snapshot = await sync();
        if (bound() && sameScope(snapshot, session)) return current();
      } catch { /* Keep the last observed state if the read fails. */ }
    }

    // A catalog can change between pages. Discard the entire old selection
    // before the read and retry only the first page, never a previous write.
    async function refreshList(retry) {
      if (!dialog.open || !available() || refreshing) return;
      list.replaceChildren();
      items.clear();
      cursors.clear();
      selected = next = undefined;
      apply.disabled = more.hidden = true;
      if (retry) {
        refreshing = true;
        status.textContent = '正在更新可用模式…';
        const latest = await readCurrent();
        refreshing = false;
        if (!dialog.open) return;
        if (!available()) return dialog.close();
        if (latest) {
          executionMode = latest.executionMode;
          pendingMode = nextTurnSettings(latest).modeId;
          showCurrent();
          return load(undefined, false);
        }
      }
      status.replaceChildren('暂时无法更新模式。', button('重试', () => refreshList(true)));
    }

    async function load(page, retry = true) {
      more.disabled = true;
      more.hidden = !page;
      status.textContent = '正在读取可用模式…';
      try {
        const { result } = await control(key, { action: 'list', ...(page && { page }) });
        if (!dialog.open || !valid()) return;
        if (!matchesMode(result?.current, executionMode)) return refreshList(retry);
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
        showCurrent();
        next = result.has_more && text(result.next) && !cursors.has(result.next) ? result.next : null;
        more.hidden = !next;
        status.textContent = items.size || next ? '仅更改当前会话的执行模式。' : '当前没有可用的模式。';
        if (page) (Array.from(list.children).slice(count).find(node => !node.disabled) || cancel).focus();
      } catch (error) {
        if (!dialog.open || !valid()) return;
        if (['stale_revision', 'stale_cursor', 'stale_binding', 'conflict'].includes(error.code)) {
          return refreshList(retry);
        }
        more.hidden = true;
        status.replaceChildren('暂时无法读取模式。', button('重试', () => load(page)));
      } finally {
        more.disabled = false;
      }
    }

    function submit() {
      if (!dialog.open || !valid() || pending.has(key) || !selected || items.get(selected.id) !== selected) return;
      dialog.close();
      pending.add(key);
      notify('info', '正在切换执行模式…');
      const progress = store.notice;
      const finish = (kind = null, message = '') => {
        if (bound() && store.notice === progress) notify(kind, message);
      };
      return switchMode(finish).finally(() => {
        pending.delete(key);
        // A refresh may revoke this control while leaving the same conversation open.
        if (!bound() && store.activeKey === key && selection === store.selectionGen &&
            instance === store.status?.instance && progress && store.notice === progress) notify(null, '');
      });
    }

    async function switchMode(finish) {
      try {
        const { result, snapshot } = await control(key, { action: 'select', scope: 'session', id: selected.id, confirm: true });
        if (!bound()) return;
        // A newer choice can arrive over the event stream before this reply.
        if (snapshot && sameScope(snapshot, session) && unchanged() &&
            !(snapshot.generation < current().generation)) install(snapshot);
        if (confirmedMode(result, current(), selected.id) ||
          (result?.receipt?.state === 'accepted' && nextTurnSettings(current()).modeId === selected.id)) return finish();
      } catch (error) {
        if (!bound()) return;
        if (error.effect !== 'unknown') {
          if (error.code === 'session_busy') return finish('warn', '请等任务结束后再切换模式。');
          if (['permission_denied', 'grant_denied'].includes(error.code)) return finish('warn', '当前会话不允许切换模式。');
          if (error.code === 'backpressure') return finish('warn', '工作台正忙，请稍后再试。');
        }
      }
      const latest = await readCurrent();
      const queued = nextTurnSettings(latest).modeId;
      // The composer already shows the authoritative next-turn choice.
      if (queued) return finish();
      if (latest?.executionMode?.source === 'effective' && modeLabel(latest, items)) {
        if (latest.executionMode.mode_id === selected.id) return finish();
        return finish('info', '当前模式为「' + modeLabel(latest, items) + '」。');
      }
      finish('warn', '暂时无法查看当前模式，请稍后再看。');
    }
    apply.disabled = true;
    showCurrent();
    active = { valid: () => refreshing ? available() : valid(), dialog };
    document.body.append(dialog);
    dialog.showModal();
    reveal(dialog, 'translateY(5px)', true);
    return load();
  }

  return { open, validate };
}
