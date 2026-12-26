import { loadStorageJson, saveStorageJson } from './dom.js';
import {
  getHostEntries, groupSessionsByWorkspace, hostLabel, launchTarget, workspaceChoices,
} from './state.js';

export const SIDEBAR_GROUPS = [
  { value: 'workspace', label: '工作区 → 会话' },
  { value: 'workspace-agent', label: '工作区 → Agent → 会话' },
  { value: 'agent-workspace', label: 'Agent → 工作区 → 会话' },
];

const groupingKey = 'rw_sidebar_grouping_v1';
export const sidebarPositionKey = 'rw_sidebar_position_v1';
const validGrouping = value => SIDEBAR_GROUPS.some(group => group.value === value);
let grouping;

export function getSidebarGrouping() {
  if (!grouping) {
    const saved = loadStorageJson(groupingKey, null);
    grouping = validGrouping(saved) ? saved : 'workspace';
  }
  return grouping;
}

// A layout hint only. Never persist catalog cursors, session identities,
// workspace names or grants to recover the previous viewport.
export function sidebarCatalogDepth() {
  const saved = loadStorageJson(sidebarPositionKey, null);
  const position = saved?.[getSidebarGrouping()];
  return Number.isFinite(position) && position > 0 && Number.isSafeInteger(saved.depth) ? saved.depth : 0;
}

export function setSidebarGrouping(value) {
  if (!validGrouping(value) || value === getSidebarGrouping()) return;
  grouping = value;
  saveStorageJson(groupingKey, value);
  window.dispatchEvent(new CustomEvent('rw-sidebar-grouping', { detail: value }));
}

// Persist only opaque disclosure keys. A directory key can be an absolute
// path, and neither paths nor session handles belong in layout preferences.
function disclosureKey(...parts) {
  let a = 2166136261, b = 5381;
  for (const char of JSON.stringify(parts)) {
    const code = char.codePointAt(0);
    a = Math.imul(a ^ code, 16777619);
    b = Math.imul(b, 33) ^ code;
  }
  return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36);
}

const disclosureStorage = 'rw_sidebar_folds_v1';
export function loadSidebarFolds() {
  const saved = loadStorageJson(disclosureStorage, []);
  return Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && /^[0-9a-z]{1,7}-[0-9a-z]{1,7}$/.test(id)) : [];
}

export function saveSidebarFolds(collapsed) {
  saveStorageJson(disclosureStorage, [...collapsed]);
}

export function sessionRowKey(item) {
  return JSON.stringify([item.host, item.hostRef, item.workspaceId, item.nativeHandle || item.boundKey || item.sessionId]);
}

// Recompute destinations from the current grants, including on menu refresh.
// A nested Agent group must never fall through to another installation.
export function creationTarget(group, directories, hosts, preferredHost, hostFilter) {
  const directory = directories.get(group.groupKey);
  if (!directory || group.isGeneral) return null;
  const required = group.host || hostFilter;
  if (required && hostFilter && required !== hostFilter) return null;
  const candidates = required ? [required] : [preferredHost, ...group.items.map(i => i.host), ...directory.byHost.keys()];
  for (const host of candidates) {
    const { workspaceId } = launchTarget(directory, hosts.get(host));
    if (workspaceId) return { host, workspaceId };
  }
  return null;
}

function splitByHost(items) {
  const byHost = new Map();
  for (const row of items) {
    if (!byHost.has(row.host)) byHost.set(row.host, []);
    byHost.get(row.host).push(row);
  }
  return byHost;
}

function agentGroup(mode, host, status, items, parent) {
  return {
    id: disclosureKey(mode, host, parent?.groupKey), host, name: hostLabel(host, status),
    agent: true, items, groupKey: parent?.groupKey, isGeneral: parent?.isGeneral,
  };
}

export function organizeGroups(groups, mode, status, directories) {
  if (mode === 'agent-workspace') {
    const agents = new Map();
    for (const group of groups) {
      const byHost = splitByHost(group.items);
      if (!byHost.size) {
        for (const [host, id] of directories.get(group.groupKey)?.byHost || []) {
          if (id) byHost.set(host, []);
        }
      }
      for (const [host, items] of byHost) {
        if (!agents.has(host)) {
          agents.set(host, { ...agentGroup(mode, host, status, []), children: [] });
        }
        const agent = agents.get(host);
        agent.children.push({ ...group, id: disclosureKey(mode, host, group.groupKey), host, items });
        for (const item of items) agent.items.push(item);
      }
    }
    return [...agents.values()];
  }
  return groups.map(group => ({
    ...group, id: disclosureKey(mode, group.groupKey),
    children: mode === 'workspace-agent' && group.items.length
      ? Array.from(splitByHost(group.items), ([host, items]) => agentGroup(mode, host, status, items, group))
      : null,
  }));
}

export function flattenGroups(groups, collapsed) {
  const rows = [];
  function visit(group, depth) {
    const closed = collapsed.has(group.id);
    rows.push({ key: group.id, group, closed, depth });
    if (closed) return;
    if (group.children) {
      for (const child of group.children) visit(child, depth + 1);
    } else {
      for (const item of group.items) rows.push({ key: sessionRowKey(item), item, depth });
    }
  }
  for (const group of groups) visit(group, 0);
  return rows;
}

// Catalog refreshes replace the collection, paging appends and forks prepend.
// Stream snapshots may replace an entire conversation while only its text
// changed. Observe the small set of fields that can affect grouping and order.
function projectionKey(store, hosts, mode, query) {
  return JSON.stringify([
    store.catalog?.sessions?.length, store.activeKey, Boolean(store.status?.connections),
    store.catalog?.workspaces?.map(w => w.canCreate),
    mode, query, store.hostFilter, store.statusFilter,
    hosts.map(host => [host.host, host.label]),
    Array.from(store.sessions, ([key, s]) => [
      key, s.title, s.running, s.summary?.count, s.pending?.length, s.pendingKinds?.length,
      s.queue?.length, s.mode, s.occupancy, s.lastActivity, s.forkedFrom?.title,
    ]),
    Object.keys(store.drafts).filter(key => store.drafts[key]?.trim()),
  ]);
}

export function createSidebarProjection() {
  let catalog, previous, projection;
  return function project(store, mode, query = null) {
    const hosts = getHostEntries(store.status, store.catalog);
    const key = projectionKey(store, hosts, mode, query);
    if (catalog === store.catalog && key === previous) return projection;
    const searching = query !== null;
    const { groups, counts } = groupSessionsByWorkspace(
      store.catalog?.sessions || [], store.catalog?.workspaces || [], {
        boundSessions: store.sessions, activeKey: store.activeKey, drafts: store.drafts,
        status: store.status, searchQuery: query,
        hostFilter: searching ? '' : store.hostFilter,
        statusFilter: searching ? 'all' : store.statusFilter,
      });
    const directories = new Map(workspaceChoices(store.catalog?.workspaces).map(dir => [dir.key, dir]));
    if (!searching && !store.hostFilter && store.statusFilter === 'all' && store.status?.connections) {
      const seen = new Set(groups.map(group => group.groupKey));
      for (const directory of directories.values()) {
        if (!seen.has(directory.key)) {
          groups.push({ groupKey: directory.key, name: directory.label, fullPath: directory.fullPath, items: [] });
        }
      }
    }
    projection = { groups: organizeGroups(groups, mode, store.status, directories), counts, directories };
    catalog = store.catalog;
    previous = key;
    return projection;
  };
}
