import { AgentConnectionStore, AgentConnectionsView, hostProblem } from '../../packages/ui/agent-connections.js';
import {
  canForkSession, externalLockedCopy, featureEnabled, occupancyRetryNotice, reconcileHistory, sendMode,
} from '../../packages/ui/session-stream.js';
/**
 * Rovewire Local Multi-Agent Workbench — Thin Web Entry (apps/web/app.js).
 *
 * Connects the thin HTTP/SSE Transport (`packages/ui/transport.js`), decoupled Store
 * (`packages/ui/state.js`), and independent Views (`sidebar-view.js`,
 * `conversation-view.js`, `diagnostics-drawer.js`). Zero direct `fetch` or `EventSource`.
 */
import { createHttpTransport } from '../../packages/ui/transport.js';
import { createRefreshQueue, onlyLiveText, sameScope } from '../../packages/ui/session-refresh.js';
import { createSessionRecovery, parseSessionLink, sessionPath } from '../../packages/ui/session-recovery.js';
import { attachmentAccept, checkAttachments, createMediaReader, preflightFiles } from '../../packages/ui/attachments.js';
import { applyTheme, bindGlobalRipple, setThemePreference } from '../../packages/ui/dom.js';
import {
  addedWorkspaceKey, canListSessionModels, createStore, firstDraftKey, firstMessageTarget, gatewayReady, getHostEntries,
  hasUserEcho, hostLabel, launchTarget, modelPickerState,
  reconcileCancelNotice, resolveWorkspaceGroupKey, sameModel, workspaceChoices,
} from '../../packages/ui/state.js';
import { createSettingsView } from '../../packages/ui/settings-view.js';
import { createSidebarView } from '../../packages/ui/sidebar-view.js';
import { createConversationView } from '../../packages/ui/conversation-view.js';
import { interactionKey } from '../../packages/ui/interaction-view.js';
import { createWorkbench } from '../../packages/ui/workbench.js';
import { createDiagnosticsDrawer } from '../../packages/ui/diagnostics-drawer.js';

const STATIC_LOCAL_COMMANDS = [
  { id: 'sync', label: '/sync', description: '同步当前会话状态与历史' },
  { id: 'clear-draft', label: '/clear-draft', description: '清空当前草稿' },
  { id: 'diag', label: '/diag', description: '打开或关闭连接与诊断' },
];

const transport = createHttpTransport();
const mediaReader = createMediaReader(transport);
const store = createStore();
const liveRefresh = createRefreshQueue(() => syncActiveSession({ fromStream: true }));
const connections = new AgentConnectionStore(transport, async () => {
  await recovery.check();
  await fetchCatalog();
});
const connectionView = new AgentConnectionsView(connections);

const shellRoot = document.querySelector('#app-shell');
const sidebarRoot = document.querySelector('#sidebar-root');
const settingsRoot = document.querySelector('#settings-root');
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

function visibility() {
  if (!store.sseConnected || !store.bindingReady) return;
  const active = !document.hidden && (!workbench.compact || store.narrowView === 'conversation' || store.diagnosticsOpen);
  void transport.subscribe(active ? store.activeKey || null : null);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) store.flushDrafts();
  visibility();
  if (!document.hidden && store.activeKey) liveRefresh.request();
});
window.addEventListener('pagehide', () => store.flushDrafts());

function renderAll() {
  connectionView.sync(store.status);
  workbench.sync();
  visibility();
  sidebarView.render(store);
  settingsView.render(store);
  conversationView.render(store);
  diagnosticsDrawer.render(store);
}

function renderSidebarAndDrawer() {
  sidebarView.render(store);
  if (store.activeKey) conversationView.refreshSessionHint(store);
  if (store.settingsOpen) settingsView.render(store);
  if (store.diagnosticsOpen) diagnosticsDrawer.render(store);
}

function renderConversationAndDrawer() {
  workbench.sync();
  conversationView.render(store);
  diagnosticsDrawer.render(store);
}

function setNotice(kind, text) {
  store.notice = text ? { kind, text } : null;
  conversationView.render(store);
}

// A new edit supersedes a success acknowledgement. Keep errors, pending
// receipts and permission warnings visible until they are resolved.
function clearSuccess() {
  if (store.notice?.kind !== 'good') return;
  store.notice = null;
  conversationRoot.querySelector('.composer-notice.is-good')?.remove();
}

function togglePopover(target) {
  const opening = target && !store[target];
  const sidebar = ['newSessionDialogOpen', 'filterPopoverOpen'];
  const composer = ['modelPopoverOpen', 'permissionsPopoverOpen', 'sendPopoverOpen'];
  const updateSidebar = sidebar.some(key => store[key] || key === target);
  const updateComposer = composer.some(key => store[key] || key === target) ||
    (store.newSessionDialogOpen && !store.activeKey);
  for (const key of [...sidebar, ...composer]) store[key] = Boolean(opening && key === target);
  store.pendingModelConfirm = null;
  store.effortModel = null;
  if (updateSidebar) sidebarView.render(store);
  if (updateComposer) conversationView.render(store);
}

function closeAllPopovers() {
  togglePopover();
}

// A resize can hide the opener while a dialog or subpage is active.
function restoreWorkbenchFocus(trigger) {
  const options = { preventScroll: true };
  trigger?.focus(options);
  if (trigger && document.activeElement === trigger) return;
  const fallback = store.diagnosticsOpen
    ? diagnosticsRoot.querySelector('[role="tab"][aria-selected="true"]') || diagnosticsRoot.querySelector('.settings-back')
    : store.settingsOpen ? settingsRoot.querySelector('.settings-back')
    : store.narrowView === 'list' ? sidebarRoot.querySelector('#new-session-btn')
    : conversationRoot.querySelector('.mobile-back-btn');
  fallback?.focus(options);
}

function selectMainTab(tab) {
  workbench.selectMainTab(tab);
}

function toggleDiagnostics(tab, trigger) {
  workbench.toggleDiagnostics(tab, trigger);
}

function closeTriggerMenu() {
  triggerReqId++;
  if (!store.trigger.open) return;
  store.trigger.open = false;
  store.trigger.items = [];
  conversationView.renderTrigger(store);
}

function applyCatalog(catalog) {
  store.catalog = catalog;
  store.catalogError = false;
  const dirs = workspaceChoices(catalog.workspaces);
  if (!dirs.some(dir => dir.key === store.newWorkspaceKey)) {
    const first = dirs.find((dir) => [...dir.byHost.values()].some(Boolean)) || dirs[0];
    store.newWorkspaceKey = first?.key || '';
  }
  renderSidebarAndDrawer();
  if (!store.activeKey) conversationView.render(store);
}

async function fetchCatalog() {
  if (!store.bindingReady) return recovery.check();
  const request = ++catalogRequest;
  try {
    // Session filters must not narrow the launcher's list of available workspaces.
    const catalog = await transport.getCatalog();
    if (request !== catalogRequest) return;
    applyCatalog(catalog);
  } catch {
    if (request !== catalogRequest) return;
    store.catalogError = true;
    renderSidebarAndDrawer();
    if (!store.activeKey) conversationView.render(store);
  }
}

async function loadMoreCatalog(hostKey, pageToken) {
  if (!store.sseConnected || !gatewayReady(store.status) || !store.catalog) return;
  const catalog = store.catalog;
  const request = catalogRequest;
  try {
    const nextData = await transport.getCatalog({
      host: hostKey,
      page: pageToken,
    });
    if (request === catalogRequest && store.catalog === catalog) {
      catalog.hosts[hostKey] = nextData.hosts[hostKey];
      const identity = s => JSON.stringify([s.host, s.workspaceId, s.nativeHandle || s.boundKey]);
      const existingIds = new Set(catalog.sessions.map(identity));
      for (const s of nextData.sessions || []) {
        const id = identity(s);
        if (!existingIds.has(id)) catalog.sessions.push(s);
        existingIds.add(id);
      }
      renderSidebarAndDrawer();
    }
  } catch (err) {
    if (request === catalogRequest && store.catalog === catalog) setNotice('error', `加载更多失败：${err.message}`);
  }
}

async function loadSessionModels(sessionKey, force = false, page = null) {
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
  // Opening the picker renders this loading state in the same turn.
  const loading = store.modelCatalog.get(sessionKey);
  try {
    const res = await transport.listModels(sessionKey, page ? {page} : {});
    if (store.modelCatalog.get(sessionKey) !== loading) return;
    const result = res.result || {};
    store.modelCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      models: [...(page ? existing.models : []), ...(Array.isArray(result.models) ? result.models : [])],
      failures: Array.isArray(result.failures) ? result.failures : [],
      hasMore: Boolean(result.has_more),
      next: result.next ?? null,
      error: '',
    });
  } catch (err) {
    if (store.modelCatalog.get(sessionKey) !== loading) return;
    store.modelCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      models: page ? existing.models : [],
      failures: [],
      hasMore: Boolean(page),
      next: page,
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
  const loading = store.permissionsCatalog.get(sessionKey);
  conversationView.render(store);
  try {
    const res = await transport.listPermissions(sessionKey);
    if (store.permissionsCatalog.get(sessionKey) !== loading) return;
    const val = res.result?.value ?? ses.permissions;
    store.permissionsCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      data: val,
      error: '',
    });
    if (val && ses) ses.permissions = val;
  } catch (err) {
    if (store.permissionsCatalog.get(sessionKey) !== loading) return;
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
  const session = store.sessions.get(sessionKey);
  if (sessionKey !== store.activeKey || !store.bindingReady || !featureEnabled(session, 'changes.summary')) return;
  const existing = store.changesCache.get(changeKey);
  if (existing && (existing.loading || existing.availability)) return;
  const loading = {
    loading: true,
    availability: null,
    lifetime: 'session',
    data: null,
    error: '',
    diffs: new Map(),
  };
  store.changesCache.set(changeKey, loading);
  try {
    const res = await transport.getChangesSummary(sessionKey, { seq });
    if (store.changesCache.get(changeKey) !== loading) return;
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
    if (store.changesCache.get(changeKey) !== loading) return;
    store.changesCache.set(changeKey, {
      loading: false,
      availability: err.code === 'unsupported_capability' ? 'unavailable' : 'error',
      lifetime: 'session',
      data: null,
      error: err.message || err.code || 'failed',
      diffs: new Map(),
    });
  }
  if (store.activeKey === sessionKey) renderConversationAndDrawer();
}

async function toggleChangeFileDiff(sessionKey, seq, index, shouldOpen) {
  const changeKey = `${sessionKey}:${seq}`;
  const fileKey = `${changeKey}:${index}`;
  store.expandedChangeFiles.set(fileKey, shouldOpen);
  conversationView.render(store);
  if (!shouldOpen) return;

  const entry = store.changesCache.get(changeKey);
  if (!entry || entry.availability !== 'available' || !store.bindingReady ||
      !featureEnabled(store.sessions.get(sessionKey), 'changes.diff')) return;
  const existingDiff = entry.diffs.get(index);
  if (existingDiff && (existingDiff.loading || existingDiff.availability)) return;

  entry.diffs.set(index, { loading: true, availability: null, data: null, error: '' });
  conversationView.render(store);
  try {
    const read = () => transport.getChangesDiff(sessionKey, { seq, index });
    let res;
    try {
      res = await read();
    } catch (error) {
      // The service retains a short list of summaries. Refresh a retired
      // entry once, but never use an index across different file identities.
      const fileId = entry.data?.files?.[index]?.file_id;
      if (error.code !== 'invalid_request' || !fileId || store.changesCache.get(changeKey) !== entry) throw error;
      const refreshed = (await transport.getChangesSummary(sessionKey, { seq })).result?.value?.data;
      if (store.changesCache.get(changeKey) !== entry) return;
      if (refreshed?.change_id !== entry.data.change_id || refreshed?.files?.[index]?.file_id !== fileId) {
        throw Error('文件列表已发生变化，请同步会话后重新查看。');
      }
      res = await read();
    }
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

function clearChanges(key) {
  for (const id of store.changesCache.keys()) {
    if (id.startsWith(key + ':')) store.changesCache.delete(id);
  }
}

function retireSession(key) {
  store.sessions.delete(key);
  store.modelCatalog.delete(key);
  store.permissionsCatalog.delete(key);
  store.commandCache.delete(key);
  clearChanges(key);
  for (const cache of [store.expandedGroups, store.expandedSteps, store.expandedChanges, store.expandedChangeFiles]) {
    for (const id of cache.keys()) if (id.startsWith(key + ':')) cache.delete(id);
  }
}

function installSnapshot(session) {
  const current = store.sessions.get(session.key);
  // A slow snapshot must not roll back a more recent SSE commit.
  if (current && session.generation < current.generation) return;
  if (!sameScope(current, session)) {
    retireSession(session.key);
  } else if (current.cut && session.cut && BigInt(current.cut) > BigInt(session.cut)) {
    for (const field of ['rows', 'cut', 'next', 'hasMore', 'expandedHistory', 'drafts', 'live', 'liveTools', 'running', 'activeAttemptId']) {
      session[field] = current[field];
    }
  } else {
    reconcileHistory(current, session);
    if (current.rows !== session.rows) clearChanges(session.key);
    if (JSON.stringify(current.permissions) !== JSON.stringify(session.permissions)) {
      store.permissionsCatalog.delete(session.key);
    }
  }
  store.sessions.delete(session.key);
  store.sessions.set(session.key, session);
  if (current?.persisted === false && session.persisted && session.key === store.activeKey) {
    void promoteSessionLink(session);
  }
  if (store.sessions.size > 16) {
    const retired = [...store.sessions.keys()].find(k => k !== store.activeKey && k !== session.key);
    retireSession(retired);
  }
  const pending = store.pendingRequests[session.key];
  if (pending?.cut && !pending.queued) store.outgoing.set(session.key, pending);
  reconcileOutgoing(session);
  store.notice = reconcileCancelNotice(store.notice, session);
}

const readLink = () => parseSessionLink(location.hash);
const missingMessage = { kind: 'warn', text: '未在当前可读的历史中找到这条消息。' };
let activePath;
let linkRevision = 0;

// Only deliberate navigation creates browser history. Scroll, status updates
// and incoming messages must not fill the Back stack.
function writeLink(cursor, push = false) {
  if (!activePath) return;
  const url = new URL(location.href);
  url.searchParams.delete('turn');
  url.hash = activePath + (/^(0|[1-9]\d{0,19})$/.test(cursor) ? '/messages/' + cursor : '');
  if (url.href !== location.href || (push && workbench.fromList)) {
    workbench.link(url, push, push && workbench.fromList);
  } else workbench.replace();
}

async function locateLinkedMessage(cursor, ordinal, revision) {
  const current = () => revision === linkRevision && store.bindingReady && !store.selectingSession;
  for (let pages = 0; current(); pages++) {
    const found = conversationView.locateMessage(cursor, ordinal);
    if (found) {
      writeLink(found);
      return;
    }
    const session = store.sessions.get(store.activeKey);
    // A deep link may need an earlier page. Do not scan unbounded history,
    // or fetch pages for an invalid cursor inside the current window.
    if (!cursor || pages === 8 || !session?.hasMore || !/^\d+$/.test(session.next) ||
        BigInt(cursor) >= BigInt(session.next)) {
      store.notice = missingMessage;
      renderConversationAndDrawer();
      return;
    }
    if (!await loadOlderHistory()) return;
  }
}

async function promoteSessionLink(session) {
  const previous = activePath;
  if (!previous) return;
  const path = await sessionPath(session, store.status?.instance);
  if (!path || previous !== activePath || store.activeKey !== session.key || readLink()?.path !== previous) return;
  activePath = path;
  store.saveActivePointer(session);
  writeLink(readLink().cursor);
}

async function updateSessionLink(session, push, tab) {
  const revision = ++linkRevision;
  activePath = null;
  const path = await sessionPath(session, store.status?.instance);
  if (revision !== linkRevision || session.key !== store.activeKey || store.selectingSession) return;
  if (!path) {
    if (push && workbench.fromList) workbench.link(location.href, true, true);
    if (tab && !store.settingsOpen) workbench.showDetails(tab);
    return;
  }
  activePath = path;
  const cursor = !push && readLink()?.cursor;
  const ordinal = !push && !location.hash && Number(new URL(location.href).searchParams.get('turn'));
  writeLink(cursor, push);
  // Overlay history belongs to the resolved session, never its predecessor.
  if (tab && !store.settingsOpen) workbench.showDetails(tab);
  if (cursor || Number.isSafeInteger(ordinal) && ordinal > 0) {
    await locateLinkedMessage(cursor, ordinal, revision);
  }
}

function activateSession(session, view = 'conversation', push = false, tab) {
  liveRefresh.reset();
  installSnapshot(session);
  triggerReqId++;
  store.activeKey = session.key;
  if (push) store.mainTab = 'chat';
  store.narrowView = view;
  store.claimedCommand = null;
  store.sendPopoverOpen = false;
  store.modelPopoverOpen = false;
  store.permissionsPopoverOpen = false;
  store.pendingModelConfirm = null;
  store.effortModel = null;
  store.queueConfirm = null;
  store.newSessionDialogOpen = false;
  store.filterPopoverOpen = false;
  store.trigger = { open: false, kind: null, query: '', start: 0, end: 0, items: [], index: 0, note: '' };
  store.saveActivePointer(session);
  renderAll();
  if (!push && store.mainTab !== 'chat' && document.activeElement === document.body) {
    conversationRoot.querySelector('.conversation-tabs [aria-selected="true"]')?.focus({ preventScroll: true });
  }
  void updateSessionLink(session, push, tab);
  if (session.mode === 'continue' && canListSessionModels(session)) void loadSessionModels(session.key);
}

async function selectSession(host, action, request, tab) {
  if (!store.sseConnected || !gatewayReady(store.status) || !store.catalog) return;
  recovery.select();
  const gen = ++store.selectionGen;
  store.selectingSession = true;
  workbench.resetPanels();
  closeAllPopovers();
  store.notice = { kind: 'info', text: `正在${action} ${hostLabel(host, store.status)} 会话…` };
  renderAll();
  const opening=action==='打开';
  const signal=opening ? AbortSignal.timeout(150000) : undefined;
  const slow=opening && setTimeout(()=>{
    if (gen!==store.selectionGen) return;
    store.notice={kind:'info',text:'正在读取会话历史。长对话或 WSL 目录可能需要更久，请稍候…'};
    renderAll();
  },4000);
  try {
    const { session } = await request(signal);
    if (gen !== store.selectionGen) return;
    if (!session?.key) throw new Error('会话不可用');
    store.selectingSession = false;
    store.notice = null;
    activateSession(session, 'conversation', true, tab);
    void fetchCatalog();
    return session;
  } catch (err) {
    if (gen !== store.selectionGen) return;
    store.selectingSession = false;
    const timedOut=signal?.aborted || err.code==='timeout';
    const unknown=err.code==='outcome_unknown';
    if(opening && (timedOut||unknown)){
      store.notice={kind:'warn',text:timedOut?'读取会话超时（timeout），可以重试。'
        :'宿主尚未确认会话是否已打开（outcome_unknown）。可以重试读取。',
        retry: () => selectSession(host, action, request, tab)};
    }else{
      store.notice = { kind: 'error', text: action+'会话失败：'+err.message };
    }
    renderAll();
  } finally {
    if(slow)clearTimeout(slow);
  }
}

async function updateWorkspaces(input) {
  if (store.status?.connections || store.updatingWorkspaces || store.selectingSession) return;
  store.updatingWorkspaces = true;
  const host = input.host;
  store.workspaceNotice = { host, kind: 'info', text: '正在保存工作区设置…' };
  renderAll();
  try {
    const result = await transport.updateWorkspaces(input);
    if (typeof result?.deferred !== 'boolean') throw new Error('Missing workspace receipt');
    if (!result.deferred) await fetchCatalog();
    if (input.path && !result.deferred && !store.catalogError) {
      const key = addedWorkspaceKey(input.path, store.catalog?.workspaces);
      if (key) store.newWorkspaceKey = key;
    }
    const text = result.deferred ? '已保存，下次启动工作台时应用。'
      : store.catalogError ? '设置已保存，目录刷新失败，请重试。'
      : input.path ? '工作目录已更新。' : '历史导入范围已更新。';
    store.workspaceNotice = { host, kind: 'info', text, saved: true };
  } catch (error) {
    const text = error.code === 'session_busy' ? '工作台正忙，请稍后重试。'
      : error.code === 'workspace_unavailable' ? '无法应用设置，请检查目录和接入状态。'
      : '保存结果尚未确认，请先刷新工作目录。';
    store.workspaceNotice = { host, kind: 'error', text };
  } finally {
    store.updatingWorkspaces = false;
    renderAll();
  }
}

function updateConnections(data) {
  if (!data || !store.status) return;
  store.status.connections = data;
  connections.update(data);
}

async function changeDirectory(action, id) {
  const { status } = store;
  if (!status?.connections || !store.sseConnected || store.selectingSession || store.updatingWorkspaces) return;
  if (action === 'remove') {
    const directory = status.connections.directories?.find(item => item.id === id);
    if (!directory || !window.confirm('从 Rovewire 移除工作区并撤销所有 Agent 对该目录的授权？原文件和会话将保留。\n' + directory.path)) return;
  }
  store.updatingWorkspaces = true;
  store.workspaceNotice = null;
  renderAll();
  try {
    const result = await transport.connections(action, id);
    if (store.status?.instance !== status.instance) return;
    updateConnections(result.connections);
    await recovery.check();
    await fetchCatalog();
    if (store.status?.instance !== status.instance) return;
    if (store.catalogError) throw new Error('catalog_unavailable');
    if (action === 'workspace' && result.workspaceId) {
      const entry = store.catalog?.workspaces?.find(ws => ws.workspaceId === result.workspaceId);
      if (entry) store.newWorkspaceKey = resolveWorkspaceGroupKey(entry.workspaceId, entry.host, store.catalog.workspaces)?.key;
      else store.workspaceNotice = { kind: 'warn', text: '已选择目录，等待 Agent 提供工作区。' };
    }
  } catch (error) {
    if (error.code !== 'cancelled' && store.status?.instance === status.instance) {
      store.workspaceNotice = { kind: 'error', text: store.catalogError ? '目录刷新失败，请重试。' : hostProblem(error.code, error.message) };
    }
  } finally {
    store.updatingWorkspaces = false;
    renderAll();
  }
}

async function startWithFolder(host, text, selectedWorkspace) {
  const entry = getHostEntries(store.status, store.catalog).find(row => row.host === host);
  if (!entry?.connected || !entry.hostRef || (!selectedWorkspace && !store.status?.connections) || !store.sseConnected ||
      !store.bindingReady || store.selectingSession || store.updatingWorkspaces || store.catalogError) return;
  const key = firstDraftKey(store.status, entry);
  if (text !== undefined && (!text.trim() || store.initialDrafts.get(key) !== text)) return;
  const generation = store.selectionGen;
  const current = () => store.selectionGen === generation && firstDraftKey(store.status, entry) === key;
  const fromDialog = store.newSessionDialogOpen;
  store.selectingSession = true;
  store.workspaceNotice = null;
  renderAll();
  let workspaceId;
  try {
    if (selectedWorkspace) {
      workspaceId = selectedWorkspace;
    } else {
      const picked = await transport.pickWorkspace(host);
      if (!current()) return;
      updateConnections(picked.connections);
      workspaceId = picked.workspaceId;
    }
    await fetchCatalog();
    if (!current()) return;
    const directory = firstMessageTarget(store, entry, workspaceId);
    if (text === undefined) {
      const row = store.catalog?.workspaces?.find(ws => ws.host === host && ws.hostRef === entry.hostRef &&
        ws.workspaceId === workspaceId && ws.canRead !== false);
      if (!row || store.catalogError) throw new Error('workspace_unavailable');
      store.newWorkspaceKey = resolveWorkspaceGroupKey(workspaceId, host, store.catalog.workspaces)?.key;
      if (fromDialog && store.newSessionDialogOpen) closeAllPopovers();
      return;
    }
    if (!directory) throw new Error('workspace_unavailable');
    store.newWorkspaceKey = directory.key;
  } catch (error) {
    if (current() && error.code !== 'cancelled') {
      const message = error.code === 'workspace_unregistered'
        ? '请先在本机 Agent 打开该目录，或选择已有项目。'
        : hostProblem(error.code || 'workspace_unavailable');
      store.workspaceNotice = { kind: 'error', text: message };
    }
    return;
  } finally {
    if (current()) {
      store.selectingSession = false;
      renderAll();
    }
  }

  // Never deliver a draft to another agent, an earlier selection or a
  // replacement binding. A failed create leaves the original draft intact.
  if (!current() || (fromDialog && !store.newSessionDialogOpen) || store.initialDrafts.get(key) !== text) return;
  const session = await selectSession(host, '新建', async () => {
    const result = await transport.createSession({ host, workspaceId });
    const created = result.session;
    if (!created?.key || created.host !== host || created.hostRef !== entry.hostRef ||
        created.workspaceId !== workspaceId || created.mode !== 'continue' || created.running ||
        sendMode(created) !== 'start' || store.drafts[created.key] || store.pendingRequests[created.key] ||
        store.selectedFiles[created.key]?.length || store.initialDrafts.get(key) !== text ||
        firstDraftKey(store.status, entry) !== key || !firstMessageTarget(store, entry, workspaceId)) {
      throw new Error('无法确认发送目标，已保留首条消息。');
    }
    return result;
  });
  if (!session || session.key !== store.activeKey) return;
  store.saveDraft(session.key, text);
  store.initialDrafts.delete(key);
  renderAll();
  await handleSend({});
}

function createSession(host, workspaceId) {
  if (!workspaceId || store.selectingSession || store.updatingWorkspaces || store.catalogError) return;
  return selectSession(host, '新建', () => transport.createSession({ host, workspaceId }));
}

function openCatalogSession(item, tab) {
  return selectSession(item.host, '打开', signal => {
    if (item.boundKey && (store.sessions.has(item.boundKey) || !item.nativeHandle)) {
      return transport.getSnapshot(item.boundKey,signal);
    }
    if (!item.nativeHandle) throw new Error('缺少会话信息');
    return transport.bindSession({
      signal,host: item.host,
      workspaceId: item.workspaceId,
      nativeHandle: item.nativeHandle,
      title: item.title,
      mode: item.mode,
    });
  }, tab);
}

async function syncActiveSession({ occupancyRetry = false, fromStream = false } = {}) {
  if (!store.activeKey || !store.bindingReady || store.selectingSession) return null;
  const key = store.activeKey;
  const gen = store.selectionGen;
  try {
    const res = await transport.getSnapshot(key);
    if (gen !== store.selectionGen || store.activeKey !== key) return null;
    const previous = store.sessions.get(key);
    const outgoing = store.outgoing.get(key);
    const notice = store.notice;
    installSnapshot(res.session);
    if (fromStream && outgoing === store.outgoing.get(key) && notice === store.notice &&
        onlyLiveText(previous, store.sessions.get(key))) {
      conversationView.renderLive(store);
      return res.session;
    }
    if (!fromStream) clearChanges(key);
    renderAll();
    if (occupancyRetry) {
      const current = store.sessions.get(key);
      if (current) {
        const notice = occupancyRetryNotice(current);
        setNotice(notice.kind, notice.text);
      }
    }
    return res.session;
  } catch (err) {
    if (gen !== store.selectionGen || store.activeKey !== key) return null;
    if (err.code === 'stale_binding') { void recovery.open(true); return null; }
    setNotice('error', `同步失败（${err.code}）：${err.message}`);
    return null;
  }
}

const forkingSessions = new Set();

function forkCatalogEntry(session) {
  return {
    host: session.host, hostRef: session.hostRef, workspaceId: session.workspaceId,
    nativeHandle: session.nativeHandle, title: session.title || '新会话', mode: session.mode,
    occupancy: session.occupancy, boundKey: session.key, sessionId: session.sessionId,
    running: Boolean(session.running), catalogState: session.running ? 'busy' : 'idle',
    awaiting: false, pendingCount: 0, lastActivity: Date.now(),
    forkedFrom: session.forkedFrom ?? session.forked_from ?? null,
  };
}

async function handleForkSession() {
  const source = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!source || !canForkSession(source) || store.selectingSession) return null;
  const sourceKey = source.key;
  const generation = store.selectionGen;
  if (store.forking.has(sourceKey) || forkingSessions.has(sourceKey)) return null;
  forkingSessions.add(sourceKey);
  store.forking.add(sourceKey);
  const draft = store.drafts[sourceKey] ?? '';
  const selectedCount = (store.selectedFiles[sourceKey] || []).length;
  store.notice = { kind: 'info', text: '正在从最后一条已完成回合分叉…' };
  conversationView.render(store);
  try {
    const res = await transport.forkSession(sourceKey);
    if (store.selectionGen !== generation || store.activeKey !== sourceKey || !store.bindingReady) {
      void fetchCatalog();
      return null;
    }
    const forked = res?.session;
    if (!forked?.key) throw new Error('分叉未返回新会话');
    if (forked.key === sourceKey) throw new Error('分叉没有产生新会话');
    if (!forked.forkedFrom) forked.forkedFrom = { title: source.title || '原会话' };
    if (forked.host !== source.host || forked.hostRef !== source.hostRef || forked.workspaceId !== source.workspaceId) {
      throw new Error('无法确认分叉会话所属的 Agent 和工作区');
    }
    const copied = draft && !store.drafts[forked.key];
    if (copied) store.saveDraft(forked.key, draft);
    if (store.catalog && Array.isArray(store.catalog.sessions) &&
        !store.catalog.sessions.some(item => item.boundKey === forked.key ||
          (item.host === forked.host && item.workspaceId === forked.workspaceId &&
           item.nativeHandle && item.nativeHandle === forked.nativeHandle))) {
      store.catalog.sessions.unshift(forkCatalogEntry(forked));
    }
    store.selectionGen++;
    activateSession(forked, 'conversation', true);
    const extras = [];
    if (copied) extras.push('草稿已带入新会话');
    if (selectedCount) extras.push('原附件的选择未复制，请在新会话重新添加');
    setNotice('good', '已分叉为新会话，可以继续对话。' + (extras.length ? extras.join('；') + '。' : ''));
    void fetchCatalog().then(() => {
      // Keep the new conversation visible even if the catalog page lags behind.
      if (store.activeKey !== forked.key || !store.catalog?.sessions) return;
      if (!store.catalog.sessions.some(item => item.boundKey === forked.key ||
          (item.host === forked.host && item.workspaceId === forked.workspaceId &&
           item.nativeHandle && item.nativeHandle === forked.nativeHandle))) {
        store.catalog.sessions.unshift(forkCatalogEntry(forked));
        sidebarView.render(store);
      }
    });
    return forked;
  } catch (err) {
    if (store.activeKey === sourceKey) {
      setNotice('error', `分叉失败：${err?.message || err?.code || '请稍后重试'}（草稿已保留，原会话未改动）`);
    }
    return null;
  } finally {
    forkingSessions.delete(sourceKey);
    store.forking.delete(sourceKey);
    if (store.activeKey === sourceKey) renderAll();
  }
}

function loadOlderHistory() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session?.hasMore || !session.next) return;
  const loading = store.loadingHistory;
  if (loading?.key === session.key && loading.gen === store.selectionGen &&
      loading.viewId === session.viewId && loading.through === session.cut) return loading.pending;
  const request = { key: session.key, gen: store.selectionGen, before: session.next,
    through: session.cut, viewId: session.viewId };
  store.loadingHistory = request;
  conversationView.render(store);
  request.pending = readOlderHistory(session, request);
  return request.pending;
}

async function readOlderHistory(session, request) {
  const { key, gen } = request;
  const current = () => {
    const active = store.sessions.get(key);
    if (store.loadingHistory === request && gen === store.selectionGen && store.activeKey === key &&
        active?.viewId === request.viewId && active?.epoch === session.epoch &&
        active?.next === request.before && active.cut === request.through) return active;
  };
  try {
    const res = await transport.getHistoryOlder(key, request);
    const active = current();
    if (!active) return;
    if (res.cut != null && res.cut !== request.through) throw Error('历史范围已变化，请重新同步');
    if (res.hasMore && (!res.next || res.next === request.before)) throw Error('历史游标未更新');
    const existingCursors = new Set(active.rows.map(r => r.cursor));
    const older = (res.rows || []).filter((r) => !existingCursors.has(r.cursor));
    active.rows = older.concat(active.rows);
    active.expandedHistory = true;
    active.hasMore = res.hasMore;
    active.next = res.next;
    return true;
  } catch (err) {
    if (current()) setNotice('error', `加载更早历史失败：${err.message}`);
  } finally {
    if (store.loadingHistory === request) {
      store.loadingHistory = null;
      if (store.activeKey === key) renderConversationAndDrawer();
    }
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
  if (cmd.id === 'diag') selectMainTab(store.mainTab === 'chat' ? 'overview' : 'chat');
}

const sendingCommands = new Set();
async function handleSend(options) {
  const key = store.activeKey;
  if (!key || sendingCommands.has(key)) return;
  sendingCommands.add(key);
  try { await dispatchSend(options); }
  finally { sendingCommands.delete(key); }
}
async function dispatchSend({ modified = false, confirmedQueue = false, queueRevision = undefined } = {}) {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || !store.bindingReady || store.selectingSession || session.mode === 'read') return;
  if (session.occupancy === 'external_locked') return setNotice('warn', externalLockedCopy.blockedSend+'（external_locked）');
  const raw = store.drafts[session.key] ?? '';
  const trimmed = raw.trim();
  const files = store.selectedFiles[session.key] || [];
  const attachments = selectedAttachments(files);

  if (store.uploading && store.uploadKey === session.key) return setNotice('warn', '请等待文件送达完成');
  if (files.length && (store.claimedCommand || trimmed.startsWith('/'))) {
    return setNotice('warn', '命令不接受附件，请先取消勾选文件');
  }
  try {
    checkAttachments(session, attachments);
  } catch (err) {
    return setNotice('warn', err.message);
  }

  // Case 1: Claimed backend command
  if (store.claimedCommand) {
    if (session.capabilities?.commands === false) {
      setNotice('warn', '当前会话不支持宿主命令');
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
      setNotice('good', `命令 /${cmd.id} 已受理（状态：${res.result?.receipt?.state || 'accepted'}）`);
      renderConversationAndDrawer();
      void syncActiveSession();
    } catch (err) {
      setNotice('error', `命令 /${cmd.id} 执行失败（${err.code}）：${err.message}`);
    }
    return;
  }

  if (!trimmed) {
    if (files.length) setNotice('info', '当前宿主需要文字说明。请为附件输入一条消息。');
    return;
  }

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
      setNotice('warn', `当前会话不支持宿主命令，已拦截 /${cmdName}，不会发给模型`);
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
      setNotice('good', `命令 /${cmdName} 已受理（状态：${res.result?.receipt?.state || 'accepted'}）`);
      void syncActiveSession();
    } catch (err) {
      setNotice('error', `命令 /${cmdName} 失败（${err.code}）：${err.message}`);
    }
    return;
  }

  // Case 3: Paused queue guard & explicit confirmation before sending
  if (session.queueRevision && !session.running) {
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
  const mode = sendMode(session, modified);
  if (modified && !mode && session.runningEnterMode === 'steer')
    return setNotice('warn', '当前无法排队。请在任务运行时排队，草稿已保留。');
  if (modified && session.running && !mode) return setNotice('warn', '当前会话不支持插话，草稿已保留。');
  if (!mode) return setNotice('warn', '当前状态不允许发送，请重新检查。');

  const send = { requestId: reqId, text: raw, files, fileKinds: attachments.map(item => item.kind),
    cut: session.cut, at: Date.now(), queued: session.running, mode };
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
  store.sendPopoverOpen = false;
  store.notice = send.queued && mode !== 'steer' ? { kind: 'info', text: '正在提交追加消息…' } : null;
  conversationView.render(store);
  conversationView.scrollToBottom(false);
  // An immediate first send can precede the asynchronous session URL.
  if (activePath) {
    linkRevision++;
    writeLink();
  }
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
      if (store.activeKey === key) setNotice('warn', '发送结果尚未确认，请查回执，避免重复发送。'+(err.code?'（'+err.code+'）':''));
      return;
    }
    delete store.pendingRequests[key];
    store.savePendingRequests();
    restoreRejected(key, send);
    if (store.activeKey !== key) return;
    if (err.code === 'external_locked' || err.code === 'session_busy') {
      await syncActiveSession();
      if (store.activeKey !== key) return;
      const current = store.sessions.get(key);
      if (err.code === 'external_locked' || current?.occupancy === 'external_locked') {
        setNotice('warn', externalLockedCopy.blockedSend);
      } else {
        setNotice('warn', current?.running && sendMode(current)
          ? '会话正在运行，草稿已保留。请按当前发送方式再发一次。'
          : '暂时无法连接当前轮次。草稿已保留，请刷新后重试。');
      }
      renderAll();
      return;
    }
    if (err.code === 'stale_revision') {
      await syncActiveSession();
      if (store.activeKey !== key) return;
      const refreshed = store.sessions.get(session.key);
      if (refreshed && refreshed.queueRevision && !refreshed.running && (refreshed.queue?.length || 0) > 0) {
        store.queueConfirm = {
          sessionKey: refreshed.key,
          text: raw,
          files: [...files],
          queueCount: refreshed.queue.length,
          queueRevision: refreshed.queueRevision,
        };
      }
      setNotice('warn', '会话已更新，草稿已保留。请查看新消息后再发送。');
      renderAll();
      return;
    }
    const retained = files.length ? '草稿和附件已保留' : '草稿已保留';
    const reason = err.message || err.code;
    setNotice('error', '发送失败，' + retained + (reason ? '。' + reason : '。'));
    return;
  }
  store.sending.delete(key);
  delete store.pendingRequests[key];
  store.savePendingRequests();
  const current = store.sessions.get(key);
  if (res.snapshot) installSnapshot(res.snapshot);
  else if (current && !send.settled) {
    current.running = true;
    if (res.activeAttemptId) current.activeAttemptId = res.activeAttemptId;
  }
  if (store.activeKey === key) {
    store.notice = send.queued && !res.snapshot ? { kind: 'good', text: '追加消息已受理' } : null;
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
    if (!res.lookup?.found || res.lookup.outcome?.effect === 'unknown' || !res.lookup.outcome) {
      setNotice('warn','尚无确定回执，继续保留草稿并等待核对。');
      return;
    }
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
  const pending = { kind: 'warn', text: '正在停止当前生成…', cancelTarget: {
    key, cut: session.cut, viewId: session.viewId, turnId: session.controls?.turn_id, attemptId: session.activeAttemptId,
  } };
  store.notice = pending;
  renderConversationAndDrawer();
  try {
    const res = await transport.cancelTurn(key, { attemptId: session.activeAttemptId });
    if (res.snapshot) installSnapshot(res.snapshot);
    if (store.activeKey !== key || store.notice !== pending) return;
    const receipt = res.result?.receipt;
    if ((receipt?.attempt_id && receipt.attempt_id !== pending.cancelTarget.attemptId) ||
        (receipt?.turn_id && pending.cancelTarget.turnId && receipt.turn_id !== pending.cancelTarget.turnId)) {
      pending.text = '停止回执与当前轮次不符，请核对执行记录。';
    } else if (receipt?.state === 'accepted') pending.text = '停止请求已受理，等待结算';
    else if (res.status === 'cancelled' || receipt?.state === 'completed') {
      const qLen = res.snapshot?.queue?.length || 0;
      const queueNote = qLen > 0 ? `；队列仍保留 ${qLen} 条待处理消息` : '';
      setNotice('good', `已停止本轮生成${queueNote}`);
    } else if (res.status === 'already_settled') {
      setNotice('info', res.message || '当前轮已自然结束');
    } else if (res.status === 'target_changed') {
      setNotice('warn', res.message || '目标轮次已变化');
    } else if (res.status === 'outcome_unknown' || receipt?.state === 'outcome_unknown') {
      pending.text = '尚未收到宿主中止确认';
    }
  } catch (err) {
    if (store.activeKey !== key || store.notice !== pending) return;
    if (!err.code || ['http_error','outcome_unknown'].includes(err.code) || err.effect === 'unknown') {
      pending.text = '尚未收到宿主中止确认，请核对执行记录。';
    } else setNotice('error', `停止失败（${err.code}）：${err.message}`);
  } finally {
    store.cancelling.delete(key);
    renderAll();
  }
}

async function handleQueueAction(key, action, itemId) {
  try {
    const res = await transport.updateQueue(key, { action, itemId, requestId:crypto.randomUUID(), queueRevision:store.sessions.get(key)?.queueRevision });
    installSnapshot(res.snapshot);
    if (store.activeKey === key) {
      store.notice = null;
      renderAll();
    }
  } catch (err) {
    setNotice('error', `队列操作失败（${err.code}）：${err.message}`);
  }
}

async function handleRespondInteraction(key, item, payload, triggerBtn) {
  const session = store.sessions.get(key);
  if (!session || !store.bindingReady || store.activeKey !== key || store.selectingSession ||
      session.mode === 'read' || session.controls?.can_respond === false) return;
  const identity = interactionKey(session, item);
  if (!session.pending?.some(row => interactionKey(session, row) === identity)) return;
  const instance = store.status?.instance;
  const remember = () => {
    store.answeredInteractions.add(identity);
    if (store.answeredInteractions.size > 64) {
      store.answeredInteractions.delete(store.answeredInteractions.values().next().value);
    }
  };
  const card = triggerBtn?.closest?.('.interaction-card');
  if (!card || card.inert) return;
  card.inert = true;
  card.setAttribute('aria-busy', 'true');
  try {
    const res = await transport.respondInteraction(key, {
      requestId:crypto.randomUUID(), interactionId: item.interaction_id,
      revision: item.revision,
      ...payload,
    });
    if (store.status?.instance !== instance) return;
    remember();
    installSnapshot(res.snapshot);
    if (store.activeKey === key) store.notice = { kind: 'good', text: '答复已提交' };
    renderAll();
  } catch (err) {
    if (store.status?.instance !== instance) return;
    if (err.code === 'interaction_expired') {
      remember();
      if (store.activeKey === key) {
        setNotice('warn', '该请求已处理、已在原生窗口回答或已过期');
        void syncActiveSession();
      }
    } else {
      if (store.activeKey === key) setNotice('error', `答复失败${err.code ? '（' + err.code + '）' : ''}：${err.message}`);
    }
  } finally {
    card.inert = false;
    card.removeAttribute('aria-busy');
  }
}

function focusModelChoice(model, effort) {
  const panel = conversationRoot.querySelector('#model-popover');
  const level = effort && [...(panel?.querySelectorAll('.effort-option') || [])].find(btn =>
    btn.dataset.effort === effort);
  const option = [...(panel?.querySelectorAll('.model-option') || [])].find(btn =>
    btn.dataset.modelId === model?.model_id && btn.dataset.provider === (model?.provider_id || model?.provider || ''));
  const target = level || option || conversationRoot.querySelector('#model-selector-btn');
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'nearest' });
}

function showEfforts(model) {
  const previous = store.effortModel;
  if (previous !== model) {
    store.effortModel = model;
    conversationView.render(store);
  }
  if (!model) return focusModelChoice(previous);
  const panel = conversationRoot.querySelector('#effort-panel');
  const target = panel?.querySelector('.effort-option.is-selected') || panel?.querySelector('.effort-option');
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'nearest' });
}

function cancelModelConfirmation() {
  const choice = store.pendingModelConfirm;
  store.pendingModelConfirm = null;
  conversationView.render(store);
  if (choice) focusModelChoice(choice.model, choice.effort);
}

const changingModels = new Set();
async function confirmSelectModel({ sessionKey: key, model, scopeEffect, effort, current }) {
  if (changingModels.has(key) || store.activeKey !== key) return;
  closeAllPopovers();
  if (current && !effort) return;
  const session = store.sessions.get(key);
  if (!session || !store.bindingReady || store.selectingSession) return;
  const generation = store.selectionGen;
  const { canSwitch, canSetEffort } = modelPickerState(session);
  if ((!current && !canSwitch) || (effort && !canSetEffort)) {
    setNotice('warn', '当前会话无法调整此设置，请同步后再查看。');
    return;
  }
  const notify = (kind, text) => {
    if (store.activeKey === key) setNotice(kind, text);
  };
  changingModels.add(key);
  let switched = false;
  try {
    if (!current) {
      const res = await transport.selectModel(key, {
        model: { provider: model.provider_id || model.provider, model_id: model.model_id },
        scope: scopeEffect, requestId: crypto.randomUUID(), confirm: true,
      });
      if (store.activeKey !== key || generation !== store.selectionGen || !store.bindingReady) return;
      if (res.snapshot) installSnapshot(res.snapshot);
      const confirmed = res.snapshot ?? await syncActiveSession();
      if (store.activeKey !== key || generation !== store.selectionGen || !store.bindingReady) return;
      if (res.result?.receipt?.state === 'accepted') {
        notify('info', effort ? '模型将在下次发送时生效，生效后请再选择思考等级。' : '模型将在下次发送时生效。');
        return;
      }
      if (!sameModel(confirmed?.model, model)) {
        notify('warn', '模型切换结果待确认，请同步会话查看。');
        return;
      }
      switched = true;
    }
    if (effort) {
      // Only update reasoning on the confirmed model. Some hosts defer
      // model changes until the next turn or return a stale snapshot.
      const target = store.sessions.get(key);
      if (store.activeKey !== key || generation !== store.selectionGen || !store.bindingReady) return;
      if (!sameModel(target?.model, model) || !modelPickerState(target).canSetEffort) {
        notify('warn', '当前未能确认目标模型或调档权限，思考等级未更改。');
        return;
      }
      const res = await transport.control(key, 'reasoning', {
        action: 'select', model: { provider: model.provider_id || model.provider, model_id: model.model_id },
        confirm: true, effort,
      });
      if (store.activeKey !== key || generation !== store.selectionGen || !store.bindingReady) return;
      if (res.snapshot) installSnapshot(res.snapshot);
      if (res.result?.receipt?.state === 'accepted') {
        notify('info', '思考等级将在下次发送时生效。');
        return;
      }
    }
    notify(null, '');
  } catch (err) {
    const action = switched ? '模型已切换，思考等级设置' : current ? '思考等级设置' : '模型切换';
    if (!err.code || ['http_error', 'outcome_unknown'].includes(err.code) || err.effect === 'unknown') {
      notify('warn', action + '结果待确认，请同步会话查看。');
    } else {
      notify('error', action + '失败，' + err.message);
    }
  } finally {
    changingModels.delete(key);
    if (store.activeKey === key) renderAll();
  }
}

const changingPermissions = new Set();
async function handleSelectPermission(key, permItem) {
  const generation = store.selectionGen;
  const current = () => store.bindingReady && store.activeKey === key && store.selectionGen === generation;
  if (!current() || store.selectingSession || changingPermissions.has(key)) return;
  const ses = store.sessions.get(key);
  const perm = store.permissionsCatalog.get(key)?.data || ses?.permissions;
  if (!ses || ses.running || ses.mode === 'read' || perm?.live !== true || permItem.selectable !== true ||
      ses.capabilities?.operations?.['permission.select']?.enabled === false) {
    setNotice('warn', '当前权限预设不可在线切换');
    return;
  }
  store.permissionsPopoverOpen = false;
  changingPermissions.add(key);
  setNotice('info', `正在切换权限预设为 ${permItem.label || permItem.id}…`);
  try {
    const res = await transport.selectPermission(key, {
      id: permItem.id,
      requestId: crypto.randomUUID(),
      confirm: true,
    });
    if (!current()) return;
    if (res.snapshot) {
      installSnapshot(res.snapshot);
      if (res.snapshot.permissions && store.sessions.get(key) === res.snapshot) {
        store.permissionsCatalog.set(key, {
          loaded: true,
          loading: false,
          data: res.snapshot.permissions,
          error: '',
        });
      }
    }
    if (res.result?.receipt?.state === 'accepted') setNotice('info','权限设置待下次发送生效');
    else if (store.sessions.get(key)?.permissions?.current === permItem.id) {
      setNotice('good', `当前会话权限已切换为 ${permItem.label || permItem.id}`);
    } else setNotice('warn', '权限变更尚未确认，请同步会话查看。');
    renderAll();
  } catch (err) {
    if (current()) setNotice('error', `切换权限预设失败（${err.code || '请求异常'}）：${err.message}`);
  } finally {
    changingPermissions.delete(key);
  }
}

// --- @ and / Trigger Menu (Capability-Gated for R3) ---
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
      note = '当前会话仅提供本地命令';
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
    conversationView.renderTrigger(store);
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
      note = '当前会话不支持 @ 文件候选';
    } else {
      try {
        const calls = [transport.getCandidates(session.key, { kind: 'file', query })];
        if (session.capabilities?.candidateKinds?.includes('session')) {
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
    conversationView.renderTrigger(store);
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
      conversationView.render(store);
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
  const inserted = item.group === 'session' && atStart ? `${item.id} ` : `@${item.id} `;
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
  filePicker.accept = attachmentAccept(store.sessions.get(key));
  filePicker.click();
}

function selectedAttachments(ids) {
  return ids.map(id => store.inbox.find(item => item.resource_id === id));
}

function toggleAttachment(key, resourceId, attach) {
  if (!key || store.selectingSession) return;
  if (key === store.activeKey) clearSuccess();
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
  if (key && key === store.activeKey) clearSuccess();
  const instance = store.status?.instance;
  const session = key ? store.sessions.get(key) : null;
  const report = (kind, text) => {
    store.deliveryStatus = text;
    if (key && store.activeKey === key && !store.selectingSession && kind === 'error') setNotice(kind, text);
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
      if (!store.sseConnected || !gatewayReady(store.status) || store.status.instance !== instance) {
        throw Error('本机服务已断开或重启，请重新选择文件。');
      }
      const meta = await transport.deliverFile({
        name: file.name,
        transfer_id: crypto.randomUUID(),
        sha256,
        data: blocks.join(''),
      });
      if (!store.sseConnected || store.status?.instance !== instance) {
        throw Error('本机服务已变更，请重新选择文件。');
      }
      if (!meta.resource_id || meta.sha256 !== sha256 || Number(meta.bytes) !== bytes.length) {
        throw Error('文件交付校验失败');
      }
      mediaReader.remember(meta, bytes);
      store.inbox = [meta, ...store.inbox.filter(file => file.resource_id !== meta.resource_id)];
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
      store.deliveryStatus = '';
      if (file !== files.at(-1)) renderConversationAndDrawer();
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
    if (!store.diagnosticsOpen || store.diagnosticsTab !== 'files') setNotice('good', store.deliveryStatus);
  } catch (err) {
    store.deliveryStatus = err.message;
    if (!store.diagnosticsOpen || store.diagnosticsTab !== 'files') setNotice('error', '另存失败。' + err.message);
  }
  diagnosticsDrawer.render(store);
}

// --- View Wiring ---
const settingsActions = {
  onConnections: () => connectionView.open(),
  onAdapterUpdates: () => connectionView.open(false, true),
  onThemeChange: pref => {
    store.theme = setThemePreference(pref);
    renderSidebarAndDrawer();
  },
};
const settingsView = createSettingsView(settingsRoot, {
  ...settingsActions,
  connectionView,
  onBack: options => workbench.backSettings(options),
  onSettingsNavigate: () => workbench.onSettingsNavigate(),
  onDiagnostics: toggleDiagnostics,
  onDirectory: changeDirectory,
  onShutdown: async () => {
    if (!window.confirm('退出 Rovewire 将停止本机服务和正在运行的任务。确定退出吗？')) return;
    try {
      await transport.shutdown();
      showShutdown();
    } catch { setNotice('error', '退出失败，请检查本机服务。'); }
  },
});

const sidebarView = createSidebarView(sidebarRoot, {
  ...settingsActions,
  onOpenSettings: () => workbench.openSettings(),
  onSettingsDiagnostics: () => {
    workbench.openSettings();
    toggleDiagnostics('overview', 'sidebar-diag-btn');
  },
  onToggleSidebar: () => workbench.toggleSidebar(),
  onReturnFocus: restoreWorkbenchFocus,
  onSelectSession: (item, tab) => void openCatalogSession(item, tab),
  onSyncSession: () => {
    workbench.resetPanels();
    store.narrowView = 'conversation';
    store.saveActivePointer(store.sessions.get(store.activeKey));
    if (workbench.compact && workbench.fromList) workbench.link(location.href, true, true);
    renderAll();
    void syncActiveSession();
  },
  onWorkspaces: updateWorkspaces,
  onDirectory: changeDirectory,
  onPickWorkspace: startWithFolder,
  onCreateSession: (host, wsId) => void createSession(host, wsId),
  onRefresh: () => void fetchCatalog(),
  onClosePopovers: closeAllPopovers,
  onNewSession: workspaceKey => {
    if (workspaceKey) store.newWorkspaceKey = workspaceKey;
    closeTriggerMenu();
    if (!store.activeKey && !store.catalog?.workspaces?.length && !store.catalogError) {
      closeAllPopovers();
      workbench.resetPanels();
      store.narrowView = 'conversation';
      renderAll();
      if (workbench.compact) workbench.link(location.href, true, true);
      conversationRoot.querySelector('.start-composer:not([hidden]) .start-input')?.focus({ preventScroll: true });
      return;
    }
    togglePopover('newSessionDialogOpen');
  },
  onToggleFilterPopover: () => {
    togglePopover('filterPopoverOpen');
    const selector = store.filterPopoverOpen ? '.filter-popover [aria-pressed="true"]' : '#sidebar-filter-btn';
    sidebarRoot.querySelector(selector)?.focus({ preventScroll: true });
  },
  onFilterChange: ({ statusFilter, hostFilter }) => {
    if (statusFilter !== undefined) store.statusFilter = statusFilter;
    if (hostFilter !== undefined) store.hostFilter = hostFilter;
    store.filterPopoverOpen = false;
    sidebarView.render(store);
    sidebarRoot.querySelector('#sidebar-filter-btn')?.focus({ preventScroll: true });
  },
  onToggleGroup: (groupId) => {
    if (store.collapsedGroups.has(groupId)) store.collapsedGroups.delete(groupId);
    else store.collapsedGroups.add(groupId);
  },
  onLoadMore: (hostKey, nextToken) => void loadMoreCatalog(hostKey, nextToken),
  onToggleSettings: () => workbench.openSettings(),
  onToggleDiagnostics: toggleDiagnostics,
});

const conversationView = createConversationView(conversationRoot, {
  onConnections: settingsActions.onConnections,
  onBackToList: () => workbench.showList(),
  onOpenSettings: () => workbench.openSettings(),
  onWorkspaces: updateWorkspaces,
  onDirectory: changeDirectory,
  onPickWorkspace: startWithFolder,
  onCreateSession: (host, wsId) => void createSession(host, wsId),
  onRefresh: () => void fetchCatalog(),
  onSyncSession: () => void syncActiveSession(),
  onRetryOccupied: () => void syncActiveSession({ occupancyRetry: true }),
  onForkSession: () => void handleForkSession(),
  onMainTab: selectMainTab,
  onPickMessage: cursor => {
    linkRevision++;
    if (store.notice === missingMessage) setNotice(null, null);
    writeLink(cursor, true);
  },
  onLoadOlder: () => void loadOlderHistory(),
  onToggleDiagnostics: toggleDiagnostics,
  onToggleGroupSteps: (groupKey, shouldExpand) => {
    store.expandedGroups.set(groupKey, shouldExpand);
  },
  onToggleStep: (stepKey, shouldExpand) => {
    store.expandedSteps.set(stepKey, shouldExpand);
  },
  onFetchChangesSummary: (sessionKey, seq) => void fetchChangesSummary(sessionKey, seq),
  onToggleChangesCard: (changeKey, shouldOpen) => {
    store.expandedChanges.set(changeKey, shouldOpen);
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
    clearSuccess();
    const hadDraft = Boolean(store.drafts[store.activeKey]?.trim());
    store.saveDraft(store.activeKey, val, { typing: true });
    void updateTriggerMenu(val, cursorPos);
    if (hadDraft !== Boolean(val.trim())) sidebarView.render(store);
  },
  onCursorMove: (cursorPos) => {
    if (!store.activeKey) return;
    void updateTriggerMenu(store.drafts[store.activeKey] ?? '', cursorPos);
  },
  onComposerKeyDown: (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (store.trigger.open && store.trigger.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        store.trigger.index = (store.trigger.index + 1) % store.trigger.items.length;
        conversationView.renderTrigger(store);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        store.trigger.index = (store.trigger.index - 1 + store.trigger.items.length) % store.trigger.items.length;
        conversationView.renderTrigger(store);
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
      e.preventDefault();
      closeTriggerMenu();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat) void handleSend({ modified: e.ctrlKey || e.metaKey });
    }
  },
  onPickTrigger: (item) => pickTriggerItem(item),
  onSend: (modified = false) => void handleSend({ modified }),
  onToggleSendPopover: () => togglePopover('sendPopoverOpen'),
  onCancel: () => void handleCancel(),
  onControl: async (key, op, body) => {
    try {
      const result = await transport.control(key, op, body);
      if (result.snapshot) installSnapshot(result.snapshot);
      if (store.activeKey === key) renderAll();
    } catch (err) { setNotice('warn', err.code || '请重新检查会话'); }
  },
  onLookupPending: () => void handleLookupPending(),
  mediaReader,
  onPickFiles: () => pickFiles(store.activeKey),
  onToggleFileAttachment: toggleAttachment,
  onClearClaimedCommand: () => {
    store.claimedCommand = null;
    conversationView.render(store);
  },
  onMoreModels: (key,page) => void loadSessionModels(key,true,page),
  onSwitchModel: key => {
    if (key!==store.activeKey) return;
    closeAllPopovers();
    store.modelPopoverOpen=true;
    void loadSessionModels(key,true);
    conversationView.render(store);
    conversationRoot.querySelector('#model-selector-btn')?.focus({preventScroll:true});
  },
  onToggleModelPopover: (sessionKey, loadModels) => {
    if (!store.modelPopoverOpen && loadModels) void loadSessionModels(sessionKey, true);
    togglePopover('modelPopoverOpen');
  },
  onShowEfforts: showEfforts,
  onRequestSelectModel: (sessionKey, model, scopeEffect, effort, current) => {
    const choice = { sessionKey, model, scopeEffect, effort, current };
    const reasoningScope = store.sessions.get(sessionKey)?.capabilities?.operations?.['reasoning.select']?.scopes?.[0];
    if ((!current && scopeEffect === 'session_and_host_default') ||
        (effort && reasoningScope === 'session_and_host_default')) {
      store.pendingModelConfirm = choice;
      conversationView.render(store);
      conversationRoot.querySelector('#cancel-model-select-btn')?.focus({ preventScroll: true });
    } else {
      void confirmSelectModel(choice);
    }
  },
  onConfirmSelectModel: choice => void confirmSelectModel(choice),
  onCancelSelectModel: cancelModelConfirmation,
  onTogglePermissionsPopover: (sessionKey, supported) => {
    togglePopover('permissionsPopoverOpen');
    if (supported && store.permissionsPopoverOpen) void loadSessionPermissions(sessionKey, true);
  },
  onSelectPermission: (sessionKey, permItem) => void handleSelectPermission(sessionKey, permItem),
  onDismissNotice: () => setNotice(null, ''),
});

const diagnosticsDrawer = createDiagnosticsDrawer(diagnosticsRoot, {
  onClose: () => workbench.closeDiagnostics(),
  onSelectTab: tab => workbench.onSelectTab(tab),
  onLocate: target => workbench.locate(target),
  onPickFiles: () => pickFiles(null),
  onToggleFileAttachment: toggleAttachment,
  onSaveFileCopy: (resourceId) => handleSaveFileCopy(resourceId),
});

document.addEventListener('click', event => {
  if (!event.target.closest('.agent-dialog')) closeAllPopovers();
});
function dismissTransient() {
  const popover = document.querySelector(':popover-open');
  if (popover) {
    const opener = [...document.querySelectorAll('[popovertarget]')].find(button =>
      button.popoverTargetElement === popover || button.getAttribute('popovertarget') === popover.id);
    popover.hidePopover();
    opener?.focus({ preventScroll: true });
    return true;
  }
  const topDialog = document.querySelector('.media-dialog[open], .agent-dialog[open]');
  if (!topDialog && sidebarView.goBack()) return true;
  const dialog = topDialog || document.querySelector('dialog[open]');
  if (dialog) {
    if (dialog.requestClose) dialog.requestClose();
    else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    return true;
  }
  if (store.trigger.open) closeTriggerMenu();
  else if (store.pendingModelConfirm) cancelModelConfirmation();
  else if (store.modelPopoverOpen && store.effortModel) showEfforts(null);
  else {
    const trigger = store.modelPopoverOpen ? 'model-selector-btn'
      : store.permissionsPopoverOpen ? 'permissions-selector-btn'
      : store.sendPopoverOpen ? 'send-options-btn' : null;
    if (!trigger) return false;
    closeAllPopovers();
    document.getElementById(trigger)?.focus({ preventScroll: true });
  }
  return true;
}

function leaveSelection() {
  if (!store.selectingSession) return;
  // Invalidate only the pending selection. Already-submitted turns and their
  // receipts remain tied to the session that initiated them.
  store.selectionGen++;
  store.selectingSession = false;
  store.notice = null;
}

const workbench = createWorkbench({
  root: shellRoot, store, settings: settingsView, conversation: conversationView,
  sidebar: sidebarView, diagnostics: diagnosticsDrawer, render: renderAll,
  closeMenus: () => {
    document.querySelectorAll(':popover-open').forEach(panel => panel.hidePopover());
    closeAllPopovers();
    closeTriggerMenu();
  },
  visibility, followLink, dismissTransient, leaveSelection,
});

filePicker.addEventListener('change', (event) => {
  const key = pickerKey === undefined ? store.activeKey : pickerKey;
  pickerKey = undefined;
  if (event.target.files?.length) void handleFilesPicked([...event.target.files], key);
});

// --- SSE Event Stream via Thin Transport ---
const recovery = createSessionRecovery({
  store, transport, applyCatalog, activate: activateSession, render: renderAll, readLink,
  invalidate() {
    liveRefresh.reset();
    catalogRequest++;
    linkRevision++;
    mediaReader.clear();
    triggerReqId++;
  },
});

function followLink(screen) {
  const link = readLink();
  const revision = ++linkRevision;
  leaveSelection();
  if (store.notice === missingMessage) store.notice = null;
  workbench.resetPanels();
  store.narrowView = screen?.view || 'conversation';
  store.mainTab = screen?.tab || 'chat';
  closeAllPopovers();
  closeTriggerMenu();
  if (screen?.view === 'list' && !link && workbench.compact) {
    renderAll();
    store.saveActivePointer(store.sessions.get(store.activeKey));
    return;
  }
  if (activePath && link?.path === activePath && store.activeKey && store.bindingReady && !store.selectingSession) {
    renderAll();
    if (link.cursor) void locateLinkedMessage(link.cursor, null, revision);
    else conversationView.scrollToBottom();
    return;
  }
  activePath = null;
  catalogRequest++;
  void recovery.navigate();
}

let stopped = false;
function showShutdown() {
  if (stopped) return;
  stopped = true;
  events.close();
  recovery.disconnect();
  const message = document.createElement('p');
  message.className = 'empty-stage';
  message.textContent = '已请求退出 Rovewire，可以关闭此页面。';
  document.body.replaceChildren(message);
}

renderAll();
const events = transport.connectEvents({
  onOpen: () => void recovery.open(),
  onShutdown: showShutdown,
  onError: recovery.disconnect,
  onEvent: (type, msg) => {
    if (type === 'connections.changed') {
      updateConnections(msg);
      renderAll();
    } else if (type === 'status.changed') {
      const active = store.sessions.get(store.activeKey);
      const visible=id=>msg.connections?.directories?.some(d=>d.id===id&&!d.offline);
      if(msg.connections?.directories){
        for(const [key,s] of store.sessions)if(!visible(s.workspaceId))store.sessions.delete(key);
        if(!visible(store.newWorkspaceKey?.slice(6)))store.newWorkspaceKey='';
      }
      if (msg.connections && active && (msg.agents?.[active.host]?.hostRef !== active.hostRef ||
          msg.connections.directories&&!visible(active.workspaceId))) {
        store.activeKey = null;
        store.bindingReady = false;
        transport.subscribe(null);
      }
      void recovery.check().then(()=>{ if (msg.connections && store.bindingReady) return fetchCatalog(); });
    } else if (type === 'changed' && msg.binding_id === store.activeKey && !document.hidden) {
      liveRefresh.request();
    }
  },
});
