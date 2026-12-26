import { retainsAccess, sameScope } from './session-refresh.js';
import { canRespondInteraction, interactionKey } from './session-actions.js';
import { canReleaseSession, featureEnabled } from './session-stream.js';
import { gatewayReady, hasPendingInteractions } from './state.js';

const attempt = session => session.activeAttemptId ?? session.controls?.active_attempt_id;
const turn = session => session.controls?.turn_id;

function knownQueue(session) {
  return Array.isArray(session?.queue) && Boolean(session.queueRevision) &&
    !['unknown', 'restricted', 'inactive'].includes(session.queueStatus);
}

export function canUpdateQueue(session, mode, itemId) {
  if (session?.mode !== 'continue' || !itemId || !knownQueue(session) ||
      !featureEnabled(session, 'queue.update')) return false;
  const item = session.queue.find(row => row.queue_id === itemId);
  if (!item || item.placement === 'next_step') return false;
  const modes = session.capabilities?.operations?.['queue.update']?.modes;
  if (mode === 'remove') return modes == null || modes.includes('remove');
  return mode === 'steer' && Boolean(modes?.includes('steer') && session.running &&
    session.controls?.can_steer !== false && turn(session) && attempt(session) &&
    ['next_turn', 'follow_up'].includes(item.placement));
}

export function canReadPending(session) {
  if (session?.mode !== 'continue' || !hasPendingInteractions(session) || !featureEnabled(session, 'interaction.read')) return false;
  const claim = featureEnabled(session, 'interaction.claim');
  return session.summary?.claimable ? claim : claim || session.controls?.can_respond === true;
}

function changedTurn(origin, session) {
  return Boolean((!origin.running && session.running) ||
    (attempt(session) && attempt(session) !== attempt(origin)) ||
    (turn(session) && turn(session) !== turn(origin)));
}

function sameTarget(session, snapshot) {
  return snapshot && ['key', 'host', 'hostRef', 'workspaceId', 'sessionId', 'bindingId']
    .every(k => session[k] === snapshot[k]);
}

function pendingStamp(session) {
  const summary = session.summary;
  return JSON.stringify([summary?.revision, summary?.count, summary?.kinds, summary?.claimable, summary?.unclaimed,
    session.pending?.map(row => [row.interaction_id, row.revision])]);
}

function observed(action, session, store) {
  switch (action.op) {
    case 'pending': {
      if (!hasPendingInteractions(session)) return true;
      const open = (session.pending || []).filter(row => canRespondInteraction(session, row) &&
        !store.answeredInteractions.has(interactionKey(session, row)));
      return open.length >= (session.summary?.count ?? 1) &&
        (session.summary?.kinds ?? []).every(kind => open.some(row => row.kind === kind));
    }
    case 'release':
      return !session.running && session.controls?.can_release === false;
    case 'queue':
      return knownQueue(session) && !session.queue.some(row => row.queue_id === action.itemId &&
        (action.mode !== 'steer' || row.placement !== 'next_step'));
    case 'cancel':
      return session.running === false;
  }
}

// A claim can change ownership. Only the original user action may enter
// /pending. All subsequent checks read a snapshot without repeating a write.
function responseState(action, response) {
  if (response?.snapshot && !sameTarget(action.session, response.snapshot) ||
      response?.status && response.status !== 'ok' ||
      response?.requestId && response.requestId !== action.requestId) return null;
  if (action.op === 'pending') return response?.snapshot ? 'read' : null;
  const receipt = response?.result?.receipt;
  if (response?.status !== 'ok' || response.requestId !== action.requestId ||
      receipt?.receipt_id !== action.requestId) return null;
  const completed = receipt.state === 'completed' && receipt.effect === 'applied';
  if (!completed && !(receipt.state === 'accepted' && receipt.effect === 'admitted')) return null;
  const proof = receipt.evidence;
  if (action.op === 'cancel') {
    const id = attempt(action.session), turnId = turn(action.session);
    if (receipt.attempt_id !== id || receipt.turn_id !== turnId || completed &&
        (!['interrupted', 'aborted_by_user'].includes(proof?.kind) ||
          proof.attempt_id !== id || proof.turn_id !== turnId)) return null;
  }
  if (action.op === 'release' && completed && proof?.kind !== 'process_exit') return null;
  if (action.op === 'queue' && (!response.result.queue_revision ||
      receipt.entity_id && receipt.entity_id !== action.itemId)) return null;
  return receipt.state;
}

function problem(action, error) {
  const unknown = !error || (error.effect !== 'none' && (!error.code || error.effect ||
    ['outcome_unknown', 'http_error', 'timeout', 'failed', 'release_pending'].includes(error.code)));
  if (action.op === 'pending') {
    if (['permission_denied', 'grant_denied'].includes(error?.code)) return '请在原应用中处理此请求。';
    return '暂时无法打开这个请求。';
  }
  if (action.op === 'release') return unknown ? '暂时无法确认会话是否已交回。' : '当前无法交回会话。';
  if (action.op === 'cancel') return unknown ? '暂时无法确认任务是否已停止。' : '暂时无法停止此任务。';
  if (error?.code === 'stale_revision') return '排队消息已变化，请重新选择。';
  return unknown ? '暂时无法确认排队消息是否已更改。' : '暂时无法更改这条排队消息。';
}

export function createSessionControls({ store, transport, sync, install, render, notify }) {
  const actions = new Set();
  const pending = (key, op) => [...actions].some(action => action.key === key && action.op === op);

  function ready(session) {
    const status = store.status;
    return session?.mode === 'continue' && session.key === store.activeKey && !store.selectingSession &&
      store.bindingReady && store.sseConnected && transport.sessionReady !== false &&
      status?.instance && status.ready !== false &&
      (!status.gateway?.state || gatewayReady(status)) && retainsAccess(session, status) &&
      (status.agents ?? status.hosts)?.[session.host]?.connected !== false;
  }

  function selected(action) {
    return store.activeKey === action.key && store.selectionGen === action.selection &&
      store.status?.instance === action.instance;
  }

  function current(action) {
    const session = store.sessions.get(action.key);
    return actions.has(action) && selected(action) && ready(session) &&
      sameScope(action.session, session) && !changedTurn(action.session, session);
  }

  function drop(action) {
    if (!actions.delete(action)) return;
    action.controller?.abort();
    if (action.op === 'cancel') {
      store.cancelling.delete(action.key);
      if (store.notice === action.progress) store.notice = null;
    }
  }

  function retire(key) {
    for (const action of actions) if (key == null || action.key === key) drop(action);
  }

  // An SSE commit may beat its HTTP acknowledgement. Detach the old
  // action before a button for the next turn can become interactive.
  function reconcile() {
    for (const action of actions) {
      if (action.installing) continue;
      const session = store.sessions.get(action.key);
      if (!current(action) || (session !== action.session && observed(action, session, store)) ||
          (action.op === 'cancel' && !session.controls?.can_cancel)) drop(action);
    }
  }

  function begin(key, op, expected) {
    reconcile();
    const session = store.sessions.get(key);
    if (!ready(session) || pending(key, op)) return;
    if (expected && (!sameScope(expected, session) || turn(expected) !== turn(session) ||
        attempt(expected) !== attempt(session) ||
        (op === 'pending' && pendingStamp(expected) !== pendingStamp(session)) ||
        (op === 'queue' && expected.queueRevision !== session.queueRevision))) return;
    const action = {
      key, op, session, instance: store.status.instance, selection: store.selectionGen,
      requestId: crypto.randomUUID(), previous: store.notice,
    };
    actions.add(action);
    return action;
  }

  function apply(action, snapshot, readBase) {
    if (!current(action) || !snapshot || !retainsAccess(snapshot, store.status)) return false;
    const session = store.sessions.get(action.key);
    if (!sameTarget(session, snapshot) || snapshot.mode !== session.mode ||
        (action.op === 'pending' && (!snapshot.summary || !Array.isArray(snapshot.pending))) ||
        (session.viewId && !snapshot.viewId) || (session.epoch && !snapshot.epoch) ||
        (snapshot.cut != null && !/^\d+$/.test(snapshot.cut)) ||
        !Number.isSafeInteger(snapshot.generation) || snapshot.generation < session.generation ||
        (snapshot.generation === session.generation && session !== (readBase ?? action.session)) ||
        typeof snapshot.running !== 'boolean' || !snapshot.controls ||
        (!readBase && changedTurn(action.session, snapshot))) return false;
    // A fresh response can legally narrow the operation set. The previous
    // binding must still be authorized at installation time.
    action.installing = true;
    try {
      install(snapshot);
      action.installed = store.sessions.get(action.key) === snapshot;
      return action.installed;
    } finally { action.installing = false; }
  }

  async function check(action) {
    if (!current(action)) return;
    action.controller = new AbortController();
    // Pending details can change without incrementing generation. Never
    // undo a same-generation stream update delivered during this read.
    const readBase = store.sessions.get(action.key);
    try {
      const snapshot = await sync(action.key, action.controller.signal);
      apply(action, snapshot, readBase);
    } catch {
      // The write may still have taken effect. Let its owner explain the
      // uncertainty once, and never infer success from a failed read.
    }
  }

  function feedback(action, kind, text) {
    if (current(action) && store.notice === (action.progress ?? action.previous)) notify(kind, text);
  }

  async function run(action, send) {
    render();
    let waiting = false;
    try {
      let response, error;
      try { response = await send(); } catch (cause) { error = cause; }
      if (!current(action)) return;
      const state = responseState(action, response);
      const installed = state && apply(action, response.snapshot);
      if (!current(action)) return;
      if (!installed || !observed(action, store.sessions.get(action.key), store)) await check(action);
      if (!current(action)) return;
      const latest = store.sessions.get(action.key);
      if (latest !== action.session && observed(action, latest, store)) {
        if (action.op === 'cancel' && state === 'completed') {
          const count = latest.queue?.length;
          feedback(action, 'good', count ? '已停止，仍有 ' + count + ' 条排队消息。' : '已停止。');
        }
      } else if (action.op === 'cancel' && state === 'accepted' && latest.controls?.can_cancel) {
        // Admission is not proof of interruption. Keep the stop button
        // disabled for this attempt until an authoritative change arrives.
        action.progress.text = '已请求停止，等待任务结束。';
        waiting = true;
      } else {
        feedback(action, 'warn', problem(action, error));
      }
    } finally {
      const redraw = selected(action) && (actions.has(action) || action.installed);
      if (!waiting) drop(action);
      if (redraw) render();
    }
  }

  function control(key, op, expected) {
    const session = store.sessions.get(key);
    if (op === 'release' ? !canReleaseSession(session) : op !== 'pending' || !canReadPending(session)) return;
    const action = begin(key, op, expected);
    if (action) return run(action, () => transport.control(key, op, { requestId: action.requestId }));
  }

  function queue(key, mode, itemId, expected) {
    const session = store.sessions.get(key);
    if (!canUpdateQueue(session, mode, itemId)) return;
    const action = begin(key, 'queue', expected);
    if (!action) return;
    Object.assign(action, { mode, itemId });
    return run(action, () => transport.updateQueue(key, {
      action: mode, itemId, requestId: action.requestId, queueRevision: session.queueRevision,
    }));
  }

  function cancel(expected) {
    const key = store.activeKey;
    const session = store.sessions.get(key);
    if (!session?.running || !session.controls?.can_cancel || !attempt(session) || !turn(session) ||
        !featureEnabled(session, 'attempt.cancel')) return;
    const action = begin(key, 'cancel', expected);
    if (!action) return;
    action.progress = { kind: 'info', text: '正在停止…', cancelTarget: {
      key, cut: session.cut, viewId: session.viewId, turnId: turn(session), attemptId: attempt(session),
    } };
    store.cancelling.add(key);
    store.queueConfirm = null;
    store.notice = action.progress;
    return run(action, () => transport.cancelTurn(key, { attemptId: attempt(session), requestId: action.requestId }));
  }

  return { cancel, queue, control, pending, reconcile, retire };
}
