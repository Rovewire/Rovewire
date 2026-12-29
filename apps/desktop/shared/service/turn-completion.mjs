import { createHash } from 'node:crypto';

const actions = {submit:'message.submit', command:'command.invoke', respond:'interaction.respond'};
const cursor = value => typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value);
const id = value => typeof value === 'string' && value.length > 0;
const lifetime = 4 * 60 * 60 * 1000;
const denied = error => ['grant_denied','stale_binding','stale_cursor','history_reverted'].includes(error?.code);

function remember(set, key) {
  set.add(key);
  if (set.size > 128) set.delete(set.values().next().value);
}

function writable(hub, e) {
  return e?.mode === 'continue' && hub.sessions.get(e.key) === e &&
    e.target?.binding_id === e.key && id(e.target.session_id) &&
    id(e.hostRef) && hub.refs[e.host] === e.hostRef &&
    id(e.state?.profile_epoch) && e.state.capabilities?.profile_epoch === e.state.profile_epoch &&
    id(e.historyWindow?.view_id) && cursor(e.historyWindow.cut);
}

// Codex exposes the native turn in its receipt and a scoped end record in
// history. Both success and interruption use the same deterministic identity.
function bind(work, turn, attempt, host) {
  work.turn = turn;
  work.attempt = attempt;
  if (host === 'codex' && turn) {
    const alias = suffix => createHash('sha256').update(JSON.stringify([turn,suffix])).digest('hex');
    work.end = alias('end');
    work.failure = alias('failed');
  }
}

function matches(work, turn, attempt) {
  if (attempt && work.attempt && work.attempt !== attempt) return false;
  return work.turn ? turn === work.turn || turn === work.end || turn === work.failure
    : !!attempt && attempt === work.attempt;
}

// A lookup can include both the compact receipt and the original result.
// Do not combine identities from contradictory projections.
function confirmed(lookup, request) {
  const r = lookup?.receipt ?? lookup?.result?.receipt;
  if (lookup?.found !== true || lookup.error || r?.receipt_id !== request ||
      lookup.original_request_id != null && lookup.original_request_id !== request) return;
  const original = lookup.result?.receipt;
  if (!original) return lookup;
  for (const key of ['receipt_id','state','effect','client_message_id','turn_id','attempt_id','entity_id']) {
    if (r[key] != null && original[key] != null && r[key] !== original[key]) return;
  }
  return lookup.result;
}

// SessionHub and LAN share the same entries. Only wrap the desktop's local
// sessionAction branch. Unsolicited reads and lookups never create work.
export function createTurnCompletion({hub, notify}) {
  const scopes = new Map();
  let closed = false, active = 0;

  function stop(s) {
    clearTimeout(s.timer);
    s.timer = null;
    s.wait?.abort();
    s.signal?.removeEventListener('abort', s.leave);
    s.signal = null;
  }

  function forget(e) {
    const s = scopes.get(e.key);
    if (s?.entry !== e) return;
    scopes.delete(e.key);
    stop(s);
    s.requests.clear();
  }

  function reset() {
    for (const s of scopes.values()) forget(s.entry);
  }

  function current(s) {
    const e = s.entry;
    if (scopes.get(e.key) !== s) return false;
    if (writable(hub,e) && s.session === e.target.session_id && s.host === e.hostRef &&
        s.directoryEpoch === e.directoryEpoch &&
        s.workspace === e.workspaceId && s.epoch === e.state.profile_epoch &&
        s.view === e.historyWindow.view_id && BigInt(e.historyWindow.cut) >= s.cut) return true;
    forget(e);
    return false;
  }

  function scope(e) {
    // Eviction can happen while a detached binding has no timer.
    for (const s of scopes.values()) if (hub.sessions.get(s.entry.key) !== s.entry) forget(s.entry);
    const previous = scopes.get(e.key);
    if (previous && current(previous)) return previous;
    const s = {entry:e, session:e.target.session_id, host:e.hostRef, workspace:e.workspaceId,
      directoryEpoch:e.directoryEpoch,
      epoch:e.state.profile_epoch, view:e.historyWindow.view_id, cut:BigInt(e.historyWindow.cut),
      requests:new Map(), finished:new Set(), turns:new Set(), delay:1500};
    s.leave = () => schedule(s);
    scopes.set(e.key,s);
    return s;
  }

  function retire(s, work) {
    s.requests.delete(work.id);
    remember(s.finished,work.id);
  }

  function expire(s) {
    const now = Date.now();
    for (const work of s.requests.values()) if (now >= work.expires) retire(s,work);
  }

  function pending(s) {
    for (const w of s.requests.values()) if (w.admitted) return true;
    return false;
  }

  function settle(s, work, turn, completed) {
    retire(s,work);
    if (s.turns.has(turn)) return;
    remember(s.turns,turn);
    if (completed) {
      // Neither an IPC failure nor a rejected notification may fail a write.
      try { Promise.resolve(notify()).catch(() => {}); } catch {}
    }
  }

  function observe(e) {
    const s = scopes.get(e.key);
    if (!s || s.entry !== e || !current(s)) return;
    const {controls,queue} = e.state;
    const cut = s.cut = BigInt(e.historyWindow.cut);
    for (const work of s.requests.values()) {
      if (Date.now() >= work.expires || s.turns.has(work.turn) || !e.features.has(actions[work.op]) ||
          queue?.expired_queue?.some(q => q.request_id === work.id || work.queue && q.queue_id === work.queue)) {
        retire(s,work);
        continue;
      }
      if (!work.admitted || work.holds) continue;
      if (work.queue && !work.turn && (queue?.status !== 'current' || queue.items.some(q => q.queue_id === work.queue))) {
        work.after = cut;
        continue;
      }
      if (!work.turn && controls?.source === 'panel' && id(controls.turn_id) &&
          controls.turn_id !== work.previous && (!work.attempt || controls.active_attempt_id === work.attempt)) {
        bind(work,controls.turn_id,controls.active_attempt_id,e.host);
      }
      if (cut === work.after) continue;
      for (const event of e.historyWindow.records) {
        if (event.session_id !== s.session || event.view_id !== s.view || !cursor(event.cursor) ||
            BigInt(event.cursor) <= work.after || BigInt(event.cursor) > cut) continue;
        const p = event.payload;
        if (event.kind !== 'turn.changed' || !id(p?.turn_id) ||
            (event.turn_id != null && event.turn_id !== p.turn_id)) continue;
        const turn = p.turn_id;
        // DSH admits starts as queued, without a turn ID. Require a fresh
        // running edge after the write. A terminal row alone is insufficient.
        if (e.host === 'dsh' && !work.turn && !work.attempt && p.status === 'running' &&
            turn !== work.previous && controls?.source !== 'native' && !s.turns.has(turn)) {
          bind(work,turn,event.attempt_id,e.host);
        }
        if (!matches(work,turn,event.attempt_id) || p.status === 'running') continue;
        settle(s,work,work.turn ?? turn,p.status === 'completed' && turn !== work.failure);
        break;
      }
      work.after = cut;
    }
    schedule(s);
  }

  // Only detached, admitted work needs a wakeup. The normal watcher owns
  // subscribed reads. Do not open another stream or keep the process alive.
  function schedule(s) {
    if (!current(s)) return;
    if (!pending(s)) return stop(s);
    const signal = s.entry.controller?.signal;
    if (signal && !signal.aborted) {
      if (s.signal !== signal) {
        stop(s);
        s.signal = signal;
        signal.addEventListener('abort',s.leave,{once:true});
      }
      return;
    }
    if (s.timer || s.polling) return;
    s.timer = hub.runShared(() => setTimeout(() => poll(s),s.delay));
    s.timer.unref?.();
  }

  async function poll(s) {
    s.timer = null;
    if (!current(s)) return;
    const e = s.entry;
    expire(s);
    if (e.controller || active >= 2 || !pending(s)) return schedule(s);
    s.polling = true;
    active++;
    try {
      const state = e.state;
      if (e.flight) return await e.flight;
      if ((e.running || !e.features.has('sync.pull')) && state.revision) {
        s.wait = new AbortController();
        const wait = e.running && e.features.has('state.wait');
        const next = await hub.call(wait ? 'state.wait' : 'state.read',e.target,
          wait ? {after:state.revision,timeout_ms:10000} : {},undefined,undefined,s.wait.signal);
        if (!current(s) || s.wait.signal.aborted || e.controller || e.state !== state) return;
        if (next.profile_epoch !== s.epoch) return forget(e);
        if (next.revision === state.revision && next.state === state.state) return;
      }
      await hub.syncSession(e);
    } catch (error) {
      if (!s.wait?.signal.aborted && current(s) && denied(error)) forget(e);
    } finally {
      active--;
      s.polling = false;
      s.wait = null;
      s.delay = Math.min(s.delay * 2,20000);
      if (current(s)) {
        for (const work of s.requests.values()) {
          if (!work.admitted) continue;
          work.idle = e.running || e.state.queue?.items?.length ? 0 : work.idle + 1;
          if (work.idle >= 5) retire(s,work);
        }
        schedule(s);
      }
    }
  }

  function admit(s, work, result) {
    const r = result?.receipt;
    const e = s.entry;
    if (r?.receipt_id !== work.id) return;
    const accepted = r.state === 'accepted' && r.effect === 'admitted';
    if (work.op === 'submit' && (r.client_message_id !== work.id ||
        !accepted && !(r.state === 'queued' && r.effect === 'admitted'))) return;
    if (work.op === 'command') {
      // Pi can finish a command before returning. Its adapter only tags a
      // newly proven native turn. Immediate settings have no such identity.
      const piTurn = e.host === 'pi' && r.state === 'completed' && r.effect === 'applied' &&
        r.turn_id === work.id && r.attempt_id === work.id;
      if ((!accepted && !piTurn) || !id(work.command) || !id(r.turn_id)) return;
      if (result.command_id !== work.command && !(result.found && result.command_id == null)) return;
    }
    if (work.op === 'respond' && !accepted && !(r.state === 'completed' && r.effect === 'applied')) return;
    if (work.op === 'respond' && (!id(work.interaction) || r.entity_id && r.entity_id !== work.interaction)) return;
    const continues = work.op === 'respond' || work.mode === 'steer' || result.placement === 'next_step';
    const future = ['next_turn','follow_up'].includes(result.placement) || ['queue','follow_up'].includes(work.mode);
    let turn = r.turn_id, attempt = r.attempt_id;
    if (continues) {
      if ((turn && work.previous && turn !== work.previous) ||
          (attempt && work.active && attempt !== work.active)) return;
      turn ??= work.previous;
      attempt ??= work.active;
      if (!turn && !attempt) return;
    } else if (future && turn === work.previous) {
      turn = attempt = undefined;
    }
    if (!turn && !attempt && !future && !(e.host === 'dsh' && r.state === 'queued')) return;
    work.queue = result.queue_id;
    bind(work,turn,attempt,e.host);
    work.admitted = true;
    s.delay = 1500;
    observe(e);
  }

  // A refresh can publish before a cancellation returns. Only confirmed
  // interruption overrides a natural completion while cancel is pending.
  async function control(s, op, body, run) {
    const {turn_id,active_attempt_id} = s.entry.state.controls;
    const cancel = op === 'cancel';
    const affected = [...s.requests.values()].filter(w => cancel
      ? id(turn_id) && body.attemptId === active_attempt_id && matches(w,turn_id,active_attempt_id)
      : id(body.itemId) && body.itemId === w.queue);
    if (!affected.length) return run();
    for (const w of affected) w.holds++;
    try {
      const value = await run();
      const r = value?.result?.receipt;
      if (r?.receipt_id === body.requestId && r.state === 'completed' && r.effect === 'applied' &&
          (!cancel || r.turn_id === turn_id && r.attempt_id === active_attempt_id &&
            ['interrupted','aborted_by_user'].includes(r.evidence?.kind))) {
        for (const w of affected) retire(s,w);
      }
      return value;
    } catch (error) {
      if (current(s) && denied(error)) forget(s.entry);
      throw error;
    } finally {
      for (const w of affected) w.holds--;
      if (current(s)) observe(s.entry);
    }
  }

  async function local(key, op, body, run) {
    const e = hub.sessions.get(key);
    const request = body?.requestId;
    if (closed || typeof notify !== 'function' || !writable(hub,e) || !id(request)) return run();
    const lookup = op === 'lookup';
    const existing = scopes.get(key);
    if ((op === 'cancel' || op === 'queue' && body.action === 'remove') && existing && current(existing))
      return control(existing,op,body,run);
    if (!lookup && (!Object.hasOwn(actions,op) || !e.features.has(actions[op]))) return run();
    const s = lookup ? existing : scope(e);
    if (!s || s.entry !== e || !current(s) || s.finished.has(request)) return run();
    expire(s);
    let work = s.requests.get(request);
    if (lookup ? !work || work.admitted : !!work || s.requests.size >= 32) return run();
    if (!lookup) {
      const controls = e.state.controls;
      work = {id:request, op, mode:body.mode, command:body.commandId, interaction:body.interactionId,
        previous:controls.turn_id, active:controls.active_attempt_id, after:BigInt(e.historyWindow.cut),
        expires:Date.now()+lifetime, idle:0, holds:0};
      s.requests.set(request,work);
    }
    let value;
    try { value = await run(); }
    catch (error) {
      if (current(s) && denied(error)) forget(e);
      else if (!lookup && !work.admitted && error?.effect !== 'unknown' &&
          !['outcome_unknown','timeout','gateway_unavailable'].includes(error?.code))
        retire(s,work);
      throw error;
    }
    if (!current(s) || s.requests.get(request) !== work || work.admitted) return value;
    const reply = lookup ? confirmed(value?.lookup, request) : value?.result;
    if ((lookup && !reply) || reply?.receipt?.effect === 'unknown') return value;
    if (!reply?.error && (!value?.requestId || value.requestId === request)) admit(s,work,reply);
    if (!work.admitted) retire(s,work);
    return value;
  }

  return {local, observe, forget, reset, close() { closed = true; reset(); }};
}
