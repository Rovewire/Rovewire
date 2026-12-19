/**
 * Rovewire Local Multi-Agent Workbench — Thin Web Entry (apps/web/app.js).
 *
 * Connects the thin HTTP/SSE Transport (`packages/ui/transport.js`), decoupled Store
 * (`packages/ui/state.js`), and independent Views (`sidebar-view.js`,
 * `conversation-view.js`, `diagnostics-drawer.js`). Zero direct `fetch` or `EventSource`.
 */
import { createHttpTransport } from '../../packages/ui/transport.js';
import { checkAttachments, preflightFiles } from '../../packages/ui/attachments.js';
import { applyTheme, bindGlobalRipple, cycleThemePreference } from '../../packages/ui/dom.js';
import {
  createStore, getHostEntries, hasUserEcho, hostLabel, launchTarget, resolveWorkspaceGroupKey, workspaceChoices,
} from '../../packages/ui/state.js';
import { createSidebarView } from '../../packages/ui/sidebar-view.js';
import { createConversationView } from '../../packages/ui/conversation-view.js';
import { createDiagnosticsDrawer } from '../../packages/ui/diagnostics-drawer.js';

const STATIC_LOCAL_COMMANDS = [
  { id: 'sync', label: '/sync', description: '同步当前会话状态与历史' },
  { id: 'clear-draft', label: '/clear-draft', description: '清空当前草稿' },
  { id: 'diag', label: '/diag', description: '打开或关闭诊断与协议抽屉' },
];

const transport = createHttpTransport();
const store = createStore();

const shellRoot = document.querySelector('#app-shell');
const sidebarRoot = document.querySelector('#sidebar-root');
const conversationRoot = document.querySelector('#conversation-root');
const diagnosticsRoot = document.querySelector('#diagnostics-root');
const filePicker = document.querySelector('#file-picker');

let triggerReqId = 0;
let catalogRequest = 0;

applyTheme(store.theme);
bindGlobalRipple(document);

function getLocalCommands() {
  const hostCmds = getHostEntries(store.status, store.catalog).map((h) => ({
    id: `new-${h.host}`,
    label: `/new-${h.host}`,
    description: `新建 ${h.label || hostLabel(h.host, store.status)} 对话`,
    host: h.host,
  }));
  return [...hostCmds, ...STATIC_LOCAL_COMMANDS];
}

function renderAll() {
  shellRoot.dataset.view = store.narrowView;
  sidebarView.render(store);
  conversationView.render(store);
  diagnosticsDrawer.render(store);
}

function renderSidebarAndDrawer() {
  sidebarView.render(store);
  if (store.diagnosticsOpen) diagnosticsDrawer.render(store);
}

function renderConversationAndDrawer() {
  conversationView.render(store);
  if (store.diagnosticsOpen) diagnosticsDrawer.render(store);
}

function setNotice(kind, text) {
  store.notice = text ? { kind, text } : null;
  conversationView.render(store);
}

function closeAllPopovers() {
  const changed =
    store.newSessionPopoverOpen ||
    store.filterPopoverOpen ||
    store.modelPopoverOpen ||
    store.permissionsPopoverOpen ||
    Boolean(store.pendingModelConfirm);
  store.newSessionPopoverOpen = false;
  store.filterPopoverOpen = false;
  store.modelPopoverOpen = false;
  store.permissionsPopoverOpen = false;
  store.pendingModelConfirm = null;
  if (changed) renderAll();
}

function closeTriggerMenu() {
  if (!store.trigger.open) return;
  store.trigger.open = false;
  store.trigger.items = [];
  conversationView.render(store);
}

async function fetchCatalog() {
  const request = ++catalogRequest;
  try {
    // Session filters must not narrow the launcher's list of available workspaces.
    const catalog = await transport.getCatalog();
    if (request !== catalogRequest) return;
    store.catalog = catalog;
    store.catalogError = false;
    if (!store.newWorkspaceKey) {
      const dirs = workspaceChoices(catalog.workspaces);
      const first = dirs.find((dir) => [...dir.byHost.values()].some(Boolean)) || dirs[0];
      store.newWorkspaceKey = first?.key || '';
    }
  } catch {
    if (request !== catalogRequest) return;
    store.catalogError = true;
  }
  renderSidebarAndDrawer();
  if (!store.activeKey) conversationView.render(store);
}

async function loadMoreCatalog(hostKey, pageToken) {
  try {
    const nextData = await transport.getCatalog({
      host: hostKey,
      page: pageToken,
    });
    if (store.catalog) {
      store.catalog.hosts[hostKey] = nextData.hosts[hostKey];
      const existingIds = new Set(
        store.catalog.sessions.map((s) => `${s.host}:${s.nativeHandle || s.boundKey}`)
      );
      for (const s of nextData.sessions || []) {
        const id = `${s.host}:${s.nativeHandle || s.boundKey}`;
        if (!existingIds.has(id)) store.catalog.sessions.push(s);
      }
      renderSidebarAndDrawer();
    }
  } catch (err) {
    setNotice('error', `加载更多失败：${err.message}`);
  }
}

async function loadSessionModels(sessionKey, force = false) {
  const existing = store.modelCatalog.get(sessionKey);
  if (existing && (existing.loading || (existing.loaded && !force))) return;
  store.modelCatalog.set(sessionKey, {
    loaded: false,
    loading: true,
    models: existing?.models ?? [],
    failures: [],
    hasMore: false,
    next: null,
    error: '',
  });
  conversationView.render(store);
  try {
    const res = await transport.listModels(sessionKey);
    const result = res.result || {};
    store.modelCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      models: Array.isArray(result.models) ? result.models : [],
      failures: Array.isArray(result.failures) ? result.failures : [],
      hasMore: Boolean(result.has_more),
      next: result.next ?? null,
      error: '',
    });
  } catch (err) {
    store.modelCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      models: [],
      failures: [],
      hasMore: false,
      next: null,
      error: err.message || err.code || 'unknown_error',
    });
  }
  if (store.activeKey === sessionKey) conversationView.render(store);
}

async function loadSessionPermissions(sessionKey, force = false) {
  const ses = store.sessions.get(sessionKey);
  if (!ses?.permissions) return;
  const existing = store.permissionsCatalog.get(sessionKey);
  if (existing && (existing.loading || (existing.loaded && !force))) return;
  store.permissionsCatalog.set(sessionKey, {
    loaded: false,
    loading: true,
    data: existing?.data ?? ses.permissions,
    error: '',
  });
  conversationView.render(store);
  try {
    const res = await transport.listPermissions(sessionKey);
    const val = res.result?.value ?? ses.permissions;
    store.permissionsCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      data: val,
      error: '',
    });
    if (val && ses) ses.permissions = val;
  } catch (err) {
    store.permissionsCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      data: ses.permissions,
      error: err.message || err.code || 'unknown_error',
    });
  }
  if (store.activeKey === sessionKey) conversationView.render(store);
}

async function fetchChangesSummary(sessionKey, seq) {
  const changeKey = `${sessionKey}:${seq}`;
  const existing = store.changesCache.get(changeKey);
  if (existing && (existing.loading || existing.availability)) return;
  store.changesCache.set(changeKey, {
    loading: true,
    availability: null,
    lifetime: 'session',
    data: null,
    error: '',
    diffs: new Map(),
  });
  try {
    const res = await transport.getChangesSummary(sessionKey, { seq });
    const val = res.result?.value || {};
    store.changesCache.set(changeKey, {
      loading: false,
      availability: val.availability || 'unavailable',
      lifetime: val.lifetime || 'session',
      data: val.data ?? null,
      error: '',
      diffs: new Map(),
    });
  } catch (err) {
    store.changesCache.set(changeKey, {
      loading: false,
      availability: err.code === 'unsupported_capability' ? 'unavailable' : 'error',
      lifetime: 'session',
      data: null,
      error: err.message || err.code || 'failed',
      diffs: new Map(),
    });
  }
  if (store.activeKey === sessionKey) conversationView.render(store);
}

async function toggleChangeFileDiff(sessionKey, seq, index, shouldOpen) {
  const changeKey = `${sessionKey}:${seq}`;
  const fileKey = `${changeKey}:${index}`;
  store.expandedChangeFiles.set(fileKey, shouldOpen);
  conversationView.render(store);
  if (!shouldOpen) return;

  const entry = store.changesCache.get(changeKey);
  if (!entry || entry.availability !== 'available') return;
  const existingDiff = entry.diffs.get(index);
  if (existingDiff && (existingDiff.loading || existingDiff.availability)) return;

  entry.diffs.set(index, { loading: true, availability: null, data: null, error: '' });
  conversationView.render(store);
  try {
    const res = await transport.getChangesDiff(sessionKey, { seq, index });
    const val = res.result?.value || {};
    entry.diffs.set(index, {
      loading: false,
      availability: val.availability || 'unavailable',
      data: val.data ?? null,
      error: '',
    });
  } catch (err) {
    const msg = err.code === 'payload_too_large'
      ? '单文件 diff 超出 256 KiB 上限，无法展开完整差异'
      : (err.message || err.code || '读取 diff 失败');
    entry.diffs.set(index, {
      loading: false,
      availability: 'error',
      data: null,
      error: msg,
    });
  }
  if (store.activeKey === sessionKey) conversationView.render(store);
}

function reconcileOutgoing(session) {
  const send = store.outgoing.get(session.key);
  if (send && hasUserEcho(session.rows || [], send)) store.outgoing.delete(session.key);
}

function installSnapshot(session) {
  const current = store.sessions.get(session.key);
  // A slow snapshot must not roll back a more recent SSE commit.
  if (current?.cut && session.cut && BigInt(current.cut) > BigInt(session.cut)) {
    for (const field of ['rows', 'cut', 'next', 'hasMore', 'drafts', 'live', 'liveTools', 'running', 'activeAttemptId']) {
      session[field] = current[field];
    }
  }
  store.sessions.set(session.key, session);
  const pending = store.pendingRequests[session.key];
  if (pending?.cut && !pending.queued) store.outgoing.set(session.key, pending);
  reconcileOutgoing(session);
}

function activateSession(session) {
  installSnapshot(session);
  store.activeKey = session.key;
  store.narrowView = 'conversation';
  store.claimedCommand = null;
  store.submitMode = '';
  store.modelPopoverOpen = false;
  store.permissionsPopoverOpen = false;
  store.pendingModelConfirm = null;
  store.queueConfirm = null;
  store.newSessionPopoverOpen = false;
  store.filterPopoverOpen = false;
  store.trigger = { open: false, kind: null, query: '', start: 0, end: 0, items: [], index: 0, note: '' };
  store.saveActivePointer(session);
  renderAll();
}

async function selectSession(host, action, request) {
  const gen = ++store.selectionGen;
  store.selectingSession = true;
  closeAllPopovers();
  store.notice = { kind: 'info', text: `正在${action} ${hostLabel(host, store.status)} 会话…` };
  renderAll();
  try {
    const { session } = await request();
    if (gen !== store.selectionGen) return;
    if (!session?.key) throw new Error('会话不可用');
    store.selectingSession = false;
    store.notice = null;
    activateSession(session);
    void fetchCatalog();
  } catch (err) {
    if (gen !== store.selectionGen) return;
    store.selectingSession = false;
    store.notice = { kind: 'error', text: `${action}会话失败：${err.message}` };
    renderAll();
  }
}

function createSession(host, workspaceId) {
  if (!workspaceId || store.selectingSession || store.catalogError) return;
  return selectSession(host, '新建', () => transport.createSession({ host, workspaceId }));
}

function openCatalogSession(item) {
  return selectSession(item.host, '打开', () => {
    if (item.boundKey && (store.sessions.has(item.boundKey) || !item.nativeHandle)) {
      return transport.getSnapshot(item.boundKey);
    }
    if (!item.nativeHandle) throw new Error('缺少会话信息');
    return transport.bindSession({
      host: item.host,
      workspaceId: item.workspaceId,
      nativeHandle: item.nativeHandle,
      title: item.title,
      mode: item.mode,
    });
  });
}

async function syncActiveSession() {
  if (!store.activeKey) return;
  const key = store.activeKey;
  const gen = store.selectionGen;
  try {
    const res = await transport.getSnapshot(key);
    if (gen !== store.selectionGen || store.activeKey !== key) return;
    installSnapshot(res.session);
    // Clear stale volatile changes cache entries on manual sync so restarted sessions report honest availability
    for (const ck of [...store.changesCache.keys()]) {
      if (ck.startsWith(`${key}:`)) store.changesCache.delete(ck);
    }
    renderAll();
  } catch (err) {
    setNotice('error', `同步失败（${err.code}）：${err.message}`);
  }
}

async function loadOlderHistory() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || !session.hasMore || !session.next) return;
  const key = session.key;
  const gen = store.selectionGen;
  try {
    const res = await transport.getHistoryOlder(key, { before: session.next, through: session.cut });
    if (gen !== store.selectionGen || store.activeKey !== key) return;
    const existingCursors = new Set((session.rows || []).map((r) => r.cursor));
    const older = (res.rows || []).filter((r) => !existingCursors.has(r.cursor));
    session.rows = [...older, ...(session.rows || [])];
    session.hasMore = res.hasMore;
    session.next = res.next;
    renderConversationAndDrawer();
  } catch (err) {
    setNotice('error', `加载更早历史失败（${err.code}）：${err.message}`);
  }
}

async function ensureBackendCommands(key) {
  const cached = store.commandCache.get(key);
  if (cached) return cached;
  const res = await transport.getCandidates(key, { kind: 'command', query: '' });
  store.commandCache.set(key, res);
  return res;
}

async function runLocalCommand(cmd) {
  if (cmd.host) {
    const session = store.sessions.get(store.activeKey);
    const workspaces = store.catalog?.workspaces;
    const current = resolveWorkspaceGroupKey(session?.workspaceId, session?.host, workspaces);
    const directory = workspaceChoices(workspaces).find((dir) => dir.key === current?.key);
    const host = getHostEntries(store.status, store.catalog).find((entry) => entry.host === cmd.host);
    const target = launchTarget(directory, host);
    if (store.catalogError || !target.workspaceId) {
      setNotice('error', '无法在当前工作目录启动此 Agent，请从「新建会话」选择目录。');
      return;
    }
    return createSession(cmd.host, target.workspaceId);
  }
  if (cmd.id === 'sync') return syncActiveSession();
  if (cmd.id === 'clear-draft') {
    if (store.activeKey) store.saveDraft(store.activeKey, '');
    setNotice('info', '已清空当前草稿');
    return;
  }
  if (cmd.id === 'diag') {
    store.diagnosticsOpen = !store.diagnosticsOpen;
    if (store.diagnosticsOpen) store.diagnosticsTab = 'session';
    renderAll();
  }
}

async function handleSend({ confirmedQueue = false, queueRevision = undefined } = {}) {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || store.selectingSession) return;
  const raw = store.drafts[session.key] ?? '';
  const trimmed = raw.trim();
  const files = store.selectedFiles[session.key] || [];

  if (store.uploading && store.uploadKey === session.key) return setNotice('warn', '请等待文件送达完成');
  if (files.length && (store.claimedCommand || trimmed.startsWith('/'))) {
    return setNotice('warn', '命令不接受附件，请先取消勾选文件');
  }
  try {
    checkAttachments(session, selectedAttachments(files));
  } catch (err) {
    return setNotice('warn', err.message);
  }

  // Case 1: Claimed backend command
  if (store.claimedCommand) {
    if (session.capabilities?.commands === false) {
      setNotice('warn', '发送首条消息恢复会话后可用（当前宿主尚未激活命令调用）');
      return;
    }
    const cmd = store.claimedCommand;
    const reqId = crypto.randomUUID();
    setNotice('info', `正在执行 /${cmd.id}${trimmed ? ' ' + trimmed : ''}…`);
    try {
      const res = await transport.invokeCommand(session.key, {
        commandId: cmd.id,
        arguments: trimmed,
        requestId: reqId,
      });
      if (res.status !== 'ok') {
        setNotice('error', `命令派发被拒绝（${res.code}）：${res.message}`);
        return;
      }
      store.claimedCommand = null;
      store.saveDraft(session.key, '');
      setNotice('good', `命令 /${cmd.id} 已受理（状态：${res.command?.state || 'accepted'}）`);
      renderConversationAndDrawer();
      void syncActiveSession();
    } catch (err) {
      setNotice('error', `命令 /${cmd.id} 执行失败（${err.code}）：${err.message}`);
    }
    return;
  }

  if (!trimmed) return;

  // Case 2: Leading slash typed directly
  if (trimmed.startsWith('/')) {
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const cmdName = match?.[1] || '';
    const cmdArgs = (match?.[2] || '').trim();

    const local = getLocalCommands().find((c) => c.id === cmdName);
    if (local) {
      store.saveDraft(session.key, '');
      closeTriggerMenu();
      await runLocalCommand(local);
      return;
    }

    if (session.capabilities?.commands === false) {
      setNotice('warn', `发送首条消息恢复会话后可用（已拦截 /${cmdName}，不会发给模型）`);
      return;
    }

    const cached = await ensureBackendCommands(session.key);
    if (!cached.supported) {
      setNotice('warn', `${cached.message}（已拦截 /${cmdName}，未擅自发给模型）`);
      return;
    }
    const found = (cached.candidates || []).find((c) => c.id === cmdName);
    if (!found) {
      setNotice('warn', `未知命令 /${cmdName}：不在当前宿主命令列表中，已拦截且不会发给模型。`);
      return;
    }

    const reqId = crypto.randomUUID();
    setNotice('info', `正在执行 /${cmdName}${cmdArgs ? ' ' + cmdArgs : ''}…`);
    try {
      const res = await transport.invokeCommand(session.key, {
        commandId: cmdName,
        arguments: cmdArgs,
        requestId: reqId,
      });
      if (res.status !== 'ok') {
        setNotice('error', `命令被拒绝（${res.code}）：${res.message}`);
        return;
      }
      store.saveDraft(session.key, '');
      closeTriggerMenu();
      setNotice('good', `命令 /${cmdName} 已受理（状态：${res.command?.state || 'accepted'}）`);
      void syncActiveSession();
    } catch (err) {
      setNotice('error', `命令 /${cmdName} 失败（${err.code}）：${err.message}`);
    }
    return;
  }

  // Case 3: Pi paused queue guard & explicit confirmation before sending
  if (session.host !== 'dsh' && !session.running) {
    if (session.queueStatus === 'unknown') {
      setNotice('warn', '当前无法确认运行时队列状态，请先点击同步刷新会话后再发送。');
      return;
    }
    const qLen = Array.isArray(session.queue) ? session.queue.length : 0;
    if (qLen > 0 && !confirmedQueue) {
      store.queueConfirm = {
        sessionKey: session.key,
        text: raw,
        files: [...files],
        queueCount: qLen,
        queueRevision: session.queueRevision,
      };
      conversationView.render(store);
      return;
    }
  }

  // Case 4: Normal message submit
  const key = session.key;
  if (store.sending.has(key) || session.mode === 'read') return;
  if (store.pendingRequests[key]) {
    setNotice('warn', '上一条消息尚未确认，请先查回执，避免重复发送。');
    return;
  }
  store.queueConfirm = null;
  const reqId = crypto.randomUUID();
  const mode = session.host === 'dsh'
    ? (store.submitMode === 'steer' ? 'steer' : 'queue')
    : session.running && session.activeAttemptId
      ? (store.submitMode === 'steer' ? 'steer' : 'follow_up')
      : 'start';

  const send = { requestId: reqId, text: raw, files, cut: session.cut, at: Date.now(), queued: session.running };
  store.sending.add(key);
  store.pendingRequests[key] = send;
  store.savePendingRequests();
  if (!send.queued) store.outgoing.set(key, send);
  store.saveDraft(key, '');
  if (files.length) {
    store.selectedFiles[key] = [];
    store.saveFiles();
  }
  triggerReqId++;
  store.trigger.open = false;
  store.notice = send.queued ? { kind: 'info', text: '正在提交追加消息…' } : null;
  conversationView.render(store);
  conversationView.scrollToBottom(false);
  sidebarView.render(store);

  let res;
  try {
    const payload = {
      requestId: reqId,
      text: raw,
      files,
      mode,
      attemptId: session.activeAttemptId,
    };
    const ackRev = confirmedQueue ? (queueRevision ?? session.queueRevision) : session.queueRevision;
    if (ackRev) payload.acknowledgedQueueRevision = ackRev;

    res = await transport.submitMessage(key, payload);
  } catch (err) {
    store.sending.delete(key);
    if (!err.code || ['http_error', 'outcome_unknown'].includes(err.code) || err.effect === 'unknown') {
      if (store.activeKey === key) setNotice('warn', '发送结果尚未确认，请查回执，避免重复发送。');
      return;
    }
    delete store.pendingRequests[key];
    store.savePendingRequests();
    restoreRejected(key, send);
    if (store.activeKey !== key) return;
    if (err.code === 'stale_revision') {
      await syncActiveSession();
      if (store.activeKey !== key) return;
      const refreshed = store.sessions.get(session.key);
      if (refreshed && refreshed.host !== 'dsh' && !refreshed.running && (refreshed.queue?.length || 0) > 0) {
        store.queueConfirm = {
          sessionKey: refreshed.key,
          text: raw,
          files: [...files],
          queueCount: refreshed.queue.length,
          queueRevision: refreshed.queueRevision,
        };
      }
      setNotice('warn', '待处理队列状态已变化，已同步最新队列，请确认后再发送（草稿已保留）');
      renderAll();
      return;
    }
    const prefix = files.length ? '文件已送达，宿主未接受附件（取消勾选后可另发文本）。' : '';
    setNotice('error', `${prefix}发送被拒绝（${err.code}）：${err.message} — 草稿已保留`);
    return;
  }
  store.sending.delete(key);
  delete store.pendingRequests[key];
  store.savePendingRequests();
  const current = store.sessions.get(key);
  if (current && !send.settled) {
    current.running = true;
    if (res.activeAttemptId) current.activeAttemptId = res.activeAttemptId;
  }
  if (store.activeKey === key) {
    store.notice = send.queued ? { kind: 'good', text: '追加消息已受理' } : null;
    renderConversationAndDrawer();
  }
  sidebarView.render(store);
}

function restoreRejected(key, send) {
  if (!store.drafts[key]) {
    store.saveDraft(key, send.text);
    if (send.files?.length) {
      store.selectedFiles[key] = [...new Set([...send.files, ...(store.selectedFiles[key] || [])])];
      store.saveFiles();
    }
    if (store.outgoing.get(key) === send) store.outgoing.delete(key);
  } else {
    // Never replace newer input with the rejected prompt.
    send.failed = true;
    store.outgoing.set(key, send);
  }
  sidebarView.render(store);
}

async function handleLookupPending() {
  const key = store.activeKey;
  const pending = key ? store.pendingRequests[key] : null;
  if (!key || !pending) return;
  try {
    const res = await transport.lookupRequest(key, { requestId: pending.requestId });
    if (store.pendingRequests[key] !== pending) return;
    delete store.pendingRequests[key];
    store.savePendingRequests();
    if (res.lookup?.found) {
      const failed = ['failed', 'rejected'].includes(res.lookup.outcome?.state);
      if (failed) restoreRejected(key, pending);
      else if (!pending.queued && pending.cut) store.outgoing.set(key, pending);
      installSnapshot(res.snapshot);
      if (store.activeKey !== key) return;
      setNotice(failed ? 'error' : 'good', `已找回原请求回执（状态：${res.lookup.outcome?.state || 'unknown'}，未重复发送）`);
    } else {
      installSnapshot(res.snapshot);
      if (!hasUserEcho(res.snapshot.rows || [], pending)) restoreRejected(key, pending);
      if (store.activeKey !== key) return;
      setNotice('warn', '暂未找到回执，请核对会话记录后再决定是否重发。');
    }
    renderAll();
  } catch (err) {
    if (store.activeKey === key) setNotice('error', `查询回执失败（${err.code}）：${err.message}`);
  }
}

async function handleCancel() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session) return;
  const key = session.key;
  store.cancelling.add(key);
  store.queueConfirm = null;
  renderConversationAndDrawer();
  setNotice('warn', '正在停止当前生成…');
  try {
    const res = await transport.cancelTurn(key, { attemptId: session.activeAttemptId });
    if (res.snapshot) installSnapshot(res.snapshot);
    if (res.status === 'cancelled') {
      const qLen = res.snapshot?.queue?.length || 0;
      const queueNote = qLen > 0 ? `；队列仍保留 ${qLen} 条待处理消息` : '';
      setNotice('good', `已停止本轮生成${queueNote}`);
    } else if (res.status === 'already_settled') {
      setNotice('info', res.message || '当前轮已自然结束');
    } else if (res.status === 'target_changed') {
      setNotice('warn', res.message || '目标轮次已变化');
    } else if (res.status === 'outcome_unknown') {
      setNotice('warn', res.message || '尚未收到宿主中止确认');
    }
  } catch (err) {
    setNotice('error', `停止失败（${err.code}）：${err.message}`);
  } finally {
    store.cancelling.delete(key);
    renderAll();
  }
}

async function handleQueueAction(key, action, itemId) {
  try {
    const res = await transport.updateQueue(key, { action, itemId });
    installSnapshot(res.snapshot);
    setNotice('good', action === 'remove' ? '已移除队列项' : '已切换为引导');
    renderAll();
  } catch (err) {
    setNotice('error', `队列操作失败（${err.code}）：${err.message}`);
  }
}

async function handleRespondInteraction(key, item, payload, triggerBtn) {
  const card = triggerBtn?.closest?.('.interaction-card');
  if (card) card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    const res = await transport.respondInteraction(key, {
      interactionId: item.interaction_id,
      revision: item.revision,
      ...payload,
    });
    store.answeredInteractions.add(item.interaction_id);
    installSnapshot(res.snapshot);
    setNotice('good', `已提交答复（状态：${res.result?.receipt?.state || 'completed'}）`);
    renderAll();
  } catch (err) {
    if (err.code === 'interaction_expired') {
      store.answeredInteractions.add(item.interaction_id);
      setNotice('warn', '该请求已处理、已在原生窗口回答或已过期');
      void syncActiveSession();
    } else {
      if (card) card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      setNotice('error', `答复失败（${err.code}）：${err.message}`);
    }
  }
}

async function confirmSelectModel(key, modelItem, scopeEffect) {
  store.modelPopoverOpen = false;
  store.pendingModelConfirm = null;
  conversationView.render(store);
  setNotice('info', `正在切换模型至 ${modelItem.name || modelItem.model_id}…`);
  try {
    const res = await transport.selectModel(key, {
      model: { provider: modelItem.provider, model_id: modelItem.model_id },
      scope: scopeEffect,
      requestId: crypto.randomUUID(),
      confirm: true,
    });
    if (res.snapshot) installSnapshot(res.snapshot);
    const actualScope = res.result?.receipt?.scope_effect || scopeEffect;
    const scopeText = actualScope === 'session_and_host_default'
      ? '已生效（同时修改了宿主默认模型）'
      : '已生效（仅当前会话）';
    setNotice('good', `模型已切换为 ${modelItem.model_id} · ${scopeText}`);
    renderAll();
  } catch (err) {
    setNotice('error', `切换模型失败（${err.code}）：${err.message}`);
  }
}

async function handleSelectPermission(key, permItem) {
  const ses = store.sessions.get(key);
  const perm = store.permissionsCatalog.get(key)?.data || ses?.permissions;
  if (!perm || perm.live !== true || permItem.selectable !== true) {
    setNotice('warn', '当前权限预设不可在线切换');
    return;
  }
  store.permissionsPopoverOpen = false;
  conversationView.render(store);
  setNotice('info', `正在切换权限预设为 ${permItem.label || permItem.id}…`);
  try {
    const res = await transport.selectPermission(key, {
      id: permItem.id,
      requestId: crypto.randomUUID(),
      confirm: true,
    });
    if (res.snapshot) {
      installSnapshot(res.snapshot);
      if (res.snapshot.permissions) {
        store.permissionsCatalog.set(key, {
          loaded: true,
          loading: false,
          data: res.snapshot.permissions,
          error: '',
        });
      }
    }
    setNotice('good', `权限预设已切换为 ${permItem.label || permItem.id}（仅当前会话生效）`);
    renderAll();
  } catch (err) {
    setNotice('error', `切换权限预设失败（${err.code}）：${err.message}`);
  }
}

// --- @ and / Trigger Menu (Capability-Gated for DSH R3-alpha) ---
async function updateTriggerMenu(text, cursorPos) {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || store.claimedCommand || session.mode === 'read') return closeTriggerMenu();

  const pos = cursorPos ?? text.length;
  const before = text.slice(0, pos);

  if (/^\/[^\s]*$/.test(before)) {
    const query = before.slice(1).toLowerCase();
    const myReq = ++triggerReqId;
    const localItems = getLocalCommands()
      .filter((c) => c.id.includes(query))
      .map((c) => ({ group: 'local', id: c.id, label: c.label, description: c.description, host: c.host }));

    let backendItems = [];
    let note = '';

    if (session.capabilities?.commands === false) {
      note = '发送首条消息恢复会话后可用（当前宿主尚未激活 / 命令候选）';
    } else {
      try {
        const res = await transport.getCandidates(session.key, { kind: 'command', query });
        if (myReq !== triggerReqId) return;
        if (!res.supported) {
          note = res.message || '当前宿主未暴露后端命令候选。';
        } else {
          backendItems = (res.candidates || []).map((c) => ({
            group: 'backend',
            id: c.id,
            label: '/' + (c.label || c.id),
            description: c.description || '宿主命令',
          }));
          if (!backendItems.length) {
            note = '当前宿主无匹配的扩展命令。';
          }
        }
      } catch (err) {
        if (myReq !== triggerReqId) return;
        note = `查询宿主命令失败：${err.message}`;
      }
    }

    store.trigger = {
      open: true,
      kind: 'slash',
      query,
      start: 0,
      end: pos,
      items: [...backendItems, ...localItems],
      index: 0,
      note,
    };
    conversationView.render(store);
    return;
  }

  const atMatch = /(^|\s)@([^\s]*)$/.exec(before);
  if (atMatch) {
    const query = atMatch[2] || '';
    const start = pos - query.length - 1;
    const myReq = ++triggerReqId;
    let items = [];
    let note = '';

    if (session.capabilities?.files === false) {
      note = '发送首条消息恢复会话后可用（当前宿主尚未激活 @ 文件候选）';
    } else {
      try {
        const calls = [transport.getCandidates(session.key, { kind: 'file', query })];
        if (session.host !== 'dsh') {
          calls.push(transport.getCandidates(session.key, { kind: 'session', query }));
        }
        const [fileRes, sesRes] = await Promise.all(calls);
        if (myReq !== triggerReqId) return;
        if (!fileRes.supported) {
          note = fileRes.message || '当前宿主未暴露 @ 候选接口，可直接输入工作区相对路径。';
        } else {
          items = [
            ...(fileRes.candidates || []).map((c) => ({
              group: 'file',
              id: c.id,
              label: '@' + (c.label || c.id),
              description: '工作区文件',
            })),
            ...(sesRes?.candidates || []).map((c) => ({
              group: 'session',
              id: c.id,
              label: '@' + (c.label || c.id),
              description: '工作区会话',
            })),
          ];
          if (!items.length) note = '未匹配到工作区文件。';
        }
      } catch (err) {
        if (myReq !== triggerReqId) return;
        note = `查询 @ 候选失败：${err.message}`;
      }
    }

    store.trigger = {
      open: true,
      kind: 'at',
      query,
      start,
      end: pos,
      items,
      index: 0,
      note,
    };
    conversationView.render(store);
    return;
  }

  closeTriggerMenu();
}

function pickTriggerItem(item) {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session) return;

  if (store.trigger.kind === 'slash') {
    if (item.group === 'local') {
      store.saveDraft(session.key, '');
      closeTriggerMenu();
      void runLocalCommand(item);
      return;
    }
    store.claimedCommand = { id: item.id, description: item.description };
    store.saveDraft(session.key, '');
    closeTriggerMenu();
    setNotice('info', `已选中宿主命令 /${item.id}（${item.description}），可输入参数后按 Enter 执行`);
    conversationView.focusComposer();
    return;
  }

  const text = store.drafts[session.key] ?? '';
  const before = text.slice(0, store.trigger.start);
  const after = text.slice(store.trigger.end);
  const atStart = before.trim().length === 0;
  const inserted = session.host !== 'dsh' && atStart ? `${item.id} ` : `@${item.id} `;
  const nextVal = before + inserted + after;
  store.saveDraft(session.key, nextVal);
  closeTriggerMenu();
  conversationView.render(store);
  const ta = conversationView.getTextarea();
  if (ta) {
    const caret = before.length + inserted.length;
    ta.focus();
    ta.setSelectionRange(caret, caret);
  }
}

// A picker belongs to the composer that opened it. Inbox delivery needs no session.
let pickerKey;
function pickFiles(key) {
  pickerKey = key;
  filePicker.click();
}

function selectedAttachments(ids) {
  return ids.map(id => store.inbox.find(item => item.resource_id === id));
}

function toggleAttachment(key, resourceId, attach) {
  if (!key || store.selectingSession) return;
  const current = store.selectedFiles[key] || [];
  const next = attach ? [...new Set([...current, resourceId])] : current.filter(id => id !== resourceId);
  try {
    if (attach) checkAttachments(store.sessions.get(key), selectedAttachments(next));
    store.selectedFiles[key] = next;
    store.saveFiles();
    store.deliveryStatus = '';
  } catch (err) {
    store.deliveryStatus = err.message;
  }
  renderAll();
}

async function handleFilesPicked(files, key) {
  const session = key ? store.sessions.get(key) : null;
  const report = (kind, text) => {
    store.deliveryStatus = text;
    if (key && store.activeKey === key && !store.selectingSession) setNotice(kind, text);
    if (store.diagnosticsOpen) diagnosticsDrawer.render(store);
  };
  store.uploading = true;
  store.uploadKey = key;
  filePicker.disabled = true;
  renderAll();
  try {
    if (key && !session) throw Error('会话已失效，请重新打开会话');
    await preflightFiles(files, session, selectedAttachments(store.selectedFiles[key] || []));
    for (const file of files) {
      report('info', `正在送达 ${file.name}…`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
      const blocks = [];
      for (let n = 0; n < bytes.length; n += 24576) {
        blocks.push(btoa(String.fromCharCode(...bytes.subarray(n, n + 24576))));
      }
      const meta = await transport.deliverFile({
        name: file.name,
        transfer_id: crypto.randomUUID(),
        sha256,
        data: blocks.join(''),
      });
      if (!meta.resource_id || meta.sha256 !== sha256 || Number(meta.bytes) !== bytes.length) {
        throw Error('文件交付校验失败');
      }
      store.inbox.unshift(meta);
      if (key) {
        const cur = store.selectedFiles[key] || [];
        if (!cur.includes(meta.resource_id)) {
          // A turn or a restored draft can change the selection during transfer.
          try {
            checkAttachments(store.sessions.get(key), [...selectedAttachments(cur), meta]);
          } catch (err) {
            store.saveFiles();
            throw Error(`${file.name} 已送达收发箱，未附加到会话。${err.message}`);
          }
          store.selectedFiles[key] = [...cur, meta.resource_id];
        }
      }
      store.saveFiles();
      report('good', key ? `已附加 ${file.name}` : `${file.name} 已送达收发箱`);
      renderAll();
    }
  } catch (err) {
    report('error', err.message);
  } finally {
    store.uploading = false;
    store.uploadKey = null;
    filePicker.disabled = false;
    filePicker.value = '';
    renderAll();
  }
}

async function handleSaveFileCopy(resourceId) {
  try {
    const result = await transport.saveFileCopy({ resource_id: resourceId });
    store.deliveryStatus = `已另存到 ${result.directory}/${result.name}`;
    setNotice('good', store.deliveryStatus);
  } catch (err) {
    store.deliveryStatus = err.message;
    setNotice('error', `另存失败：${err.message}`);
  }
  diagnosticsDrawer.render(store);
}

// --- View Wiring ---
const sidebarView = createSidebarView(sidebarRoot, {
  onSelectSession: (item) => void openCatalogSession(item),
  onCreateSession: (host, wsId) => void createSession(host, wsId),
  onRefresh: () => void fetchCatalog(),
  onSearchChange: (q) => {
    store.searchQuery = q;
    sidebarView.render(store);
  },
  onToggleNewSessionPopover: () => {
    store.filterPopoverOpen = false;
    store.modelPopoverOpen = false;
    store.permissionsPopoverOpen = false;
    store.pendingModelConfirm = null;
    const inline = conversationRoot.querySelector('.session-launcher');
    if (inline?.getClientRects().length) {
      inline.querySelector('select, button')?.focus();
      sidebarView.render(store);
      return;
    }
    store.newSessionPopoverOpen = !store.newSessionPopoverOpen;
    sidebarView.render(store);
    sidebarRoot.querySelector('.launch-folder select')?.focus();
  },
  onToggleFilterPopover: () => {
    store.newSessionPopoverOpen = false;
    store.modelPopoverOpen = false;
    store.permissionsPopoverOpen = false;
    store.pendingModelConfirm = null;
    store.filterPopoverOpen = !store.filterPopoverOpen;
    sidebarView.render(store);
    const selector = store.filterPopoverOpen ? '.filter-popover [aria-pressed="true"]' : '#sidebar-filter-btn';
    sidebarRoot.querySelector(selector)?.focus({ preventScroll: true });
  },
  onFilterChange: ({ statusFilter, hostFilter }) => {
    if (statusFilter !== undefined) store.statusFilter = statusFilter;
    if (hostFilter !== undefined) store.hostFilter = hostFilter;
    store.filterPopoverOpen = false;
    sidebarView.render(store);
    const selector = statusFilter ? `[data-filter="${statusFilter}"]` : '#sidebar-filter-btn';
    sidebarRoot.querySelector(selector)?.focus({ preventScroll: true });
  },
  onToggleGroup: (groupId) => {
    if (store.collapsedGroups.has(groupId)) store.collapsedGroups.delete(groupId);
    else store.collapsedGroups.add(groupId);
    sidebarView.render(store);
  },
  onLoadMore: (hostKey, nextToken) => void loadMoreCatalog(hostKey, nextToken),
  onCycleTheme: () => {
    store.theme = cycleThemePreference(store.theme);
    sidebarView.render(store);
  },
  onToggleDiagnostics: (tab = 'overview') => {
    if (store.diagnosticsOpen && store.diagnosticsTab === tab) {
      store.diagnosticsOpen = false;
    } else {
      store.diagnosticsOpen = true;
      store.diagnosticsTab = tab;
    }
    renderAll();
  },
});

const conversationView = createConversationView(conversationRoot, {
  onBackToList: () => {
    store.narrowView = 'list';
    shellRoot.dataset.view = store.narrowView;
  },
  onCreateSession: (host, wsId) => void createSession(host, wsId),
  onRefresh: () => void fetchCatalog(),
  onSyncSession: () => void syncActiveSession(),
  onLoadOlder: () => void loadOlderHistory(),
  onToggleDiagnostics: (tab = 'session') => {
    if (store.diagnosticsOpen && store.diagnosticsTab === tab) {
      store.diagnosticsOpen = false;
    } else {
      store.diagnosticsOpen = true;
      store.diagnosticsTab = tab;
    }
    renderAll();
  },
  onToggleGroupSteps: (groupKey, shouldExpand) => {
    store.expandedGroups.set(groupKey, shouldExpand);
    conversationView.render(store);
  },
  onToggleStep: (stepKey, shouldExpand) => {
    store.expandedSteps.set(stepKey, shouldExpand);
    conversationView.render(store);
  },
  onFetchChangesSummary: (sessionKey, seq) => void fetchChangesSummary(sessionKey, seq),
  onToggleChangesCard: (changeKey, shouldOpen) => {
    store.expandedChanges.set(changeKey, shouldOpen);
    conversationView.render(store);
  },
  onToggleChangeFileDiff: (sessionKey, seq, index, shouldOpen) => void toggleChangeFileDiff(sessionKey, seq, index, shouldOpen),
  onQueueAction: (key, action, itemId) => void handleQueueAction(key, action, itemId),
  onConfirmQueueSend: () => {
    const qc = store.queueConfirm;
    if (!qc) return;
    void handleSend({ confirmedQueue: true, queueRevision: qc.queueRevision });
  },
  onCancelQueueSend: () => {
    store.queueConfirm = null;
    conversationView.render(store);
  },
  onRespondInteraction: (key, item, payload, btn) => void handleRespondInteraction(key, item, payload, btn),
  onInputDraft: (val, cursorPos) => {
    if (!store.activeKey) return;
    const hadDraft = Boolean(store.drafts[store.activeKey]?.trim());
    store.saveDraft(store.activeKey, val);
    void updateTriggerMenu(val, cursorPos);
    if (hadDraft !== Boolean(val.trim())) sidebarView.render(store);
  },
  onCursorMove: (cursorPos) => {
    if (!store.activeKey) return;
    void updateTriggerMenu(store.drafts[store.activeKey] ?? '', cursorPos);
  },
  onComposerKeyDown: (e) => {
    if (e.isComposing) return;
    if (store.trigger.open && store.trigger.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        store.trigger.index = (store.trigger.index + 1) % store.trigger.items.length;
        conversationView.render(store);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        store.trigger.index = (store.trigger.index - 1 + store.trigger.items.length) % store.trigger.items.length;
        conversationView.render(store);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        pickTriggerItem(store.trigger.items[store.trigger.index]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeTriggerMenu();
        return;
      }
    }
    if (e.key === 'Escape' && store.trigger.open) {
      closeTriggerMenu();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  },
  onPickTrigger: (item) => pickTriggerItem(item),
  onSend: () => void handleSend(),
  onCancel: () => void handleCancel(),
  onLookupPending: () => void handleLookupPending(),
  onPickFiles: () => pickFiles(store.activeKey),
  onToggleFileAttachment: toggleAttachment,
  onClearClaimedCommand: () => {
    store.claimedCommand = null;
    conversationView.render(store);
  },
  onChangeSubmitMode: (mode) => {
    store.submitMode = mode;
    conversationView.render(store);
  },
  onToggleModelPopover: (sessionKey) => {
    store.newSessionPopoverOpen = false;
    store.filterPopoverOpen = false;
    store.permissionsPopoverOpen = false;
    store.pendingModelConfirm = null;
    store.modelPopoverOpen = !store.modelPopoverOpen;
    conversationView.render(store);
    if (store.modelPopoverOpen) void loadSessionModels(sessionKey, true);
  },
  onRequestSelectModel: (sessionKey, modelItem, scopeEffect) => {
    if (scopeEffect === 'session_and_host_default') {
      store.pendingModelConfirm = { sessionKey, model: modelItem, scopeEffect };
      conversationView.render(store);
    } else {
      void confirmSelectModel(sessionKey, modelItem, scopeEffect);
    }
  },
  onConfirmSelectModel: (sessionKey, modelItem, scopeEffect) => {
    void confirmSelectModel(sessionKey, modelItem, scopeEffect);
  },
  onCancelSelectModel: () => {
    store.pendingModelConfirm = null;
    conversationView.render(store);
  },
  onTogglePermissionsPopover: (sessionKey) => {
    store.newSessionPopoverOpen = false;
    store.filterPopoverOpen = false;
    store.modelPopoverOpen = false;
    store.pendingModelConfirm = null;
    store.permissionsPopoverOpen = !store.permissionsPopoverOpen;
    conversationView.render(store);
    if (store.permissionsPopoverOpen) void loadSessionPermissions(sessionKey, true);
  },
  onSelectPermission: (sessionKey, permItem) => void handleSelectPermission(sessionKey, permItem),
  onDismissNotice: () => setNotice(null, ''),
});

const diagnosticsDrawer = createDiagnosticsDrawer(diagnosticsRoot, {
  onClose: () => {
    store.diagnosticsOpen = false;
    renderAll();
  },
  onSelectTab: (tab) => {
    store.diagnosticsTab = tab;
    diagnosticsDrawer.render(store);
  },
  onPickFiles: () => pickFiles(null),
  onToggleFileAttachment: toggleAttachment,
  onSaveFileCopy: (resourceId) => handleSaveFileCopy(resourceId),
});

document.addEventListener('click', () => closeAllPopovers());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (store.diagnosticsOpen) {
      store.diagnosticsOpen = false;
      renderAll();
    } else {
      const returnFocus = store.filterPopoverOpen ? '#sidebar-filter-btn'
        : store.newSessionPopoverOpen ? '#new-session-btn' : null;
      closeAllPopovers();
      if (returnFocus) sidebarRoot.querySelector(returnFocus)?.focus({ preventScroll: true });
    }
  }
});

filePicker.addEventListener('change', (event) => {
  const key = pickerKey === undefined ? store.activeKey : pickerKey;
  pickerKey = undefined;
  if (event.target.files?.length) void handleFilesPicked([...event.target.files], key);
});

// --- SSE Event Stream via Thin Transport ---
function connectEvents() {
  transport.connectEvents({
    onOpen: () => {
      store.sseConnected = true;
      renderAll();
      if (store.catalog || store.catalogError) void fetchCatalog();
      if (store.activeKey) void syncActiveSession();
    },
    onError: () => {
      store.sseConnected = false;
      renderAll();
    },
    onEvent: (type, msg) => {
      if (type === 'status') {
        // Periodic status frames carry new envelope fields even when nothing changed.
        // Replacing controls on every heartbeat would dismiss an open native picker.
        const { seq, at, type: eventType, ...status } = msg;
        if (JSON.stringify(status) === JSON.stringify(store.status)) return;
        store.status = status;
        renderAll();
        return;
      }
      if (type === 'session.state') {
        const ses = store.sessions.get(msg.sessionKey);
        let sidebarChanged = false;
        if (ses) {
          const prevSig = `${ses.running}|${ses.pending?.length || 0}|${ses.pendingKinds?.length || 0}|${ses.queue?.length || 0}`;
          const prevCmdCap = ses.capabilities?.commands;

          if (ses.running && !msg.running && store.sending.has(ses.key)) {
            store.pendingRequests[ses.key].settled = true;
          }
          ses.running = msg.running;
          ses.activeAttemptId = msg.activeAttemptId;
          ses.source = msg.source;
          ses.queue = msg.queue ?? ses.queue;
          ses.queueStatus = msg.queueStatus ?? ses.queueStatus;
          ses.queueRevision = msg.queueRevision ?? ses.queueRevision;
          ses.expiredQueue = msg.expiredQueue ?? ses.expiredQueue ?? [];
          if (msg.model !== undefined) ses.model = msg.model;
          if (msg.scopeEffect !== undefined) ses.scopeEffect = msg.scopeEffect;
          if (msg.thinkingLevel !== undefined) ses.thinkingLevel = msg.thinkingLevel;
          if (msg.permissions !== undefined) {
            ses.permissions = msg.permissions;
            const pEntry = store.permissionsCatalog.get(msg.sessionKey);
            if (pEntry && msg.permissions) pEntry.data = msg.permissions;
          }
          if (msg.capabilities !== undefined) ses.capabilities = msg.capabilities;
          if (msg.live !== undefined) ses.live = msg.live;
          if (msg.liveTools !== undefined) ses.liveTools = msg.liveTools;
          ses.pending = msg.pending ?? [];
          ses.pendingKinds = msg.pendingKinds ?? [];

          if (prevCmdCap === false && ses.capabilities?.commands === true) {
            store.commandCache.delete(msg.sessionKey);
          }

          const nextSig = `${ses.running}|${ses.pending?.length || 0}|${ses.pendingKinds?.length || 0}|${ses.queue?.length || 0}`;
          sidebarChanged = prevSig !== nextSig;
          if (!ses.running) ses.drafts = [];
          if (msg.sessionKey === store.activeKey) renderConversationAndDrawer();
        } else {
          sidebarChanged = true;
        }
        if (sidebarChanged) sidebarView.render(store);
        return;
      }
      if (type === 'live.delta' || type === 'live.reset') {
        const ses = store.sessions.get(msg.sessionKey);
        if (!ses) return;
        ses.drafts = msg.drafts || [];
        ses.liveTools = msg.liveTools || [];
        if (msg.live) ses.live = msg.live;
        if (msg.sessionKey === store.activeKey) {
          conversationView.renderLive(store);
          if (store.diagnosticsOpen) diagnosticsDrawer.render(store);
        }
        return;
      }
      if (type === 'history.update') {
        const ses = store.sessions.get(msg.sessionKey);
        if (!ses) return;
        if (msg.cut && ses.cut && BigInt(msg.cut) < BigInt(ses.cut)) return;
        ses.rows = msg.rows || [];
        reconcileOutgoing(ses);
        ses.cut = msg.cut ?? ses.cut;
        ses.hasMore = msg.hasMore === true;
        ses.next = msg.next ?? null;
        ses.drafts = msg.drafts || [];
        if (msg.telemetry) ses.telemetry = msg.telemetry;
        if (msg.sessionKey === store.activeKey) renderConversationAndDrawer();
        return;
      }
      if (type === 'command.update') {
        const ses = store.sessions.get(msg.sessionKey);
        if (!ses) return;
        const idx = (ses.commands || []).findIndex((c) => c.requestId === msg.command.requestId);
        ses.commands = [...(ses.commands || [])];
        if (idx >= 0) ses.commands[idx] = msg.command;
        else ses.commands.push(msg.command);
        if (msg.sessionKey === store.activeKey) renderConversationAndDrawer();
      }
    },
  });
}

async function restorePreviousSession() {
  const saved = store.loadActivePointer();
  if (!saved || store.selectionGen) return;
  try {
    const res = await transport.getSnapshot(saved.key);
    if (!store.selectionGen) activateSession(res.session);
    return;
  } catch {
    // Backend may have restarted without index entry; fall back to nativeHandle re-bind.
  }
  if (!store.selectionGen && saved.nativeHandle && saved.host && saved.workspaceId) {
    try {
      const res = await transport.bindSession({
        host: saved.host,
        workspaceId: saved.workspaceId,
        nativeHandle: saved.nativeHandle,
        title: saved.title,
      });
      if (!store.selectionGen) activateSession(res.session);
    } catch {
      // Ignore if session no longer exists.
    }
  }
}

async function init() {
  renderAll();
  try {
    store.status = await transport.getStatus();
    renderAll();
  } catch {
    renderAll();
  }
  connectEvents();
  await Promise.all([fetchCatalog(), restorePreviousSession()]);
}

void init();
