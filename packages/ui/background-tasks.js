import { gatewayReady } from './state.js';
import { retainsAccess } from './session-refresh.js';

const deferRead = (task, delay) => {
  const timer = setTimeout(task, delay);
  return () => clearTimeout(timer);
};
const text = (value, limit = 256) => typeof value === 'string' && value.trim().slice(0, limit);
const agentStates = ['accepted', 'resident', 'inactive'];
const jobStates = ['running', 'stopping', 'completed', 'killed', 'failed'];
const turn = session => JSON.stringify([session.running, session.controls?.turn_id,
  session.activeAttemptId ?? session.controls?.active_attempt_id]);

// Only keep display fields. Entity IDs and pagination cursors live for one read.
async function list(agents, read) {
  const rows = [], ids = new Set(), pages = new Set();
  let partial = false, page;
  for (let index = 0; index < 3; index++) {
    const reply = await read(page ? { page } : {});
    const items = agents ? reply?.agents : reply?.jobs;
    if (!Array.isArray(items)) return { rows, partial: rows.length > 0 };
    const room = 128 - rows.length;
    partial ||= reply.truncated === true || items.length > room;
    for (const item of items.slice(0, room)) {
      const id = agents ? item?.agent_id : item?.job_id;
      const kind = text(item?.kind);
      if (!text(id) || ids.has(id) || !(agents ? agentStates : jobStates).includes(item.state) ||
          (!agents && !kind)) {
        partial = true;
        continue;
      }
      ids.add(id);
      const label = text(item.label), progress = text(item.progress, 512);
      rows.push(agents ? { state: item.state, ...(label && { label }) } :
        { state: item.state, kind, ...(progress && { progress }) });
    }
    if (!reply.has_more || items.length > room) return { rows, partial };
    page = reply.next;
    if (!text(page) || pages.has(page) || rows.length >= 128) break;
    pages.add(page);
  }
  return { rows, partial: true };
}

export function createBackgroundTasks({ store, transport, render, defer = deferRead }) {
  let watch;

  function active() {
    const session = store.sessions.get(store.activeKey);
    const status = store.status;
    if (!session || session.key !== store.activeKey || !session.bindingId || !session.sessionId ||
        !store.bindingReady || !store.sseConnected ||
        store.selectingSession || globalThis.document?.hidden || transport.sessionReady === false ||
        !status?.instance || status.ready === false || (status.gateway?.state && !gatewayReady(status)) ||
        (status.agents ?? status.hosts)?.[session.host]?.connected === false || !retainsAccess(session, status)) return;
    const ops = session.capabilities?.operations;
    const agents = ops?.['agent.list']?.enabled === true;
    const jobs = ops?.['job.list']?.enabled === true;
    if (!agents && !jobs) return;
    // A text delta changes generation, but neither the binding nor its grants.
    const scope = JSON.stringify([store.selectionGen, status.instance, session.key, session.bindingId,
      session.sessionId, session.host, session.hostRef, session.workspaceId, session.viewId, session.epoch,
      session.mode, session.permissions?.current, ops['agent.list'], ops['job.list']]);
    return { session, scope, agents, jobs };
  }

  function disconnect() {
    watch?.cancel?.();
    watch?.controller?.abort();
    watch = null;
    store.backgroundTasks = null;
  }

  async function refresh(owner) {
    const { key, target } = owner;
    const current = () => watch === owner && owner.scope === active()?.scope;
    const read = field => async body => {
      if (!current()) return;
      const op = field === 'agents' ? 'agent.list' : 'job.list';
      const controller = owner.controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const result = await transport.exchange({
          method: 'host_exchange', revision: 3, request_id: crypto.randomUUID(), op, target, body,
        }, controller.signal);
        if (!controller.signal.aborted && current()) return result;
      } catch (error) {
        if (['unsupported_capability', 'grant_denied', 'permission_denied'].includes(error?.code))
          owner[field] = false;
      } finally {
        clearTimeout(timeout);
      }
    };
    const empty = { rows: [], partial: false };
    const section = async field => {
      const result = await list(field === 'agents', read(field));
      // A grant denial on a later page invalidates earlier pages too.
      return owner[field] ? result : empty;
    };
    const agents = owner.agents ? await section('agents') : empty;
    const jobs = owner.jobs ? await section('jobs') : empty;
    if (!current()) return;
    owner.flight = null;
    const session = store.sessions.get(key);
    // Collapse any number of turn transitions during this read into one follow-up.
    if (turn(session) !== owner.turn) {
      const previous = store.backgroundTasks;
      if ((!owner.agents && previous?.agents.length) || (!owner.jobs && previous?.jobs.length)) {
        store.backgroundTasks = null;
        render();
      }
      if (current()) return update();
      return;
    }
    const next = agents.rows.length || jobs.rows.length ? {
      key, agents: agents.rows, jobs: jobs.rows, partialAgents: agents.partial, partialJobs: jobs.partial,
    } : null;
    if ((owner.agents || owner.jobs) && (session.running || agents.rows.some(row => row.state !== 'inactive') ||
        jobs.rows.some(row => ['running', 'stopping'].includes(row.state)))) {
      owner.cancel = defer(() => {
        if (current()) return start(owner, store.sessions.get(key));
      }, 5000);
    }
    if (JSON.stringify(store.backgroundTasks) !== JSON.stringify(next)) {
      store.backgroundTasks = next;
      render();
    }
  }

  function start(owner, session) {
    owner.cancel?.();
    owner.turn = turn(session);
    return owner.flight = refresh(owner);
  }

  function update({ visible = true } = {}) {
    const next = visible && active();
    if (!next || next.scope !== watch?.scope) {
      disconnect();
      if (!next) return;
      const { session, ...access } = next;
      watch = { ...access, key: session.key, target: { binding_id: session.bindingId, session_id: session.sessionId } };
    }
    if (watch.flight || watch.turn === turn(next.session) || (!watch.agents && !watch.jobs)) return watch.flight;
    return start(watch, next.session);
  }

  return { update, disconnect };
}
