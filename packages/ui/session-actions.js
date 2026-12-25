import { retainsAccess, sameScope } from './session-refresh.js';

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

export function beginSubmission(store, key, send) {
  store.sending.add(key);
  store.pendingRequests[key] = send;
  store.savePendingRequests();
  if (!send.queued) store.outgoing.set(key, send);
  store.saveDraft(key, '');
  if (send.files?.length) {
    store.selectedFiles[key] = [];
    store.saveFiles();
  }
}

// A pending submit temporarily occupies the bubble. Only an admission can
// supersede an earlier accepted prompt that still has no history row.
export function settleSubmission(store, accepted, key, send, result, { editing, scope } = {}) {
  if (store.pendingRequests[key] !== send || !['unsent', 'submitted', 'failed-after-submit'].includes(result)) return;
  delete store.pendingRequests[key];
  store.savePendingRequests();
  const current = store.outgoing.get(key);
  const session = store.sessions.get(key);
  // An inactive session may have left the LRU while awaiting its receipt.
  // A revoked grant or replacement binding must not inherit the old draft.
  const changed = scope && (session ? !accepted.matches(store.status, session, scope)
    : scope.instance !== store.status?.instance || !retainsAccess(scope, store.status));
  if (changed || (result === 'unsent' && session?.mode === 'read')) {
    if (current === send) store.outgoing.delete(key);
    return;
  }
  if (result !== 'unsent') {
    if (!send.queued) accepted.discard(key);
    return result;
  }

  // A new file selection is a draft even when the user hasn't typed yet.
  // Never merge attachments from two turns or replace an active IME edit.
  const free = !editing && !store.drafts[key] && !store.selectedFiles[key]?.length &&
    store.uploadKey !== key && !(store.activeKey === key && store.claimedCommand);
  if (free) {
    store.saveDraft(key, send.text);
    if (send.files?.length) {
      store.selectedFiles[key] = [...send.files];
      store.saveFiles();
    }
  }
  const previous = current?.acceptedScope ? current : accepted.restore(store.status, session);
  const rejected = free ? null : { ...send, unsent: true };
  // At most one additional unsent bubble, held only in this page's memory.
  if (previous) store.outgoing.set(key, rejected ? { ...previous, rejected } : previous);
  else if (rejected) store.outgoing.set(key, rejected);
  else if (current === send) store.outgoing.delete(key);
  return free ? 'draft' : 'separate';
}

export function dismissSubmission(store, accepted, key, requestId) {
  const send = store.outgoing.get(key);
  if (!send || !requestId) return false;
  if (send.rejected?.requestId === requestId) {
    delete send.rejected;
    return true;
  }
  if (send.requestId !== requestId || !(send.acceptedScope || send.unsent)) return false;
  if (send.acceptedScope) accepted.discard(key, requestId);
  if (send.rejected) store.outgoing.set(key, send.rejected);
  else store.outgoing.delete(key);
  return true;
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
