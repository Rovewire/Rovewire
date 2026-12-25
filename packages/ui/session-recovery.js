import { catalogSession, gatewayReady, waitingForAgent } from './state.js';
import { retainsAccess } from './session-refresh.js';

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
  let page;
  for (let n = 0; n < RECOVERY_PAGES && !signal.aborted; n++) {
    let data;
    try {
      data = await transport.getCatalog({ host: saved.host, workspace: saved.workspaceId, page, limit: 50, signal });
    } catch {
      // A failed lookup must not restart the page scan or change the saved mode.
      return null;
    }
    if (!current() || signal.aborted || !Array.isArray(data?.sessions) || !Array.isArray(data.workspaces)) return null;
    const host = data.hosts?.[saved.host];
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

// A bind can succeed before the first history read fails. Keep the original
// request ID for an explicit retry so the service can look up that receipt.
// A new catalog selection always starts a separate request.
export function createCatalogOpen(store, transport, item) {
  const { host, hostRef, workspaceId, nativeHandle, title, mode, boundKey } = item;
  const instance = store.status?.instance;
  const snapshot = boundKey && (store.sessions.has(boundKey) || !nativeHandle);
  const target = { host, hostRef, workspaceId, nativeHandle, mode };
  const requestId = snapshot ? undefined : crypto.randomUUID();
  let attempted = false;
  return async signal => {
    if (attempted) {
      const sameWorkspace = row => row.host === host && row.hostRef === hostRef && row.workspaceId === workspaceId;
      const workspace = store.catalog?.workspaces?.find(sameWorkspace);
      const listed = store.catalog?.sessions?.some(row => sameWorkspace(row) && row.mode === mode &&
        (snapshot ? row.boundKey === boundKey : row.nativeHandle === nativeHandle));
      if (store.status?.instance !== instance || !retainsAccess(target, store.status) || store.catalogError ||
          !listed || !workspace || workspace.canRead === false || (mode === 'continue' && workspace.canContinue === false)) {
        throw Error('会话或工作区已变化，请从列表重新选择。');
      }
    }
    attempted = true;
    if (!snapshot && !nativeHandle) throw Error('缺少会话信息');
    const result = snapshot ? await transport.getSnapshot(boundKey, signal) :
      await transport.bindSession({ host, workspaceId, nativeHandle, title, mode, requestId, signal });
    if (!matches(result?.session, target, mode) || (snapshot && result.session.key !== boundKey))
      throw Error('无法确认会话身份，请刷新列表后重新选择。');
    return result;
  };
}

export function createSessionRecovery({ store, transport, applyCatalog, activate, render, invalidate, readLink,
  schedule = setTimeout, cancel = clearTimeout }) {
  let pendingCheck = false;
  let saved = store.loadActivePointer();
  let resuming = false;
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
    store.catalog = null;
    if (stale && saved) {
      saved.instance = null;
      store.activeKey = null;
    }
    render();
    return check();
  }

  function wait() {
    timer = schedule(check, delay);
    delay = Math.min(delay * 2, 3000);
    render();
  }

  function unavailable(text) {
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
    const current = () => connection === epoch && store.selectionGen === selection;
    let binding = false;
    try {
      const revision = accessRevision;
      const status = await transport.getStatus();
      if (!current()) return;
      if (revision !== accessRevision) {
        pendingCheck = true;
        return;
      }
      const changed = store.status && status.instance !== store.status.instance;
      if (store.bindingReady && (changed || !gatewayReady(status) || waitingForAgent(status))) return open();
      store.status = status;
      if (store.bindingReady) return render();
      if (changed) {
        // A reused binding key starts with a fresh generation and a new view.
        store.activeKey = null;
        store.catalog = null;
        store.sessions.clear();
        store.modelCatalog.clear();
        store.permissionsCatalog.clear();
        store.changesCache.clear();
        store.commandCache.clear();
        store.outgoing.clear();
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
        return unavailable('本机服务启动失败。请检查服务后刷新列表，草稿仍保存在本机。');
      }
      if (!gatewayReady(status)) return wait();
      const catalog = await transport.getCatalog();
      if (!current()) return;
      if (store.notice === failure) store.notice = null;
      applyCatalog(catalog);
      if (status.workbench && !catalog.workspaces?.length) {
        store.activeKey = null;
        store.bindingReady = true;
        return render();
      }
      const link = readLink?.();
      let pointer = saved;
      let linked;
      if (link) {
        if (link.invalid) return unavailable('会话链接格式有误，请从列表打开会话。');
        const previous = await sessionPath(saved, saved?.instance);
        if (!current()) return;
        const scopes = readableScopes(link, catalog);
        if (previous === link.path) {
          const scope = scopes.find(w => w.host === saved.host && w.hostRef === saved.hostRef &&
            w.workspaceId === saved.workspaceId);
          if (!scope) return unavailable('此工作区当前不可读，请检查宿主和访问权限。');
          if (!scope.canContinue || catalogSession(catalog, saved)?.mode === 'read') {
            pointer = { ...saved, mode: 'read' };
          }
        } else {
          linked = await linkedSession(link, scopes, catalog, status.instance, transport, current);
          if (!current()) return;
          if (!linked) return unavailable('此会话链接在当前工作台不可用，请检查工作区和访问权限。');
          pointer = { ...linked, key: linked.boundKey, instance: status.instance };
        }
      }
      if (!pointer) {
        store.bindingReady = true;
        return render();
      }

      let session;
      let paged;
      let mode = pointer.mode;
      if (pointer.key && pointer.instance && pointer.instance === status.instance) {
        try {
          ({ session } = await transport.getSnapshot(pointer.key));
          if (session?.key !== pointer.key || (linked?.sessionId && session.sessionId !== linked.sessionId)) {
            throw Error('Unexpected binding');
          }
        } catch (err) {
          if (err.code !== 'stale_binding') throw err;
        }
        if (!current()) return;
      }
      if (!session) {
        const target = linked ? { host: linked.host, workspaceId: linked.workspaceId,
          nativeHandle: linked.nativeHandle, mode } : store.restoreBinding(pointer);
        if (!target?.nativeHandle) return unavailable('原会话暂不可用。请检查工作目录与访问权限后刷新列表，草稿仍保存在本机。');
        if (!linked && pointer.mode === 'continue' && !catalogSession(catalog, pointer)) {
          paged = await findPagedSession(transport, pointer, catalog, current);
          if (!current()) return;
          if (!paged) return unavailable('未能确认原会话的访问权限。请在列表中加载更多会话后重新打开，草稿仍保存在本机。');
          target.mode = paged.mode;
        }
        mode = target.mode;
        binding = true;
        ({ session } = await transport.bindSession(target));
        if (!current()) return;
      }
      if (!matches(session, pointer, mode) || !retainsAccess(session, store.status))
        throw Error('Unexpected session identity or access');
      if (!linked && session.key !== pointer.key && (store.drafts[session.key] || store.pendingRequests[session.key] ||
          store.selectedFiles[session.key]?.length)) {
        return unavailable('新连接已有未处理的内容，无法自动合并。请重新打开会话，原草稿仍保存在本机。');
      }
      if (binding && !linked) store.sessions.delete(pointer.key);
      const entry = catalogSession(catalog, pointer);
      if (entry) entry.boundKey = session.key;
      else if (paged || linked?.nativeHandle) catalog.sessions.push({ ...(paged || linked), mode: session.mode, boundKey: session.key });

      // A new binding may inherit only unsent text. Keep requests and file
      // resources tied to their original keys, even if their outcome is unknown.
      const text = !linked && store.drafts[pointer.key];
      if (pointer.key !== session.key && text) {
        delete store.drafts[pointer.key];
        store.saveDraft(session.key, text);
      }
      // Explicit deep links open the conversation. A transport reconnect
      // retains the currently visible list for the same authorized binding.
      const view = link && (linked || !resuming) ? 'conversation' : pointer.narrowView;
      saved = null;
      resuming = false;
      store.bindingReady = true;
      activate(session, view);
    } catch (err) {
      if (!current()) return;
      // Retry only reads during startup. Never replay a request with side effects.
      if (!binding && (err.status === 503 || err instanceof TypeError)) return wait();
      if (store.bindingReady) return;
      store.catalogError = !store.catalog;
      unavailable('未能恢复连接。请刷新列表后重新打开会话，草稿仍保存在本机。');
    } finally {
      if (connection === epoch) {
        checking = false;
        if (pendingCheck) {
          pendingCheck = false;
          void check();
        }
      }
    }
  }

  function select() {
    resuming = false;
    if (store.notice?.retry) store.notice = null;
    if (!store.bindingReady) store.activeKey = null;
    saved = null;
    store.bindingReady = true;
    pendingCheck = false;
    epoch++;
    checking = false;
    cancel(timer);
  }

  function navigate() {
    select();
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
