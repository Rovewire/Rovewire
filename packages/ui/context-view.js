import { el, reveal } from './dom.js';
import { attachmentDetails } from './attachments.js';
import { indexLiveTools, isTerminalTool, stepStatus, toolKind } from './timeline-model.js';
import { formatFileReference } from './markdown.js';
import { modeLabel } from './execution-mode.js';
import { featureEnabled, occupancyLabels } from './session-stream.js';
import { getSessionStatus, hasPendingInteractions, hostLabel, resolveWorkspaceName } from './state.js';
import {
  agentIcon, alertIcon, chevronIcon, conversationIcon, diffIcon, fileTypeIcon, folderIcon,
  historyIcon, modeIcon, modelIcon, pulseIcon, taskIcon, toolIcon,
} from './icons.js';

const records = new WeakMap();
const toolLists = new WeakMap();
const neat = value => typeof value === 'string' ? value.trim() : '';
const preview = value => neat(value).slice(0, 240).replace(/\s+/g, ' ');

// Keep only pointers into the transcript. Neither arguments, tool output nor
// private reasoning belong in this index. A new history window owns a new index.
export function indexContext(rows) {
  if (records.has(rows)) return records.get(rows);
  const changes = new Map(), media = new Map(), references = new Map(), tools = new Map();
  const gaps = { count: 0, recent: [] };
  let prompt, outcome;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) continue;
    const cursor = row.cursor;
    if (row.kind === 'gap') {
      gaps.count++;
      if (gaps.recent.length < 20) gaps.recent.push({ cursor, code: neat(row.code) || 'gap' });
    }
    if (row.kind === 'user' && !prompt) prompt = { cursor, text: preview(row.text) };
    if (row.kind === 'turn' && !prompt && !outcome) outcome = stepStatus(row.status);
    if (row.kind === 'event' && row.eventKey === 'workspace.changes') {
      const seq = row.value?.seq ?? cursor;
      if (seq != null && !changes.has(String(seq))) changes.set(String(seq), { cursor, seq });
    }
    if (row.kind === 'tool' && row.callId) {
      const latest = tools.get(row.callId);
      const name = neat(row.name);
      if (!latest) {
        tools.set(row.callId, { cursor, callId: row.callId, name, status: row.status });
      } else {
        // A proposal on another page can supply the name, never reopen a result.
        if (name && name !== 'tool') latest.name = name;
        if (isTerminalTool(row) && !isTerminalTool(latest)) {
          latest.cursor = cursor;
          latest.status = row.status;
        }
      }
    }
    if (row.kind !== 'user' && row.kind !== 'assistant') continue;
    for (const item of row.media || []) {
      if (item.availability !== 'available' || !item.resourceId || media.has(item.resourceId)) continue;
      media.set(item.resourceId, { item, cursor, output: row.kind === 'assistant' });
    }
    if (row.text?.includes('[rovewire-ref:')) {
      for (const [, path] of row.text.matchAll(/\[rovewire-ref:([^\]\r\n]{1,2048})\]/g)) {
        const file = formatFileReference(path);
        if (file && !references.has(file.fullPath)) references.set(file.fullPath, { file, cursor });
      }
    }
  }
  const index = { prompt, outcome, changes, media, references, tools, gaps };
  records.set(rows, index);
  return index;
}

export function hasContext(session) {
  if (!session) return false;
  const { changes, media, references, tools } = indexContext(session.rows || []);
  return Boolean(validPlan(session.plan) || hasPendingInteractions(session) || session.queue?.length ||
    session.liveTools?.length || tools.size || media.size || references.size ||
    (changes.size && featureEnabled(session, 'changes.summary')));
}

const taskStates = { pending: '未开始', in_progress: '进行中', completed: '已完成' };
function validPlan(plan) {
  return Array.isArray(plan?.items) && plan.items.length > 0 &&
    plan.items.every(item => neat(item?.text) && typeof item.state === 'string' && Object.hasOwn(taskStates, item.state));
}

function planProgress({ session }) {
  if (!validPlan(session.plan)) return;
  const items = session.plan.items.map(({ text, state }) => ({
    label: text.trim(), tone: state, status: taskStates[state], icon: size => taskIcon(state, size),
  }));
  const done = items.filter(item => item.tone === 'completed').length;
  // Keep the next task visible even when an earlier stage had many steps.
  const first = items.findIndex(item => item.tone !== 'completed');
  const compact = items.length > 6 && first >= 3;
  return {
    title: '任务计划', meta: done + ' / ' + items.length, items,
    grouped: compact ? items.slice(first) : null,
    showAll: compact ? '展开前 ' + first + ' 个已完成步骤' : '', showLess: '收起已完成步骤',
  };
}

// Instructions for leaving another application belong beside the composer.
// A short state here keeps the request heading readable in a narrow pane.
function turnState(session, index) {
  if (session.running) return '运行中';
  if (index.outcome) return index.outcome;
  if (session.occupancy === 'external_locked') return '外部占用';
  if (session.occupancy === 'external_unknown') return '未接管';
  if (session.occupancy === 'detached_idle') return '空闲';
  return occupancyLabels[session.occupancy];
}

function activity({ session, store, index }) {
  const status = getSessionStatus({}, session);
  const waiting = store.cancelling.has(session.key) ? '正在停止' : status.awaiting ? '待处理' : turnState(session, index);
  const note = !store.sending.has(session.key) && store.pendingRequests[session.key] && '等待发送回执';
  const items = [];
  if (status.awaiting) items.push({ icon: alertIcon, label: '查看待处理请求', tone: 'warn',
    meta: status.pendingCount || '', target: { dock: 'interaction' } });
  if (note) items.push({ icon: historyIcon, label: note, target: { dock: 'receipt' } });
  if (status.queueCount) items.push({ icon: conversationIcon, label: '排队消息',
    meta: status.queueCount, target: { dock: 'queue' } });
  if (index.prompt?.text) items.push({ label: index.prompt.text, target: { cursor: index.prompt.cursor },
    description: true });
  if (!items.length) return null;
  return { title: '本轮请求', meta: waiting, items };
}

function changedFiles({ store, session, index }) {
  if (!featureEnabled(session, 'changes.summary')) return;
  const items = [];
  let total;
  for (const { seq, cursor } of index.changes.values()) {
    const entry = store.changesCache.get(session.key + ':' + seq);
    if (entry?.availability !== 'available' || !entry.data?.files?.length) continue;
    const data = entry.data;
    for (const [fileIndex, f] of data.files.entries()) {
      const path = neat(f.display) || neat(f.path);
      if (!path) continue;
      items.push({ icon: diffIcon, label: path.split(/[\\/]/).pop() || path, title: path,
        added: f.added, deleted: f.deleted, target: { seq, fileIndex, cursor },
        focusKey: [seq, f.file_id, neat(f.path) || path] });
    }
    // A file may be edited in several turns. Never sum unrelated snapshots.
    total = { added: data.added, deleted: data.deleted, partial: data.has_more === true };
    break;
  }
  if (items.length) return { title: total.partial ? '最近文件变更（部分）' : '最近文件变更', ...total, items };
}

const operations = { read: '读取', edit: '编辑', search: '搜索', command: '命令' };

// Group completed calls by tool while keeping every addressable execution.
// An active call or a failure always retains its own row. Do not stringify
// thousands of tool targets on every status poll or editor update.
function executions({ index, session }) {
  const live = new Map();
  for (const [id, tool] of indexLiveTools(session.liveTools).byCallId) {
    const saved = index.tools.get(id);
    if (isTerminalTool(saved)) continue;
    live.set(id, { callId: id, name: saved?.name || neat(tool.name), status: tool.status });
  }
  const version = JSON.stringify([...live.values()]);
  const cached = toolLists.get(index);
  if (cached?.version === version) return cached.result;
  const items = [], grouped = [], completed = new Map();
  function append({ name, status, cursor, callId }) {
    if (!name) return;
    const kind = toolKind(name);
    const label = operations[kind] || name;
    const item = { kind, label, operation: label !== name ? name : '', meta: stepStatus(status),
      tone: status === 'error' || status === 'failed' ? 'danger' : status === 'running' ? 'running' : '',
      target: { cursor, callId } };
    items.push(item);
    if (status !== 'completed') return grouped.push(item);
    const recent = completed.get(name);
    if (recent) {
      recent.repetitions++;
      recent.meta = recent.repetitions + ' 次';
      recent.title = '定位最近一次 ' + name;
    } else {
      const first = { ...item, repetitions: 1 };
      completed.set(name, first);
      grouped.push(first);
    }
  }
  for (const tool of live.values()) append(tool);
  for (const [id, tool] of index.tools) if (!live.has(id)) append(tool);
  const result = items.length ? { title: '工具执行', meta: items.length + ' 次', items,
    grouped: grouped.length < items.length ? grouped : null } : null;
  toolLists.set(index, { version, result });
  return result;
}

function resources({ store, index }, output) {
  const items = [];
  for (const { item, cursor, output: generated } of index.media.values()) {
    if (output !== generated) continue;
    const info = attachmentDetails(item, store.inbox);
    if (!info.unavailable) items.push({ icon: size => fileTypeIcon(info.type, size),
      label: info.name, meta: info.size, target: { cursor }, focusKey: ['resource', item.resourceId] });
  }
  if (!output) for (const { file, cursor } of index.references.values()) {
    items.push({ icon: size => fileTypeIcon(file.fileKind, size), label: file.shortName,
      title: file.fullPath, meta: file.lineLabel, target: { cursor }, focusKey: ['reference', file.fullPath] });
  }
  if (items.length) return { title: output ? '输出内容' : '附件与引用', meta: items.length, items };
}

function details({ store, session, index }) {
  const label = hostLabel(session.host, store.status);
  const workspace = resolveWorkspaceName(session.workspaceId, session.host, store.catalog?.workspaces);
  const online = (store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected;
  const items = [
    { icon: size => agentIcon(label, size), label,
      meta: !store.sseConnected || !store.bindingReady ? '正在重连' : online ? '已连接' : '未连接',
      target: { tab: 'overview' } },
    workspace && { icon: folderIcon, label: workspace, meta: session.mode === 'read' ? '只读' :
      session.occupancy === 'external_locked' ? '外部占用' : '可续聊' },
    session.model?.model_id && { icon: modelIcon, label: session.model.model_id },
    modeLabel(session) && { icon: modeIcon, label: modeLabel(session), meta: '执行模式' },
    !index.prompt?.text && { icon: conversationIcon, label: '会话状态', meta: turnState(session, index) || '未报告' },
    { icon: pulseIcon, label: '协议与时序', target: { tab: 'session' } },
  ].filter(Boolean);
  return { title: '会话信息', items };
}

// A module projects actual snapshot data into rows. Returning no rows omits
// it entirely. Actions remain local navigation, never arbitrary host commands.
export const contextModules = [
  ['activity', activity], ['plan', planProgress], ['changes', changedFiles], ['outputs', data => resources(data, true)],
  ['tools', executions], ['sources', data => resources(data, false)], ['details', details],
];

export function contextSections(store, modules = contextModules) {
  const session = store.sessions.get(store.activeKey);
  if (!session) return [];
  const data = { session, store, index: indexContext(session.rows || []) };
  return modules.flatMap(([id, project]) => {
    const section = project(data);
    return section?.items?.length ? [{ id, ...section }] : [];
  });
}

function counts({ added, deleted, meta }) {
  if (Number.isSafeInteger(added) && Number.isSafeInteger(deleted)) {
    return el('span', { class: 'context-counts' }, el('span', { class: 'diff-add', text: '+' + added }),
      el('span', { class: 'diff-del', text: '−' + deleted }));
  }
  return meta ? el('span', { class: 'context-meta', text: meta }) : null;
}

export function createContextView({ onLocate }) {
  const panel = el('div', { class: 'context-sections' });
  const folded = new Set();
  const limits = new Map();
  const detailed = new Set();
  let key;
  const rendered = new Map();
  // A live call can gain a cursor and a file can move to a new index.
  // Keep stable identities in memory, never in DOM attributes.
  const focusKeys = new WeakMap();

  function row(item) {
    const action = item.target && (event => onLocate(item.target, event.currentTarget));
    const node = el(action ? 'button' : 'div', {
      class: 'context-row' + (item.description ? ' is-description' : ''),
      type: action ? 'button' : undefined, title: item.title || item.label, onclick: action,
      dataset: { tone: item.tone },
    }, item.kind ? toolIcon(item.kind) : item.icon?.(16), item.status && el('span', { class: 'sr-only', text: item.status }),
      el('bdi', { class: 'context-label' }, item.label,
      item.operation && el('span', { class: 'context-operation', text: item.operation })), counts(item));
    if (action) focusKeys.set(node, JSON.stringify(item.focusKey ?? item.target.callId ?? item.target));
    return node;
  }

  function sectionView(section) {
    const { id, items, grouped } = section;
    const body = el('div', { class: 'context-items', id: 'context-items-' + id });
    const toggle = el('button', { class: 'context-toggle', type: 'button',
      'aria-controls': body.id, onclick: () => {
        if (folded.has(id)) folded.delete(id);
        else folded.add(id);
        display();
        if (!body.hidden) reveal(body, 'translateY(-4px)', true);
      } },
      el('span', { text: section.title }), counts(section), chevronIcon(14));
    const more = el('button', { class: 'context-more', type: 'button', onclick: () => {
      const first = body.querySelectorAll('.context-row').length;
      limits.set(id, first + 20);
      display();
      const added = body.children[first];
      if (!added) return toggle.focus();
      if (added.tagName !== 'BUTTON') added.tabIndex = -1;
      added.focus();
    } });
    const mode = grouped && el('button', { class: 'context-more', type: 'button', onclick: () => {
      if (detailed.has(id)) detailed.delete(id);
      else detailed.add(id);
      limits.delete(id);
      display();
      mode.focus();
      reveal(body, 'translateY(-3px)', true);
    } });
    focusKeys.set(more, 'more');
    if (mode) focusKeys.set(mode, 'mode');
    function display() {
      body.hidden = folded.has(id);
      toggle.setAttribute('aria-expanded', String(!body.hidden));
      if (body.hidden) return body.replaceChildren();
      const compact = grouped && !detailed.has(id);
      const visible = compact ? grouped : items;
      const limit = limits.get(id) || (id === 'tools' ? 5 : 6);
      more.textContent = '再显示 ' + Math.min(20, visible.length - limit) + ' 项';
      if (mode) mode.textContent = compact ? section.showAll || '按执行顺序查看' : section.showLess || '按工具归纳';
      const nodes = visible.slice(0, limit).map((item, i) => {
        if (id !== 'tools' || !grouped || compact) return row(item);
        return row({ ...item, meta: '#' + (items.length - i) + ' · ' + item.meta });
      });
      body.replaceChildren(...nodes, ...(visible.length > limit ? [more] : []), ...(mode ? [mode] : []));
    }
    display();
    return el('section', { class: 'context-section', dataset: { module: id } }, toggle, body);
  }

  function render(store) {
    if (key !== store.activeKey) {
      key = store.activeKey;
      limits.clear();
      detailed.clear();
      rendered.clear();
      panel.replaceChildren();
    }
    const sections = contextSections(store);
    const ids = new Set(sections.map(s => s.id));
    for (const [id, record] of rendered) if (!ids.has(id)) {
      if (record.node.contains(document.activeElement)) {
        panel.closest('[role="tabpanel"]')?.focus({ preventScroll: true });
      }
      record.node.remove();
      rendered.delete(id);
    }
    for (const [i, section] of sections.entries()) {
      const { id } = section;
      const previous = rendered.get(id);
      const signature = id === 'tools' ? section.items : JSON.stringify(section);
      if (previous?.signature === signature) continue;
      const node = sectionView(section);
      const focused = previous?.node.contains(document.activeElement) && document.activeElement;
      const visible = focused && focused.matches(':focus-visible');
      if (previous) previous.node.replaceWith(node);
      else panel.insertBefore(node, panel.children[i] || null);
      if (focused) {
        const focusKey = focusKeys.get(focused);
        const matches = focusKey
          ? [...node.querySelectorAll('button')].filter(button => focusKeys.get(button) === focusKey) : [];
        const target = matches.length === 1 ? matches[0] : node.querySelector('.context-toggle');
        target.focus({ preventScroll: !visible });
      }
      if (!previous && panel.isConnected) reveal(node, 'translateY(5px)', true);
      rendered.set(id, { signature, node });
    }
    return panel;
  }
  return { render };
}
