import { el, reveal } from './dom.js';
import { attachmentDetails } from './attachments.js';
import { formatFileReference } from './markdown.js';
import { modeLabel } from './execution-mode.js';
import { featureEnabled } from './session-stream.js';
import { getSessionStatus, hostLabel, resolveWorkspaceName } from './state.js';
import {
  agentIcon, alertIcon, chevronIcon, conversationIcon, diffIcon, fileTypeIcon, folderIcon,
  modeIcon, modelIcon, pulseIcon, subagentIcon, taskIcon, terminalIcon,
} from './icons.js';

const records = new WeakMap();
const neat = value => typeof value === 'string' ? value.trim() : '';

// Only file inspection and diagnostics need transcript pointers. Opening
// the task overview must never traverse the tool history or its arguments.
export function indexContext(rows) {
  if (records.has(rows)) return records.get(rows);
  const changes = new Map(), media = new Map(), references = new Map();
  const gaps = { count: 0, recent: [] };
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) continue;
    const cursor = row.cursor;
    if (row.kind === 'gap') {
      gaps.count++;
      if (gaps.recent.length < 20) gaps.recent.push({ cursor, code: neat(row.code) || 'gap' });
    }
    if (row.kind === 'event' && row.eventKey === 'workspace.changes') {
      const seq = row.value?.seq ?? cursor;
      if (seq != null && !changes.has(String(seq))) changes.set(String(seq), { cursor, seq });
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
  const index = { changes, media, references, gaps };
  records.set(rows, index);
  return index;
}

function access(session, tasks, op) {
  return tasks && tasks.key === session.key && session.capabilities?.operations?.[op]?.enabled === true;
}

export function hasContext(session, tasks) {
  return Boolean(session && (validPlan(session.plan) ||
    (access(session, tasks, 'agent.list') && tasks.agents.length) ||
    (access(session, tasks, 'job.list') && tasks.jobs.length)));
}

const childState = { accepted: '启动中', resident: '驻留', inactive: '未活跃' };
const jobState = { running: '运行中', stopping: '停止中', failed: '失败', completed: '已完成', killed: '已停止' };

// Long-lived sessions can accumulate many finished tasks. Keep active and
// failed tasks visible, retain the source order within each group.
function taskList(title, items, partial) {
  if (!items.length) return;
  const live = items.filter(item => item.active);
  const past = items.filter(item => !item.active);
  return {
    title, items: live.concat(past), meta: partial ? '部分 · ' + items.length : items.length,
    grouped: live.length && past.length ? live : null,
    showAll: '查看其余 ' + past.length + ' 项', showLess: '收起',
  };
}

function children({ store, session }) {
  const tasks = store.backgroundTasks;
  if (!access(session, tasks, 'agent.list')) return;
  return taskList('子代理', tasks.agents.map(({ label, state }, i) => ({
    label: label || '子代理 ' + (i + 1), meta: childState[state], icon: subagentIcon,
    active: state !== 'inactive', tone: state === 'inactive' ? 'inactive' : 'running',
  })), tasks.partialAgents);
}

function jobs({ store, session }) {
  const tasks = store.backgroundTasks;
  if (!access(session, tasks, 'job.list')) return;
  return taskList('后台任务', tasks.jobs.map(({ kind, state, progress }) => ({
    label: kind, meta: jobState[state], icon: terminalIcon, progress,
    active: ['running', 'stopping', 'failed'].includes(state),
    tone: state === 'failed' ? 'danger' : state === 'running' ? 'running' : state,
  })), tasks.partialJobs);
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

// Explicitly opening the rail in an ordinary chat still gives access to
// the session and its files. This fallback never auto-opens the rail.
function details({ store, session }) {
  if (hasContext(session, store.backgroundTasks)) return;
  const label = hostLabel(session.host, store.status);
  const workspace = resolveWorkspaceName(session.workspaceId, session.host, store.catalog?.workspaces);
  const online = (store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected;
  const status = getSessionStatus({}, session);
  const items = [
    status.awaiting && { icon: alertIcon, label: '待处理请求', tone: 'warn',
      meta: status.pendingCount || '', target: { dock: 'interaction' } },
    status.queueCount && { icon: conversationIcon, label: '排队消息',
      meta: status.queueCount, target: { dock: 'queue' } },
    { icon: size => agentIcon(label, size), label,
      meta: !store.sseConnected || !store.bindingReady ? '正在重连' : online ? '已连接' : '未连接',
      target: { tab: 'overview' } },
    workspace && { icon: folderIcon, label: workspace, meta: session.mode === 'read' ? '只读' :
      session.occupancy === 'external_locked' ? '外部占用' : '可续聊' },
    session.model?.model_id && { icon: modelIcon, label: session.model.model_id },
    modeLabel(session) && { icon: modeIcon, label: modeLabel(session), meta: '执行模式' },
    { icon: pulseIcon, label: '会话诊断', target: { tab: 'session' } },
  ].filter(Boolean);
  return { title: '当前会话', items };
}

// Modules project authorized data. No module parses arbitrary tool names,
// arguments or output to infer a worker or a background job.
export const contextModules = [
  ['agents', children], ['jobs', jobs], ['plan', planProgress], ['details', details],
];
export const fileModules = [
  ['changes', changedFiles], ['outputs', data => resources(data, true)], ['sources', data => resources(data, false)],
];

export function contextSections(store, modules = contextModules) {
  const session = store.sessions.get(store.activeKey);
  if (!session) return [];
  const data = { session, store, get index() { return indexContext(session.rows || []); } };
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

export function createContextView({ onLocate }, modules = contextModules) {
  const panel = el('div', { class: 'context-sections' });
  const folded = new Set();
  const limits = new Map();
  const detailed = new Set();
  let key;
  const rendered = new Map();
  // A file can move to a new index in an updated summary.
  // Keep stable identities in memory, never in DOM attributes.
  const focusKeys = new WeakMap();

  function row(item) {
    const action = item.target && (event => onLocate(item.target, event.currentTarget));
    const node = el(action ? 'button' : 'div', {
      class: 'context-row', type: action ? 'button' : undefined,
      title: item.title || (item.progress ? item.label + ' · ' + item.progress : item.label), onclick: action,
      dataset: { tone: item.tone },
    }, item.icon?.(16), item.status && el('span', { class: 'sr-only', text: item.status }),
      el('bdi', { class: 'context-label' }, item.label,
        item.progress && el('span', { class: 'context-progress', text: item.progress })), counts(item));
    if (action) focusKeys.set(node, JSON.stringify(item.focusKey ?? item.target));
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
      const limit = limits.get(id) || 6;
      more.textContent = '再显示 ' + Math.min(20, visible.length - limit) + ' 项';
      if (mode) mode.textContent = compact ? section.showAll : section.showLess;
      const nodes = visible.slice(0, limit).map(row);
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
    const sections = contextSections(store, modules);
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
      const signature = JSON.stringify(section);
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
