import { sameTarget } from './session-refresh.js';
import { gatewayReady, hasRemoteWorkspaceAccess, isRemoteHost, matchesBoundSession, sessionTitle } from './state.js';

// /api/catalog returns one independent cursor per host. R3 allows up to
// 256 entries per host. Never synthesize a cursor from a visible row count.
const pageSize = 50;
const maxLimit = 256;
const count = (data, host) => data.sessions.reduce((n, row) =>
  n + Number(row.host === host && !row.ephemeral), 0);

function containsSession(data, session) {
  return data.sessions.some(row => row.host === session.host && row.hostRef === session.hostRef &&
    row.workspaceId === session.workspaceId && ((session.key && row.boundKey === session.key) ||
      (session.nativeHandle && row.nativeHandle === session.nativeHandle)));
}

function scope(data, host) {
  const grants = data.workspaces.filter(row => row.host === host).map(row =>
    JSON.stringify([row.hostRef, row.workspaceId, row.groupId, row.path, row.canRead, row.canContinue, row.canCreate]));
  return JSON.stringify([data.hosts[host]?.hostRef, grants.sort()]);
}

function pageFailure(error) {
  const code = error?.code || error?.message;
  if (code === 'scope_changed' || code === 'grant_denied' || code === 'revoked') return 'revoked';
  return code === 'stale_cursor' || code === 'cursor_expired' ? 'expired' : 'error';
}

function authorized(data, status) {
  const agents = status?.agents ?? status?.hosts;
  if (agents && Object.entries(data.hosts).some(([host, info]) =>
    info.hostRef && agents[host]?.hostRef !== info.hostRef)) return false;
  const directories = status?.connections?.directories;
  const visible = new Map(directories?.filter(item => !item.offline).map(item => [item.id, item.path]));
  const allowed = row => isRemoteHost(row.host)
    ? hasRemoteWorkspaceAccess(row, status, {allowOffline:true})
    : !directories || (visible.has(row.workspaceId) &&
      (!row.path || !visible.get(row.workspaceId) || visible.get(row.workspaceId) === row.path));
  return data.workspaces.every(allowed) && data.sessions.every(allowed);
}

// A LAN grant can shrink while the next catalog is in flight. Drop affected
// rows immediately and never reuse a cursor issued for a broader scope.
function remainingCatalog(data, status) {
  if (!data || !Object.keys(data.hosts).some(isRemoteHost)) return null;
  const keep = row => !isRemoteHost(row.host) || hasRemoteWorkspaceAccess(row, status, { allowOffline: true });
  const workspaces = data.workspaces.filter(keep);
  const sessions = data.sessions.filter(keep);
  const hosts = { ...data.hosts };
  for (const host of Object.keys(hosts).filter(isRemoteHost)) {
    if (!workspaces.some(row => row.host === host)) delete hosts[host];
    else {
      const { hostRef, state } = hosts[host];
      hosts[host] = { hostRef, state, count: count({ sessions }, host) };
    }
  }
  const next = { ...data, hosts, workspaces, sessions };
  return authorized(next, status) ? next : null;
}

// A temporary binding is repeated on every page until the host persists it.
// If it acquires a native handle mid-page, replace the temporary row in place.
function append(data, host, { slices, reset }) {
  if (!slices.length) return data;
  const info = slices.at(-1).hosts[host];
  const sessions = reset ? data.sessions.filter(row => row.host !== host) : [...data.sessions];
  const positions = new Map();
  const identities = row => [row.nativeHandle && ['native', row.nativeHandle], row.boundKey && ['bound', row.boundKey]]
    .filter(Boolean).map(id => JSON.stringify([row.workspaceId, ...id]));
  sessions.forEach((row, index) => {
    if (row.host === host) for (const key of identities(row)) positions.set(key, index);
  });
  for (const slice of slices) {
    for (const row of slice.sessions) {
      const keys = identities(row);
      const index = positions.get(keys.find(key => positions.has(key))) ?? sessions.length;
      sessions[index] = row;
      for (const key of keys) positions.set(key, index);
    }
  }
  return { ...data, sessions, hosts: { ...data.hosts, [host]: info } };
}

function withTitle(data, index, row) {
  const sessions = data.sessions.slice();
  sessions[index] = row;
  return { ...data, sessions };
}

// An older page may arrive after a name change delivered on the live binding.
// Only carry a name across an exact match. Never copy the snapshot's messages,
// mode, or grant into a catalog response.
function applySnapshotTitle(data, session) {
  if (!session?.title?.trim()) return data;
  const index = data.sessions.findIndex(row => matchesBoundSession(row, session));
  const row = data.sessions[index];
  if (!row || row.mode !== session.mode || row.title === session.title) return data;
  return withTitle(data, index, { ...row, title: session.title });
}

export function createCatalogPages({ store, transport, commit, render }) {
  let controller = new AbortController();
  const pages = store.catalogPages = new Map();
  // Never send a known expired token again, even if the recovery read fails.
  const expired = new WeakSet();

  let titleRead;
  let pendingTitleKey;

  function cancelTitleRead() {
    titleRead?.abort();
    titleRead = null;
  }

  // Track only names that changed while a page was in flight. Even a
  // cursor reset must not undo a later native rename from another client.
  const readers = new Set();

  function trackTitles() {
    const changes = new Map();
    readers.add(changes);
    return changes;
  }

  function noteTitle({ key, host, hostRef, workspaceId, sessionId, nativeHandle, mode }, title) {
    for (const changes of readers) {
      changes.set(key, { key, host, hostRef, workspaceId, sessionId, nativeHandle, mode, title });
    }
  }

  function publish(data, changes) {
    for (const change of changes.values()) data = applySnapshotTitle(data, change);
    commit(data);
  }

  function invalidate() {
    readers.clear();
    cancelTitleRead();
    pendingTitleKey = null;
    controller.abort();
    controller = new AbortController();
    pages.clear();
    store.catalogRefreshing = false;
  }

  function replace(data) {
    invalidate();
    if (!authorized(data, store.status)) {
      store.catalog = null;
      throw Error('scope_changed');
    }
    commit(data);
  }

  // Revoke the obsolete view before any subsequent request can fail. The
  // status event and a slow directory reply may arrive in either order.
  function checkAccess(status) {
    const sameInstance = status?.instance === store.status?.instance;
    if (sameInstance && (!store.catalog || authorized(store.catalog, status))) return;
    invalidate();
    store.catalog = sameInstance ? remainingCatalog(store.catalog, status) : null;
    render();
  }

  async function readPage(data, host, limit, signal, restart = false) {
    const page = restart ? undefined : data.hosts[host].next;
    const next = await transport.getCatalog({ host, page, limit, signal });
    signal.throwIfAborted();
    const info = next.hosts[host];
    if (info?.state !== 'ready') throw Error(info?.code || 'host_unavailable');
    if (!info.hostRef || scope(data, host) !== scope(next, host) || !authorized(next, store.status) ||
        next.sessions.some(row => row.host !== host || row.hostRef !== info.hostRef)) {
      throw Error('scope_changed');
    }
    if (info.hasMore && (!info.next || info.next === page || !count(next, host))) throw Error('stale_cursor');
    return next;
  }

  // A list can change between pages. Rebuild only this host, up to the
  // requested depth. Never mix slices from before and after a cursor reset.
  async function readDepth(data, host, wanted, signal, active, restart = false) {
    const limit = n => Math.min(Math.max(pageSize, n), maxLimit);
    const slices = [];
    const seen = new Set();
    let cursor = data;
    if (restart) {
      cursor = await readPage(data, host, limit(wanted), signal, true);
      slices.push(cursor);
    }
    let remaining = wanted - count(cursor, host);
    // An insertion can push the selection just past the previous boundary.
    let seek = active && !containsSession(cursor, active);
    while ((remaining > 0 || seek) && cursor.hosts[host].hasMore) {
      const token = cursor.hosts[host].next;
      if (!token || seen.has(token)) throw Error('stale_cursor');
      seen.add(token);
      try {
        cursor = await readPage(cursor, host, limit(remaining), signal);
      } catch (error) {
        // Keep verified slices on refresh. Failed cursor resets leave the
        // prior host untouched until all replacement pages are available.
        if (signal.aborted || restart || pageFailure(error) !== 'error') throw error;
        pages.set(host, 'error');
        break;
      }
      slices.push(cursor);
      seek = seek && remaining > 0 && !containsSession(cursor, active);
      remaining -= count(cursor, host);
    }
    return slices;
  }

  async function load(data, host, signal, wanted, active) {
    const info = data.hosts[host];
    if (!expired.has(info)) {
      try {
        const slices = wanted === undefined ? [await readPage(data, host, pageSize, signal)]
          : await readDepth(data, host, wanted, signal, active);
        return { slices, reset: false };
      } catch (error) {
        if (signal.aborted || pageFailure(error) !== 'expired') throw error;
        expired.add(info);
      }
    }
    const depth = wanted ?? count(data, host) + pageSize;
    const slices = await readDepth(data, host, depth, signal, active, true);
    return { slices, reset: true };
  }

  async function refresh() {
    checkAccess(store.status);
    invalidate();
    const { signal } = controller;
    const changes = trackTitles();
    const before = store.catalog;
    const hosts = Object.keys(before?.hosts || {});
    const depth = new Map(hosts.map(host => [host, count(before, host)]));
    // Combine ordinary second pages into a single read for one-host setups.
    // Do not fetch a deep catalog for every other host on a busy workbench.
    const limit = hosts.length === 1 ? Math.min(maxLimit, Math.max(pageSize, depth.get(hosts[0]))) : pageSize;
    store.catalogRefreshing = true;
    if (hosts.some(host => before.hosts[host].hasMore)) render();
    try {
      let data = await transport.getCatalog({ limit, signal });
      if (signal.aborted) return;
      if (!authorized(data, store.status)) throw Error('scope_changed');
      // Replay only already requested depth, using fresh cursors and grants.
      // Publish once, so a first-page render cannot clamp a deep scroll anchor.
      for (const [host, wanted] of depth) {
        if (!data.hosts[host]?.hasMore || scope(data, host) !== scope(before, host)) continue;
        const active = store.sessions.get(store.activeKey);
        const seek = active?.host === host && containsSession(before, active) ? active : null;
        try {
          const result = await load(data, host, signal, wanted, seek);
          if (signal.aborted) return;
          data = append(data, host, result);
        } catch (error) {
          if (signal.aborted) return;
          if (pageFailure(error) === 'revoked') throw error;
          pages.set(host, 'error');
        }
      }
      store.catalogRefreshing = false;
      publish(data, changes);
      const requested = pendingTitleKey;
      pendingTitleKey = null;
      if (requested && requested === store.activeKey) await refreshTitle();
    } catch (error) {
      if (signal.aborted) return;
      if (pageFailure(error) === 'revoked') store.catalog = null;
      store.catalogRefreshing = false;
      store.catalogError = true;
      render();
    } finally {
      readers.delete(changes);
    }
  }

  function reloadAccess() {
    store.catalog = null;
    render();
    return refresh();
  }

  async function more(host, token) {
    checkAccess(store.status);
    const data = store.catalog;
    const info = data?.hosts?.[host];
    if (!store.sseConnected || !gatewayReady(store.status) || store.catalogRefreshing ||
        info?.state !== 'ready' || !info.hasMore || !token || token !== info.next || pages.get(host) === 'loading') return;
    const { signal } = controller;
    const changes = trackTitles();
    pages.set(host, 'loading');
    render();
    try {
      const result = await load(data, host, signal);
      if (signal.aborted || store.catalog?.hosts[host] !== info) return;
      pages.delete(host);
      // Other hosts can finish in either order. Merge into the current view.
      publish(append(store.catalog, host, result), changes);
    } catch (error) {
      if (signal.aborted) return;
      if (pageFailure(error) === 'revoked') return reloadAccess();
      pages.set(host, 'error');
      render();
    } finally {
      readers.delete(changes);
    }
  }

  // A host may persist a session before it chooses a name, or rename it many
  // turns later. Read only its recent page and keep all pagination cursors.
  async function refreshTitle() {
    const before = store.catalog;
    const session = store.sessions.get(store.activeKey);
    if (!before || !session || !store.bindingReady || !store.sseConnected || store.catalogError ||
        store.selectingSession) return;
    // A different host may still be loading after this one was read. Coalesce
    // foreground visits and completed turns until the combined page is visible.
    if (store.catalogRefreshing) {
      pendingTitleKey = session.key;
      return;
    }
    const { host, key } = session;
    const index = before.sessions.findIndex(row => matchesBoundSession(row, session));
    const existing = before.sessions[index];
    if (!existing || existing.mode !== session.mode || before.hosts[host]?.state !== 'ready') return;
    cancelTitleRead();
    const read = titleRead = new AbortController();
    const current = () => !read.signal.aborted && store.activeKey === key && !store.selectingSession &&
      store.bindingReady && store.sseConnected && store.catalog?.sessions[index] === existing &&
      sameTarget(session, store.sessions.get(key));
    let data;
    try {
      data = await readPage(before, host, pageSize, read.signal, true);
    } catch (error) {
      if (current() && pageFailure(error) === 'revoked') return reloadAccess();
      // A later turn, foreground visit or explicit refresh can recover the name.
      return;
    } finally {
      if (titleRead === read) titleRead = null;
    }
    if (!current()) return;
    const row = data.sessions.find(item => !item.ephemeral && matchesBoundSession(item, session));
    if (!row || row.mode !== existing.mode) return;
    // A title lookup must not roll back current activity or reorder a list.
    const title = row.title?.trim() || existing.title;
    if (!existing.ephemeral && title === existing.title) return;
    noteTitle(session, title);
    commit(withTitle(store.catalog, index, { ...(existing.ephemeral ? row : existing), title }));
  }

  function observeSession(previous, session) {
    if (!sameTarget(previous, session) || store.activeKey !== session.key || !store.bindingReady ||
        !store.sseConnected || store.catalogError) return;
    // Newer services can publish an actual title change even during a stream.
    // Older services repeat the name recorded at bind time on every snapshot.
    if (previous.title !== session.title && session.title?.trim() && store.catalog) {
      cancelTitleRead();
      noteTitle(session, session.title);
      const next = applySnapshotTitle(store.catalog, session);
      if (next !== store.catalog) commit(next);
    }
    if (session.running) return;
    const last = session.rows?.at(-1);
    const completed = previous.running || (previous.cut !== session.cut &&
      (last?.kind === 'turn' || last?.kind === 'assistant') && last.cursor !== previous.rows?.at(-1)?.cursor);
    const justSaved = previous.persisted === false && session.persisted &&
      store.catalog?.sessions.some(row => matchesBoundSession(row, session) &&
        (row.ephemeral || sessionTitle(row, session) === '新会话'));
    if (!completed && !justSaved) return;
    return refreshTitle();
  }

  return { refresh, more, replace, invalidate, checkAccess, refreshTitle, observeSession };
}
