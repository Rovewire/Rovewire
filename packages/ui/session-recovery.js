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
  let saved = store.loadActivePointer();
  let epoch = 0, timer, checking = false, delay = 250, failure;

  function pause() {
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
    if (!store.sseConnected || checking) return;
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
      if (store.bindingReady && (changed || !status.ready)) return open();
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
      if (status.startupFailed) {
        store.catalogError = true;
        return unavailable('本机服务启动失败。请检查服务后刷新列表，草稿仍保存在本机。');
      }
      if (!status.ready) return wait();
      const catalog = await transport.getCatalog();
      if (!current()) return;
      if (store.notice === failure) store.notice = null;
      applyCatalog(catalog);
      if (!saved) {
        store.bindingReady = true;
        return render();
      }

      let session;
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
      const entry = catalog.sessions.find(item => item.host === saved.host && item.workspaceId === saved.workspaceId &&
        item.nativeHandle && item.nativeHandle === saved.nativeHandle);
      if (entry) entry.boundKey = session.key;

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
      if (connection === epoch) checking = false;
    }
  }

  function select() {
    if (!store.bindingReady) store.activeKey = null;
    saved = null;
    store.bindingReady = true;
    epoch++;
    checking = false;
    cancel(timer);
  }

  return { open, disconnect, check, select };
}
