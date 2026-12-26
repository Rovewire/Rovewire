import { retainsAccess, sameScope } from './session-refresh.js';
import { gatewayReady, hasPendingInteractions } from './state.js';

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
  if (!supported()) return notify('warn', '当前会话无法执行命令，草稿已保留。');
  if (!command) {
    // Typed commands must match a real candidate. Never fall back to sending
    // an unrecognized or temporarily unavailable command as a chat message.
    let result = store.commandCache.get(key);
    if (!result) {
      try {
        result = await transport.getCandidates(key, { kind: 'command', query: '' });
      } catch {
        if (current() && unchanged()) notify('error', '暂时无法加载命令，草稿已保留。');
        return;
      }
      if (!current() || !unchanged()) return;
      if (result.supported) store.commandCache.set(key, result);
    }
    if (!result.supported || !result.candidates?.some(candidate => candidate.id === id)) {
      return notify('warn', '当前会话不支持 /' + id + '，未发送。');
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
    if (res.status !== 'ok') throw Object.assign(Error(), {
      code: res.code, effect: res.effect,
    });
    const consumed = unchanged();
    if (consumed) {
      store.saveDraft(key, '');
      if (store.claimedCommand === command) store.claimedCommand = null;
    }
    if (current()) {
      if (store.notice === pending) notify('good', '已提交 /' + id);
      onAccepted(consumed);
    }
  } catch (error) {
    if (!current() || store.notice !== pending) return;
    const uncertain = error.effect !== 'none' && (!error.code || error.effect === 'unknown' ||
      error.code === 'outcome_unknown' || error.code === 'http_error');
    notify(uncertain ? 'warn' : 'error', uncertain
      ? '暂时无法确认 /' + id + ' 的执行结果，请勿重复发送。'
      : '无法执行 /' + id + '。');
  }
}

// The gateway can return a recorded error or several projections of the
// same receipt. A malformed response is not evidence that a write failed.
export function receiptDisposition(lookup, entry) {
  const receipts = [lookup?.outcome, lookup?.receipt, lookup?.result?.receipt].filter(r => r !== undefined);
  if (entry && lookup?.original_request_id !== undefined && lookup.original_request_id !== entry.requestId) return 'invalid';
  if (lookup?.found !== true) {
    return lookup?.found === false && !receipts.length && !lookup.error ? 'pending' : 'invalid';
  }
  if (lookup.error) {
    const { effect, code } = lookup.error;
    if (receipts.length || (code === 'outcome_unknown' && effect !== 'unknown')) return 'invalid';
    if (effect === 'none') return 'unsent';
    if (effect === 'admitted' || effect === 'applied') return 'failed-after-submit';
    return effect === 'unknown' ? 'pending' : 'invalid';
  }
  const first = receipts[0];
  if (!first || receipts.some(r => !r || r.state !== first.state || r.effect !== first.effect ||
      r.receipt_id !== first.receipt_id || entry && r.receipt_id !== entry.requestId ||
      entry?.item && (r.entity_id !== undefined && r.entity_id !== entry.item.interaction_id ||
        !sameTurn(r, entry.item)) ||
      entry && !entry.item && r.client_message_id !== undefined && r.client_message_id !== entry.requestId)) return 'invalid';
  const { state, effect } = first;
  if (state === 'outcome_unknown' && effect === 'unknown') return 'pending';
  if (state === 'accepted' && effect === 'admitted' || state === 'completed' && effect === 'applied') return 'submitted';
  // interaction.respond never returns a queued, expired or failed receipt.
  if (entry?.item) return 'invalid';
  if (state === 'queued' && effect === 'admitted') return 'submitted';
  if (state === 'expired' && effect === 'unknown') return 'pending';
  if ((state === 'failed' || state === 'expired') && effect === 'none') return 'unsent';
  if (state === 'failed' && (effect === 'admitted' || effect === 'applied')) return 'failed-after-submit';
  return 'invalid';
}

// Background questions can outlive their active turn. Preserve the host's
// own question context even when the session no longer has active controls.
function turnOf(session, item) {
  return {
    attempt_id: item.attempt_id ?? session.activeAttemptId ?? session.controls?.active_attempt_id,
    turn_id: item.turn_id ?? session.controls?.turn_id,
  };
}

function sameTurn(a, b) {
  return (!a.turn_id || !b.turn_id || a.turn_id === b.turn_id) &&
    (!a.attempt_id || !b.attempt_id || a.attempt_id === b.attempt_id);
}

// A non-blocking question stays with its original turn, even if the agent
// starts the next one. This never loosens approval or permission ownership.
export function backgroundQuestion(item) {
  return item.is_blocking === false && ['question', 'request_user_input'].includes(item.kind);
}

export function interactionKey(session, item) {
  const { attempt_id, turn_id } = turnOf(session, item);
  return JSON.stringify([session.key, session.sessionId, session.bindingId, session.hostRef, session.workspaceId,
    session.viewId, session.epoch, session.mode, session.permissions?.current, attempt_id, turn_id,
    item.interaction_id, item.revision, item.kind]);
}

export function canRespondInteraction(session, item) {
  if (!hasPendingInteractions(session) || session.mode === 'read' || session.controls?.can_respond === false ||
      session.capabilities?.operations?.['interaction.respond']?.enabled === false) return false;
  if (!item) return true;
  const active = turnOf(session, {});
  return (backgroundQuestion(item) || sameTurn(item, active)) && Boolean(session.pending?.some(row =>
    row.interaction_id === item.interaction_id && row.revision === item.revision && row.kind === item.kind &&
    (backgroundQuestion(row) || sameTurn(row, active)) && sameTurn(row, item) && (!row.state || row.state === 'open')));
}

// Only receipt and question identities outlive a send. Answers are never
// persisted, enqueued as chat messages, or replayed on reconnect.
const replyBackoff = [750, 2500, 7000];
function deferReply(task, delay) {
  const id = setTimeout(task, delay);
  return () => clearTimeout(id);
}

export function createInteractionReplies({
  store, transport, install, render, sync, defer = deferReply, now = Date.now,
}) {
  const entries = new Map();
  let timer, reading, nextRead = 0;

  function connected(entry) {
    const status = store.status;
    const session = store.sessions.get(entry.key);
    return store.bindingReady && store.sseConnected && status?.instance === entry.instance &&
      status.ready !== false && (!status.gateway?.state || gatewayReady(status)) &&
      (status.agents ?? status.hosts)?.[session?.host]?.connected !== false;
  }

  function active(entry) {
    return store.activeKey === entry.key && !store.selectingSession && connected(entry);
  }

  function current(entry) {
    const session = store.sessions.get(entry.key);
    if (!session || store.status?.instance !== entry.instance || !retainsAccess(session, store.status) ||
        (!backgroundQuestion(entry.item) && !sameTurn(entry.item, turnOf(session, {}))) ||
        interactionKey(session, entry.item) !== entry.identity || !hasPendingInteractions(session)) return false;
    const pending = session.pending ?? [];
    const row = pending.find(item => item.interaction_id === entry.item.interaction_id);
    // A closed watch or failed read may temporarily clear the details, while
    // the summary still reports the question. Never infer non-delivery here.
    return row ? row.revision === entry.item.revision && row.kind === entry.item.kind && sameTurn(row, entry.item)
      : !pending.length || pending.length < session.summary?.count;
  }

  const valid = entry => entries.get(entry.identity) === entry && current(entry);

  function cancelRead(entry) {
    if (reading?.entry === entry) {
      reading.controller.abort();
      reading = null;
    }
  }

  function drop(entry) {
    entries.delete(entry.identity);
    store.respondingInteractions.delete(entry.identity);
    cancelRead(entry);
  }

  function retire(key) {
    for (const entry of entries.values()) if (key == null || key === entry.key) drop(entry);
    const prefix = key == null ? '' : '[' + JSON.stringify(key) + ',';
    for (const id of store.answeredInteractions) if (id.startsWith(prefix)) store.answeredInteractions.delete(id);
    schedule();
  }

  function resolved(entry) {
    drop(entry);
    store.answeredInteractions.add(entry.identity);
    if (store.answeredInteractions.size > 64) {
      store.answeredInteractions.delete(store.answeredInteractions.values().next().value);
    }
  }

  function expired(entry) {
    resolved(entry);
    if (active(entry)) void sync();
  }

  function retryable(entry, open = false) {
    entry.phase = 'failed';
    entry.open = open;
    entry.next = Infinity;
  }

  function uncertain(entry) {
    entry.phase = 'checking';
    entry.round = 0;
    entry.missingDetails = false;
    entry.resumed = false;
    entry.next = now();
  }

  // All cards share a single read slot, including on reconnection. Rendering
  // the same view repeatedly never resets a delay or starts another request.
  function schedule() {
    if (reading) return;
    let next;
    for (const entry of entries.values()) {
      if (entry.phase === 'checking' && active(entry) && (!next || entry.next < next.next)) next = entry;
    }
    const at = next && Math.max(next.next, nextRead);
    if (timer && timer.entry === next && timer.at === at) return;
    timer?.cancel();
    timer = next && { entry: next, at, cancel: defer(() => recover(next), Math.max(0, at - now())) };
  }

  function reconcile() {
    for (const entry of entries.values()) {
      if (!current(entry)) {
        drop(entry);
      } else if ((entry.phase === 'failed' && entry.open || reading?.entry === entry && reading.confirming) &&
          (!connected(entry) || !canReadOpen(entry))) {
        // An earlier read is no longer proof after permission or ownership
        // changed. A definitive effect=none, in contrast, survives a pause.
        cancelRead(entry);
        uncertain(entry);
        entry.missingDetails = true;
        entry.phase = 'waiting';
      } else if (entry.phase === 'checking' || entry.phase === 'waiting') {
        if (!active(entry)) {
          if (!connected(entry)) entry.disconnected = true;
          cancelRead(entry);
        } else if (entry.disconnected) {
          entry.disconnected = false;
          uncertain(entry);
        } else if (entry.missingDetails && !entry.resumed && canReadOpen(entry)) {
          // A previously unreadable question became available again. Give
          // that fresh detail list one chance, without polling on each SSE.
          entry.resumed = true;
          entry.phase = 'checking';
          entry.next = now();
        }
      }
    }
    schedule();
  }

  function pending(key) {
    reconcile();
    const visible = new Map();
    for (const entry of entries.values()) {
      if (entry.key !== key) continue;
      const ready = active(entry) && canRespondInteraction(store.sessions.get(key), entry.item);
      entry.busy = entry.phase !== 'failed' || !ready;
      if (entry.phase === 'failed') entry.text = (entry.open ? '这个问题仍在等待答复' : '这次答复没有生效') +
        (ready ? '，可以再次提交。' : '，暂时无法再次提交。');
      else if (!connected(entry)) entry.text = '等待连接恢复…';
      else if (entry.phase === 'waiting') entry.text = '暂时无法确认结果。';
      else entry.text = '正在提交…';
      const row = store.sessions.get(key).pending?.find(item => item.interaction_id === entry.item.interaction_id);
      visible.set(row ? interactionKey(store.sessions.get(key), row) : entry.identity, entry);
    }
    return visible;
  }

  function matches(session, snapshot) {
    if (!snapshot || !Array.isArray(snapshot.pending) || typeof snapshot.controls?.can_respond !== 'boolean' ||
        !Number.isSafeInteger(snapshot.generation) || snapshot.generation < session.generation) return false;
    const count = snapshot.summary?.count;
    return (count === null || Number.isSafeInteger(count) && count >= 0) &&
      ['key', 'host', 'sessionId', 'hostRef', 'workspaceId', 'bindingId', 'viewId', 'epoch', 'mode']
        .every(k => snapshot[k] === session[k]) && snapshot.permissions?.current === session.permissions?.current;
  }

  // Older snapshots can contain cached pending details. Only an explicit
  // interaction.read can confirm that the exact question is still open.
  // The service's /pending shortcut may claim, so never call it from here.
  function canReadOpen(entry) {
    const session = store.sessions.get(entry.key);
    const ops = session.capabilities?.operations;
    return transport.exchange && session.mode === 'continue' && session.bindingId && session.sessionId &&
      canRespondInteraction(session, entry.item) && ops?.['interaction.read']?.enabled &&
      !ops['interaction.claim']?.enabled && !session.features?.includes('interaction.claim') &&
      !session.summary?.claimable && !session.summary?.unclaimed;
  }

  async function confirmOpen(entry, signal) {
    if (!canReadOpen(entry)) {
      entry.missingDetails = true;
      return;
    }
    reading.confirming = true;
    const session = store.sessions.get(entry.key);
    const { interaction_id, revision, kind } = entry.item;
    const result = await transport.exchange({
      method: 'host_exchange', revision: 3, request_id: crypto.randomUUID(), op: 'interaction.read',
      target: { binding_id: session.bindingId, session_id: session.sessionId }, body: { interaction_id },
    }, signal);
    if (signal.aborted || !active(entry) || !valid(entry) || !Array.isArray(result?.pending)) return;
    const item = result.pending.find(row => row.interaction_id === interaction_id);
    if (!item && result.pending.length) return;
    if (!item || item.revision !== revision || item.kind !== kind) return expired(entry);
    const currentSession = store.sessions.get(entry.key);
    const row = currentSession.pending?.find(question => question.interaction_id === interaction_id);
    if (row && row.turn_id === item.turn_id && row.attempt_id === item.attempt_id &&
        item.state === 'open' && sameTurn(entry.item, item) && sameScope(session, currentSession) &&
        canReadOpen(entry) && canRespondInteraction(currentSession, item)) {
      retryable(entry, true);
    }
  }

  async function recover(entry) {
    timer = null;
    if (!valid(entry) || !active(entry)) return reconcile();
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 12000);
    controller.signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
    reading = { entry, controller };
    nextRead = now() + 350;
    const session = store.sessions.get(entry.key);
    const lookupEnabled = transport.lookupRequest && !entry.skipLookup &&
      session.capabilities?.operations?.['request.lookup']?.enabled !== false;
    const useLookup = lookupEnabled && !entry.readSnapshot;
    entry.readSnapshot = false;
    try {
      const { snapshot, lookup } = useLookup
        ? await transport.lookupRequest(entry.key, { requestId: entry.requestId }, controller.signal)
        : { snapshot: (await transport.getSnapshot(entry.key, controller.signal)).session };
      if (controller.signal.aborted || !valid(entry) || !active(entry)) return;
      if (!matches(store.sessions.get(entry.key), snapshot)) return;
      const result = useLookup ? receiptDisposition(lookup, entry) : 'pending';
      if (result === 'invalid') return;
      // A successful lookup commonly supplies a snapshot from which the
      // question has already disappeared. Record the answer before installing it.
      if (result === 'submitted' || result === 'failed-after-submit') {
        resolved(entry);
        install(snapshot);
        return;
      }
      install(snapshot);
      if (!valid(entry)) return;
      if (result === 'unsent' && ['interaction_expired', 'stale_revision'].includes(lookup.error?.code)) {
        expired(entry);
        return;
      }
      if (result === 'unsent') retryable(entry);
      else if (entry.round === replyBackoff.length && store.sessions.get(entry.key) === snapshot) {
        await confirmOpen(entry, controller.signal);
      }
    } catch (error) {
      if (controller.signal.aborted || !valid(entry)) return;
      if (error.code === 'interaction_expired') expired(entry);
      else if (useLookup) {
        entry.readSnapshot = true;
        if (error.code === 'unsupported_capability' || error.status === 404) entry.skipLookup = true;
      }
    } finally {
      clearTimeout(deadline);
      if (reading?.controller === controller) {
        reading = null;
        if (valid(entry) && entry.phase === 'checking') {
          if (entry.round >= replyBackoff.length) entry.phase = 'waiting';
          else entry.next = now() + replyBackoff[entry.round++];
        }
      }
      reconcile();
      if (active(entry)) render();
    }
  }

  async function respond(key, item, payload) {
    const session = store.sessions.get(key);
    if (!item || !session || !canRespondInteraction(session, item)) return;
    const identity = interactionKey(session, item);
    const previous = pending(key).get(identity);
    if ((previous && previous.phase !== 'failed') ||
        store.respondingInteractions.has(identity) || store.answeredInteractions.has(identity)) return;
    const entry = { key, identity, instance: store.status?.instance, phase: 'sending',
      item: { interaction_id: item.interaction_id, revision: item.revision, kind: item.kind, is_blocking: item.is_blocking,
        ...turnOf(session, item) } };
    if (!entry.instance || !active(entry) || !current(entry)) return;
    if (previous) drop(previous);
    entry.requestId = crypto.randomUUID();
    entries.set(identity, entry);
    store.respondingInteractions.add(identity);
    render();
    try {
      const response = await transport.respondInteraction(key, {
        ...payload, requestId: entry.requestId, interactionId: item.interaction_id, revision: item.revision,
      });
      if (!valid(entry)) return;
      const receipt = response?.result?.receipt;
      if (!matches(store.sessions.get(key), response?.snapshot) || response.requestId !== entry.requestId ||
          response.status !== 'ok' || receiptDisposition({ found: true, receipt }, entry) !== 'submitted') {
        uncertain(entry);
      } else {
        resolved(entry);
        install(response.snapshot);
      }
    } catch (error) {
      if (!valid(entry)) return;
      if (error.code === 'interaction_expired' || error.code === 'stale_revision') expired(entry);
      else if (error.effect === 'none' && error.code !== 'outcome_unknown') retryable(entry);
      else if (error.effect === 'applied' || error.effect === 'admitted') resolved(entry);
      else uncertain(entry);
    } finally {
      if (entries.get(identity) === entry) store.respondingInteractions.delete(identity);
      reconcile();
      if (active(entry)) render();
    }
  }

  return { pending, respond, reconcile, retire };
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
