import { retainsAccess, sameScope } from './session-refresh.js';
import { hasPendingInteractions } from './state.js';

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

// Host-provided IDs can recur in another binding, turn or question revision.
export function interactionKey(session, item) {
  return JSON.stringify([session.key, session.sessionId, session.bindingId, session.hostRef, session.workspaceId,
    session.viewId, session.epoch, session.mode, session.permissions?.current, session.activeAttemptId,
    session.controls?.turn_id, item.interaction_id, item.revision, item.kind]);
}

export function canRespondInteraction(session, item) {
  if (!hasPendingInteractions(session) || session.mode === 'read' || session.controls?.can_respond === false ||
      session.capabilities?.operations?.['interaction.respond']?.enabled === false) return false;
  return !item || Boolean(session.pending?.some(row =>
    row.interaction_id === item.interaction_id && row.revision === item.revision && row.kind === item.kind));
}

// Answers are never persisted, queued as messages or replayed. A lost reply
// retains only the identity needed for an authorized, read-only receipt check.
export function createInteractionReplies({ store, transport, install, render, sync }) {
  const waiting = new Map();
  const active = entry => store.bindingReady && !store.selectingSession && store.activeKey === entry.key &&
    store.status?.instance === entry.instance;

  function current(entry) {
    const session = store.sessions.get(entry.key);
    if (!session || store.status?.instance !== entry.instance || !retainsAccess(session, store.status) ||
        interactionKey(session, entry.item) !== entry.identity || !hasPendingInteractions(session)) return false;
    const pending = session.pending ?? [];
    const row = pending.find(item => item.interaction_id === entry.item.interaction_id);
    // An empty list can also mean the watch was closed or a read failed.
    return row ? row.revision === entry.item.revision && row.kind === entry.item.kind
      : !pending.length || pending.length < session.summary?.count;
  }

  function pending(key) {
    const session = store.sessions.get(key);
    const earlier = store.notice?.kind === 'good' && store.notice.reply;
    if (earlier && store.activeKey === key && session?.pending?.some(item =>
        interactionKey(session, item) !== earlier)) store.notice = null;
    const entries = new Map();
    for (const [id, entry] of waiting) {
      if (!current(entry)) waiting.delete(id);
      else if (entry.key === key) entries.set(id, entry);
    }
    return entries;
  }

  function remember(entry) {
    waiting.delete(entry.identity);
    store.answeredInteractions.add(entry.identity);
    if (store.answeredInteractions.size > 64) {
      store.answeredInteractions.delete(store.answeredInteractions.values().next().value);
    }
  }

  function notify(entry, kind, text) {
    if (active(entry)) store.notice = { kind, text, reply: entry.identity };
  }

  function retireIfStale(entry, code) {
    if (code !== 'stale_revision' && code !== 'interaction_expired') return false;
    remember(entry);
    notify(entry, 'warn', code === 'stale_revision' ? '问题已更新，请重新检查。' : '该请求已处理、已在原生窗口回答或已过期');
    return true;
  }

  function valid(entry) {
    return waiting.get(entry.identity) === entry && current(entry);
  }

  function matches(session, snapshot) {
    return snapshot && ['key', 'host', 'sessionId', 'hostRef', 'workspaceId', 'bindingId']
      .every(k => snapshot[k] === session[k]);
  }

  async function check(entry) {
    if (entry.checking || !active(entry) || !valid(entry)) return;
    const readSnapshot = entry.syncOnly || entry.error;
    entry.checking = true;
    entry.canEdit = entry.error = false;
    render();
    try {
      const { lookup, snapshot } = readSnapshot
        ? { snapshot: (await transport.getSnapshot(entry.key)).session }
        : await transport.lookupRequest(entry.key, { requestId: entry.requestId });
      if (!valid(entry)) return;
      const session = store.sessions.get(entry.key);
      if (snapshot && !matches(session, snapshot)) {
        entry.error = true;
        return;
      }
      if (snapshot) install(snapshot);
      const receipt = lookup?.outcome?.receipt_id;
      const matched = !receipt || receipt === entry.requestId;
      if (matched && lookup?.found && retireIfStale(entry, lookup.error?.code)) return;
      const result = matched ? receiptDisposition(lookup) : 'pending';
      if (result === 'submitted' || result === 'failed-after-submit') {
        remember(entry);
        if (result === 'submitted') notify(entry, 'good', '答复已送达。');
        else notify(entry, 'warn', '答复已送达，但执行失败。请核对会话记录。');
      } else if (result === 'unsent') {
        waiting.delete(entry.identity);
        notify(entry, 'warn', '原答复未生效，请核对当前问题。');
      } else if (!snapshot) {
        entry.syncOnly = true;
      } else if (valid(entry) && store.sessions.get(entry.key) === snapshot) {
        entry.canEdit = canRespondInteraction(snapshot, entry.item);
      }
    } catch (error) {
      // An older service can lack lookup. A deliberate second check can
      // still read the current question without claiming or answering it.
      if (error.code === 'unsupported_capability' || error.status === 404) entry.syncOnly = true;
      entry.error = true;
    } finally {
      entry.checking = false;
      if (active(entry)) render();
    }
  }

  function edit(entry) {
    if (!entry.canEdit || !active(entry) || !valid(entry) ||
        !canRespondInteraction(store.sessions.get(entry.key), entry.item)) return false;
    waiting.delete(entry.identity);
    render();
    return true;
  }

  async function respond(key, item, payload) {
    const session = store.sessions.get(key);
    if (!item || !session || !canRespondInteraction(session, item)) return;
    const identity = interactionKey(session, item);
    if (waiting.has(identity) || store.respondingInteractions.has(identity) || store.answeredInteractions.has(identity)) return;
    const entry = { key, identity, instance: store.status?.instance, requestId: crypto.randomUUID(),
      item: { interaction_id: item.interaction_id, revision: item.revision, kind: item.kind } };
    if (!entry.instance || !active(entry) || !current(entry)) return;
    function hold() {
      entry.syncOnly = !transport.lookupRequest ||
        session.capabilities?.operations?.['request.lookup']?.enabled === false;
      waiting.set(identity, entry);
    }
    if (store.notice?.reply) store.notice = null;
    store.respondingInteractions.add(identity);
    render();
    try {
      const res = await transport.respondInteraction(key, {
        ...payload, requestId: entry.requestId, interactionId: item.interaction_id, revision: item.revision,
      });
      if (!current(entry)) return;
      // A truncated HTTP success can yield an empty body in the web transport.
      if (!matches(session, res?.snapshot) || (res.requestId && res.requestId !== entry.requestId)) {
        hold();
      } else {
        remember(entry);
        install(res.snapshot);
        notify(entry, 'good', '答复已提交');
      }
    } catch (err) {
      if (!current(entry)) return;
      if (retireIfStale(entry, err.code)) {
        if (active(entry)) void sync();
      } else if (err.effect === 'unknown' || err.code === 'outcome_unknown' ||
          (err.effect !== 'none' && (!err.code || err.code === 'http_error'))) {
        hold();
      } else {
        notify(entry, 'error', '答复失败（' + err.code + '）：' + err.message);
      }
    } finally {
      store.respondingInteractions.delete(identity);
      if (active(entry) && !waiting.has(identity)) render();
    }
    if (waiting.has(identity)) await check(entry);
  }

  return { pending, respond, check, edit };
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
