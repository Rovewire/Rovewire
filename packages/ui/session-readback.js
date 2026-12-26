import { gatewayReady } from './state.js';
import { featureEnabled } from './session-stream.js';
import { retainsAccess, sameScope } from './session-refresh.js';
import { backgroundQuestion, interactionKey } from './session-actions.js';

const deferRead = (task, delay) => {
  const timer = setTimeout(task, delay);
  return () => clearTimeout(timer);
};
const present = value => typeof value === 'string' && value.trim().length > 0;
const kinds = session => session.summary?.kinds ?? session.pendingKinds ?? [];
const attempt = session => session.activeAttemptId ?? session.controls?.active_attempt_id;

// Generation advances even for a text delta. Use it to fence a request in
// flight, but let the same turn reuse an already verified set of questions.
function marker(session) {
  const turn = session.controls?.turn_id;
  const summary = session.summary;
  return JSON.stringify([turn, attempt(session), !turn && !attempt(session) && session.head,
    summary?.revision, summary?.count, summary?.blocking, [...kinds(session)].sort()]);
}

function belongsToTurn(session, item) {
  // A background question remains tied to its original turn. It can be
  // returned alongside a later turn's blocking approval on this binding.
  if (backgroundQuestion(item)) return true;
  return (item.turn_id == null || item.turn_id === session.controls?.turn_id) &&
    (item.attempt_id == null || item.attempt_id === attempt(session));
}

function validItem(session, item) {
  return present(item?.interaction_id) && present(item.revision) && present(item.kind) &&
    item.state === 'open' && belongsToTurn(session, item) &&
    (!kinds(session).length || kinds(session).includes(item.kind));
}

// One active selection owns all reads. Only a snapshot GET and an R3 read
// are allowed here. The /pending shortcut can acquire an explicit claim.
export function createSessionReadback({ store, transport, install, render, defer = deferRead }) {
  let watch;

  function active() {
    const session = store.sessions.get(store.activeKey);
    const status = store.status;
    if (!session || !store.bindingReady || !store.sseConnected || store.selectingSession ||
        globalThis.document?.hidden || transport.sessionReady === false || !status?.instance ||
        status.ready === false || (status.gateway?.state && !gatewayReady(status)) ||
        (status.agents ?? status.hosts)?.[session.host]?.connected === false ||
        !retainsAccess(session, status)) return;
    return session;
  }

  function matches(owner, session) {
    return owner && session && owner.instance === store.status?.instance &&
      owner.selection === store.selectionGen && sameScope(session, owner.session);
  }

  function open(session, pending) {
    return (pending ?? []).filter(item => item && (!item.state || item.state === 'open') && belongsToTurn(session, item) &&
      !store.answeredInteractions.has(interactionKey(session, item)));
  }

  function missing(session, pending) {
    const summary = session.summary;
    const count = summary?.count;
    const expected = kinds(session);
    if (count == null ? !expected.length && !summary?.blocking && !summary?.claimable && !summary?.unclaimed
      : !Number.isSafeInteger(count) || count < 1) return false;
    const rows = open(session, pending);
    return !rows.length || count > rows.length || expected.some(kind => !rows.some(item => item.kind === kind));
  }

  function access(session) {
    const ops = session.capabilities?.operations;
    if (session.mode !== 'continue' || ops?.['interaction.read']?.enabled === false) return 'unavailable';
    if (session.summary?.claimable || session.summary?.unclaimed ||
        session.capabilities?.claim_mode === 'explicit' || ops?.['interaction.claim']?.enabled ||
        session.features?.includes('interaction.claim')) return 'explicit';
    return transport.exchange && session.controls?.can_respond === true &&
      ops?.['interaction.respond']?.enabled !== false && featureEnabled(session, 'interaction.read') &&
      present(session.bindingId) && present(session.sessionId) ? 'loading' : 'unavailable';
  }

  function status(session) {
    if (!session || !missing(session, session.pending)) return null;
    if (active() !== session) return 'unavailable';
    const state = access(session);
    if (state !== 'loading') return state;
    const details = matches(watch, session) && watch.details;
    return details?.marker === marker(session) ? details.state : 'loading';
  }

  function reusable(session, cached, raw) {
    if (missing(session, cached)) return false;
    // A new snapshot's partial list may already contain a replacement
    // question even while its count and kinds have not changed.
    return open(session, raw).every(item => cached.some(row =>
      interactionKey(session, item) === interactionKey(session, row)));
  }

  function clearDetails() {
    const details = watch?.details;
    if (!details) return;
    watch.details = null;
    details.controller?.abort();
    details.cancel?.();
    if (details.items && watch.session.pending === details.items) watch.session.pending = details.original;
  }

  function disconnect() {
    clearDetails();
    watch?.snapshot?.controller.abort();
    watch = null;
  }

  // An unresponsive provider must not leave the request control spinning.
  async function read(slot, operation) {
    const controller = slot.controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      return await operation(controller.signal);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function snapshot(owner) {
    const { key, generation } = owner.session;
    const slot = owner.snapshot = {};
    let next;
    try {
      next = (await read(slot, signal => transport.getSnapshot(key, signal))).session;
    } catch { /* Preserve the previous state. A foreground visit can recheck it. */ }
    const session = active();
    if (watch !== owner || !matches(owner, session)) return;
    owner.snapshot = null;
    if (next && !slot.controller.signal.aborted && session.generation === generation &&
        next.generation >= generation && sameScope(next, session) && retainsAccess(next, store.status)) {
      install(next);
      render();
    } else update();
  }

  async function questions(details, retry) {
    const before = watch.session;
    const generation = before.generation;
    let rows, unsupported;
    try {
      const result = await read(details, signal => transport.exchange({
        method: 'host_exchange', revision: 3, request_id: crypto.randomUUID(), op: 'interaction.read',
        target: { binding_id: before.bindingId, session_id: before.sessionId }, body: {},
      }, signal));
      rows = result?.pending;
    } catch (error) {
      unsupported = ['unsupported_capability', 'grant_denied', 'permission_denied'].includes(error?.code);
    }
    const session = active();
    if (watch?.details !== details || !matches(watch, session) || access(session) !== 'loading' ||
        marker(session) !== details.marker || !missing(session, session.pending)) return;
    const valid = !details.controller.signal.aborted && generation === session.generation &&
      Array.isArray(rows) && rows.every(item => validItem(session, item)) &&
      new Set(rows.map(item => item.interaction_id)).size === rows.length;
    const items = valid && open(session, rows);
    if (items && !missing(session, items) &&
        (session.summary?.count == null || items.length === session.summary.count)) {
      details.items = items;
      details.original = session.pending;
      session.pending = details.items;
    } else if (retry && !unsupported) {
      details.cancel = defer(() => {
        const current = active();
        if (watch?.details === details && matches(watch, current) && marker(current) === details.marker &&
            status(current) === 'loading') return questions(details, false);
      }, 900);
      return;
    } else details.state = unsupported ? 'unavailable' : 'failed';
    render();
  }

  function update({ foreground = false } = {}) {
    const session = active();
    const blocked = session && (session.queueStatus === 'unknown' || session.occupancy === 'external_locked' ||
      session.occupancy === 'external_unknown');
    if (!session || (!blocked && !watch && !missing(session, session.pending))) {
      disconnect();
      return false;
    }
    if (!matches(watch, session)) {
      disconnect();
      watch = { selection: store.selectionGen, instance: store.status.instance };
    }
    watch.session = session;
    // One read covers both occupancy and queue state. Never poll an unchanged
    // "unknown" result on subsequent renders or stream notifications.
    if (blocked && transport.getSnapshot && !watch.snapshot && (!watch.checked || foreground)) {
      watch.checked = true;
      void snapshot(watch);
    }
    const prior = watch.details;
    const raw = prior?.items && session.pending === prior.items ? prior.original : session.pending;
    if (!missing(session, raw) || access(session) !== 'loading') clearDetails();
    else {
      const key = marker(session);
      if (prior && (prior.marker !== key || (prior.items && !reusable(session, prior.items, raw)))) clearDetails();
      const details = watch.details ??= { marker: key, state: 'loading' };
      if (details.items) {
        details.original = raw;
        session.pending = details.items;
      } else if (!watch.snapshot && !details.controller) void questions(details, true);
    }
    return Boolean(watch.snapshot);
  }

  function retry(session) {
    const current = active();
    if (!current || !sameScope(session, current) || marker(session) !== marker(current) ||
        status(current) !== 'failed') return false;
    watch.details.state = 'loading';
    void questions(watch.details, false);
    render();
    return true;
  }

  return { update, status, retry, disconnect };
}
