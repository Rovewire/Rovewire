import { sameScope } from './session-refresh.js';

// Store a complete slash command. Only the active editor hides the prefix
// behind a chip. A reload or another session can never turn its arguments
// into an ordinary prompt.
export function commandPrefix(command) {
  return command ? '/' + command.id + ' ' : '';
}

export function composerText(store, key) {
  const raw = store.drafts[key] ?? '';
  const prefix = commandPrefix(store.claimedCommand);
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

export async function dispatchHostCommand({ session, store, transport, id, args, notify, onAccepted }) {
  const { key } = session;
  const instance = store.status?.instance;
  const generation = store.selectionGen;
  const command = store.claimedCommand;
  const original = store.drafts[key];
  const bound = () => store.status?.instance === instance && sameScope(store.sessions.get(key), session);
  const current = () => bound() && store.bindingReady && key === store.activeKey &&
    store.selectionGen === generation && !store.selectingSession;
  const unchanged = () => store.drafts[key] === original &&
    (store.activeKey !== key || store.claimedCommand === command);
  const supported = () => {
    const target = store.sessions.get(key);
    return target?.capabilities?.commands !== false && target?.mode !== 'read' &&
      target?.capabilities?.operations?.['command.invoke']?.enabled !== false &&
      target?.occupancy !== 'external_locked';
  };
  if (!current()) return;
  if (!supported()) return notify('warn', '当前会话无法执行宿主命令，草稿已保留。');
  if (!command) {
    // Typed commands must match a real candidate. Never fall back to sending
    // an unrecognized or temporarily unavailable command as a chat message.
    let result = store.commandCache.get(key);
    if (!result) {
      try {
        result = await transport.getCandidates(key, { kind: 'command', query: '' });
      } catch (error) {
        if (current() && unchanged()) notify('error', '无法读取宿主命令，草稿已保留。' + error.message);
        return;
      }
      if (!current() || !unchanged()) return;
      if (result.supported) store.commandCache.set(key, result);
    }
    if (!result.supported || !result.candidates?.some(candidate => candidate.id === id)) {
      return notify('warn', '宿主命令列表中没有 /' + id + '，未发送。');
    }
  }
  if (!supported() || store.uploadKey === key || store.selectedFiles[key]?.length) {
    return notify('warn', '会话或附件已变化，未执行命令。');
  }
  notify('info', '正在执行 /' + id + '…');
  const pending = store.notice;
  try {
    const res = await transport.invokeCommand(key, {
      commandId: id, arguments: args, requestId: crypto.randomUUID(),
    });
    if (!bound()) return;
    if (res.status !== 'ok') throw Object.assign(Error(res.message || res.code || '宿主未确认'), {
      code: res.code, effect: res.effect,
    });
    const consumed = unchanged();
    if (consumed) {
      store.saveDraft(key, '');
      if (store.claimedCommand === command) store.claimedCommand = null;
    }
    if (current()) {
      if (store.notice === pending) notify('good', '命令 /' + id + ' 已受理');
      onAccepted(consumed);
    }
  } catch (error) {
    if (!current() || store.notice !== pending) return;
    const uncertain = !error.code || error.effect === 'unknown' || error.code === 'outcome_unknown';
    notify(uncertain ? 'warn' : 'error', '命令 /' + id +
      (uncertain ? ' 的结果待核实，请先同步会话。' : ' 执行失败。' + error.message));
  }
}

// request.lookup can find either a receipt or a recorded error. A failed
// operation can already have been applied. Only effect=none permits retry.
export function receiptDisposition(lookup) {
  if (!lookup?.found) return 'pending';
  const result = lookup.outcome ?? lookup.error;
  if (result?.effect === 'none') return 'unsent';
  if (result?.effect !== 'admitted' && result?.effect !== 'applied') return 'pending';
  return lookup.error || result.state === 'failed' ? 'failed-after-submit' : 'submitted';
}

export function queueConfirmationValid(store) {
  const qc = store.queueConfirm;
  const key = store.activeKey;
  const session = store.sessions.get(key);
  if (!qc || qc.sessionKey !== key || !session || session.running || !session.queue?.length ||
      store.claimedCommand || store.uploadKey === key || session.queueStatus === 'unknown' ||
      qc.queueRevision !== session.queueRevision || qc.text !== store.drafts[key]) return false;
  const files = store.selectedFiles[key] || [];
  return files.length === qc.files.length && qc.files.every((id, index) => files[index] === id);
}
