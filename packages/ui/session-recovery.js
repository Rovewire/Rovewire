import { catalogSession, gatewayReady, hasRemoteWorkspaceAccess, restoreEvictedDraft, waitingForAgent } from './state.js';
import { retainsAccess } from './session-refresh.js';
import { sidebarCatalogDepth } from './sidebar-model.js';

const RECOVERY_PAGES = 8;
const RECOVERY_TIMEOUT_MS = 5000;

// A fragment stays in the browser. Never expose native handles, paths or
// binding keys, and never use a link as authority to open an arbitrary target.
const label = id => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) ? id : '~';
const routePattern = /^(#\/workspaces\/([\w.~-]{1,64})\/hosts\/([\w.~-]{1,64})\/sessions\/[\w-]{22})(?:\/messages\/(0|[1-9]\d{0,19}))?$/;

export function parseSessionLink(hash) {
  if (!hash || hash === '#/') return null;
  const match = routePattern.exec(hash);
  if (!match) return { invalid: true };
  const [, path, workspace, host, cursor] = match;
  return { path, workspace, host, cursor };
}

export async function sessionPath(item, instance) {
  if (!item?.host || !item.workspaceId || !item.hostRef) return null;
  const key = item.boundKey || item.key;
  const native = item.nativeHandle && item.persisted !== false;
  if (!native && (!instance || !key)) return null;
  const identity = [item.host, item.hostRef, item.workspaceId,
    native ? ['native', item.nativeHandle] : ['local', instance, key]];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(identity)));
  const id = btoa(String.fromCharCode(...new Uint8Array(digest, 0, 16)))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return '#/workspaces/' + label(item.workspaceId) + '/hosts/' + label(item.host) + '/sessions/' + id;
}

function readableScopes(link, catalog) {
  return catalog.workspaces?.filter(w => w.canRead === true &&
    label(w.host) === link.host && label(w.workspaceId) === link.workspace &&
    catalog.hosts?.[w.host]?.state === 'ready' && catalog.hosts[w.host].hostRef === w.hostRef) || [];
}

async function linkedSession(link, scopes, catalog, instance, transport, current) {
  const find = async data => {
    const entries = data.sessions.filter(s => scopes.some(w => s.host === w.host && s.hostRef === w.hostRef &&
      s.workspaceId === w.workspaceId));
    const paths = await Promise.all(entries.map(s => sessionPath(s, instance)));
    const match = entries[paths.indexOf(link.path)];
    if (match) return match;
    // A first message may have promoted a temporary binding into history.
    // Its former address remains an alias within the same service instance.
    const bound = entries.filter(s => s.boundKey && s.nativeHandle);
    const aliases = await Promise.all(bound.map(s => sessionPath({ ...s, persisted: false }, instance)));
    return bound[aliases.indexOf(link.path)];
  };
  const entry = await find(catalog);
  if (entry) {
    const scope = scopes.find(w => w.host === entry.host && w.workspaceId === entry.workspaceId);
    return { ...entry, mode: scope.canContinue && entry.mode === 'continue' ? 'continue' : 'read' };
  }
  if (current() && scopes.length === 1 && catalog.hosts[scopes[0].host].hasMore) {
    return findPagedSession(transport, scopes[0], catalog, current, find);
  }
  return null;
}

// Workspace filtering changes cursor scope. Start a separate search without
// advancing the sidebar or importing unrelated rows into its visible page.
async function findPagedSession(transport, saved, catalog, current, find) {
  const workspace = data => data.workspaces?.find(item => item?.host === saved.host &&
    item.hostRef === saved.hostRef && item.workspaceId === saved.workspaceId && item.canRead === true);
  const original = workspace(catalog);
  if (!saved.hostRef || !original) return null;
  let writable = original.canContinue === true;
  const signal = AbortSignal.timeout(RECOVERY_TIMEOUT_MS);
  const seen = new Set();
  let page, restarted = false;
  for (let n = 0; n < RECOVERY_PAGES && !signal.aborted; n++) {
    let data, code;
    try {
      data = await transport.getCatalog({ host: saved.host, workspace: saved.workspaceId, page, limit: 50, signal });
    } catch (error) {
      code = error?.code;
    }
    if (!current() || signal.aborted) return null;
    const host = data?.hosts?.[saved.host];
    // Only a stale page can restart the search. Keep the time, page budget
    // and most restrictive grant from the original scan.
    if (host?.state === 'error') code = host.code;
    if (page && !restarted && ['stale_cursor', 'cursor_expired'].includes(code)) {
      restarted = true;
      page = undefined;
      continue;
    }
    if (!Array.isArray(data?.sessions) || !Array.isArray(data.workspaces)) return null;
    const scope = workspace(data);
    if (host?.state !== 'ready' || host.hostRef !== saved.hostRef || !scope) return null;
    writable &&= scope.canContinue === true;
    const entry = find ? await find(data) : catalogSession(data, saved);
    if (!current() || signal.aborted) return null;
    if (entry) {
      if (entry.hostRef !== saved.hostRef) return null;
      return { ...entry, mode: writable && entry.mode === 'continue' ? 'continue' : 'read' };
    }
    page = host.next;
    if (host.hasMore !== true || typeof page !== 'string' || !page || seen.has(page)) return null;
    seen.add(page);
  }
  return null;
}

// A binding belongs to a single service instance. Only a native session identity
// and its original access ceiling survive a service restart.
function matches(session, saved, mode) {
  return session?.key && session.host === saved.host && session.workspaceId === saved.workspaceId &&
    (!saved.hostRef || session.hostRef === saved.hostRef) &&
    (!saved.nativeHandle || session.nativeHandle === saved.nativeHandle) &&
    (session.mode === 'read' || (mode === 'continue' && session.mode === 'continue'));
}

const changed = message => Object.assign(Error(message), { code: 'stale_binding' });
const denied = code => ['grant_denied', 'workspace_unavailable', 'revoked'].includes(code);

// A paired desktop can restart while this browser and its own service stay
// alive. Reopen the native conversation instead of probing the old binding.
function peerRestarted(session, status) {
  const current = status?.agents?.[session?.host]?.deviceInstance;
  return Boolean(session?.deviceInstance && current && session.deviceInstance !== current &&
    hasRemoteWorkspaceAccess(session, status));
}

// A bind may be registered even when the first history read never returned.
// Recover only from a fresh, authorized catalog row and its exact snapshot.
async function readBoundSession(transport, catalog, pointer, mode, current, { knownRow, signal, search = true } = {}) {
  if (!current()) return null;
  const host = catalog.hosts?.[pointer.host];
  const workspace = catalog.workspaces?.find(w => w.host === pointer.host && w.hostRef === pointer.hostRef &&
    w.workspaceId === pointer.workspaceId && w.canRead === true);
  if (denied(host?.code) || (host?.state === 'ready' && !workspace))
    throw Object.assign(Error('此工作区的访问权限已变化。'), { code: 'grant_denied' });
  if (host?.state !== 'ready') return null;
  if (!pointer.hostRef || host.hostRef !== pointer.hostRef) throw changed('连接已变化，请从列表重新选择。');
  let row = knownRow || catalogSession(catalog, pointer);
  if (!row && search && host.hasMore) row = await findPagedSession(transport, pointer, catalog, current);
  if (!current() || !row?.boundKey || !row.sessionId || row.hostRef !== pointer.hostRef) return null;
  const ceiling = mode === 'continue' && workspace.canContinue && row.mode === 'continue' ? 'continue' : 'read';
  const { session } = await transport.getSnapshot(row.boundKey, signal);
  if (!matches(session, pointer, ceiling) || session.key !== row.boundKey || session.sessionId !== row.sessionId ||
      (session.bindingId && session.bindingId !== row.boundKey))
    throw changed('无法确认会话身份，请从列表重新选择。');
  return { session, row };
}

function unknownBinding(error) {
  if (error?.effect === 'none' || denied(error?.code)) return false;
  return error instanceof TypeError || error?.name === 'AbortError' || error?.effect === 'unknown' ||
    ['timeout', 'outcome_unknown'].includes(error?.code) || [502, 503, 504].includes(error?.status);
}

// A bind can succeed before the first history read fails. Keep the original
// request ID for an explicit retry so the service can look up that receipt.
// A new catalog selection always starts a separate request.
export function createCatalogOpen(store, transport, item) {
  const { host, hostRef, workspaceId, nativeHandle, title, mode, boundKey } = item;
  if (item.offline) return async () => {
    const session = store.sessions.get(boundKey);
    if (!session || session.host !== host || session.hostRef !== hostRef || session.workspaceId !== workspaceId ||
        session.deviceId !== item.deviceId || session.shareId !== item.shareId ||
        !hasRemoteWorkspaceAccess(session,store.status,{allowOffline:true})) {
      throw changed('暂无可用的会话快照。');
    }
    return {session};
  };
  const instance = store.status?.instance;
  const snapshot = boundKey && (store.sessions.has(boundKey) || !nativeHandle);
  const target = { host, hostRef, workspaceId, nativeHandle, mode };
  const requestId = snapshot ? undefined : crypto.randomUUID();
  const sameWorkspace = row => row.host === host && row.hostRef === hostRef && row.workspaceId === workspaceId;
  function available() {
    const workspace = store.catalog?.workspaces?.find(sameWorkspace);
    return store.status?.instance === instance && retainsAccess(target, store.status) && !store.catalogError &&
      workspace && workspace.canRead !== false && (mode !== 'continue' || workspace.canContinue !== false) &&
      store.catalog.sessions?.some(row => sameWorkspace(row) && row.mode === mode &&
        (snapshot ? row.boundKey === boundKey : row.nativeHandle === nativeHandle));
  }
  let attempted = false, retired = false;
  return async signal => {
    if (attempted && (retired || !available())) throw changed('会话或工作区已变化，请从列表重新选择。');
    attempted = true;
    if (!snapshot && !nativeHandle) throw changed('会话信息不完整，请从列表重新选择。');
    const generation = store.selectionGen;
    const current = () => instance && store.sseConnected && !signal?.aborted && store.selectionGen === generation && available();
    let result, failure;
    try {
      result = snapshot ? await transport.getSnapshot(boundKey, signal) :
        await transport.bindSession({ host, workspaceId, nativeHandle, title, mode, requestId, signal });
    } catch (error) {
      if (snapshot || !unknownBinding(error)) throw error;
      failure = error;
    }
    if (!snapshot && !result?.session?.key && current()) {
      // One workspace read, large enough to cover the visible selection when
      // possible. Never alter sidebar pagination or automatically issue a POST.
      const count = store.catalog.sessions.filter(sameWorkspace).length;
      try {
        const catalog = await transport.getCatalog({ host, workspace: workspaceId,
          limit: Math.min(256, Math.max(50, count)), signal });
        const recovered = await readBoundSession(transport, catalog, target, mode, current, { search: false, signal });
        if (recovered && current()) return { session: recovered.session };
      } catch (error) {
        if (signal?.aborted) throw error;
        if (denied(error?.code) || error?.code === 'stale_binding') {
          retired = true;
          throw error;
        }
        // A failed read cannot determine whether the earlier bind succeeded.
      }
    }
    if (failure) throw failure;
    if (!matches(result?.session, target, mode) || (snapshot && result.session.key !== boundKey))
      throw changed('无法确认会话身份，请从列表重新选择。');
    return result;
  };
}

export function createSessionRecovery({ store, transport, applyCatalog, refreshCatalog, activate, render, invalidate, readLink,
  schedule = setTimeout, cancel = clearTimeout }) {
  let pendingCheck = false;
  let saved = store.loadActivePointer();
  let resuming = false, restoringList = false, lastBind;
  let epoch = 0, accessRevision = 0, timer, checking = false, delay = 250, failure;

  // A bind can resolve between the event announcing a new installation and
  // the next HTTP status. Check it against the new grants immediately. Only
  // /status can establish the service instance and startup readiness.
  function observeAccess(event) {
    accessRevision++;
    const previous = store.status;
    if (!previous || (event.instance && event.instance !== previous.instance)) return event;
    const agents = event.agents ?? event.hosts;
    store.status = {
      ...previous,
      ...(agents && { agents, hosts: agents }),
      ...(event.lan && { lan: event.lan }),
      ...(event.connections && { connections: event.connections }),
    };
    return store.status;
  }

  function pause() {
    pendingCheck = false;
    // A Retry button belongs to the interrupted selection, never to the
    // binding restored when the event stream connects again.
    if (store.notice?.retry) store.notice = null;
    epoch++;
    cancel(timer);
    checking = false;
    delay = 250;
    const active = store.sessions.get(store.activeKey);
    if (active) {
      restoringList = false;
      saved = { ...store.sessionPointer(active), narrowView: store.narrowView };
      resuming = true;
    }
    store.bindingReady = false;
    store.selectingSession = false;
    store.selectionGen++;
    invalidate();
  }

  function disconnect() {
    pause();
    store.sseConnected = false;
    render();
  }

  function open(stale = false) {
    pause();
    store.sseConnected = true;
    const keepView = stale && saved?.deviceId && retainsAccess(saved, store.status);
    if (!keepView) store.catalog = null;
    if (stale && saved) {
      saved.instance = null;
      if (!keepView) store.activeKey = null;
    }
    render();
    return check();
  }

  function wait() {
    timer = schedule(check, delay);
    delay = Math.min(delay * 2, 3000);
    render();
  }

  function unavailable(text, pointer) {
    if (pointer?.key && store.drafts[pointer.key]) text += ' 草稿已保留。';
    store.activeKey = null;
    store.bindingReady = false;
    failure = { kind: 'warn', text };
    store.notice = failure;
    render();
  }

  async function check() {
    if (!store.sseConnected) return;
    if (checking) { pendingCheck = true; return; }
    cancel(timer);
    checking = true;
    const connection = epoch;
    const selection = store.selectionGen;
    const initialView = store.narrowView;
    const current = () => connection === epoch && store.selectionGen === selection;
    let binding = false, pointer = saved, localFirst = false;
    try {
      const revision = accessRevision;
      const status = await transport.getStatus();
      if (!current()) return;
      if (revision !== accessRevision) {
        pendingCheck = true;
        return;
      }
      const restarted = store.status && status.instance !== store.status.instance;
      if (store.bindingReady && (restarted || !gatewayReady(status) || waitingForAgent(status))) return open();
      store.status = status;
      if (store.bindingReady && !store.selectingSession &&
          peerRestarted(store.sessions.get(store.activeKey), status)) return open(true);
      if (store.bindingReady) return render();
      if (restarted) {
        // A reused binding key starts with a fresh generation and a new view.
        store.activeKey = null;
        store.catalog = null;
        store.sessions.clear();
        store.evictedDrafts.clear();
        store.modelCatalog.clear();
        store.permissionsCatalog.clear();
        store.changesCache.clear();
        store.commandCache.clear();
        store.outgoing.clear();
        store.messageCopies.clear();
        store.answeredInteractions.clear();
        store.notice = null;
      }
      if (waitingForAgent(status)) {
        store.activeKey = null;
        if (store.notice === failure) store.notice = null;
        applyCatalog({hosts:{}, workspaces:[], sessions:[], environment:status.environment});
        return render();
      }
      if (status.startupFailed) {
        store.catalogError = true;
        return unavailable('Rovewire 启动失败，请重新启动。');
      }
      if (!gatewayReady(status)) return wait();
      const authorized = () => current() && revision === accessRevision;
      // One fresh read can restore a deeper viewport for a single host. Do
      // not multiply a previous page size across every connected Agent.
      const depth = Object.keys(status.agents ?? status.hosts ?? {}).length === 1 ? sidebarCatalogDepth() : 0;
      const options = depth > 50 ? { limit: Math.min(256, depth) } : undefined;
      // A slow paired computer must not hold the local list or a local
      // session hostage. Remote pointers still require the authorized list.
      const peer = status.lan?.peer;
      let catalog;
      if (!store.catalog && peer?.role === 'controller' && peer.state === 'connected') {
        const local = await transport.getCatalog({ ...options, localOnly: true });
        if (!authorized()) return;
        if (local.workspaces.length || local.sessions.length) {
          const link = readLink?.();
          if (refreshCatalog && (link ? Object.hasOwn(local.hosts, link.host)
            : !pointer || Object.hasOwn(local.hosts, pointer.host))) {
            catalog = local;
            localFirst = true;
          } else applyCatalog(local);
        }
      }
      catalog ??= await transport.getCatalog(options);
      if (!authorized()) return;
      if (store.notice === failure) store.notice = null;
      applyCatalog(catalog);
      if (status.workbench && !catalog.workspaces?.length) {
        store.activeKey = null;
        store.bindingReady = true;
        return render();
      }
      const link = readLink?.();
      let linked;
      if (link) {
        if (link.invalid) return unavailable('会话链接格式有误，请从列表打开会话。');
        const previous = await sessionPath(saved, saved?.instance);
        if (!authorized()) return;
        const scopes = readableScopes(link, catalog);
        if (previous === link.path) {
          const scope = scopes.find(w => w.host === saved.host && w.hostRef === saved.hostRef &&
            w.workspaceId === saved.workspaceId);
          if (!scope) return unavailable('无法打开此工作区，请检查连接和访问权限。');
          if (!scope.canContinue || catalogSession(catalog, saved)?.mode === 'read') {
            pointer = { ...saved, mode: 'read' };
          }
        } else {
          linked = await linkedSession(link, scopes, catalog, status.instance, transport, authorized);
          if (!authorized()) return;
          if (!linked) return unavailable('无法打开此会话，请检查工作区和访问权限。');
          pointer = { ...linked, key: linked.boundKey, instance: status.instance };
        }
      }
      if (!pointer) {
        store.bindingReady = true;
        return render();
      }

      let session;
      let paged;
      const identity = JSON.stringify([status.instance, pointer.host, pointer.hostRef, pointer.workspaceId, pointer.nativeHandle]);
      const previousBind = lastBind?.identity === identity ? lastBind : null;
      let mode = previousBind?.mode === 'read' ? 'read' : pointer.mode;
      if (pointer.key && pointer.instance && pointer.instance === status.instance && !peerRestarted(pointer, status)) {
        const scope = catalog.workspaces?.find(w => w.host === pointer.host && w.hostRef === pointer.hostRef &&
          w.workspaceId === pointer.workspaceId);
        if (scope?.canRead === false || !retainsAccess(pointer, store.status))
          return unavailable('此工作区的访问权限已变化。', pointer);
        if (scope?.canContinue === false || catalogSession(catalog, pointer)?.mode === 'read') mode = 'read';
        try {
          ({ session } = await transport.getSnapshot(pointer.key));
          if (session?.key !== pointer.key || (linked?.sessionId && session.sessionId !== linked.sessionId)) {
            throw changed('无法确认会话身份，请从列表重新选择。');
          }
        } catch (err) {
          if (err.code !== 'stale_binding') throw err;
        }
        if (!authorized()) return;
      }
      if (!session) {
        const target = linked ? { host: linked.host, workspaceId: linked.workspaceId,
          nativeHandle: linked.nativeHandle, mode } : store.restoreBinding(pointer);
        if (!target?.nativeHandle) return unavailable('原会话暂不可用，请从列表重新选择。', pointer);
        if (!linked && pointer.mode === 'continue' && !catalogSession(catalog, pointer)) {
          paged = await findPagedSession(transport, pointer, catalog, authorized);
          if (!authorized()) return;
          if (!paged) return unavailable('暂时找不到原会话，请从列表重新选择。', pointer);
          target.mode = paged.mode;
        }
        if (!authorized()) return;
        if (!retainsAccess(pointer, store.status)) return unavailable('此工作区的访问权限已变化。', pointer);
        mode = previousBind?.mode === 'read' ? 'read' : target.mode;
        binding = true;
        // A queued status event or reconnect can revisit this selection. Only
        // a new user selection or a different service may start another bind.
        if (!previousBind) {
          const attempt = lastBind = { identity, mode };
          try {
            session = (await transport.bindSession(target))?.session;
          } catch (error) {
            if (!unknownBinding(error)) {
              attempt.failed = true;
              throw error;
            }
          }
          if (!authorized()) return;
          if (!session?.key) {
            catalog = await transport.getCatalog(options);
            if (!authorized()) return;
            applyCatalog(catalog);
            paged = undefined;
          }
        }
        if (!session?.key && !previousBind?.failed) {
          const result = await readBoundSession(transport, catalog, pointer, mode, authorized, { knownRow: paged });
          if (!authorized()) return;
          session = result?.session;
          paged = result?.row;
        }
        if (!session?.key) return unavailable('暂时无法打开会话，请从列表重新选择。', pointer);
      }
      if (!authorized()) return;
      if (!matches(session, pointer, mode) || !retainsAccess(session, store.status))
        throw changed('无法确认会话身份，请从列表重新选择。');
      if (!linked && !store.tryMoveDraft(pointer.key, session.key)) {
        return unavailable('此会话已有未发送的内容，无法合并。请从列表重新打开。', pointer);
      }
      if (binding && !linked) store.sessions.delete(pointer.key);
      const entry = catalogSession(catalog, pointer);
      if (entry) {
        entry.boundKey = session.key;
        entry.sessionId = session.sessionId;
      } else if (paged || linked?.nativeHandle) {
        catalog.sessions.push({ ...(paged || linked), mode: session.mode, boundKey: session.key, sessionId: session.sessionId });
      }

      // A list reached via Back may point to a different session URL.
      // Only a fresh deep link should override that history position.
      const view = restoringList || store.narrowView !== initialView ? store.narrowView
        : link && (linked || !resuming) ? 'conversation' : pointer.narrowView;
      saved = null;
      lastBind = null;
      resuming = restoringList = false;
      store.bindingReady = true;
      if (linked) restoreEvictedDraft(store, session);
      activate(session, view);
    } catch (err) {
      if (!current()) return;
      // Retry only reads during startup. Never replay a request with side effects.
      if (!binding && (err?.status === 503 || err instanceof TypeError)) return wait();
      if (store.bindingReady) return;
      store.catalogError = !store.catalog;
      const text = denied(err?.code)
        ? '无法访问工作区，请检查连接和访问权限。'
        : store.catalog ? '暂时无法打开会话，请从列表重新选择。' : '暂时无法连接 Rovewire。';
      unavailable(text, pointer);
    } finally {
      if (connection === epoch) {
        checking = false;
        if (localFirst && current() && store.catalog) void refreshCatalog();
        if (pendingCheck) {
          pendingCheck = false;
          void check();
        }
      }
    }
  }

  function select() {
    lastBind = null;
    resuming = restoringList = false;
    if (store.notice?.retry) store.notice = null;
    if (!store.bindingReady) store.activeKey = null;
    saved = null;
    store.bindingReady = true;
    pendingCheck = false;
    epoch++;
    checking = false;
    cancel(timer);
  }

  function navigate(view) {
    select();
    restoringList = view === 'list';
    store.selectionGen++;
    store.selectingSession = false;
    store.activeKey = null;
    store.bindingReady = false;
    saved = readLink?.() ? store.loadActivePointer() : null;
    render();
    return check();
  }

  return { open, disconnect, check, select, navigate, observeAccess };
}
