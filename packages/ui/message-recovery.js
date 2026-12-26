import { beginSubmission, keepMessageCopy, receiptDisposition } from './session-actions.js';
import { gatewayReady, hasPendingInteractions } from './state.js';
import { retainsAccess, sameScope } from './session-refresh.js';

// Only an explicit rejection can safely put the original back into the
// editor. A lost response, including one after admission, is a read problem.
export function uncertainSubmission(error) {
  if (error?.effect === 'none') return false;
  return Boolean(error?.effect || !error?.code ||
    ['http_error', 'timeout', 'failed', 'expired', 'outcome_unknown'].includes(error.code));
}

function lookupResult(lookup, requestId) {
  const result = receiptDisposition(lookup, { requestId });
  return result === 'invalid' ? 'pending' : result;
}

export function submissionResult(response, send) {
  const id = send.requestId;
  if (!id || (response?.requestId !== undefined && response.requestId !== id) ||
      (response?.status && response.status !== 'ok')) return 'pending';
  const origin = send.submittedScope;
  const snapshot = response?.snapshot;
  if (origin && snapshot && (!sameTarget(origin, snapshot) || origin.mode !== snapshot.mode ||
      origin.epoch !== snapshot.epoch || origin.viewId !== (snapshot.viewId ?? null) ||
      origin.permission !== (snapshot.permissions?.current ?? null))) return 'pending';
  return lookupResult({ found: true, receipt: response?.result?.receipt }, id);
}

const lookupDelays = [0, 1200, 3400, 8500, 20000];
const historyDelays = [1400, 4500, 15000];
const deferRead = (task, delay) => {
  const timer = setTimeout(task, delay);
  return () => clearTimeout(timer);
};

function sameTarget(origin, snapshot) {
  return ['key', 'host', 'hostRef', 'workspaceId', 'sessionId', 'bindingId']
    .every(field => (origin[field] ?? null) === (snapshot[field] ?? null));
}

function exactEcho(session, id) {
  // A repeated prompt can have identical text, files and a later cursor.
  // Only a matching client ID can settle an otherwise unknown delivery.
  return session.rows?.some(row => row.kind === 'user' && row.clientMessageId === id);
}

// A single read slot covers both delivery checks and missing history rows.
// Renders do not reset the backoff. No callback here can submit a message.
export function createMessageRecovery({
  store, accepted, transport, settle, remember, install, render, defer = deferRead, now = Date.now,
}) {
  const jobs = new WeakMap();
  const checkedRows = new WeakMap();
  let timer, reading, stopped = false;
  let nextRead = 0;

  function forget(key, send) {
    if (store.pendingRequests[key] !== send) return;
    delete store.pendingRequests[key];
    store.savePendingRequests();
    store.sending.delete(key);
    if (store.outgoing.get(key) === send) store.outgoing.delete(key);
  }

  // Called before installSnapshot exposes a locally saved pending message.
  // Never invent an origin for an old, unscoped localStorage entry.
  function pending(session) {
    const send = store.pendingRequests[session.key];
    if (!send || !store.status?.instance) return;
    if (!accepted.matches(store.status, session, send.submittedScope) ||
        typeof send.requestId !== 'string' || !send.requestId || typeof send.text !== 'string' ||
        !Array.isArray(send.files) || !send.files.every(file => typeof file === 'string') ||
        (send.fileKinds != null && !Array.isArray(send.fileKinds)) ||
        send.acceptedScope || send.rejected || send.unsent || send.deliveryUnknown) {
      forget(session.key, send);
      return;
    }
    return send;
  }

  function connected() {
    return store.sseConnected && store.bindingReady && store.status?.instance && store.status.ready !== false &&
      (!store.status.gateway?.state || gatewayReady(store.status));
  }

  function current(job) {
    const { key, send, id, scope, checking } = job;
    const session = store.sessions.get(key);
    if (stopped || !connected() || !session || send.requestId !== id ||
        !accepted.matches(store.status, session, scope) || store.sending.has(key) ||
        (store.status.agents ?? store.status.hosts)?.[session.host]?.connected === false) return false;
    return checking ? store.pendingRequests[key] === send :
      !store.pendingRequests[key] && store.outgoing.get(key) === send;
  }

  function notify(job, text) {
    if (store.activeKey !== job.key || store.selectingSession ||
        (store.notice && store.notice.delivery !== job.id)) return;
    store.notice = text ? { kind: 'warn', text, delivery: job.id } : null;
  }

  // A command can change a session without ever producing a user message.
  // Give it the same request identity, reload protection and read-only
  // recovery as a prompt. Never use a prompt echo to settle a command.
  async function submitCommand(session, payload) {
    const { key } = session;
    const scope = accepted.scope(store.status, session);
    if (!scope || stopped || !connected() || store.pendingRequests[key] ||
        store.activeKey !== key || store.selectingSession || !sameScope(session, store.sessions.get(key))) return;
    const id = crypto.randomUUID();
    const send = { mode: 'command', requestId: id, text: store.drafts[key], at: now(), files: [], submittedScope: scope };
    beginSubmission(store, key, send);
    store.notice = null;
    render();
    let response;
    let result = 'pending';
    try {
      response = await transport.invokeCommand(key, { ...payload, requestId: id });
      if (response?.requestId === id && sameScope(session, response.snapshot)) {
        result = submissionResult(response, send);
      }
    } catch (error) {
      if (!uncertainSubmission(error)) result = 'unsent';
    }
    if (stopped || store.pendingRequests[key] !== send) return;
    store.sending.delete(key);
    if (result !== 'pending') {
      resolve({ key, send, scope, id }, result);
      if (sameScope(session, store.sessions.get(key)) && accepted.matches(store.status, session, scope) &&
          response?.snapshot?.generation >= store.sessions.get(key).generation) install(response.snapshot);
    }
    update();
    if (store.activeKey === key && !store.selectingSession) render();
  }

  function resolve(job, result, attemptId) {
    const { key, send, scope, id } = job;
    const outcome = settle(key, send, result, scope);
    if (!outcome) return;
    if (send.mode === 'command') {
      if (result === 'unsent') notify(job, outcome === 'separate'
        ? '命令未执行，原文已单独保留。' : '命令未执行，草稿已保留。');
      else notify(job, result === 'failed-after-submit' ? '命令执行失败。' : '');
      return;
    }
    if (result === 'unsent') {
      notify(job, outcome === 'separate' ? '消息未送达，原文已单独保留。' : '消息未送达，已保留草稿。');
      return;
    }
    if (!send.queued && !exactEcho(store.sessions.get(key), id)) {
      if (result === 'failed-after-submit') send.executionFailed = true;
      store.outgoing.set(key, send);
      remember(key, send, scope, attemptId);
    } else if (store.outgoing.get(key) === send) store.outgoing.delete(key);
    notify(job, result === 'failed-after-submit' && send.queued ? '消息已送达，但执行失败。' : '');
  }

  function keepCopy(job) {
    const { key, id, send, scope } = job;
    // No proof of non-delivery. Do not restore an editable draft, retain
    // attachment access, persist an admission, or block a different message.
    forget(key, send);
    keepMessageCopy(store, key, {
      requestId: id, text: send.text, mode: send.mode, at: send.at, files: [], deliveryUnknown: true, submittedScope: scope,
    });
    if (!store.outgoing.has(key)) {
      const previous = accepted.restore(store.status, store.sessions.get(key));
      if (previous) store.outgoing.set(key, previous);
    }
    notify(job, '');
  }

  function pruneCopies() {
    for (const [key, copies] of store.messageCopies) {
      const session = store.sessions.get(key);
      const keep = copies.filter(copy => {
        if (!accepted.matches(store.status, session, copy.submittedScope)) return false;
        if (!copy.deliveryUnknown || copy.mode === 'command' || checkedRows.get(copy) === session.rows) return true;
        checkedRows.set(copy, session.rows);
        return !exactEcho(session, copy.requestId);
      });
      if (!keep.length) store.messageCopies.delete(key);
      else if (keep.length !== copies.length) store.messageCopies.set(key, keep);
    }
  }

  function candidate() {
    const key = store.activeKey;
    const session = store.sessions.get(key);
    if (!session || !connected() || store.selectingSession || store.sending.has(key)) return;
    const request = pending(session);
    const send = request || store.outgoing.get(key);
    if (!send) return;
    if (!request && (!send.acceptedScope || session.running || session.queue?.length || hasPendingInteractions(session))) return;
    let job = jobs.get(send);
    if (!job) {
      const delays = request ? lookupDelays : historyDelays;
      job = { key, send, id: send.requestId, checking: Boolean(request), delays, round: 0,
        scope: request ? send.submittedScope : send.acceptedScope, next: now() + delays[0] };
      jobs.set(send, job);
    }
    if (!current(job)) return;
    if (job.checking && send.mode !== 'command' && job.rows !== session.rows) {
      job.rows = session.rows;
      if (exactEcho(session, job.id)) {
        resolve(job, 'submitted');
        return;
      }
    }
    if (job.round < job.delays.length) return job;
  }

  function update() {
    if (stopped) return;
    if (store.status?.instance) {
      pruneCopies();
      for (const [key, send] of Object.entries(store.pendingRequests)) {
        const scope = send?.submittedScope;
        if (!scope || scope.instance !== store.status.instance || !retainsAccess(scope, store.status)) forget(key, send);
      }
    }
    // A matching SSE event can settle delivery even while a slow lookup
    // is still in flight. Its eventual response must not reverse that decision.
    const job = candidate();
    if (reading && !current(reading.job)) {
      reading.controller.abort();
      reading = null;
    }
    if (reading) return;
    if (timer?.job === job) return;
    timer?.cancel();
    timer = job && { job, cancel: defer(() => read(job), Math.max(0, Math.max(nextRead, job.next) - now())) };
  }

  async function read(job) {
    if (timer?.job !== job) return;
    timer = null;
    if (candidate() !== job) return update();
    const { key, id } = job;
    const session = store.sessions.get(key);
    const controller = new AbortController();
    const { signal } = controller;
    reading = { job, controller };
    const lookupEnabled = job.checking && !job.snapshotOnly && !job.readHistory && transport.lookupRequest &&
      session.capabilities?.operations?.['request.lookup']?.enabled !== false;
    job.readHistory = false;
    const deadline = setTimeout(() => controller.abort(), 12000);
    signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
    let changed = false;
    try {
      const response = lookupEnabled
        ? await transport.lookupRequest(key, { requestId: id }, signal)
        : { snapshot: (await transport.getSnapshot(key, signal))?.session };
      if (signal.aborted || !current(job) || !sameScope(session, store.sessions.get(key))) return;
      const { snapshot, lookup } = response || {};
      if (snapshot) {
        if (!Array.isArray(snapshot.rows) || !sameTarget(session, snapshot)) return;
        // A newer stream snapshot wins, but a matching receipt can still
        // establish delivery if the request and access scope are unchanged.
        const stale = snapshot.generation < store.sessions.get(key).generation;
        if (!stale) {
          install(snapshot);
          changed = true;
        }
        if (!sameScope(session, snapshot)) return;
      }
      if (!job.checking || !current(job)) return;
      const command = job.send.mode === 'command';
      if (command && !snapshot) return;
      const result = !command && exactEcho(store.sessions.get(key), id) ? 'submitted' : lookupResult(lookup, id);
      if (result !== 'pending') {
        resolve(job, result, (lookup?.outcome ?? lookup?.receipt ?? lookup?.result?.receipt)?.attempt_id);
        changed = true;
      } else if (lookupEnabled && !snapshot && transport.getSnapshot) job.readHistory = true;
    } catch (error) {
      if (error?.status === 404 || error?.code === 'unsupported_capability') job.snapshotOnly = true;
      else if (lookupEnabled && transport.getSnapshot) job.readHistory = true;
    } finally {
      clearTimeout(deadline);
      if (reading?.controller === controller) {
        reading = null;
        nextRead = now() + 300;
        if (current(job)) {
          job.round++;
          if (job.round < job.delays.length) job.next = now() + job.delays[job.round];
          else if (job.checking) {
            if (job.send.mode !== 'command' && exactEcho(store.sessions.get(key), id)) resolve(job, 'submitted');
            else keepCopy(job);
            changed = true;
          }
        }
        update();
        if (changed && store.activeKey === key && !store.selectingSession) render();
      }
    }
  }

  function disconnect() {
    stopped = true;
    timer?.cancel();
    reading?.controller.abort();
    timer = reading = null;
  }

  return { pending, update, submitCommand, disconnect };
}
