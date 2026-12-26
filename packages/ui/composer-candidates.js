import { sameScope } from './session-refresh.js';

function matchTrigger(text, cursor) {
  const end = cursor ?? text.length;
  const before = text.slice(0, end);
  // Picking a slash command replaces the whole draft. Moving the caret back
  // into its name must not offer that replacement over existing arguments.
  if (/^\/\S*$/.test(before) && /^\/\S*\s*$/.test(text)) {
    return { kind: 'slash', query: before.slice(1).toLowerCase(), start: 0, end };
  }
  const at = /(^|\s)@([^\s]*)$/.exec(before);
  if (at) return { kind: 'at', query: at[2], start: end - at[2].length - 1, end };
}

function kindsFor(session, trigger) {
  const caps = session.capabilities;
  if (trigger.kind === 'slash') return caps?.commands === false ? [] : ['command'];
  return [caps?.files !== false && 'file', caps?.candidateKinds?.includes('session') && 'session'].filter(Boolean);
}

function itemFor(kind, row) {
  const command = kind === 'command';
  return {
    group: command ? 'backend' : kind,
    id: row.id, label: (command ? '/' : '@') + (row.label || row.id),
    description: command ? row.description || 'Agent 命令' : kind === 'file' ? '工作区文件' : '工作区会话',
  };
}

// One controller per cursor position. A fast Enter or pointer click can
// never pick a completion produced for an earlier part of the draft.
export function createComposerCandidates({ store, transport, localCommands, render }) {
  let request;
  function close() {
    request?.abort();
    request = null;
    if (store.trigger.open) {
      store.trigger = { open: false, items: [], index: 0 };
      render();
    }
  }

  async function update(text, cursor) {
    const session = store.sessions.get(store.activeKey);
    if (!store.bindingReady || !session || store.claimedCommand || session.mode === 'read') return close();
    const trigger = matchTrigger(text, cursor);
    if (!trigger) return close();
    request?.abort();
    const controller = request = new AbortController();
    const { signal } = controller;
    const { kind, query } = trigger;
    const kinds = kindsFor(session, trigger);
    if (store.trigger.open) {
      store.trigger = { ...trigger, open: true, items: [], index: 0, note: '正在查找…' };
      render();
    }
    const replies = await Promise.allSettled(kinds.map(async kind =>
      transport.getCandidates(session.key, { kind, query, signal })));
    if (signal.aborted) return;
    request = null;
    const active = store.sessions.get(store.activeKey);
    if (!store.bindingReady || store.selectingSession || !sameScope(active, session) ||
        text !== store.drafts[session.key] || store.claimedCommand) return close();

    const items = [];
    let note = '';
    const allowed = kindsFor(active, trigger);
    replies.forEach((reply, index) => {
      const candidateKind = kinds[index];
      if (!allowed.includes(candidateKind)) return;
      if (reply.status === 'rejected') {
        note = '部分候选暂时不可用。';
        return;
      }
      if (reply.value?.supported) {
        for (const row of reply.value.candidates || []) items.push(itemFor(candidateKind, row));
      }
    });
    if (kind === 'slash') {
      for (const candidate of localCommands()) {
        if (candidate.id.includes(query)) items.push({ group: 'local', ...candidate });
      }
    }
    if (!items.length && !note) {
      note = kind === 'slash' ? '未找到匹配的命令。' : allowed.length
        ? '未找到匹配项。' : '当前会话不支持引用候选。';
    }
    store.trigger = { ...trigger, open: true, items, index: 0, note };
    render();
  }

  return { close, update, get pending() { return Boolean(request); } };
}
