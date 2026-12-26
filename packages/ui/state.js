import { occupancyLabels, featureEnabled } from './session-stream.js';
/**
 * Decoupled State Store, Dynamic Host Helpers & Path-Safe Workspace Grouping.
 */
import { loadStorageJson, saveStorageJson } from './dom.js';
import { getThemePreference } from './theme.js';

export const STORAGE_KEYS = {
  ACTIVE: 'rw_local_active_session_v2',
  PENDING_REQ: 'rw_local_pending_req_v2',
  DRAFTS: 'rw_local_drafts_v2',
  DELIVERIES: 'rw_deliveries',
  SELECTED_FILES: 'rw_selected',
};

const UUID_OR_HASH_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;
const remoteHost = /^lan-[\w-]{16}-(.+)$/;

export function isRemoteHost(host) {
  return typeof host === 'string' && remoteHost.test(host);
}

export function readableName(name, ...ids) {
  const value = typeof name === 'string' ? name.trim() : '';
  return value && !ids.includes(value) && !UUID_OR_HASH_RE.test(value) && !isRemoteHost(value) ? value : '';
}

function workspaceIdentifier(value) {
  return UUID_OR_HASH_RE.test(value) || /^local-[a-z0-9_-]+$/i.test(value);
}

// Status can change before the next catalog. A replacement peer must not
// supply its name or connection state to an older cached conversation.
export function sessionDevice(row, status) {
  const { local, peer } = status?.lan ?? {};
  const agent = (status?.agents ?? status?.hosts)?.[row?.host];
  const id = row?.deviceId || agent?.deviceId;
  const remote = Boolean((id && id !== local?.id) || isRemoteHost(row?.host));
  const device = remote ? (id && id === peer?.id ? peer : null) : local;
  const name = readableName(device?.name, id || local?.id) || readableName(row?.deviceName, id) ||
    (agent?.deviceId === id && readableName(agent?.deviceName, id)) || (remote ? '远端设备' : '本机');
  const offline = Boolean(row?.offline || agent?.offline || (remote && status && device?.state !== 'connected'));
  return { remote, name, offline };
}

function controlsAgent(peer, agent) {
  return peer?.role === 'controller' && peer.id && peer.id === agent?.deviceId &&
    Array.isArray(peer.workspaces) && Array.isArray(agent.shares);
}

function sharedWorkspaces(agent, peer) {
  if (!controlsAgent(peer, agent)) return [];
  const granted = new Set(peer.workspaces.map(row => row.id));
  // The launcher's selection can outlive an in-place grant refresh.
  return agent.shares.filter(row => row.workspaceId && row.shareId && granted.has(row.shareId))
    .map(({ workspaceId, shareId }) => ({ workspaceId, shareId }));
}

function matchingShare(row, agent) {
  if (!row.workspaceId || !agent?.hostRef || !agent.agentId || !Array.isArray(agent.shares) ||
      row.hostRef !== agent.hostRef || (row.deviceId && row.deviceId !== agent.deviceId) ||
      (row.agentId && row.agentId !== agent.agentId)) return;
  let match;
  for (const share of agent.shares) {
    if (share.workspaceId !== row.workspaceId) continue;
    if (match) return;
    match = share;
  }
  if (!row.shareId || row.shareId === match?.shareId) return match?.shareId;
}

// A reconnect may retain read-only cache entries, but never authorizes a
// write. A host-local workspace ID alone is not a grant on the other device.
export function hasRemoteWorkspaceAccess(row, status, { allowOffline = false } = {}) {
  const agentId = remoteHost.exec(row?.host)?.[1];
  if (!agentId) return false;
  // A recovery target may carry only the scoped host, hostRef and workspace.
  // A projected row must match the entire share, including the original Agent.
  if ((row.deviceId || row.agentId || row.shareId) && !(row.deviceId && row.agentId && row.shareId)) return false;
  const peer = status?.lan?.peer;
  const agent = status?.agents?.[row.host];
  if (!controlsAgent(peer, agent) || agent.agentId !== agentId) return false;
  if (!allowOffline && (peer.state !== 'connected' || agent.connected !== true || agent.offline || row.offline)) return false;
  const shareId = matchingShare(row, agent);
  return Boolean(shareId && peer.workspaces.some(workspace => workspace.id === shareId));
}

/**
 * An explicit agents map supersedes previous catalogs, including when it is empty.
 * Eliminates hardcoded host arrays across all views.
 */
export function getHostEntries(status, catalog = null) {
  const statusHosts = status?.agents ?? status?.hosts;
  const catalogHosts = status?.agents ? null : catalog?.hosts;
  // Local providers report booleans. A null value identifies host-managed
  // credentials. Dynamic desktop installations omit the field entirely.
  const installations = status?.connections?.installations;
  let managed;
  if (Array.isArray(installations) && installations.length) {
    managed = new Set();
    for (const row of installations) {
      if (row?.connected === true || row?.selected === true) managed.add(row.agent);
    }
  }
  function credentialState(info, hostKey) {
    const value = info?.credentials;
    if (typeof value === 'boolean' || value === null) return value;
    if (value === undefined && managed?.has(info?.host || hostKey)) return null;
    return undefined;
  }

  const entries = [];
  const seen = new Set();
  function addHosts(source, fromCatalog) {
    for (const [key, info] of Object.entries(source || {})) {
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const host = isRemoteHost(key) ? key : info?.host || key;
      const device = sessionDevice({ host, deviceId: info?.deviceId, deviceName: info?.deviceName, offline: info?.offline }, status);
      const connected = fromCatalog ? info?.state === 'ready' : Boolean(info?.connected);
      entries.push({
        host,
        label: info?.label || hostLabel(host, status),
        version: fromCatalog ? '' : info?.version || '',
        hostRef: info?.hostRef || '',
        workspaceId: fromCatalog ? null : info?.workspaceId ?? null,
        connected: connected && !device.offline && (!device.remote || status?.lan?.peer?.role === 'controller'),
        status: device.offline ? 'offline' : fromCatalog ? info?.state || 'offline' : info?.status || 'starting',
        credentials: credentialState(info, host),
        catalogModel: fromCatalog ? null : info?.catalogModel ?? null,
        proof: fromCatalog ? null : info?.proof ?? null,
        nativeUrl: fromCatalog ? null : info?.nativeUrl ?? null,
        ...(device.remote && {
          deviceId: info?.deviceId, deviceName: device.name, offline: device.offline,
          agentId: info?.agentId, shares: sharedWorkspaces(info, status?.lan?.peer),
        }),
      });
    }
  }
  addHosts(statusHosts, false);
  addHosts(catalogHosts, true);
  return entries;
}

export function hostModelLabel(host, status) {
  const model = host.catalogModel || (typeof host.credentials === 'boolean' && status?.model);
  return typeof model === 'string' ? model : '';
}

const platformLabels = new Map([
  ['linux', 'Linux'], ['win32', 'Windows'], ['darwin', 'macOS'], ['android', 'Android'],
  ['freebsd', 'FreeBSD'], ['openbsd', 'OpenBSD'], ['netbsd', 'NetBSD'], ['aix', 'AIX'], ['sunos', 'SunOS'],
]);

// The local service reports process.platform. Remote environment descriptions
// are supplied by their owners and may contain a custom name or a path.
export function environmentLabel(value) {
  if (typeof value !== 'string') return '';
  const prefix = value.startsWith('本机 · ') ? '本机 · ' : '';
  const display = platformLabels.get(value.slice(prefix.length));
  return display ? prefix + display : value;
}

export function hostLabel(host, status = null) {
  const raw = String(host || '').trim();
  if (!raw) return 'Agent';
  const fromStatus = (status?.agents ?? status?.hosts)?.[raw]?.label;
  if (typeof fromStatus === 'string' && fromStatus.trim()) return fromStatus.trim();
  return (remoteHost.exec(raw)?.[1] || raw).toUpperCase();
}

export function normalizeWorkspacePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let s = rawPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

function splitPathParts(normalizedPath) {
  if (!normalizedPath) return { baseName: '', parentName: '' };
  const parts = normalizedPath.split('/').filter(Boolean);
  if (!parts.length) return { baseName: normalizedPath, parentName: '' };
  return {
    baseName: parts[parts.length - 1],
    parentName: parts.length >= 2 ? parts[parts.length - 2] : '',
  };
}

/**
 * Resolves a normalized workspace group key & readable directory descriptor.
 *
 * - Prefers normalized full path (`path:` key) whenever path/root metadata is present,
 *   so different directories sharing the same basename (e.g. `/a/app` vs `/b/app`)
 *   NEVER falsely merge.
 * - Falls back to readable workspace name (`name:` key) when the host catalog does not
 *   expose filesystem paths (e.g. `First / Rovewire` & `Second / Rovewire` -> `Rovewire`).
 * - NEVER returns a raw UUID hash as display name.
 */
export function resolveWorkspaceGroupKey(workspaceId, host, workspaces = [], source) {
  const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!wsId) return null;

  const list = Array.isArray(workspaces) ? workspaces : [];
  // Host-local IDs such as "local" can overlap while a catalog is refreshing.
  const exact = list.find(w => w.workspaceId === wsId && (!host || w.host === host))
    || list.find(w => w.workspaceId === wsId && !w.host && !isRemoteHost(host) && w.deviceId === source?.deviceId);
  const deviceId = exact?.deviceId || source?.deviceId;
  const shareId = exact?.shareId || source?.shareId;
  const remote = Boolean(deviceId || isRemoteHost(host));
  const fallback = remote ? '远端工作区' : '本地工作区';
  const scope = remote ? {
    deviceId, deviceName: readableName(exact?.deviceName || source?.deviceName, deviceId) || '远端设备',
    offline: Boolean(exact?.offline), shareId,
  } : {};
  function groupKey(base) {
    const key = exact?.groupId ? 'group:' + exact.groupId : shareId ? 'share:' + shareId : base;
    return remote ? 'device:' + JSON.stringify([deviceId || host, key]) : key;
  }

  const rawPath =
    (typeof exact?.path === 'string' && exact.path.trim()) ? exact.path.trim()
      : (typeof exact?.root === 'string' && exact.root.trim()) ? exact.root.trim()
      : (wsId.includes('/') || wsId.includes('\\')) ? wsId
      : '';

  if (rawPath) {
    const fullPath = normalizeWorkspacePath(rawPath);
    const { baseName, parentName } = splitPathParts(fullPath);
    const safeBase = baseName && !workspaceIdentifier(baseName) ? baseName : fallback;
    return {
      ...scope,
      key: groupKey('path:' + fullPath),
      baseName: safeBase,
      parentName: parentName && !workspaceIdentifier(parentName) ? parentName : '',
      fullPath,
    };
  }

  const candidates = [];
  if (exact) {
    if (typeof exact.name === 'string' && exact.name.trim()) candidates.push(exact.name.trim());
    if (typeof exact.title === 'string' && exact.title.trim()) candidates.push(exact.title.trim());
    if (typeof exact.label === 'string' && exact.label.trim()) {
      const stripped = exact.label.trim().replace(/^[^/\s]+\s*\/\s*/, '').trim();
      if (stripped) candidates.push(stripped);
    }
  }
  if (!remote && !workspaceIdentifier(wsId)) candidates.push(wsId);

  const readable = candidates.find(c => c && !workspaceIdentifier(c) &&
    (!remote || ![shareId, deviceId, exact?.groupId, exact?.hostRef].includes(c))) || fallback;
  return {
    ...scope,
    key: groupKey(remote ? 'workspace:' + wsId : 'name:' + readable.toLowerCase()),
    baseName: readable,
    parentName: '',
    fullPath: '',
  };
}

// A directory shared by several hosts can have a different ID on each one.
// Keep non-creatable directories visible, but never substitute a host default.
export function workspaceChoices(workspaces = []) {
  const groups = new Map();
  for (const workspace of workspaces) {
    const { host, workspaceId, canCreate } = workspace;
    const info = resolveWorkspaceGroupKey(workspaceId, host, [workspace]);
    if (!host || !info) continue;
    if (!groups.has(info.key)) {
      groups.set(info.key, { ...info, byHost: new Map(), grants: new Map() });
    }
    const directory = groups.get(info.key);
    const { byHost, grants } = directory;
    if (workspace.offline) directory.offline = true;
    if (info.deviceId) grants.set(host, { ...workspace });
    // A repeated host with two distinct IDs needs an unambiguous catalog entry.
    if (byHost.has(host) && (byHost.get(host) !== workspaceId || info.deviceId)) {
      byHost.set(host, null);
    } else {
      byHost.set(host, canCreate === true && !workspace.offline ? workspaceId : null);
    }
  }

  const directories = [...groups.values()];
  const names = new Map();
  const nameKey = dir => JSON.stringify([dir.deviceId, dir.baseName]);
  for (const dir of directories) {
    const key = nameKey(dir);
    names.set(key, (names.get(key) || 0) + 1);
  }
  return directories.map(dir => {
    const label = names.get(nameKey(dir)) > 1 && dir.fullPath ? dir.fullPath : dir.baseName;
    return { ...dir, label: dir.deviceName ? label + ' · ' + dir.deviceName : label };
  });
}

// Only select an acknowledged path when the catalog resolves it unambiguously.
export function addedWorkspaceKey(path, workspaces = []) {
  const target = normalizeWorkspacePath(path);
  if (!target) return null;
  const matched = workspaceChoices(workspaces).filter(dir => !dir.deviceId && dir.fullPath === target);
  return matched.length === 1 ? matched[0].key : null;
}

// A display label, an inferred parent or a non-creatable mount must never
// become the suggested destination for a new folder.
export function workspaceParent(directory, workspaces = []) {
  if (!directory?.fullPath || directory.deviceId || directory.offline) return '';
  const source = workspaces.find(entry => !entry.deviceId && !entry.offline && entry.canCreate === true && entry.workspaceId &&
    directory.byHost.get(entry.host) === entry.workspaceId && normalizeWorkspacePath(entry.path) === directory.fullPath);
  return source?.path || '';
}

// A draft belongs to a single installation, even if a replacement uses the same agent name.
export function firstDraftKey(status, host) {
  const key = [status?.instance, host.host, host.hostRef];
  if (host.deviceId || isRemoteHost(host.host)) key.push(host.deviceId, host.agentId);
  return JSON.stringify(key);
}

export function firstMessageTarget(store, host, workspaceId) {
  if (!store.sseConnected || !gatewayReady(store.status) ||
      !store.bindingReady || store.catalogError || !workspaceId || !host?.hostRef) return null;
  const current = getHostEntries(store.status, store.catalog).find(entry => entry.host === host.host);
  if (!current?.connected || current.hostRef !== host.hostRef || host.offline) return null;
  const workspaces = store.catalog?.workspaces ?? [];
  const matches = workspaces.filter(row => row.host === host.host && row.workspaceId === workspaceId);
  const row = matches[0];
  if (matches.length !== 1 || row.hostRef !== host.hostRef || row.canCreate !== true ||
      row.canRead === false || row.canContinue === false || row.offline) return null;
  if (isRemoteHost(host.host) || row.deviceId || host.deviceId) {
    if (!row.deviceId || !row.shareId || !row.agentId || !hasRemoteWorkspaceAccess(row, store.status) ||
        !matchingShare(row, host)) return null;
  } else {
    const managed = store.status.connections;
    if (managed && !managed.directories?.some(dir => dir.id === workspaceId && !dir.offline)) return null;
  }
  return workspaceChoices(workspaces).find(dir => launchTarget(dir, current).workspaceId === workspaceId) ?? null;
}

export function launchTarget(directory, host) {
  if (directory?.offline || host?.offline) return { reason: '设备离线' };
  if (!host?.connected) return { reason: '未连接' };
  if (!directory) return { reason: '请先选择工作目录' };
  if (!directory.byHost.has(host.host)) return { reason: '此目录不可用' };
  const workspaceId = directory.byHost.get(host.host);
  if (!workspaceId) return { reason: '此目录不允许新建会话' };
  if (isRemoteHost(host.host) || directory.deviceId || host.deviceId) {
    const grant = directory.grants?.get(host.host);
    if (!grant?.shareId || !grant.deviceId || !grant.agentId || grant.workspaceId !== workspaceId ||
        grant.hostRef !== host.hostRef || grant.canRead === false || grant.canContinue === false ||
        !matchingShare(grant, host)) return { reason: '此工作区未获授权' };
  }
  return { workspaceId };
}

/**
 * Resolves a human-readable working directory name from catalog workspace metadata.
 * NEVER returns a raw UUID hash.
 */
export function resolveWorkspaceName(workspaceId, host, workspaces = []) {
  const info = resolveWorkspaceGroupKey(workspaceId, host, workspaces);
  return info ? info.baseName : null;
}

export function formatRelativeTime(timestamp, now = Date.now()) {
  const ts = activityTime(timestamp);
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function activityTime(value) {
  const time = Number(value);
  return time > 0 && time <= 8.64e15 ? time : 0;
}

const untitled = '新会话';

// A second installation can list the same native file with a different grant.
// Do not share its display name (or any message text) across bindings.
export function matchesBoundSession(row, session) {
  return Boolean(row?.boundKey && row.boundKey === session?.key && row.host === session.host &&
    row.hostRef === session.hostRef && row.workspaceId === session.workspaceId &&
    (!session.deviceId || (row.deviceId === session.deviceId && row.shareId === session.shareId && row.agentId === session.agentId)) &&
    (!row.sessionId || row.sessionId === session.sessionId) &&
    (!row.nativeHandle || !session.nativeHandle || row.nativeHandle === session.nativeHandle));
}

export function sessionTitle(session, snapshot) {
  const title = session?.title?.trim();
  if (title) return title;
  if (matchesBoundSession(session, snapshot)) {
    return snapshot.title?.trim() || untitled;
  }
  return untitled;
}

// The header can render for each control update. Keep one position per
// catalog, rechecking both identity and location after binding or a prepend.
const activePositions = new WeakMap();
function activePosition(session, items) {
  if (!items || !session?.key) return;
  const previous = activePositions.get(items);
  if (previous && items[previous.index] === previous.row && matchesBoundSession(previous.row, session)) return previous;
  const index = items.findIndex(item => matchesBoundSession(item, session));
  if (index < 0) return;
  const position = { index, row: items[index] };
  activePositions.set(items, position);
  return position;
}

export function activeSessionTitle(session, store) {
  // The opened snapshot can still carry an older, nonempty name after
  // a native rename. Use the same bound row as navigation and search.
  const row = activePosition(session, store.catalog?.sessions)?.row;
  return row ? sessionTitle(row, session) : sessionTitle(session);
}

// Resolve duplicate labels against the unfiltered catalog. Never expose a
// native handle (which can be a path), or use the current activity sort order.
function sessionLabels(sessions, workspaces, boundSessions) {
  // A catalog can contain thousands of sessions for the same few directories.
  // Resolve each host-local ID once, keeping the shared-workspace fallback.
  const workspacesById = new Map();
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const id = workspace.workspaceId;
    if (!workspacesById.has(id)) workspacesById.set(id, { entries: [], resolved: new Map() });
    workspacesById.get(id).entries.push(workspace);
  }
  const duplicates = new Map();
  const rows = sessions.map(item => {
    const id = typeof item.workspaceId === 'string' ? item.workspaceId.trim() : '';
    const directory = workspacesById.get(id);
    let groupInfo = directory?.resolved.get(item.host);
    if (!groupInfo) {
      groupInfo = resolveWorkspaceGroupKey(id, item.host, directory?.entries, item);
      directory?.resolved.set(item.host, groupInfo);
    }
    const displayTitle = sessionTitle(item, item.boundKey && boundSessions.get(item.boundKey));
    const row = { item, groupInfo, displayTitle, displayHint: '' };
    if (displayTitle === untitled) {
      const key = JSON.stringify([item.host, groupInfo?.key]);
      if (!duplicates.has(key)) duplicates.set(key, []);
      duplicates.get(key).push(row);
    }
    return row;
  });

  for (const group of duplicates.values()) {
    if (group.length < 2) continue;
    const counts = new Map();
    for (const row of group) {
      const id = row.item.sessionId;
      const suffix = typeof id === 'string' ? id.slice(-4).toLowerCase() : '';
      if (!/^[a-z0-9]{4}$/.test(suffix)) continue;
      row.displayHint = '#' + suffix;
      counts.set(row.displayHint, (counts.get(row.displayHint) || 0) + 1);
    }
    const unmarked = group.filter(row => counts.get(row.displayHint) !== 1);
    const identity = ({ item }) => JSON.stringify([item.workspaceId, item.nativeHandle || item.sessionId || item.boundKey]);
    unmarked.sort((a, b) => identity(a).localeCompare(identity(b)));
    let ordinal = 0;
    for (const row of unmarked) {
      do {
        row.displayHint = '#' + String(++ordinal).padStart(2, '0');
      } while (counts.has(row.displayHint));
    }
  }
  return rows;
}

export function activeSessionHint(session, store, title = activeSessionTitle(session, store)) {
  if (!session || title !== untitled || !store.catalog?.sessions) return '';
  const { sessions, workspaces } = store.catalog;
  const selected = activePosition(session, sessions);
  // Only unnamed siblings affect the suffix. A catalog change, a newly
  // opened peer or its first name invalidates the cached result.
  const names = JSON.stringify([sessions.length, Array.from(store.sessions ?? [], ([key, s]) =>
    [key, s.hostRef, s.workspaceId, s.sessionId, s.nativeHandle, sessionTitle(s) === untitled])]);
  if (selected && selected.names === names && selected.workspaces === workspaces) return selected.hint;
  const peers = sessions.filter(item => item.host === session.host && item.hostRef === session.hostRef &&
    sessionTitle(item, item.boundKey && store.sessions?.get(item.boundKey)) === untitled);
  const rows = peers.length > 1 ? sessionLabels(peers, workspaces, store.sessions) : [];
  const hint = rows.find(({ item }) => selected ? item === selected.row :
    !item.boundKey && session.nativeHandle && item.workspaceId === session.workspaceId &&
    item.nativeHandle === session.nativeHandle)?.displayHint || '';
  if (selected) Object.assign(selected, { names, workspaces, hint });
  return hint;
}

// A host can be claimable while idle. A known count outranks the cached
// interaction.read result, which may finish after another client answers.
export function hasPendingInteractions(session) {
  const summary = session?.summary;
  if (summary?.count != null) return summary.count > 0;
  const kinds = summary?.kinds ?? session?.pendingKinds;
  return Boolean(session?.pending?.length || kinds?.length || summary?.claimable || summary?.unclaimed || summary?.blocking);
}

export function getSessionStatus(item, boundSession) {
  const running = boundSession ? Boolean(boundSession.running) : Boolean(item.running);
  const pendingCount = boundSession ? (boundSession.summary?.count ?? boundSession.pending?.length ?? 0) : (item.pendingCount || 0);
  const awaiting = boundSession ? hasPendingInteractions(boundSession) : pendingCount > 0 || Boolean(item.awaiting);
  const queueCount = boundSession ? (boundSession.queue?.length || 0) : (item.queueCount || 0);
  const mode = boundSession?.mode || item.mode || 'continue';
  const isReadOnly = mode === 'read';
  const occupancy = boundSession?.occupancy ?? item.occupancy;
  const externalRunning = occupancy === 'external_locked' || (isReadOnly && item.catalogState === 'busy');
  const lastActivity = activityTime(boundSession?.lastActivity) || activityTime(item.lastActivity);
  const forkedFrom = boundSession?.forkedFrom ?? item.forkedFrom ?? boundSession?.forked_from ?? item.forked_from ?? null;

  return {
    running,
    pendingCount,
    awaiting,
    queueCount,
    mode,
    isReadOnly,
    externalLabel: occupancyLabels[occupancy] ?? (isReadOnly ? (item.catalogState === 'busy' ? '外部运行中' : '只读') : ''),
    externalRunning,
    lastActivity,
    forkedFrom,
  };
}

export function emptyConversationText(session, store) {
  if (sessionDevice(session, store.status).offline) return '设备离线，当前仅可查看已缓存的消息。';
  if (!store.sseConnected || !store.bindingReady) return '正在恢复连接…';
  if (getSessionStatus({}, session).awaiting) return '有待处理的请求，请查看下方的操作。';
  if (store.pendingRequests[session.key]?.mode === 'command') return '正在执行命令…';
  if (store.pendingRequests[session.key]) return '正在发送消息…';
  if (session.mode === 'read') return '此会话为只读，暂无消息。';
  if (!(store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected || session.controls?.can_submit === false) {
    return '暂无消息，当前无法发送。';
  }
  return '对话已就绪，输入内容即可开始交流。';
}

/**
 * Groups filtered sessions by normalized workspace full path (`resolveWorkspaceGroupKey`).
 * Disambiguates colliding basenames by appending parent directory name.
 * Sessions without a directory go into the bottom `通用会话` group.
 */
export function groupSessionsByWorkspace(sessions, workspaces, {
  boundSessions = new Map(),
  activeKey,
  drafts = {},
  prioritizeTasks = true,
  hostFilter = '',
  statusFilter = 'all',
  searchQuery = '',
  status = null,
} = {}) {
  const labels = sessionLabels(Array.isArray(sessions) ? sessions : [], workspaces, boundSessions);
  const enriched = labels.map(({ item, groupInfo, displayTitle, displayHint }, catalogIndex) => {
    // Only the active binding is subscribed. On a catalog refresh, an inactive
    // snapshot may still describe an earlier turn. Ephemeral rows have no catalog state.
    const useSnapshot = activeKey === undefined || item.boundKey === activeKey || !item.catalogState;
    const cached = item.boundKey && boundSessions.get(item.boundKey);
    const staleGrant = cached && item.deviceId && !matchesBoundSession(item, cached);
    const snapshot = staleGrant ? null : cached;
    const activity = getSessionStatus(item, useSnapshot ? snapshot : null);
    // An older catalog can omit the timestamp. A matching snapshot still
    // records real activity, even when its live task status is stale.
    if (!activity.lastActivity && !useSnapshot && matchesBoundSession(item, snapshot)) {
      activity.lastActivity = activityTime(snapshot.lastActivity);
    }
    const deviceId = item.deviceId || groupInfo?.deviceId;
    if (deviceId || isRemoteHost(item.host)) {
      const device = sessionDevice(item.deviceId ? item : groupInfo || item, status);
      activity.deviceId = deviceId;
      activity.deviceName = device.name;
      activity.offline = Boolean(device.offline || groupInfo?.offline);
      if (activity.offline) {
        // Cached activity still orders recents, but it cannot describe a live task.
        activity.running = activity.awaiting = activity.externalRunning = false;
        activity.isReadOnly = true;
      }
    }
    const draftKey = item.boundKey || `${item.host}:${item.nativeHandle}`;
    return {
      ...item,
      ...activity,
      catalogIndex,
      displayTitle,
      displayHint,
      groupKey: groupInfo?.key || null,
      dirName: groupInfo?.baseName || null,
      parentName: groupInfo?.parentName || '',
      fullPath: groupInfo?.fullPath || '',
      hasDraft: !staleGrant && Boolean(drafts[draftKey]?.trim()),
    };
  });

  let filtered = enriched;
  if (hostFilter) filtered = filtered.filter((s) => s.host === hostFilter);
  const q = String(searchQuery || '').trim().toLowerCase();
  if (q) {
    filtered = filtered.filter((s) =>
      `${s.displayTitle} ${s.displayHint}`.toLowerCase().includes(q) ||
      String(s.dirName || '').toLowerCase().includes(q) ||
      String(s.fullPath || '').toLowerCase().includes(q) ||
      (s.deviceName || status?.lan?.local?.name || '').toLowerCase().includes(q) ||
      (s.deviceId && s.deviceId !== status?.lan?.local?.id ? '远端' : '本机').includes(q) ||
      String(s.host || '').toLowerCase().includes(q) ||
      hostLabel(s.host, status).toLowerCase().includes(q) ||
      String(s.sessionId || '').toLowerCase().includes(q)
    );
  }

  // The counters describe the current search and host, before selecting a state.
  const counts = {
    all: filtered.length,
    awaiting: filtered.filter((s) => s.awaiting).length,
    running: filtered.filter((s) => s.running).length,
  };
  if (statusFilter === 'awaiting') filtered = filtered.filter((s) => s.awaiting);
  else if (statusFilter === 'running') filtered = filtered.filter((s) => s.running);

  // Recents sort the flattened rows once, independent of task priority.
  if (prioritizeTasks) filtered.sort((a, b) => {
    if (a.awaiting !== b.awaiting) return a.awaiting ? -1 : 1;
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.isReadOnly !== b.isReadOnly) return a.isReadOnly ? 1 : -1;
    return (b.lastActivity || 0) - (a.lastActivity || 0);
  });

  const map = new Map();
  const general = new Map();

  for (const item of filtered) {
    const isGeneral = !item.groupKey;
    const target = isGeneral ? general : map;
    const groupKey = item.groupKey || (item.deviceId ? '__general__:' + item.deviceId : '__general__');
    let group = target.get(groupKey);
    if (!group) {
      const baseName = isGeneral ? '通用会话' : item.dirName;
      group = {
        id: `dir:${groupKey}`,
        groupKey,
        baseName,
        parentName: item.parentName,
        fullPath: item.fullPath,
        name: baseName,
        disambiguator: '',
        isGeneral,
        deviceId: item.deviceId, deviceName: item.deviceName, offline: Boolean(item.offline),
        items: [],
      };
      target.set(groupKey, group);
    }
    group.items.push(item);
  }

  const groups = [...map.values()];

  // A device suffix already distinguishes equal names on different machines.
  const baseCounts = new Map();
  const nameKey = group => JSON.stringify([group.deviceId, group.baseName.toLowerCase()]);
  for (const g of groups) {
    const k = nameKey(g);
    baseCounts.set(k, (baseCounts.get(k) || 0) + 1);
  }
  for (const g of groups) {
    if (baseCounts.get(nameKey(g)) > 1 && g.parentName) {
      g.disambiguator = g.parentName;
      g.name = `${g.baseName} (${g.parentName})`;
    }
  }

  groups.push(...general.values());

  return { groups, counts, totalFiltered: filtered.length };
}

// Catalog identities are provider-scoped. A reasoning-only grant never
// permits selecting another model, even when the catalog lists it.
export function sameModel(a, b) {
  return Boolean(a?.model_id && a.model_id === b?.model_id &&
    (a.provider_id || a.provider) === (b.provider_id || b.provider));
}

// Acknowledged next-turn settings are distinct from the observed model,
// permissions and mode. A generic receipt or notice does not identify a target.
export function nextTurnSettings(session) {
  const intent = session?.mode === 'continue' && session.pendingSettings;
  const id = value => typeof value === 'string' && value.trim() ? value : undefined;
  const model = id(intent?.model?.provider_id) && id(intent.model.model_id) ? intent.model : undefined;
  return {
    model, effort: model && id(intent.effort),
    presetId: id(intent?.presetId), modeId: id(intent?.modeId),
  };
}

// Report negotiated grants separately from temporary UI locks such as running turns.
export function modelGrants(session) {
  return {
    list: canListSessionModels(session),
    select: canSelectSessionModel(session),
    reasoning: canSetSessionEffort(session),
  };
}

export function modelPickerState(session, models = []) {
  const grants = modelGrants(session);
  const editable = session.mode === 'continue' && !session.running && grants.list;
  const canSwitch = editable && grants.select;
  const canSetEffort = editable && grants.reasoning;
  const pending = nextTurnSettings(session);
  const current = models.find(model => sameModel(model, pending.model ?? session.model));
  const available = canSwitch ? models : current ? [current] : [];
  const offersLevels = model => canSetEffort && model.available !== false &&
    Array.isArray(model.efforts) && model.efforts.length > 0;
  const hasLevels = available.some(offersLevels);
  const reason = session.capabilities?.operations?.['reasoning.select']?.reason;
  let effortNote = '';
  if (editable && !canSetEffort) {
    effortNote = reason === 'unsupported_capability'
      ? '当前接入不支持调整思考等级。' : '当前会话未开放思考等级调整。';
  } else if (canSetEffort && current && current.available !== false && !offersLevels(current)) {
    effortNote = '当前模型未提供可选的思考等级。';
  } else if (canSetEffort && !current && available.length && !hasLevels) {
    effortNote = '这些模型未提供可选的思考等级。';
  }
  return { current, pending, available, canSwitch, canSetEffort, hasLevels, offersLevels, effortNote };
}

/**
 * Resolves the best known model for a session without fabricating or guessing.
 * Prefers the authoritative R3 `session.model` snapshot field.
 */
export function resolveSessionModel(session, modelState, hostStatus) {
  if (session?.model?.model_id) {
    return {
      provider: session.model.provider_id || session.model.provider || '',
      modelId: session.model.model_id,
      source: session.model.source || 'effective',
    };
  }
  if (modelState?.currentModel?.model_id) {
    return {
      provider: modelState.currentModel.provider_id || modelState.currentModel.provider || '',
      modelId: modelState.currentModel.model_id,
      source: 'selected',
    };
  }
  const rows = Array.isArray(session?.rows) ? session.rows : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const m = rows[i]?.model;
    if (m && typeof m.model_id === 'string' && m.model_id) {
      return {
        provider: m.provider || '',
        modelId: m.model_id,
        source: 'history',
      };
    }
  }
  if (hostStatus?.catalogModel) {
    return {
      provider: '',
      modelId: hostStatus.catalogModel,
      source: 'catalog',
    };
  }
  return null;
}

// Model selection is advertised both through the derived features list and
// through the operations map. A legacy capabilities.modelSelect remains a
// fallback for older snapshots; an explicit operations flag always wins.
export function canSelectSessionModel(session) {
  if (!session || session.offline || session.mode === 'read') return false;
  const op = session.capabilities?.operations?.['model.select'];
  if (op && typeof op.enabled === 'boolean') return op.enabled;
  if (typeof session.capabilities?.modelSelect === 'boolean') return session.capabilities.modelSelect;
  return Array.isArray(session.features) && session.features.includes('model.select');
}

export function canSwitchSessionModel(session) {
  return session?.mode === 'continue' && !session.running && canListSessionModels(session) && canSelectSessionModel(session);
}

export function canSetSessionEffort(session) {
  return !session?.offline && session?.mode !== 'read' && featureEnabled(session, 'reasoning.select');
}

export function canListSessionModels(session) {
  return !session?.offline && featureEnabled(session, 'model.list');
}

// The capsule always names the effective model. Provider is appended only
// when the same model id is offered by more than one provider in this list.
export function resolveModelDisplay(session, modelState, hostStatus) {
  const resolved = resolveSessionModel(session, modelState, hostStatus);
  if (!resolved) return null;
  const models = Array.isArray(modelState?.models) ? modelState.models : [];
  const matching = models.filter(m => m?.model_id === resolved.modelId);
  const current = matching.find(m => !resolved.provider || (m.provider_id || m.provider) === resolved.provider) || null;
  const provider = current?.provider || current?.provider_id || resolved.provider || '';
  const name = current?.name || current?.label || resolved.modelId;
  const ambiguous = Boolean(provider) && models.some(m => {
    if (!m || (m.provider_id || m.provider || '') === provider) return false;
    return m.model_id === resolved.modelId || (m.name || m.label || m.model_id) === name;
  });
  return {
    ...resolved,
    name,
    provider,
    label: ambiguous ? name + ' · ' + provider : name,
    current,
  };
}

// Fork origin survives snapshot/catalog mapping and is rendered as one
// restrained line in the conversation header.
export function forkOriginOf(session) {
  const raw = session?.forkedFrom ?? session?.forked_from;
  if (!raw || typeof raw !== 'object') return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) return null;
  const nativeId = typeof raw.native_id === 'string' ? raw.native_id
    : typeof raw.nativeId === 'string' ? raw.nativeId : '';
  return { title, nativeId };
}

export function forkOriginLabel(session) {
  const origin = forkOriginOf(session);
  return origin && readableName(origin.title, origin.nativeId) ? '分叉自：' + origin.title : '';
}

// A host can assign its own message ID. Only match text beyond the history
// cut observed at submit time, never an older identical prompt.
export function hasUserEcho(rows, send) {
  return rows.some((row) => {
    if (row.kind !== 'user') return false;
    if (row.clientMessageId) return row.clientMessageId === send.requestId;
    if (!/^\d+$/.test(row.cursor) || !/^\d+$/.test(send.cut) || BigInt(row.cursor) <= BigInt(send.cut)) return false;
    const images = send.fileKinds?.filter(kind => kind === 'image').length ?? 0;
    if (row.restrictedTail) {
      return images === row.restrictedTail.count && row.text.slice(0, row.restrictedTail.textLength).trim() === send.text.trim();
    }
    if (images && row.media?.filter(item => item.type === 'image').length !== images) return false;
    return row.text?.trim() === send.text.trim();
  });
}

// Only a committed result for this exact target can settle an accepted stop.
export function reconcileCancelNotice(notice, session) {
  const target = notice?.cancelTarget;
  if (!target || target.key !== session.key || target.viewId !== session.viewId || !/^\d+$/.test(target.cut)) return notice;
  const result = session.rows?.findLast(row => row.kind === 'turn' &&
    ['completed', 'failed', 'interrupted', 'unknown'].includes(row.status) &&
    (target.turnId ? row.turnId === target.turnId : target.attemptId && row.attemptId === target.attemptId) &&
    (!target.attemptId || !row.attemptId || row.attemptId === target.attemptId) &&
    /^\d+$/.test(row.cursor) && BigInt(row.cursor) > BigInt(target.cut));
  if (!result) return notice;
  return result.status === 'completed' ? { kind: 'info', text: '本轮已结束。' } : null;
}

export const SESSION_CACHE_LIMIT = 16;

function draftIdentity(instance, session) {
  return JSON.stringify([instance, session.host, session.hostRef, session.workspaceId, session.nativeHandle,
    session.deviceId, session.agentId, session.shareId]);
}

function readableWorkspace(store, row) {
  const { status } = store;
  const host = store.catalog?.hosts?.[row.host];
  const agents = status.agents ?? status.hosts;
  const dirs = status.connections?.directories;
  if (store.catalogError || host?.state !== 'ready' || !row.hostRef || host.hostRef !== row.hostRef ||
      (agents && agents[row.host]?.hostRef !== row.hostRef)) return;
  const matches = store.catalog.workspaces?.filter(w => w.host === row.host && w.hostRef === row.hostRef &&
    w.workspaceId === row.workspaceId);
  const workspace = matches?.[0];
  if (matches?.length !== 1 || workspace.canRead !== true || workspace.offline) return;
  if (isRemoteHost(row.host) || workspace.deviceId || row.deviceId) {
    if (!row.deviceId || !row.agentId || !row.shareId || row.deviceId !== workspace.deviceId ||
        row.agentId !== workspace.agentId || row.shareId !== workspace.shareId ||
        !hasRemoteWorkspaceAccess(row, status)) return;
  } else if (dirs && !dirs.some(d => d.id === row.workspaceId && !d.offline)) return;
  return workspace;
}

// A Back navigation can reopen an evicted session under a new key. Its
// previous page may belong to a different session, so use only the hint
// recorded when this exact native session left the local cache.
export function restoreEvictedDraft(store, session) {
  const instance = store.status?.instance;
  if (!store.bindingReady || !store.sseConnected || !instance || !session.nativeHandle || session.mode !== 'continue') return;
  const id = draftIdentity(instance, session);
  const key = store.evictedDrafts.get(id);
  if (!key || !readableWorkspace(store, session)?.canContinue ||
      !store.catalog.sessions.some(row => !row.offline && draftIdentity(instance, row) === id && row.mode === 'continue')) return;
  store.evictedDrafts.delete(id);
  if (!store.sessions.has(key)) store.tryMoveDraft(key, session.key);
}

// A different tab may have exhausted the service's binding window. Read the
// catalog again, but leave any new bind to an explicit user selection.
export function watchCatalogSelection(store, retire = (key, options) => store.retireSnapshot(key, options)) {
  const { catalog, selectionGen } = store;
  const instance = store.status?.instance;
  const snapshots = new Map(store.sessions);
  const current = () => store.selectionGen === selectionGen && store.bindingReady && store.sseConnected &&
    instance && instance === store.status?.instance;
  const identity = session => draftIdentity(instance, session);

  async function recheck(key, refresh) {
    const old = snapshots.get(key);
    const valid = () => current() && key !== store.activeKey && store.sessions.get(key) === old &&
      !(isRemoteHost(old?.host) && sessionDevice(old, store.status).offline &&
        hasRemoteWorkspaceAccess(old, store.status, { allowOffline: true }));
    const before = store.catalog;
    if (!valid() || !catalog?.sessions.some(row => row.boundKey === key)) return;
    // A title or pagination refresh may have replaced the list during the read.
    if (catalog !== before && (!old?.nativeHandle || !readableWorkspace(store, old) ||
        !before.sessions.some(row => identity(row) === identity(old)))) return;
    await refresh();
    if (!valid()) return;
    retire(key, { evicted: true });
    const fresh = store.catalog;
    if (!fresh) return;
    const sessions = fresh.sessions.flatMap(row => {
      if (row.boundKey !== key && (!old?.nativeHandle || identity(row) !== identity(old))) return [row];
      if (row.nativeHandle && old?.nativeHandle && identity(row) !== identity(old)) return [row];
      const workspace = fresh !== before && readableWorkspace(store, row);
      if (!workspace || !row.nativeHandle) return [];
      const mode = workspace.canContinue === true && old?.mode !== 'read' ? row.mode : 'read';
      return [{ ...row, mode, boundKey: row.boundKey === key ? undefined : row.boundKey }];
    });
    store.catalog = { ...fresh, sessions };
  }

  function restoreDraft(session) {
    if (current()) restoreEvictedDraft(store, session);
  }

  return { recheck, restoreDraft };
}

export function catalogSession(catalog, saved) {
  return catalog.sessions.find(item => item?.host === saved.host && item.workspaceId === saved.workspaceId &&
    (!saved.deviceId || (item.deviceId === saved.deviceId && item.agentId === saved.agentId && item.shareId === saved.shareId)) &&
    item.nativeHandle && item.nativeHandle === saved.nativeHandle);
}

// The launcher can open several tabs on the same origin. They have separate
// editors but share the v2 storage maps. Keep only local mutations dirty,
// including direct deletes during recovery. Never replace a live draft with
// another tab's copy, or carry a file selection to a new binding.
function bindingStorage(key) {
  const edits = new Map();
  let encoded, disk;
  function latest() {
    const raw = localStorage.getItem(key);
    if (!disk || raw !== encoded) {
      let data;
      try { data = JSON.parse(raw); } catch { /* No valid snapshot yet. */ }
      disk = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      encoded = raw;
    }
    return disk;
  }

  let initial;
  try { initial = latest(); } catch { initial = {}; }
  const local = { ...initial };
  const values = new Proxy(local, {
    set(target, id, value) {
      if (target[id] !== value) edits.set(id, undefined);
      return Reflect.set(target, id, value);
    },
    deleteProperty(target, id) {
      if (Object.hasOwn(target, id)) edits.set(id, target[id]?.requestId);
      return Reflect.deleteProperty(target, id);
    },
  });

  function flush() {
    if (!edits.size) return;
    try {
      const merged = latest();
      for (const [id, removedRequest] of edits) {
        if (Object.hasOwn(values, id)) merged[id] = values[id];
        // A late receipt cannot settle a different request in another tab.
        else if (key !== STORAGE_KEYS.PENDING_REQ || merged[id]?.requestId === removedRequest) delete merged[id];
      }
      const next = JSON.stringify(merged);
      if (next !== encoded) localStorage.setItem(key, next);
      encoded = next;
      edits.clear();
    } catch {
      // Keep the editor usable and retry only local changes at the next save.
      disk = null;
    }
  }
  function read(id) {
    if (edits.has(id)) return local[id];
    try { return latest()[id]; } catch { return local[id]; }
  }

  // A newly opened binding can already have a draft in another tab. Show it
  // without marking it dirty or replacing a live local editor.
  function adoptText(id) {
    if (local[id]) return local[id];
    const text = read(id);
    if (typeof text === 'string' && text) local[id] = text;
    return text;
  }

  return { values, flush, read, adoptText };
}

function deliveredFiles() {
  const files = loadStorageJson(STORAGE_KEYS.DELIVERIES, []);
  return Array.isArray(files) ? files.filter(file => file?.resource_id) : [];
}

export function createStore() {
  const drafts = bindingStorage(STORAGE_KEYS.DRAFTS);
  const requests = bindingStorage(STORAGE_KEYS.PENDING_REQ);
  const selected = bindingStorage(STORAGE_KEYS.SELECTED_FILES);
  const inbox = deliveredFiles();
  let savedInbox = new Set(inbox);
  let draftFrame = null;
  let scheduled = false;

  function writeTyping() {
    draftFrame = null;
    if (scheduled) return;
    // Serialize concurrent typing across tabs where possible. Explicit saves,
    // receipts and pagehide must complete without waiting for an async lock.
    function commit() {
      scheduled = false;
      drafts.flush();
    }
    try {
      if (globalThis.navigator?.locks?.request) {
        scheduled = true;
        navigator.locks.request(STORAGE_KEYS.DRAFTS, commit).catch(commit);
        return;
      }
    } catch { /* Storage access may be restricted. */ }
    commit();
  }

  return {
    status: null,
    sseConnected: false,
    bindingReady: false,
    catalog: null,
    catalogError: false,
    newWorkspaceKey: '',
    newAgent: '',
    initialDrafts: new Map(),
    updatingWorkspaces: false,
    workspaceNotice: null,
    selectingSession: false,
    theme: getThemePreference(),
    // Responsive view mode ('split' on desktop, 'list' / 'conversation' on narrow screens)
    narrowView: 'list',
    // Sidebar filters
    hostFilter: '',
    statusFilter: 'all', // 'all' | 'running' | 'awaiting'
    collapsedGroups: new Set(),
    // Sessions & live state
    sessions: new Map(), // key -> snapshot
    evictedDrafts: new Map(), // native session identity -> previous draft key
    loadingHistory: null,
    modelCatalog: new Map(), // key -> { loaded, loading, models, failures, hasMore, next, error }
    permissionsCatalog: new Map(), // key -> { loaded, loading, data, error }
    changesCache: new Map(), // `${key}:${seq}` -> { loading, availability, lifetime, data, error, diffs: Map }
    expandedChanges: new Map(), // `${key}:${seq}` -> boolean
    expandedChangeFiles: new Map(), // `${key}:${seq}:${index}` -> boolean
    drafts: drafts.values,
    sending: new Set(),
    outgoing: new Map(),
    messageCopies: new Map(), // Read-only originals, separate from the next send.
    pendingRequests: requests.values,
    activeKey: null,
    selectionGen: 0,
    cancelling: new Set(),
    answeredInteractions: new Set(),
    respondingInteractions: new Set(),
    // Process-step manual expansion overrides (groupId/stepId -> boolean)
    expandedGroups: new Map(),
    expandedSteps: new Map(),
    forking: new Set(), // session keys whose fork request is in flight
    // Composer trigger menu, claimed command & confirmations
    trigger: { open: false, kind: null, query: '', start: 0, end: 0, items: [], index: 0, note: '' },
    claimedCommand: null,
    commandCache: new Map(),
    sendPopoverOpen: false,
    pendingModelConfirm: null, // { sessionKey, model, scopeEffect }
    queueConfirm: null, // { sessionKey, text, files, queueCount, queueRevision }
    notice: null, // { kind, text }
    // Files (Stage 3 local delivery & save copy)
    inbox,
    selectedFiles: selected.values,
    deliveryStatus: '',
    uploading: false,
    uploadKey: null,
    mainTab: 'chat', // 'chat' | 'overview' | 'session'

    // Drawers & Popovers
    diagnosticsOpen: false,
    backgroundTasks: null,
    diagnosticsTab: 'overview', // 'activity' | 'overview' | 'session' | 'files'
    newSessionDialogOpen: false,
    filterPopoverOpen: false,
    settingsOpen: false,
    modelPopoverOpen: false,
    effortModel: null,
    permissionsPopoverOpen: false,

    retireSnapshot(key, { evicted = false } = {}) {
      const old = this.sessions.get(key);
      if (evicted && old?.mode === 'continue' && old.nativeHandle && this.drafts[key] && this.status?.instance) {
        const id = draftIdentity(this.status.instance, old);
        this.evictedDrafts.delete(id);
        this.evictedDrafts.set(id, key);
        if (this.evictedDrafts.size > SESSION_CACHE_LIMIT) this.evictedDrafts.delete(this.evictedDrafts.keys().next().value);
      }
      if (this.loadingHistory?.key === key) this.loadingHistory = null;
      const outgoing = this.outgoing.get(key);
      if (outgoing?.acceptedScope) this.outgoing.delete(key);
      this.messageCopies.delete(key);
      this.sessions.delete(key);
      this.modelCatalog.delete(key);
      this.permissionsCatalog.delete(key);
      this.commandCache.delete(key);
      for (const cache of [this.changesCache, this.expandedGroups, this.expandedSteps, this.expandedChanges, this.expandedChangeFiles]) {
        for (const id of cache.keys()) if (id.startsWith(key + ':')) cache.delete(id);
      }
    },

    // Move only unsent text. File grants and requests belong to one binding.
    tryMoveDraft(from, to) {
      if (from === to) return true;
      if (drafts.adoptText(to) || this.pendingRequests[to] || requests.read(to) ||
          this.selectedFiles[to]?.length || selected.read(to)?.length) return false;
      const text = this.drafts[from];
      if (text) {
        if (drafts.read(from) !== text) return false;
        delete this.drafts[from];
        this.saveDraft(to, text);
      }
      return true;
    },

    saveDraft(key, text, { typing = false } = {}) {
      if (!key) return;
      this.drafts[key] = text;
      if (typing && globalThis.requestAnimationFrame) {
        draftFrame ??= requestAnimationFrame(writeTyping);
        return;
      }
      this.flushDrafts();
    },

    flushDrafts() {
      if (draftFrame != null) cancelAnimationFrame(draftFrame);
      draftFrame = null;
      drafts.flush();
    },

    savePendingRequests() {
      requests.flush();
    },

    saveFiles() {
      // Delivery metadata is append-only. Only replace rows actually delivered
      // in this tab, preserving newer files and order from other tabs.
      const added = this.inbox.filter(item => !savedInbox.has(item));
      if (added.length) {
        const ids = new Set(added.map(item => item.resource_id));
        const prior = deliveredFiles().filter(item => !ids.has(item.resource_id));
        try {
          localStorage.setItem(STORAGE_KEYS.DELIVERIES, JSON.stringify([...added, ...prior]));
        } catch {
          // Keep the metadata for a retry. Do not persist dangling references.
          return;
        }
        savedInbox = new Set(this.inbox);
      }
      selected.flush();
    },

    sessionPointer(session) {
      return {
        instance: this.status?.instance,
        key: session.key,
        host: session.host,
        hostRef: session.hostRef,
        ...(session.deviceId && { deviceId: session.deviceId, agentId: session.agentId, shareId: session.shareId }),
        ...(session.deviceInstance && { deviceInstance: session.deviceInstance }),
        mode: session.mode,
        workspaceId: session.workspaceId,
        nativeHandle: session.nativeHandle,
        persisted: session.persisted,
        title: session.title,
      };
    },

    saveActivePointer(session) {
      if (session) saveStorageJson(STORAGE_KEYS.ACTIVE, {
        ...this.sessionPointer(session), narrowView: this.narrowView,
      });
    },

    loadActivePointer() {
      return loadStorageJson(STORAGE_KEYS.ACTIVE, null);
    },

    forgetActivePointer(key) {
      // A different tab may have activated a new session in the meantime.
      if (this.loadActivePointer()?.key === key) saveStorageJson(STORAGE_KEYS.ACTIVE, null);
    },

    restoreBinding(saved) {
      if (!saved?.nativeHandle || !saved.host || !saved.workspaceId) return null;
      const host = this.catalog?.hosts?.[saved.host];
      if (!host || host.state !== 'ready' || (saved.hostRef && host.hostRef !== saved.hostRef)) return null;
      const remote = isRemoteHost(saved.host) || saved.deviceId;
      const workspace = remote ? readableWorkspace(this, saved) : this.catalog.workspaces?.find(item =>
        item.host === saved.host && item.workspaceId === saved.workspaceId && item.hostRef === host.hostRef);
      if (remote && !workspace) return null;
      if (workspace?.canRead === false) return null;
      const entry = catalogSession(this.catalog, saved);
      if (entry?.offline) return null;
      if (entry?.hostRef && entry.hostRef !== host.hostRef) return null;
      if (!entry && !host.hasMore) return null;
      // An older pointer without a recorded mode cannot authorize a continuation.
      const mode = saved.mode === 'continue' && entry?.mode === 'continue' && workspace?.canContinue !== false
        ? 'continue' : 'read';
      return { host: saved.host, workspaceId: saved.workspaceId, nativeHandle: saved.nativeHandle, mode };
    },
  };
}

export function gatewayReady(status) {
  return status?.gateway?.state ? status.gateway.state === 'ready' : Boolean(status?.ready);
}

export function waitingForAgent(status) {
  return status?.workbench?.state === 'ready' &&
    (!gatewayReady(status) || Object.keys(status.agents ?? status.hosts ?? {}).length === 0);
}

export function workbenchHint(status) {
  if (!waitingForAgent(status)) return '';
  if (status.gateway?.state === 'error') return '本机服务不可用，请查看连接诊断。';
  if (status.gateway?.state === 'starting') return '正在连接本机服务…';
  if (status.agents && !Object.keys(status.agents).length) return status.connections
    ? '连接本机 Agent 后，即可添加工作区并开始会话。'
    : '连接 Agent 后即可开始会话。';
  return '';
}
