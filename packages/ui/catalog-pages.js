import { gatewayReady } from './state.js';

// /api/catalog returns one independent cursor per host. R3 allows up to
// 256 entries per host. Never synthesize a cursor from a visible row count.
const pageSize = 50;
const maxLimit = 256;
const count = (data, host) => data.sessions.reduce((n, row) =>
  n + Number(row.host === host && !row.ephemeral), 0);

function scope(data, host) {
  const grants = data.workspaces.filter(row => row.host === host).map(row =>
    JSON.stringify([row.hostRef, row.workspaceId, row.groupId, row.path, row.canRead, row.canContinue, row.canCreate]));
  return JSON.stringify([data.hosts[host]?.hostRef, grants.sort()]);
}

function authorized(data, status) {
  const agents = status?.agents ?? status?.hosts;
  if (agents && Object.entries(data.hosts).some(([host, info]) =>
    info.hostRef && agents[host]?.hostRef !== info.hostRef)) return false;
  const directories = status?.connections?.directories;
  if (!directories) return true;
  const visible = new Set(directories.filter(item => !item.offline).map(item => item.id));
  return data.workspaces.every(row => visible.has(row.workspaceId)) &&
    data.sessions.every(row => visible.has(row.workspaceId));
}

// A temporary binding is repeated on every page until the host persists it.
// If it acquires a native handle mid-page, replace the temporary row in place.
function append(data, next, host) {
  const info = next.hosts[host];
  const sessions = [...data.sessions];
  const positions = new Map();
  const identities = row => [row.nativeHandle && ['native', row.nativeHandle], row.boundKey && ['bound', row.boundKey]]
    .filter(Boolean).map(id => JSON.stringify([row.workspaceId, ...id]));
  sessions.forEach((row, index) => {
    if (row.host === host) for (const key of identities(row)) positions.set(key, index);
  });
  for (const row of next.sessions) {
    const keys = identities(row);
    const index = positions.get(keys.find(key => positions.has(key))) ?? sessions.length;
    sessions[index] = row;
    for (const key of keys) positions.set(key, index);
  }
  return { ...data, sessions, hosts: { ...data.hosts, [host]: info } };
}

export function createCatalogPages({ store, transport, commit, render }) {
  let controller = new AbortController();
  const pages = store.catalogPages = new Map();

  function invalidate() {
    controller.abort();
    controller = new AbortController();
    pages.clear();
    store.catalogRefreshing = false;
  }

  function replace(data) {
    invalidate();
    commit(data);
  }

  // Revoke the obsolete view before any subsequent request can fail. The
  // status event and a slow directory reply may arrive in either order.
  function checkAccess(status) {
    if (!store.catalog || authorized(store.catalog, status)) return;
    invalidate();
    store.catalog = null;
    render();
  }

  async function readPage(data, host, limit, signal) {
    const prior = data.hosts[host];
    const next = await transport.getCatalog({ host, page: prior.next, limit, signal });
    signal.throwIfAborted();
    const info = next.hosts[host];
    if (info?.state !== 'ready') throw Error('host_unavailable');
    if (!info.hostRef || scope(data, host) !== scope(next, host) || !authorized(next, store.status) ||
        next.sessions.some(row => row.host !== host || row.hostRef !== info.hostRef)) {
      throw Error('scope_changed');
    }
    if (info.hasMore && (!info.next || info.next === prior.next)) throw Error('stale_cursor');
    return next;
  }

  async function refresh() {
    checkAccess(store.status);
    invalidate();
    const { signal } = controller;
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
        let remaining = wanted - count(data, host);
        const seen = new Set();
        while (remaining > 0 && data.hosts[host].hasMore) {
          const token = data.hosts[host].next;
          try {
            if (!token || seen.has(token)) throw Error('stale_cursor');
            seen.add(token);
            const next = await readPage(data, host, Math.min(remaining, maxLimit), signal);
            if (signal.aborted) return;
            data = append(data, next, host);
            remaining -= Math.max(1, count(next, host));
          } catch (error) {
            if (signal.aborted) return;
            if (error.message === 'scope_changed') throw error;
            pages.set(host, 'error');
            break;
          }
        }
      }
      store.catalogRefreshing = false;
      commit(data);
    } catch (error) {
      if (signal.aborted) return;
      if (error.message === 'scope_changed') store.catalog = null;
      store.catalogRefreshing = false;
      store.catalogError = true;
      render();
    }
  }

  async function more(host, token) {
    checkAccess(store.status);
    const data = store.catalog;
    const info = data?.hosts?.[host];
    if (!store.sseConnected || !gatewayReady(store.status) || store.catalogRefreshing ||
        info?.state !== 'ready' || !info.hasMore || !token || token !== info.next || pages.get(host) === 'loading') return;
    const { signal } = controller;
    pages.set(host, 'loading');
    render();
    try {
      const next = await readPage(data, host, pageSize, signal);
      if (signal.aborted || store.catalog?.hosts[host] !== info) return;
      pages.delete(host);
      // Other hosts can finish in either order. Merge into the current view.
      commit(append(store.catalog, next, host));
    } catch (error) {
      if (signal.aborted) return;
      if (error.message === 'scope_changed') {
        store.catalog = null;
        render();
        return refresh();
      }
      pages.set(host, 'error');
      render();
    }
  }

  return { refresh, more, replace, invalidate, checkAccess };
}
