import { AgentConnectionStore, AgentConnectionsView, hostProblem } from '../../packages/ui/agent-connections.js';
import {
  canForkSession, externalLockedCopy, occupancyRetryNotice, reconcileHistory, sendMode,
} from '../../packages/ui/session-stream.js';
/**
 * Rovewire Local Multi-Agent Workbench — Thin Web Entry (apps/web/app.js).
 *
 * Connects the thin HTTP/SSE Transport (`packages/ui/transport.js`), decoupled Store
 * (`packages/ui/state.js`), and independent Views (`sidebar-view.js`,
 * `conversation-view.js`, `diagnostics-drawer.js`). Zero direct `fetch` or `EventSource`.
 */
import {
  beginSubmission, commandPrefix, createInteractionReplies, dismissSubmission, dispatchHostCommand, queueConfirmationValid,
  settleSubmission,
} from '../../packages/ui/session-actions.js';
import { createChangeReader } from '../../packages/ui/change-reader.js';
import { createMessageRecovery, submissionResult, uncertainSubmission } from '../../packages/ui/message-recovery.js';
import { createAcceptedMessages } from '../../packages/ui/accepted-message.js';
import { createCatalogPages } from '../../packages/ui/catalog-pages.js';
import { createComposerCandidates } from '../../packages/ui/composer-candidates.js';
import { createModePicker } from '../../packages/ui/execution-mode.js';
import { createHttpTransport } from '../../packages/ui/transport.js';
import { createSessionControls } from '../../packages/ui/session-controls.js';
import { createSessionSettings } from '../../packages/ui/session-settings.js';
import { createSessionReadback } from '../../packages/ui/session-readback.js';
import { createBackgroundTasks } from '../../packages/ui/background-tasks.js';
import { createRefreshQueue, onlyLiveText, retainsAccess, sameScope } from '../../packages/ui/session-refresh.js';
import { createCatalogOpen, createSessionRecovery, parseSessionLink, sessionPath } from '../../packages/ui/session-recovery.js';
import {
  AttachmentError, attachmentAccept, attachmentProblem, checkAttachments, createMediaReader, preflightFiles,
} from '../../packages/ui/attachments.js';
import { bindGlobalRipple } from '../../packages/ui/dom.js';
import { setThemePreference } from '../../packages/ui/theme.js';
import {
  activeSessionTitle, addedWorkspaceKey, canListSessionModels, createStore, firstDraftKey, firstMessageTarget,
  gatewayReady, getHostEntries, hasRemoteWorkspaceAccess, SESSION_CACHE_LIMIT,
  hasUserEcho, hostLabel, launchTarget,
  reconcileCancelNotice, resolveWorkspaceGroupKey, watchCatalogSelection, workspaceChoices,
} from '../../packages/ui/state.js';
import { createSettingsView } from '../../packages/ui/settings-view.js';
import { createSidebarView } from '../../packages/ui/sidebar-view.js';
import { createConversationView } from '../../packages/ui/conversation-view.js';
import { createWorkbench } from '../../packages/ui/workbench.js';
import { workspaceFilesProvider } from '../../packages/ui/workspace-view.js';
import { createDiagnosticsDrawer } from '../../packages/ui/diagnostics-drawer.js';

const STATIC_LOCAL_COMMANDS = [
  { id: 'clear-draft', label: '/clear-draft', description: '清空当前草稿' },
  { id: 'diag', label: '/diag', description: '打开或关闭连接与诊断' },
];

const transport = createHttpTransport();
const mediaReader = createMediaReader(transport);
const store = createStore();
const accepted = createAcceptedMessages();
const readback = createSessionReadback({ store, transport, install: installSnapshot, render: renderAll });
const backgroundTasks = createBackgroundTasks({ store, transport, render() {
  workbench.sync();
  diagnosticsDrawer.render(store);
} });
const messageRecovery = createMessageRecovery({
  store, accepted, transport, settle: settleMessage, remember: rememberAdmission, install: installSnapshot, render: renderAll,
});
const liveRefresh = createRefreshQueue(() => syncActiveSession({ fromStream: true }));
const connections = new AgentConnectionStore(transport, async () => {
  await recovery.check();
  await fetchCatalog();
});
const connectionView = new AgentConnectionsView(connections);
const modePicker = createModePicker({
  store, control: (key, body) => transport.control(key, 'modes', body),
  install(snapshot) {
    installSnapshot(snapshot);
    renderSidebarAndDrawer();
  },
  notify: setNotice, sync: () => syncActiveSession({ quiet: true }),
});

const shellRoot = document.querySelector('#app-shell');
const sidebarRoot = document.querySelector('#sidebar-root');
const settingsRoot = document.querySelector('#settings-root');
const conversationRoot = document.querySelector('#conversation-root');
const diagnosticsRoot = document.querySelector('#diagnostics-root');
const filePicker = document.querySelector('#file-picker');

const candidates = createComposerCandidates({
  store, transport, localCommands: getLocalCommands, render: () => conversationView.renderTrigger(store),
});
const { update: updateTriggerMenu, close: closeTriggerMenu } = candidates;
const changes = createChangeReader({ store, transport, render: renderConversationAndDrawer });
const catalogPages = createCatalogPages({ store, transport, commit: applyCatalog, render: renderCatalog });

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
// Browsers emit focus and visibilitychange in different orders when
// returning from another app. Reconcile once per actual foreground visit.
let leftWorkbench = false;
function onReturn() {
  if (!leftWorkbench || document.hidden) return;
  leftWorkbench = false;
  void catalogPages.refreshTitle();
}
window.addEventListener('blur', () => { leftWorkbench = true; });
window.addEventListener('focus', onReturn);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    leftWorkbench = true;
    store.flushDrafts();
    workbench.pauseTools();
    readback.disconnect();
    backgroundTasks.disconnect();
  }
  visibility();
  if (!document.hidden) {
    workbench.sync();
    diagnosticsDrawer.render(store);
    if (store.catalogError && !store.catalogRefreshing && store.bindingReady && store.sseConnected) void fetchCatalog();
    onReturn();
  }
  if (!document.hidden && store.activeKey && !readback.update({ foreground: true })) liveRefresh.request();
});
window.addEventListener('pagehide', () => store.flushDrafts());

function renderAll({ opening = false } = {}) {
  interactionReplies.reconcile();
  readback.update();
  messageRecovery.update();
  modePicker.validate();
  connectionView.sync(store.status);
  workbench.sync();
  visibility();
  sidebarView.render(store);
  settingsView.render(store);
  if (opening) conversationView.beginSelection(store);
  else conversationView.render(store);
  diagnosticsDrawer.render(store);
}

function renderSidebarAndDrawer() {
  workbench.sync();
  sidebarView.render(store);
  if (store.activeKey) conversationView.refreshSessionHint(store);
  if (store.settingsOpen) settingsView.render(store);
  diagnosticsDrawer.render(store);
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

function applyCatalog(catalog) {
  store.catalog = catalog;
  store.catalogError = false;
  if (store.workspaceNotice?.waitingForList) store.workspaceNotice = null;
  const dirs = workspaceChoices(catalog.workspaces);
  if (!dirs.some(dir => dir.key === store.newWorkspaceKey)) {
    const first = dirs.find((dir) => [...dir.byHost.values()].some(Boolean)) || dirs[0];
    store.newWorkspaceKey = first?.key || '';
  }
  renderCatalog();
}

function renderCatalog() {
  renderSidebarAndDrawer();
  if (!store.activeKey) conversationView.render(store);
}

function fetchCatalog() {
  return store.bindingReady ? catalogPages.refresh() : recovery.check();
}

// A lost response can hide a successful write. Refresh only the catalog and
// let the user choose the right conversation, never guess from a new title.
function uncertainSessionChange(host, text) {
  const warning = store.notice = { kind: 'warn', text };
  const instance = store.status?.instance;
  const generation = store.selectionGen;
  const before = store.catalog;
  const current = () => store.notice === warning && instance === store.status?.instance &&
    generation === store.selectionGen && store.bindingReady && store.sseConnected;
  if (!current()) return;
  void catalogPages.refresh().then(() => {
    if (!current() || store.catalogError || store.catalog === before || store.catalog?.hosts?.[host]?.state !== 'ready') return;
    warning.viewSessions = () => {
      if (current() && !store.settingsOpen) workbench.revealList();
    };
    renderAll();
  });
}

function ambiguousWrite(error) {
  return error.effect !== 'none' && (!error.code || error.effect === 'unknown' ||
    ['outcome_unknown', 'http_error', 'timeout'].includes(error.code));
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
  } catch {
    if (store.modelCatalog.get(sessionKey) !== loading) return;
    store.modelCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      models: page ? existing.models : [],
      failures: [],
      hasMore: Boolean(page),
      next: page,
      error: true,
    });
  }
  if (store.activeKey === sessionKey) conversationView.refreshModel(store);
}

async function loadSessionPermissions(sessionKey, force = false) {
  const ses = store.sessions.get(sessionKey);
  if (!ses || !store.bindingReady) return;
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
    const previous = ses.permissions?.current ?? existing?.data?.current;
    const changed = previous != null && val?.current != null && previous !== val.current;
    let data = val;
    if (changed) {
      // A list is not a new transcript. Mutating the old snapshot here would
      // conceal a scope change and retain earlier pages and file details.
      const { session } = await transport.getSnapshot(sessionKey);
      if (store.permissionsCatalog.get(sessionKey) !== loading) return;
      installSnapshot(session, { resetAccess: true });
      if (store.sessions.get(sessionKey) !== session) throw Error('会话已变化，请重新同步。');
      // Some hosts only expose the current preset in permission.list.
      if (session.permissions?.current != null) data = session.permissions;
    }
    store.permissionsCatalog.set(sessionKey, { loaded: true, loading: false, data, error: '' });
    if (changed && store.activeKey === sessionKey) return renderAll();
  } catch {
    if (store.permissionsCatalog.get(sessionKey) !== loading) return;
    store.permissionsCatalog.set(sessionKey, {
      loaded: true,
      loading: false,
      data: ses.permissions,
      error: true,
    });
  }
  if (store.activeKey === sessionKey) conversationView.render(store);
}

function reconcileOutgoing(session) {
  const send = store.outgoing.get(session.key);
  if (!send) return;
  if (send.acceptedScope && !accepted.matches(store.status, session, send.acceptedScope)) {
    store.outgoing.delete(session.key);
    accepted.discard(session.key, send.requestId);
  } else if (store.pendingRequests[session.key] === send
    ? session.rows?.some(row => row.kind === 'user' && row.clientMessageId === send.requestId)
    : hasUserEcho(session.rows || [], send)) {
    if (!dismissSubmission(store, accepted, session.key, send.requestId)) store.outgoing.delete(session.key);
  }
}

// Admission settles the request, not its execution. A host can return to
// idle without ever publishing a user row. Keep the text recoverable without
// blocking a new prompt or replaying a submitted message.
function rememberAdmission(key, send, submittedScope, attemptId) {
  if (send.queued || store.outgoing.get(key) !== send || !submittedScope) return;
  const session = store.sessions.get(key);
  if (!accepted.matches(store.status, session, submittedScope)) {
    store.outgoing.delete(key);
    return;
  }
  const copy = accepted.save(store.status, session, { ...send, attemptId });
  store.outgoing.set(key, copy ? { ...copy, files: send.files } : { ...send, acceptedScope: submittedScope, attemptId });
}

function clearChanges(key) {
  for (const id of store.changesCache.keys()) {
    if (id.startsWith(key + ':')) store.changesCache.delete(id);
  }
}

function retireSession(key, options) {
  interactionReplies.retire(key);
  sessionControls.retire(key);
  sessionSettings.retire(key);
  store.retireSnapshot(key, options);
}

function installSnapshot(session, { resetAccess = false } = {}) {
  if (!retainsAccess(session, store.status)) return;
  const current = store.sessions.get(session.key);
  // A slow snapshot must not roll back a more recent SSE commit.
  if (current && session.generation < current.generation) return;
  const accessChanged = resetAccess || !sameScope(current, session);
  if (accessChanged) {
    retireSession(session.key);
  } else if (current.cut && session.cut && BigInt(current.cut) > BigInt(session.cut)) {
    for (const field of ['rows', 'cut', 'next', 'hasMore', 'expandedHistory', 'drafts', 'live', 'liveTools', 'running', 'activeAttemptId', 'title']) {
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
  if (store.queueConfirm?.sessionKey === session.key && !queueConfirmationValid(store)) store.queueConfirm = null;
  if (current && session.key === store.activeKey && accessChanged) closeTriggerMenu();
  if (current?.persisted === false && session.persisted && session.key === store.activeKey) {
    void promoteSessionLink(session);
  }
  void catalogPages.observeSession(current, session);
  if (store.sessions.size > SESSION_CACHE_LIMIT) {
    const retired = [...store.sessions.keys()].find(k => k !== store.activeKey && k !== session.key);
    retireSession(retired, { evicted: true });
  }
  const pending = messageRecovery.pending(session);
  if (pending?.cut && !pending.queued && pending.mode !== 'command') store.outgoing.set(session.key, pending);
  else if (accessChanged && !pending && !store.outgoing.has(session.key)) {
    const copy = accepted.restore(store.status, session);
    if (copy) store.outgoing.set(session.key, copy);
  }
  reconcileOutgoing(session);
  store.notice = reconcileCancelNotice(store.notice, session);
  sessionControls.reconcile();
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
  if (!retainsAccess(session, store.status)) throw Error('工作区访问权限已变化，请重新打开会话。');
  liveRefresh.reset();
  installSnapshot(session);
  const keepEditor = !push && store.activeKey === session.key;
  if (!keepEditor) closeTriggerMenu();
  store.activeKey = session.key;
  if (push) store.mainTab = 'chat';
  store.narrowView = view;
  if (!keepEditor) store.claimedCommand = null;
  store.sendPopoverOpen = false;
  store.modelPopoverOpen = false;
  store.permissionsPopoverOpen = false;
  store.pendingModelConfirm = null;
  store.effortModel = null;
  store.queueConfirm = null;
  if (push) {
    store.newSessionDialogOpen = false;
    store.filterPopoverOpen = false;
  }
  store.saveActivePointer(session);
  renderAll();
  if (!push && store.mainTab !== 'chat' && !store.settingsOpen && !store.newSessionDialogOpen &&
      !store.filterPopoverOpen && (!workbench.compact || view === 'conversation') && document.activeElement === document.body) {
    conversationRoot.querySelector('.conversation-tabs [aria-selected="true"]')?.focus({ preventScroll: true });
  }
  void updateSessionLink(session, push, tab);
  if (session.mode === 'continue' && canListSessionModels(session) &&
      (!session.deviceId || hasRemoteWorkspaceAccess(session,store.status))) void loadSessionModels(session.key);
}

async function selectSession(host, action, request, tab) {
  if (!store.sseConnected || !gatewayReady(store.status) || !store.catalog) return;
  recovery.select();
  sessionSettings.retire();
  const gen = ++store.selectionGen;
  const opening = action === '打开';
  const selection = opening && watchCatalogSelection(store, retireSession);
  store.selectingSession = true;
  workbench.resetPanels();
  closeAllPopovers();
  store.notice = { kind: 'info', text: `正在${action} ${hostLabel(host, store.status)} 会话…` };
  // A completed bind should not keep a long-lived timeout signal per click.
  const controller = opening ? new AbortController() : null;
  const timeout = opening ? setTimeout(() => controller.abort(), 150_000) : undefined;
  const slow = opening ? setTimeout(() => {
    if (gen !== store.selectionGen) return;
    store.notice = { kind: 'info', text: '正在读取会话历史。长对话或 WSL 目录可能需要更久，请稍候…' };
    renderAll();
  }, 4000) : undefined;
  try {
    const result = request(controller?.signal);
    renderAll({ opening });
    const { session } = await result;
    if (gen !== store.selectionGen) return;
    if (!session?.key) throw new Error('会话不可用');
    if (selection) selection.restoreDraft(session);
    store.selectingSession = false;
    store.notice = null;
    activateSession(session, 'conversation', true, tab);
    void fetchCatalog();
    return session;
  } catch (err) {
    if (gen !== store.selectionGen) return;
    if (selection && err.staleSnapshotKey) {
      await selection.recheck(err.staleSnapshotKey, fetchCatalog);
      if (gen !== store.selectionGen) return;
    }
    store.selectingSession = false;
    // The previously active session may have finished while its refresh was suspended.
    if (store.activeKey) liveRefresh.request();
    const timedOut = controller?.signal.aborted || err.code === 'timeout';
    const unknown = timedOut || ambiguousWrite(err);
    if (opening && unknown) {
      store.notice = {
        kind: 'warn',
        text: timedOut ? '读取会话超时，可以重试。' : '尚未读到会话内容，可以重试。',
        retry: () => {
          if (gen === store.selectionGen) return selectSession(host, action, request, tab);
        },
      };
    } else if (err.created) {
      uncertainSessionChange(host, '会话已创建，首条消息未发送，草稿已保留。');
    } else if (unknown) {
      uncertainSessionChange(host, '暂时无法确认新会话是否已创建。');
    } else {
      store.notice = { kind: 'error', text: hostProblem(err.code, err.message) };
    }
    renderAll();
  } finally {
    clearTimeout(slow);
    clearTimeout(timeout);
  }
}

async function updateWorkspaces(input) {
  if (store.status?.connections || store.updatingWorkspaces || store.selectingSession) return;
  store.updatingWorkspaces = true;
  const host = input.host;
  const instance = store.status?.instance;
  store.workspaceNotice = { host, kind: 'info', text: '正在保存工作区设置…' };
  renderAll();
  try {
    const result = await transport.updateWorkspaces(input);
    if (instance !== store.status?.instance) return;
    if (typeof result?.deferred !== 'boolean') throw new Error('Missing workspace receipt');
    if (!result.deferred && store.bindingReady) await catalogPages.refresh();
    if (instance !== store.status?.instance) return;
    if (input.path && !result.deferred && !store.catalogError) {
      const key = addedWorkspaceKey(input.path, store.catalog?.workspaces);
      if (key) store.newWorkspaceKey = key;
    }
    const text = result.deferred ? '已保存，下次启动工作台时应用。'
      : store.catalogError ? '设置已保存，工作区暂时无法显示。'
      : input.path ? '工作目录已更新。' : '历史导入范围已更新。';
    store.workspaceNotice = { host, kind: 'info', text, saved: true };
  } catch (error) {
    if (instance !== store.status?.instance) return;
    if (ambiguousWrite(error) && store.bindingReady && store.sseConnected) await catalogPages.refresh();
    if (instance !== store.status?.instance) return;
    const text = error.code === 'session_busy' ? '工作台正忙，请稍后重试。'
      : ambiguousWrite(error) ? '暂时无法确认设置是否已保存。' : hostProblem(error.code, error.message);
    store.workspaceNotice = { host, kind: 'error', text };
  } finally {
    store.updatingWorkspaces = false;
    renderAll();
  }
}

function updateConnections(data) {
  if (!data || !store.status) return;
  checkAccess(recovery.observeAccess({ connections: data }));
  connections.update(data);
}

function checkAccess(status) {
  if (status?.instance) accepted.prune(status);
  let removed = false;
  for (const [key, session] of store.sessions) {
    if (retainsAccess(session, status)) continue;
    retireSession(key);
    if (key === store.activeKey) removed = true;
  }
  if (removed) {
    liveRefresh.reset();
    store.forgetActivePointer(store.activeKey);
    store.selectionGen++;
    linkRevision++;
    activePath = null;
    store.activeKey = null;
    store.selectingSession = false;
    store.mainTab = 'chat';
    store.narrowView = 'list';
    store.claimedCommand = store.queueConfirm = store.notice = null;
    closeTriggerMenu();
    void transport.subscribe(null);
    const url = new URL(location.href);
    url.hash = '';
    url.searchParams.delete('turn');
    workbench.link(url, false);
  }
  catalogPages.checkAccess(status);
  if (removed) renderAll();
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
  let saved = false;
  try {
    const result = await transport.connections(action, id);
    if (store.status?.instance !== status.instance) return;
    saved = true;
    updateConnections(result.connections);
    await recovery.check();
    await fetchCatalog();
    if (store.status?.instance !== status.instance) return;
    if (store.catalogError) {
      store.workspaceNotice = { kind: 'info', waitingForList: true, text: '工作区设置已保存，列表暂时无法显示。' };
      // Retry only the read. A second folder change could prompt again or
      // remove an unrelated replacement while a connection is recovering.
      if (store.bindingReady && store.sseConnected && !store.catalogRefreshing) void catalogPages.refresh();
      return;
    }
    if (action === 'workspace' && result.workspaceId) {
      const entry = store.catalog?.workspaces?.find(ws => ws.workspaceId === result.workspaceId);
      if (entry) store.newWorkspaceKey = resolveWorkspaceGroupKey(entry.workspaceId, entry.host, store.catalog.workspaces)?.key;
      else store.workspaceNotice = { kind: 'warn', text: '已选择目录，等待 Agent 提供工作区。' };
    }
  } catch (error) {
    if (error.code !== 'cancelled' && store.status?.instance === status.instance) {
      store.workspaceNotice = saved
        ? { kind: 'info', waitingForList: true, text: '工作区设置已保存，列表暂时无法显示。' }
        : { kind: 'error', text: ambiguousWrite(error) ? '暂时无法确认工作区设置是否已保存。' : hostProblem(error.code, error.message) };
      if (saved || ambiguousWrite(error)) void recovery.check().then(fetchCatalog);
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
      if (store.activeKey) liveRefresh.request();
      renderAll();
    }
  }

  // Never deliver a draft to another agent, an earlier selection or a
  // replacement binding. A failed create leaves the original draft intact.
  if (!current() || (fromDialog && !store.newSessionDialogOpen) || store.initialDrafts.get(key) !== text) return;
  const session = await selectSession(host, '新建', async () => {
    const result = await transport.createSession({ host, workspaceId });
    const created = result.session;
    const verified = created?.key && created.host === host && created.hostRef === entry.hostRef &&
      created.workspaceId === workspaceId;
    if (!verified || created.mode !== 'continue' || created.running ||
        sendMode(created) !== 'start' || store.drafts[created.key] || store.pendingRequests[created.key] ||
        store.selectedFiles[created.key]?.length || store.initialDrafts.get(key) !== text ||
        firstDraftKey(store.status, entry) !== key || !firstMessageTarget(store, entry, workspaceId)) {
      throw Object.assign(Error('first_message_not_sent'), { created: Boolean(verified) });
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
  return selectSession(item.host, '打开', createCatalogOpen(store, transport, item), tab);
}

async function syncActiveSession({ occupancyRetry = false, fromStream = false, quiet = false } = {}) {
  if (!store.activeKey || !store.bindingReady || store.selectingSession) return null;
  const key = store.activeKey;
  const active = store.sessions.get(key);
  if (active?.deviceId && !hasRemoteWorkspaceAccess(active,store.status)) return null;
  const gen = store.selectionGen;
  try {
    const res = await transport.getSnapshot(key);
    if (gen !== store.selectionGen || store.activeKey !== key) return null;
    const previous = store.sessions.get(key);
    const outgoing = store.outgoing.get(key);
    const notice = store.notice;
    installSnapshot(res.session);
    readback.update();
    if (fromStream && outgoing === store.outgoing.get(key) && notice === store.notice &&
        onlyLiveText(previous, store.sessions.get(key))) {
      conversationView.renderLive(store);
      return res.session;
    }
    if (!fromStream && !quiet) clearChanges(key);
    renderAll();
    if (occupancyRetry) {
      const current = store.sessions.get(key);
      if (current) {
        const notice = occupancyRetryNotice(current);
        setNotice(notice.kind, notice.text);
      }
    }
    return store.sessions.get(key) ?? null;
  } catch (err) {
    if (gen !== store.selectionGen || store.activeKey !== key) return null;
    if (err.code === 'stale_binding') { void recovery.open(true); return null; }
    if (!quiet && !fromStream) setNotice('error', '暂时无法获取最新消息。');
    return null;
  }
}

const forkingSessions = new Set();

function forkCatalogEntry(session) {
  return {
    host: session.host, hostRef: session.hostRef, workspaceId: session.workspaceId,
    ...(session.deviceId && {deviceId:session.deviceId,deviceName:session.deviceName,
      agentId:session.agentId,shareId:session.shareId}),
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
    if (!forked.forkedFrom) forked.forkedFrom = { title: activeSessionTitle(source, store) };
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
    if (store.activeKey === sourceKey && store.selectionGen === generation) {
      if (ambiguousWrite(err)) {
        uncertainSessionChange(source.host, '暂时无法确认是否已分叉。草稿仍在原会话。');
      } else {
        setNotice('error', hostProblem(err.code, err.message) + '草稿仍在原会话。');
      }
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
    if (res.cut != null && res.cut !== request.through) throw Object.assign(Error(), { code: 'stale_cursor' });
    if (res.hasMore && (!res.next || res.next === request.before)) throw Object.assign(Error(), { code: 'stale_cursor' });
    const existingCursors = new Set(active.rows.map(r => r.cursor));
    const older = (res.rows || []).filter((r) => !existingCursors.has(r.cursor));
    active.rows = older.concat(active.rows);
    active.expandedHistory = true;
    active.hasMore = res.hasMore;
    active.next = res.next;
    return true;
  } catch (err) {
    if (!current()) return;
    if (!request.retried && ['stale_cursor', 'stale_revision', 'conflict'].includes(err.code)) {
      request.retried = true;
      await syncActiveSession({ quiet: true });
      if (current()) return await readOlderHistory(session, request);
    }
    if (current()) setNotice('error', '暂时无法加载更早的消息。');
  } finally {
    if (store.loadingHistory === request) {
      store.loadingHistory = null;
      if (store.activeKey === key) renderConversationAndDrawer();
    }
  }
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
  if (cmd.id === 'sync') return syncActiveSession({ quiet: true });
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
  if (session.deviceId && !hasRemoteWorkspaceAccess(session,store.status)) {
    return setNotice('warn','设备已离线，草稿已保留。');
  }
  if (session.occupancy === 'external_locked') return setNotice('warn', externalLockedCopy.blockedSend);
  const raw = store.drafts[session.key] ?? '';
  const trimmed = raw.trim();
  const files = store.selectedFiles[session.key] || [];
  const attachments = selectedAttachments(files);

  if (store.pendingRequests[session.key]) return;
  if (store.uploading && store.uploadKey === session.key) return setNotice('warn', '正在添加附件，请稍候。');
  if (files.length && (store.claimedCommand || trimmed.startsWith('/'))) {
    return setNotice('warn', '命令不能带附件，请先移除附件。');
  }
  try {
    checkAttachments(session, attachments);
  } catch (err) {
    return setNotice('warn', attachmentProblem(err));
  }

  if (!store.claimedCommand && !trimmed) {
    if (files.length) setNotice('info', '请为附件加一段文字说明。');
    return;
  }

  if (store.claimedCommand || trimmed.startsWith('/')) {
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const id = store.claimedCommand?.id || match?.[1] || '';
    // Keep the old local command local without advertising a manual recovery step.
    const local = !store.claimedCommand && (id === 'sync' ? { id } : getLocalCommands().find(cmd => cmd.id === id));
    if (local) {
      store.saveDraft(session.key, '');
      closeTriggerMenu();
      return runLocalCommand(local);
    }
    return dispatchHostCommand({
      session, store, transport, id, args: (match?.[2] || '').trim(), notify: setNotice,
      submit(target, payload) {
        closeTriggerMenu();
        return messageRecovery.submitCommand(target, payload);
      },
    });
  }

  // Paused queue guard & explicit confirmation before sending
  if (session.queueRevision && !session.running) {
    if (session.queueStatus === 'unknown') {
      await syncActiveSession({ quiet: true });
      if (store.activeKey === session.key && !store.selectingSession && store.sessions.get(session.key)?.queueStatus === 'unknown') {
        setNotice('warn', '排队消息暂不可用，草稿已保留。');
      }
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

  // Normal message submit
  const key = session.key;
  if (store.sending.has(key) || session.mode === 'read') return;
  store.queueConfirm = null;
  const reqId = crypto.randomUUID();
  const mode = sendMode(session, modified);
  if (modified && !mode && session.runningEnterMode === 'steer')
    return setNotice('warn', '当前无法排队。请在任务运行时排队，草稿已保留。');
  if (modified && session.running && !mode) return setNotice('warn', '当前会话不支持插话，草稿已保留。');
  if (!mode) return setNotice('warn', '当前无法发送，草稿已保留。');

  const send = { requestId: reqId, text: raw, files, fileKinds: attachments.map(item => item.kind),
    cut: session.cut, at: Date.now(), queued: session.running, mode };
  const submittedScope = accepted.scope(store.status, session);
  if (!submittedScope) return setNotice('warn', '当前会话暂不可用，草稿已保留。');
  send.submittedScope = submittedScope;
  beginSubmission(store, key, send);
  closeTriggerMenu();
  store.sendPopoverOpen = false;
  store.notice = send.queued && mode !== 'steer' ? { kind: 'info', text: '正在发送…', delivery: reqId } : null;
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
    if (store.pendingRequests[key] !== send) return;
    const result = submissionResult(res, send);
    if (result === 'pending' || result === 'unsent') {
      throw Object.assign(Error(), { effect: result === 'pending' ? 'unknown' : 'none' });
    }
    if (result === 'failed-after-submit') send.executionFailed = true;
  } catch (err) {
    if (store.pendingRequests[key] !== send) return;
    store.sending.delete(key);
    if (uncertainSubmission(err)) {
      if (store.activeKey === key && !store.selectingSession && store.notice?.delivery === reqId) {
        store.notice = { kind: 'info', text: '正在确认消息是否送达…', delivery: reqId };
      }
      messageRecovery.update();
      if (store.activeKey === key) renderConversationAndDrawer();
      return;
    }
    const restored = settleMessage(key, send, 'unsent', submittedScope);
    if (!restored || store.activeKey !== key || store.selectingSession) return;
    if (err.code === 'external_locked' || err.code === 'session_busy') {
      await syncActiveSession();
      if (store.activeKey !== key) return;
      const current = store.sessions.get(key);
      if (err.code === 'external_locked' || current?.occupancy === 'external_locked') {
        setNotice('warn', externalLockedCopy.blockedSend);
      } else if (restored === 'separate') {
        setNotice('warn', '会话正在运行，未发送的消息保留在对话中。');
      } else {
        setNotice('warn', current?.running && sendMode(current)
          ? '会话正在运行，草稿已保留。请按当前发送方式再发一次。'
          : '暂时无法继续会话，草稿已保留。');
      }
      renderAll();
      return;
    }
    if (err.code === 'stale_revision') {
      await syncActiveSession();
      if (store.activeKey !== key) return;
      const refreshed = store.sessions.get(session.key);
      if (restored === 'draft' && refreshed?.queueRevision && !refreshed.running && refreshed.queue?.length) {
        store.queueConfirm = {
          sessionKey: refreshed.key,
          text: raw,
          files: [...files],
          queueCount: refreshed.queue.length,
          queueRevision: refreshed.queueRevision,
        };
        if (!queueConfirmationValid(store)) store.queueConfirm = null;
      }
      setNotice('warn', restored === 'separate' ? '会话已更新，未发送的消息保留在对话中。'
        : '会话已更新，草稿已保留。请查看新消息后再发送。');
      renderAll();
      return;
    }
    const retained = restored === 'separate' ? '原消息保留在对话中' : files.length ? '草稿和附件已保留' : '草稿已保留';
    if (err.code === 'backpressure') return setNotice('warn', '工作台正忙，' + retained + '。请稍后发送。');
    setNotice('error', '发送失败，' + retained + '。');
    return;
  }
  store.sending.delete(key);
  if (!settleMessage(key, send, 'submitted', submittedScope)) return;
  const current = store.sessions.get(key);
  if (res.snapshot && sameScope(session, res.snapshot)) installSnapshot(res.snapshot);
  else if (!res.snapshot && current && !send.settled && !send.executionFailed) {
    current.running = true;
    if (res.activeAttemptId) current.activeAttemptId = res.activeAttemptId;
  }
  rememberAdmission(key, send, submittedScope, res.activeAttemptId ?? res.result?.receipt?.attempt_id);
  messageRecovery.update();
  if (store.activeKey === key) {
    store.notice = send.queued && send.executionFailed ? { kind: 'warn', text: '消息已送达，但执行失败。' } : null;
    renderConversationAndDrawer();
  }
  sidebarView.render(store);
}

function settleMessage(key, send, result, scope) {
  const editing = result === 'unsent' && (pickerKey === key ||
    (store.activeKey === key && Boolean(conversationView.getTextarea()?.value)));
  const outcome = settleSubmission(store, accepted, key, send, result, { scope, editing });
  if (!outcome && store.activeKey === key && !store.selectingSession) renderAll();
  else if (result === 'unsent') sidebarView.render(store);
  return outcome;
}

const sessionControls = createSessionControls({
  store, transport, install: installSnapshot, render: renderAll, notify: setNotice,
  sync: async (key, signal) => (await transport.getSnapshot(key, signal)).session,
});

const interactionReplies = createInteractionReplies({
  store, transport, install: installSnapshot, render: renderAll, sync: () => syncActiveSession({ quiet: true }),
});

function handleRespondInteraction(key, item, payload, triggerBtn) {
  const card = triggerBtn?.closest?.('.interaction-card');
  if (!card?.isConnected || card.inert) return;
  void interactionReplies.respond(key, item, payload);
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

const sessionSettings = createSessionSettings({
  store, transport, install: installSnapshot, render: renderAll, notify: setNotice, closeMenus: closeAllPopovers,
});
const { confirmSelectModel, handleSelectPermission } = sessionSettings;

function pickTriggerItem(item) {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || !store.bindingReady || store.selectingSession || !store.trigger.open ||
      !store.trigger.items.includes(item)) return;

  if (store.trigger.kind === 'slash') {
    if (item.group === 'local') {
      store.saveDraft(session.key, '');
      closeTriggerMenu();
      conversationView.render(store);
      void runLocalCommand(item);
      return;
    }
    store.queueConfirm = null;
    store.claimedCommand = { id: item.id, description: item.description };
    store.saveDraft(session.key, commandPrefix(store.claimedCommand));
    closeTriggerMenu();
    conversationView.render(store);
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
    if (store.queueConfirm?.sessionKey === key) store.queueConfirm = null;
    store.saveFiles();
    store.deliveryStatus = '';
  } catch (err) {
    store.deliveryStatus = attachmentProblem(err);
  }
  renderAll();
}

async function handleFilesPicked(files, key) {
  if (key && key === store.activeKey) {
    clearSuccess();
    store.queueConfirm = null;
  }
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
  let step = 'read';
  renderAll();
  try {
    if (key && !session) throw new AttachmentError('会话已失效，请重新打开会话。');
    await preflightFiles(files, session, selectedAttachments(store.selectedFiles[key] || []));
    for (const file of files) {
      step = 'read';
      report('info', `正在添加 ${file.name}…`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
      const blocks = [];
      for (let n = 0; n < bytes.length; n += 24576) {
        blocks.push(btoa(String.fromCharCode(...bytes.subarray(n, n + 24576))));
      }
      if (!store.sseConnected || !gatewayReady(store.status) || store.status.instance !== instance) {
        throw new AttachmentError('连接已中断，请在恢复后重新选择文件。');
      }
      step = 'upload';
      const meta = await transport.deliverFile({
        name: file.name,
        transfer_id: crypto.randomUUID(),
        sha256,
        data: blocks.join(''),
      });
      if (!store.sseConnected || store.status?.instance !== instance) {
        throw new AttachmentError('连接已更改，请重新选择文件。');
      }
      if (!meta.resource_id || meta.sha256 !== sha256 || Number(meta.bytes) !== bytes.length) {
        throw new AttachmentError('文件内容不完整，未添加到会话。');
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
            throw new AttachmentError(`${file.name} 已存入收发箱，未附加到会话。${attachmentProblem(err)}`);
          }
          store.selectedFiles[key] = [...cur, meta.resource_id];
        }
      }
      store.saveFiles();
      store.deliveryStatus = '';
      if (file !== files.at(-1)) renderConversationAndDrawer();
    }
  } catch (err) {
    report('error', attachmentProblem(err, step));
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
    store.deliveryStatus = attachmentProblem(err, 'save');
    if (!store.diagnosticsOpen || store.diagnosticsTab !== 'files') setNotice('error', store.deliveryStatus);
  }
  diagnosticsDrawer.render(store);
}

// --- View Wiring ---
const settingsActions = {
  onConnections: opener => workbench.openSettings(
    store.newSessionDialogOpen ? document.getElementById('new-session-btn') : opener, 'agents'),
  onThemeChange: pref => {
    store.theme = setThemePreference(pref);
    renderSidebarAndDrawer();
  },
};
const settingsView = createSettingsView(settingsRoot, {
  ...settingsActions,
  onPairing: input => transport.pairing(input),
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
    } catch { return '退出失败，请检查本机服务后重试。'; }
  },
});

const sidebarView = createSidebarView(sidebarRoot, {
  ...settingsActions,
  onOpenSettings: () => workbench.openSettings(document.getElementById('quick-settings-btn')),
  onSettingsDiagnostics: () => {
    workbench.openSettings(document.getElementById('quick-settings-btn'));
    toggleDiagnostics('overview', 'sidebar-diag-btn');
  },
  onToggleSidebar: () => workbench.toggleSidebar(),
  onReturnFocus: restoreWorkbenchFocus,
  onSelectSession: (item, tab) => void openCatalogSession(item, tab),
  onShowCurrent: () => {
    workbench.showCurrent();
    liveRefresh.request();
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
  onLoadMore: (hostKey, nextToken) => void catalogPages.more(hostKey, nextToken),
  onToggleSettings: event => workbench.openSettings(event.currentTarget),
  onToggleDiagnostics: toggleDiagnostics,
});

const conversationView = createConversationView(conversationRoot, {
  readback,
  onOpenModes: modePicker.open,
  onConnections: settingsActions.onConnections,
  onBackToList: () => workbench.showList(),
  onOpenSettings: () => workbench.openSettings(document.getElementById('chat-more-btn')),
  onWorkspaces: updateWorkspaces,
  onDirectory: changeDirectory,
  onPickWorkspace: startWithFolder,
  onCreateSession: (host, wsId) => void createSession(host, wsId),
  onRefresh: () => void fetchCatalog(),
  sessionControls,
  onDismissAdmission(key, requestId) {
    if (store.activeKey !== key || store.selectingSession || !dismissSubmission(store, accepted, key, requestId)) return;
    const focused = document.activeElement?.matches('.admission-actions button:focus-visible');
    renderConversationAndDrawer();
    if (focused) document.getElementById('chat-more-btn')?.focus({ preventScroll: true });
  },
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
  onToggleWorkPanel: () => workbench.toggleWork(),
  onToggleGroupSteps: (groupKey, shouldExpand) => {
    store.expandedGroups.set(groupKey, shouldExpand);
  },
  onToggleStep: (stepKey, shouldExpand) => {
    store.expandedSteps.set(stepKey, shouldExpand);
  },
  onFetchChangesSummary: (sessionKey, seq) => void changes.loadSummary(sessionKey, seq),
  onToggleChangesCard: (changeKey, shouldOpen) => {
    store.expandedChanges.set(changeKey, shouldOpen);
  },
  onToggleChangeFileDiff: (sessionKey, seq, index, shouldOpen) => void changes.toggleDiff(sessionKey, seq, index, shouldOpen),
  onQueueAction: sessionControls.queue,
  onConfirmQueueSend: () => {
    const qc = store.queueConfirm;
    if (!queueConfirmationValid(store)) {
      store.queueConfirm = null;
      setNotice('warn', '草稿或队列已变化，请核对后重新发送。');
      return;
    }
    void handleSend({ confirmedQueue: true, queueRevision: qc.queueRevision });
  },
  onCancelQueueSend: () => {
    store.queueConfirm = null;
    conversationView.render(store);
  },
  interactionReplies,
  onRespondInteraction: handleRespondInteraction,
  onInputDraft: (val, cursorPos) => {
    if (!store.activeKey) return;
    clearSuccess();
    const hadDraft = Boolean(store.drafts[store.activeKey]?.trim());
    const draft = commandPrefix(store.claimedCommand) + val;
    store.saveDraft(store.activeKey, draft, { typing: true });
    if (store.queueConfirm) {
      store.queueConfirm = null;
      conversationView.render(store);
    }
    void updateTriggerMenu(val, cursorPos);
    if (hadDraft !== Boolean(draft.trim())) sidebarView.render(store);
  },
  onCursorMove: (cursorPos) => {
    if (!store.activeKey) return;
    void updateTriggerMenu(store.drafts[store.activeKey] ?? '', cursorPos);
  },
  onComposerKeyDown: (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Tab' && e.shiftKey) {
      closeTriggerMenu();
      return;
    }
    if (candidates.pending && ['Enter', 'Tab'].includes(e.key) && !e.shiftKey) {
      e.preventDefault();
      return;
    }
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
      if (!e.shiftKey && (e.key === 'Tab' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey))) {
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
    if (e.key === 'Escape' && (store.trigger.open || candidates.pending)) {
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
  onDismissCandidates: closeTriggerMenu,
  onSend: (modified = false) => void handleSend({ modified }),
  onToggleSendPopover: () => togglePopover('sendPopoverOpen'),
  onCancel: sessionControls.cancel,
  onControl: sessionControls.control,
  mediaReader,
  onPickFiles: () => pickFiles(store.activeKey),
  onToggleFileAttachment: toggleAttachment,
  onClearClaimedCommand: () => {
    const key = store.activeKey;
    store.saveDraft(key, conversationView.getTextarea()?.value ?? '');
    store.claimedCommand = null;
    if (store.notice?.kind === 'info') store.notice = null;
    conversationView.render(store);
    sidebarView.render(store);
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
    const choice = { sessionKey, model, scopeEffect, effort, current, expected: store.sessions.get(sessionKey) };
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
  onToggleWorkPanel: () => workbench.toggleWork(),
  onSelectTab: tab => workbench.onSelectTab(tab),
  onLocate: target => workbench.locate(target),
  onPickFiles: () => pickFiles(null),
  onToggleFileAttachment: toggleAttachment,
  onSaveFileCopy: (resourceId) => handleSaveFileCopy(resourceId),
});

function dismissOutsideCandidates(event) {
  if ((store.trigger.open || candidates.pending) &&
      !event.target.closest('#composer-input, #composer-candidates')) closeTriggerMenu();
}
document.addEventListener('pointerdown', dismissOutsideCandidates, true);
document.addEventListener('focusin', dismissOutsideCandidates);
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
  if (conversationView.backFromLauncher()) return true;
  if (store.trigger.open || candidates.pending) closeTriggerMenu();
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
  if (store.activeKey) liveRefresh.request();
}

const workbench = createWorkbench({
  root: shellRoot, store, settings: settingsView, conversation: conversationView,
  providers: [workspaceFilesProvider(transport)],
  sidebar: sidebarView, diagnostics: diagnosticsDrawer, render: renderAll,
  closeMenus: () => {
    document.querySelectorAll(':popover-open').forEach(panel => panel.hidePopover());
    closeAllPopovers();
    closeTriggerMenu();
  },
  visibility, followLink, dismissTransient, leaveSelection,
  updateTasks: backgroundTasks.update,
});

filePicker.addEventListener('cancel', () => { pickerKey = undefined; });
filePicker.addEventListener('change', (event) => {
  const key = pickerKey === undefined ? store.activeKey : pickerKey;
  pickerKey = undefined;
  if (event.target.files?.length) void handleFilesPicked([...event.target.files], key);
});

// --- SSE Event Stream via Thin Transport ---
const recovery = createSessionRecovery({
  refreshCatalog: catalogPages.refresh,
  store, transport, applyCatalog: catalogPages.replace, activate: activateSession, render: renderAll, readLink,
  invalidate() {
    readback.disconnect();
    sessionControls.retire();
    sessionSettings.retire();
    backgroundTasks.disconnect();
    liveRefresh.reset();
    catalogPages.invalidate();
    linkRevision++;
    mediaReader.clear();
    closeTriggerMenu();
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
  catalogPages.invalidate();
  void recovery.navigate(screen?.view);
}

let stopped = false;
function showShutdown() {
  if (stopped) return;
  stopped = true;
  workbench.resetPanels();
  interactionReplies.retire();
  sessionControls.retire();
  sessionSettings.retire();
  backgroundTasks.disconnect();
  readback.disconnect();
  messageRecovery.disconnect();
  accepted.clear();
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
    } else if (type === 'catalog.changed' && store.bindingReady) {
      void fetchCatalog();
    } else if (type === 'status.changed') {
      const active = store.sessions.get(store.activeKey);
      const resumed = active?.deviceId && !hasRemoteWorkspaceAccess(active,store.status) &&
        hasRemoteWorkspaceAccess(active,msg);
      checkAccess(recovery.observeAccess(msg));
      void recovery.check().then(async()=>{
        if ((msg.connections || msg.lan) && store.bindingReady) await fetchCatalog();
        if (resumed && store.activeKey === active.key) await syncActiveSession({quiet:true});
      });
    } else if (type === 'changed' && msg.binding_id === store.activeKey && !document.hidden) {
      liveRefresh.request();
    }
  },
});
