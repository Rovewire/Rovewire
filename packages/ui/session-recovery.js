import { catalogSession, gatewayReady, waitingForAgent } from './state.js';

const RECOVERY_PAGES = 8;
const RECOVERY_TIMEOUT_MS = 5000;

// Workspace filtering changes cursor scope. Start a separate search without
// advancing the sidebar or importing unrelated rows into its visible page.
async function findPagedSession(transport, saved, catalog, current) {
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
    const entry = catalogSession(data, saved);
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

export function createSessionRecovery({ store, transport, applyCatalog, activate, render, invalidate,
  schedule = setTimeout, cancel = clearTimeout }) {
  let pendingCheck = false;
  let saved = store.loadActivePointer();
  let epoch = 0, timer, checking = false, delay = 250, failure;

  function pause() {
    pendingCheck = false;
    epoch++;
    cancel(timer);
    checking = false;
    delay = 250;
    const active = store.sessions.get(store.activeKey);
    if (active) saved = { ...store.sessionPointer(active), narrowView: store.narrowView };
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
      const status = await transport.getStatus();
      if (!current()) return;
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
      if (!saved) {
        store.bindingReady = true;
        return render();
      }

      let session;
      let paged;
      let mode = saved.mode;
      if (saved.instance && saved.instance === status.instance) {
        try {
          ({ session } = await transport.getSnapshot(saved.key));
          if (session?.key !== saved.key) throw Error('Unexpected binding');
        } catch (err) {
          if (err.code !== 'stale_binding') throw err;
        }
        if (!current()) return;
      }
      if (!session) {
        const target = store.restoreBinding(saved);
        if (!target) return unavailable('原会话暂不可用。请检查工作目录与访问权限后刷新列表，草稿仍保存在本机。');
        if (saved.mode === 'continue' && !catalogSession(catalog, saved)) {
          paged = await findPagedSession(transport, saved, catalog, current);
          if (!current()) return;
          if (!paged) return unavailable('未能确认原会话的访问权限。请在列表中加载更多会话后重新打开，草稿仍保存在本机。');
          target.mode = paged.mode;
        }
        mode = target.mode;
        binding = true;
        ({ session } = await transport.bindSession(target));
        if (!current()) return;
      }
      if (!matches(session, saved, mode)) throw Error('Unexpected session identity or access');
      if (session.key !== saved.key && (store.drafts[session.key] || store.pendingRequests[session.key] ||
          store.selectedFiles[session.key]?.length)) {
        return unavailable('新连接已有未处理的内容，无法自动合并。请重新打开会话，原草稿仍保存在本机。');
      }
      if (binding) store.sessions.delete(saved.key);
      const entry = catalogSession(catalog, saved);
      if (entry) entry.boundKey = session.key;
      else if (paged) catalog.sessions.push({ ...paged, mode: session.mode, boundKey: session.key });

      // A new binding may inherit only unsent text. Keep requests and file
      // resources tied to their original keys, even if their outcome is unknown.
      const text = store.drafts[saved.key];
      if (saved.key !== session.key && text) {
        delete store.drafts[saved.key];
        store.saveDraft(session.key, text);
      }
      const view = saved.narrowView;
      saved = null;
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
    if (!store.bindingReady) store.activeKey = null;
    saved = null;
    store.bindingReady = true;
    pendingCheck = false;
    epoch++;
    checking = false;
    cancel(timer);
  }

  return { open, disconnect, check, select };
}
