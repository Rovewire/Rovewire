/**
 * Pure Timeline Model (R3 Fidelity):
 * 1. Null/undefined text guard (eliminates literal "null" / "undefined").
 * 2. Gap isolation (`adaptation_incomplete` / `gap.recorded` moved out of chat flow).
 * 3. Formal prose vs. borderless process-step layering (formal prose NEVER collapsed/reordered).
 * 4. Auto-collapse of contiguous completed process steps once subsequent prose appears or turn settles.
 * 5. R3 three-state tool details (`available` | `restricted` | `not_recorded`) with JSON parsing,
 *    Object formatting, `details.diff/patch`, `error {name,code,reason}`, and `liveTools` dedup.
 * 6. `workspace.changes` events promoted to dedicated Turn File Changes segments.
 * 7. Controlled reasoning (`reasoningState`: `available` | `restricted` | `not_recorded`).
 */

import { hostProblem } from './agent-connections.js';
import { collectContext } from './context-index.js';

const RESTRICTED_REASONING_MARKERS = new Set(['[思考内容受限]', 'restricted']);
const FAILURE_GUIDANCE = new Map([
  ['authentication', '当前账号未通过验证。请重新登录或更新凭据后再试。'],
  ['provider_ineligible', '当前账号或所在地区暂不支持这项服务。'],
]);

export function safeString(value) {
  return typeof value === 'string' ? value : '';
}

// Index the displayed history only. Process details, drafts and raw host
// records must never become preview text.
export function buildTurnIndex(segments) {
  const turns = [];
  const excerpt = text => {
    // Short replies usually fit. Avoid an iterator and a match object per
    // word. Bound even the first match in a huge, unbroken command line.
    text = safeString(text);
    if (text.length <= 180) return text.trim().replace(/\s+/g, ' ');
    let line = '';
    for (const [word] of text.matchAll(/\S{1,181}/g)) {
      if (line) line += ' ';
      line += word.slice(0, 181 - line.length);
      if (line.length > 180) return line.slice(0, 180).replace(/[\uD800-\uDBFF]$/, '') + '…';
    }
    return line;
  };
  let turn;
  for (const seg of segments) {
    if (seg.type === 'user') {
      const prompt = excerpt(seg.text) || (seg.media?.length ? '附件消息' : '空消息');
      turn = { id: seg.id, cursor: seg.cursor, prompt, reply: '' };
      turns.push(turn);
    } else if (turn && seg.type === 'assistant' && turn.reply.length < 180) {
      const text = excerpt(seg.text) || (seg.media?.length ? '附件回复' : '');
      if (text) turn.reply = turn.reply ? excerpt(turn.reply + ' ' + text) : text;
    } else if (turn && seg.type === 'turn-outcome' && !turn.reply) {
      turn.reply = excerpt(seg.text);
    }
  }
  return turns;
}

// Keep an exchange intact when paging the rendered transcript. A page may
// also begin with a reply from the previous server-side history window.
export function historyPages(segments, pageSize = 12) {
  const pages = [];
  let first = 0;
  let count = 0;
  let start = 0;
  for (const [i, item] of segments.entries()) {
    if (item.type !== 'user') continue;
    if (count === pageSize) {
      pages.push({ first, count, start, end: i });
      first += count;
      count = 0;
      start = i;
    }
    count++;
  }
  pages.push({ first, count, start, end: segments.length });
  return pages;
}

// Several blocks can share a cursor. A direct call or change identifier
// selects that item only. A cursor alone prefers the public message.
export function findTimelineEvent(segments, { cursor, callId, seq }) {
  if (!callId && seq == null && !cursor) return null;
  let fallback = null;
  for (const [index, segment] of segments.entries()) {
    if (callId) {
      const step = segment.steps?.find(s => s.callId === callId);
      if (step) return { index, segment, step };
    } else if (seq != null) {
      if (segment.type === 'file-changes' && String(segment.seq) === String(seq)) {
        // The most recent summary for this turn supersedes earlier events.
        fallback = { index, segment };
      }
    } else if (segment.cursor === cursor) {
      return { index, segment };
    } else if (!fallback) {
      const step = segment.steps?.find(s => s.cursor === cursor);
      if (step) fallback = { index, segment, step };
      else if (segment.previousCursors?.includes(cursor)) fallback = { index, segment };
    }
  }
  return fallback;
}

/**
 * Extracts sanitized live streaming drafts. Never yields literal "null"/"undefined".
 */
export function extractLiveDrafts(drafts, isRunning, liveTools = [], rows = []) {
  // A live baseline can overlap the committed prefix until the turn closes.
  const committed = new Set();
  const list = Array.isArray(drafts) ? drafts : [];
  const thinking = list.some(d => d?.kind === 'reasoning' || d?.kind === 'thinking');
  for (let i = rows.length - 1; thinking && i >= 0 && rows[i].kind !== 'user'; i--) {
    const row = rows[i];
    if (row.kind !== 'assistant') continue;
    if (row.reasoning) committed.add(row.reasoning.trim());
    for (const b of row.blocks || []) if (b.kind === 'reasoning' && b.text) committed.add(b.text.trim());
  }
  const textParts = [];
  const reasoningParts = [];
  const toolPlaceholders = [];
  const last = rows.at(-1);
  let truncated = Boolean(isRunning && last?.kind === 'gap' && last.code === 'window_limit');

  for (const d of list) {
    if (!d || typeof d !== 'object') continue;
    if (d.restricted || (d.availability && d.availability !== 'available')) continue;
    if (d.truncated === true) truncated = true;
    const text = safeString(d.text);
    if (d.kind === 'agent' || d.kind === 'text') {
      if (text) textParts.push(text);
    } else if (d.kind === 'reasoning' || d.kind === 'thinking') {
      if (text && !RESTRICTED_REASONING_MARKERS.has(text.trim())) {
        if (!committed.has(text.trim())) {
          reasoningParts.push(text);
          committed.add(text.trim());
        }
      }
    } else if (d.kind === 'tool' || d.kind === 'tool_call') {
      toolPlaceholders.push({
        callId: safeString(d.call_id || d.callId),
        name: safeString(d.name) || 'Tool',
        status: safeString(d.status) || 'running',
      });
    }
  }

  const normalizedLiveTools = (Array.isArray(liveTools) ? liveTools : [])
    .filter((t) => t && typeof t === 'object')
    .map(liveToolMetadata);

  const text = textParts.join('');
  const reasoning = reasoningParts.join('\n').trim();
  const hasVisibleContent = Boolean(text || reasoning || truncated || toolPlaceholders.length || normalizedLiveTools.length);

  return {
    visible: Boolean(isRunning || hasVisibleContent),
    waitingForFirstChunk: Boolean(isRunning && !hasVisibleContent),
    truncated,
    text,
    reasoning,
    toolPlaceholders,
    liveTools: normalizedLiveTools,
  };
}

/**
 * Partitions raw history rows:
 * - `gap.recorded` (`adaptation_incomplete`, etc.) -> extracted into `diagnosticsGaps`.
 * - Everything else remains in exact chronological order in `visibleRows`.
 */
export function partitionTimelineRows(rows) {
  const visibleRows = [];
  const diagnosticsGaps = [];
  const collect = collectContext(rows);

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    collect?.(row);
    if (row.kind === 'gap') {
      diagnosticsGaps.push({
        cursor: safeString(row.cursor),
        code: safeString(row.code) || 'gap',
        occurredAt: row.occurredAt ?? null,
      });
      continue;
    }
    visibleRows.push(row);
  }

  return { visibleRows, diagnosticsGaps };
}

/**
 * Parses and formats tool arguments:
 * - Some producers send JSON strings (parsed & pretty-printed; extracts command/path headline when present).
 * - Others send plain objects (pretty-printed JSON; extracts command/path headline when present).
 */
export function formatToolArguments(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) {
    return { formatted: '', parsed: null, commandLine: '', targetPath: '' };
  }
  let parsed = null;
  let formatted;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { formatted: '', parsed: null, commandLine: '', targetPath: '' };
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        parsed = obj;
      } else {
        formatted = trimmed;
      }
    } catch {
      formatted = trimmed;
    }
  } else if (typeof rawArgs === 'object') {
    parsed = rawArgs;
  } else {
    formatted = String(rawArgs);
  }

  const commandLine = typeof parsed?.command === 'string'
    ? parsed.command.trim()
    : typeof parsed?.cmd === 'string'
      ? parsed.cmd.trim()
      : '';
  const targetPath = typeof parsed?.path === 'string'
    ? parsed.path.trim()
    : typeof parsed?.file_path === 'string'
      ? parsed.file_path.trim()
      : typeof parsed?.file === 'string'
        ? parsed.file.trim()
        : '';

  return {
    parsed, commandLine, targetPath,
    get formatted() {
      if (formatted === undefined) {
        try { formatted = JSON.stringify(parsed, null, 2); }
        catch { formatted = String(rawArgs); }
      }
      return formatted;
    },
  };
}

// Whitespace-only output should not open an empty disclosure. Otherwise
// indentation, trailing spaces and line endings belong to the source.
function toolText(value) {
  return typeof value === 'string' && /\S/.test(value) ? value : '';
}

export function formatToolError(rawErr) {
  if (!rawErr) return '';
  if (typeof rawErr === 'string') return toolText(rawErr);
  if (typeof rawErr === 'object') {
    const parts = [];
    if (rawErr.code) parts.push(`[${rawErr.code}]`);
    if (rawErr.name) parts.push(String(rawErr.name));
    const head = parts.join(' ');
    const reason = toolText(rawErr.reason || rawErr.message);
    if (head && reason) return `${head}: ${reason}`;
    return head || reason;
  }
  return String(rawErr);
}

function extractPiDetails(details) {
  if (!details || typeof details !== 'object') return null;
  const diff = toolText(details.diff) || toolText(details.patch);
  const firstChangedLine = Number.isFinite(Number(details.firstChangedLine))
    ? Number(details.firstChangedLine)
    : null;
  const metaNotes = [];
  if (details.linesTruncated) metaNotes.push('输出行已截断');
  if (details.truncation) metaNotes.push(`截断信息：${typeof details.truncation === 'string' ? details.truncation : JSON.stringify(details.truncation)}`);
  if (details.fullOutputPath) metaNotes.push(`完整输出路径：${details.fullOutputPath}`);
  if (details.fullOutputError) metaNotes.push(`完整输出读取错误：${details.fullOutputError}`);
  if (details.matchLimitReached) metaNotes.push('匹配数达到上限');
  if (details.resultLimitReached) metaNotes.push('结果数达到上限');
  if (details.entryLimitReached) metaNotes.push('条目数达到上限');
  if (details.imageUnsupportedByModel) metaNotes.push('当前模型不支持图像内容');

  if (!diff && !metaNotes.length) return null;
  return { diff, firstChangedLine, metaNotes };
}

const activeStatuses = new Set(['running', 'accepted', 'queued', 'pending', 'proposed', 'awaiting', 'awaiting_approval']);
const stepLabels = {
  completed: '已完成', failed: '失败', error: '失败', cancelled: '已取消', interrupted: '已中断',
  running: '运行中', accepted: '已受理', queued: '已排队', pending: '等待中', proposed: '等待中',
  awaiting: '等待中', awaiting_approval: '等待确认', unknown: '状态未知',
};

export function stepStatus(status) {
  return Object.hasOwn(stepLabels, status) ? stepLabels[status] : '状态未知';
}

export function isStepActiveOrAttention(step) {
  return activeStatuses.has(step.status) || ['failed', 'error', 'unknown'].includes(step.status);
}

// Classification is shared by the transcript and the session inspector.
// Do not infer targets or success from potentially restricted arguments.
export function toolKind(name) {
  if (/^(?:bash|shell|exec|sh|terminal|run_command|exec_command|shell_command)$/i.test(name)) return 'command';
  if (/^(?:read|read_file|view_file)$/i.test(name)) return 'read';
  if (/^(?:edit|write|write_file|edit_file|apply_patch|multiedit)$/i.test(name)) return 'edit';
  if (/^(?:search|grep|glob|search_files)$/i.test(name)) return 'search';
  return 'tool';
}

const actionLabels = { command: '条命令', read: '次读取', edit: '次编辑', search: '次搜索', tool: '次工具调用' };

function actionLabel(step) {
  if (step.kind === 'thinking') return '段思考';
  if (step.kind === 'command' || step.eventKey === 'command') return actionLabels.command;
  return step.kind === 'tool' ? actionLabels[step.toolKind] : '条记录';
}

function summarizeProcessGroup(steps) {
  if (steps.length === 1) return steps[0].summary;
  const counts = new Map();
  for (const step of steps) {
    const label = actionLabel(step);
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const entries = [...counts];
  if (entries.length > 3) {
    const other = steps.length - entries[0][1] - entries[1][1];
    entries.splice(2, entries.length, ['项其他操作', other]);
  }
  return entries.map(([label, count]) => `${count} ${label}`).join(' · ');
}

class ProcessGroup {
  #summary;

  constructor(steps, settled) {
    this.type = 'process-group';
    this.id = `grp:${steps[0].id}`;
    this.steps = steps;
    this.hasAttention = steps.some(isStepActiveOrAttention);
    this.hasError = steps.some(step => step.status === 'failed' || step.status === 'error');
    this.isActive = steps.some(step => activeStatuses.has(step.status));
    this.autoCollapsed = !this.hasAttention && settled;
  }

  get summary() { return this.#summary ??= summarizeProcessGroup(this.steps); }
}

export function isTerminalTool(tool) {
  return tool?.phase === 'tool_execution_end' || tool?.phase === 'end' ||
    ['completed', 'failed', 'error', 'cancelled', 'interrupted'].includes(tool?.status);
}

// Share progress, never arguments or output, between the transcript and inspector.
// A finished phase alone says nothing about success or failure.
function liveToolMetadata(tool) {
  const duration = tool.duration_ms ?? tool.durationMs;
  return {
    callId: safeString(tool.call_id || tool.callId),
    name: safeString(tool.name) || 'Tool',
    phase: safeString(tool.phase),
    status: safeString(tool.status) || (isTerminalTool(tool) ? 'unknown' : 'running'),
    durationMs: duration != null && Number.isFinite(Number(duration)) ? Number(duration) : null,
  };
}

export function indexLiveTools(liveTools) {
  const byCallId = new Map();
  const anonymous = [];
  for (const tool of Array.isArray(liveTools) ? liveTools : []) {
    if (!tool || typeof tool !== 'object') continue;
    const entry = liveToolMetadata(tool);
    if (!entry.callId) anonymous.push(entry);
    else if (!isTerminalTool(byCallId.get(entry.callId))) byCallId.set(entry.callId, entry);
  }
  return { byCallId, anonymous };
}

// A long session can contain thousands of folded calls. Share the accessors
// instead of allocating closures for every call. Only authorized arguments
// are retained, and formatting remains deferred to the open disclosure.
class ToolStep {
  #args;
  #parsed;

  constructor(fields, args) {
    Object.assign(this, fields);
    this.#args = args;
  }

  #arguments() {
    return this.#parsed ??= formatToolArguments(this.#args);
  }

  get summary() {
    if (!this.hasDetail) {
      const action = { read: '读取', edit: '编辑', search: '搜索', command: '命令' }[this.toolKind] || this.name;
      return this.status === 'completed' ? action + this.statusLabel : action;
    }
    const { commandLine, targetPath } = this.#arguments();
    if (commandLine) {
      const short = commandLine.length > 56 ? commandLine.slice(0, 56) + '…' : commandLine;
      return `${this.name} · ${short}`;
    }
    if (targetPath) return `${this.name} · ${targetPath.split(/[\\/]/).pop() || targetPath}`;
    return this.isShell ? `运行命令 · ${this.name}` : `调用工具 · ${this.name}`;
  }

  get argsFormatted() { return this.#arguments().formatted; }
  get commandLine() { return this.#arguments().commandLine; }
  get commandOnly() {
    if (!this.isShell) return false;
    const { parsed, commandLine } = this.#arguments();
    return Boolean(commandLine) && Object.keys(parsed).length === 1 &&
      (parsed.command === commandLine || parsed.cmd === commandLine);
  }
}

function buildToolStep(row, index, liveByCallId = new Map()) {
  const callId = safeString(row.callId);
  const live = callId ? liveByCallId.get(callId) : null;
  const name = safeString(row.name) || safeString(live?.name) || 'Tool';
  const rawStatus = live && !isTerminalTool(row) ? live.status : safeString(row.status);
  const status = Object.hasOwn(stepLabels, rawStatus) ? rawStatus : 'unknown';

  const mayShowResult = row.availability === 'available' || (!row.availability && !row.restricted);
  const output = mayShowResult ? toolText(row.output) : '';
  const errorText = mayShowResult ? formatToolError(row.error) : '';
  const piDetails = mayShowResult ? extractPiDetails(row.details) : null;
  const duration = row.durationMs ?? live?.duration_ms ?? live?.durationMs;
  const durationMs = duration != null && Number.isFinite(Number(duration)) ? Number(duration) : null;
  const mayShowArgs = row.argumentsState === 'available' ||
    (!row.argumentsState && !row.restricted && row.availability !== 'restricted');
  const args = mayShowArgs ? row.arguments : undefined;
  const hasArgs = typeof args === 'string' ? Boolean(args.trim()) : args != null;
  // Determine exact three-state argumentsState & availability per R3 contract
  const argumentsState = ['available', 'restricted', 'not_recorded'].includes(row.argumentsState)
    ? row.argumentsState
    : (hasArgs ? 'available' : (row.restricted ? 'restricted' : 'not_recorded'));

  const availability = ['available', 'restricted', 'not_recorded'].includes(row.availability)
    ? row.availability
    : (row.restricted ? 'restricted' : ((output || errorText || piDetails) ? 'available' : 'not_recorded'));

  const hasAvailableArgs = argumentsState === 'available' && hasArgs;
  const hasAvailableResult = availability === 'available' && Boolean(output || errorText || piDetails);
  const hasDetail = hasAvailableArgs || hasAvailableResult;

  const isRestricted = !hasDetail && (availability === 'restricted' || argumentsState === 'restricted' || Boolean(row.restricted));
  const isNotRecorded = !hasDetail && !isRestricted && !activeStatuses.has(status);

  let stateNote = '';
  if (isRestricted) stateNote = '详情受限';
  else if (isNotRecorded) stateNote = '未记录详情';

  const operation = toolKind(name);
  const isShell = operation === 'command';
  return new ToolStep({
    id: `tool:${callId || safeString(row.cursor) || index}`,
    cursor: safeString(row.cursor),
    callId,
    kind: 'tool',
    toolKind: operation,
    name,
    status,
    statusLabel: stepStatus(status),
    argumentsState,
    availability,
    output: availability === 'available' ? output : '',
    truncated: availability === 'available' && row.truncated === true,
    errorText: availability === 'available' ? errorText : '',
    piDetails: availability === 'available' ? piDetails : null,
    durationMs,
    hasDetail,
    restricted: isRestricted,
    restrictedReason: stateNote,
    isShell,
  }, hasAvailableArgs ? args : undefined);
}

function buildThinkingStep(row, baseId) {
  const state = ['available', 'restricted', 'not_recorded'].includes(row.reasoningState)
    ? row.reasoningState
    : null;
  const trimmed = safeString(row.reasoning).trim();

  if (state === 'restricted' || (!state && RESTRICTED_REASONING_MARKERS.has(trimmed))) {
    return {
      id: `think:${baseId}`,
      cursor: safeString(row.cursor),
      kind: 'thinking',
      summary: '思考过程',
      detail: '',
      hasDetail: false,
      restricted: true,
      restrictedReason: '策略受限，未公开原文',
      status: 'completed',
      statusLabel: '已完成',
    };
  }
  if (state === 'not_recorded' || !trimmed || RESTRICTED_REASONING_MARKERS.has(trimmed)) {
    return null;
  }
  return {
    id: `think:${baseId}`,
    cursor: safeString(row.cursor),
    kind: 'thinking',
    summary: '思考过程',
    detail: trimmed,
    hasDetail: true,
    restricted: false,
    restrictedReason: '',
    status: 'completed',
    statusLabel: '已完成',
  };
}

const interactionNames = new Map([
  ['approval', '操作授权'], ['command_approval', '命令执行'], ['file_approval', '文件修改'],
  ['permissions', '权限请求'], ['confirm', '操作确认'], ['question', '问题'],
  ['request_user_input', '问题'], ['select', '选项'], ['input', '文本输入'],
  ['editor', '内容编辑'], ['elicitation', '信息请求'],
]);
const decisions = new Map([
  ['allow_once', '已允许一次'], ['allow_session', '本次会话已允许'], ['allow_rule', '已应用规则'],
  ['decline', '已拒绝'], ['cancel', '已取消'],
]);
const closedReasons = new Map([
  ['answered', '已答复'], ['resolved_externally', '已在其他窗口处理'],
  ['withdrawn', '已撤回'], ['expired', '已过期'], ['unavailable', '已失效'],
]);

function readableEvent(value) {
  return !value.restricted && !value.is_secret && (!value.availability || value.availability === 'available');
}

// Projections can contain routing IDs, private answers and future fields.
// Only project recognized display fields, never serialize the payload.
function commandFields(value) {
  const visible = readableEvent(value);
  const raw = visible ? safeString(value.name || value.command_id || value.commandId).trim().replace(/^\//, '') : '';
  const name = /^[\p{L}\p{N}_.:-]{1,96}$/u.test(raw) && !/^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(raw)
    ? '/' + raw : '';
  const state = visible ? value.arguments_state ?? value.argumentsState : 'restricted';
  const show = !state || state === 'available';
  const command = show && toolText(value.command);
  const args = show && toolText(value.arguments);
  const detail = args ? [command || name, args].filter(Boolean).join(' ') : command || '';
  return { toolKind: 'command', summary: name ? '命令 ' + name : '命令记录',
    detailTitle: '命令内容', detail, hasDetail: Boolean(detail) };
}

function buildEventStep(row, index) {
  const key = safeString(row.eventKey);
  const value = readableEvent(row) && row.value;
  const val = value && typeof value === 'object' && readableEvent(value) ? value : {};
  const step = {
    id: 'event:' + (safeString(row.cursor) || index),
    cursor: safeString(row.cursor),
    kind: 'process-event', eventKey: key, summary: '操作记录',
    detail: '', hasDetail: false, status: 'completed', statusLabel: '已记录',
  };
  const state = safeString(val.state || val.status);
  if (Object.hasOwn(stepLabels, state)) {
    step.status = state;
    step.statusLabel = stepStatus(state);
  }
  if (key === 'command') return { ...step, ...commandFields(val) };
  if (key === 'compaction') step.summary = step.status === 'completed' ? '已压缩会话上下文' : '压缩会话上下文';
  if (key === 'interaction.history') {
    const kind = interactionNames.get(val.kind) || '交互记录';
    const outcome = decisions.get(val.decision) || closedReasons.get(val.reason);
    step.summary = outcome ? kind + ' · ' + outcome : kind;
  }
  return step;
}

// The host combines calls and results within a history page. Across pages
// a late proposal may supply arguments but cannot reopen a finished call.
function mergeToolRows(prior, row) {
  const result = isTerminalTool(prior) && !isTerminalTool(row) ? prior : row;
  const input = row.arguments == null && row.argumentsState !== 'restricted' && !row.restricted ? prior : row;
  return {
    ...result,
    name: prior.name && prior.name !== 'tool' ? prior.name : row.name || prior.name,
    arguments: input.arguments,
    argumentsState: input.argumentsState ?? (input.restricted ? 'restricted' : undefined),
    ...(row.restricted || row.availability === 'restricted' ? { availability: 'restricted', restricted: true } : {}),
  };
}

// A tool may arrive before or after its parent message.
// Place each call at the parent's content block, keeping unlinked calls in place.
function orderedRows(rows, liveByCallId) {
  const tools = new Map();
  const linked = new Set();
  for (const row of rows) {
    if (row.kind === 'tool' && row.callId) {
      const prior = tools.get(row.callId);
      tools.set(row.callId, prior ? mergeToolRows(prior, row) : row);
    }
    if (row.kind === 'assistant') {
      for (const id of row.toolCalls || []) linked.add(id);
      for (const block of row.blocks || []) if (block.kind === 'tool' && block.callId) linked.add(block.callId);
    }
  }
  const result = [];
  const emitted = new Set();
  function emitTool(id) {
    if (emitted.has(id)) return;
    const tool = tools.get(id);
    if (tool) result.push(tool);
    else if (liveByCallId.has(id)) result.push({ kind: 'tool', callId: id });
    emitted.add(id);
  }
  for (const row of rows) {
    if (row.kind === 'tool' && row.callId) {
      if (!linked.has(row.callId)) emitTool(row.callId);
      continue;
    }
    if (row.kind !== 'assistant' || !row.blocks?.length) {
      result.push(row);
      if (row.kind === 'assistant') for (const id of row.toolCalls || []) emitTool(id);
      continue;
    }
    const inline = block => ['image', 'video', 'audio', 'file'].includes(block.kind);
    // Hosts may deliver ordered media blocks alongside the flat list.
    // Use the blocks as the source of placement without duplicating the list.
    let media = row.blocks.some(inline) ? [] : row.media;
    for (const [index, block] of row.blocks.entries()) {
      if (block.kind === 'tool') {
        emitTool(block.callId);
        continue;
      }
      if (inline(block)) {
        result.push({ ...row, messageId: `${row.messageId || row.cursor}:${index}`,
          text: '', reasoning: '', reasoningState: 'not_recorded', media: [block] });
        continue;
      }
      const prose = block.kind === 'text';
      // Match the cumulative live draft. Fences and significant whitespace
      // can span adjacent text blocks, but never cross a tool or a thought.
      if (prose && row.blocks[index - 1]?.kind === 'text') {
        result.at(-1).text += safeString(block.text);
        continue;
      }
      result.push({
        ...row,
        messageId: `${row.messageId || row.cursor}:${index}`,
        text: prose ? safeString(block.text) : '',
        reasoning: prose ? '' : block.text,
        reasoningState: prose ? 'not_recorded' : row.reasoningState,
        media: prose ? media : [],
      });
      if (prose) media = [];
    }
    if (media?.length) result.push({ ...row, text: '', reasoningState: 'not_recorded' });
    // Some hosts include additional calls in the flat list only.
    for (const id of row.toolCalls || []) emitTool(id);
  }
  return result;
}

/**
 * Transforms history rows + backend command records + SSE `liveTools` into ordered render segments:
 *   - `{ type: 'user', ... }`
 *   - `{ type: 'assistant', ... }` (formal prose — NEVER collapsed or reordered)
 *   - `{ type: 'process-group', id, steps, summary, autoCollapsed, hasError, isActive }`
 *   - `{ type: 'file-changes', id, seq, turn, lifetime, cursor }` (R3 turn file changes)
 */
export function buildTimelineSegments(rows, commands = [], { isRunning = false, liveTools = [] } = {}) {
  const { visibleRows, diagnosticsGaps } = partitionTimelineRows(rows);
  const rawItems = [];
  const changes = new Map();
  const outcomes = new Map();
  for (const [index, row] of (rows || []).entries()) {
    if (row?.kind !== 'turn') continue;
    const previous = rows[index - 1];
    const matches = previous?.kind === 'gap' && row.turnId && previous.failureTurnId === row.turnId &&
      previous.attemptId === row.attemptId &&
      /^\d+$/.test(previous.cursor) && String(BigInt(previous.cursor) + 1n) === row.cursor;
    const code = matches ? previous.code : null;
    const guidance = FAILURE_GUIDANCE.get(code);
    outcomes.set(row.turnId, { row, guidance: guidance ?? (code ? hostProblem(code) : undefined),
      switchModel: Boolean(code && !guidance) });
  }

  const { byCallId: liveByCallId, anonymous } = indexLiveTools(liveTools);
  const persistedToolCallIds = new Set();

  for (const [i, row] of orderedRows(visibleRows, liveByCallId).entries()) {

    if (row.kind === 'turn') {
      const latest = outcomes.get(row.turnId);
      if (latest?.row !== row || row.status === 'completed') continue;
      const text = {
        failed: latest.guidance ?? '本轮执行失败。',
        interrupted: '本轮已中断。',
        unknown: '本轮结果未确认。',
      }[row.status];
      if (text) rawItems.push({ type: 'turn-outcome', cursor: row.cursor, status: row.status, text,
        ...(row.status === 'failed' && latest.switchModel && {switchModel:true}) });
      continue;
    }

    if (row.kind === 'user') {
      const text = safeString(row.text);
      rawItems.push({
        type: 'user',
        id: `user:${safeString(row.messageId) || safeString(row.cursor) || i}`,
        cursor: safeString(row.cursor),
        occurredAt: row.occurredAt ?? null,
        text,
        media: Array.isArray(row.media) ? row.media : [],
      });
      continue;
    }

    if (row.kind === 'assistant') {
      const baseId = safeString(row.messageId) || safeString(row.cursor) || String(i);
      const thinkStep = buildThinkingStep(row, baseId);
      if (thinkStep) {
        rawItems.push({ type: 'step', step: thinkStep });
      }
      const text = safeString(row.text);
      if (text.trim()) {
        rawItems.push({
          type: 'assistant',
          id: `asst:${baseId}`,
          cursor: safeString(row.cursor),
          occurredAt: row.occurredAt ?? null,
          text,
          model: row.model && typeof row.model === 'object' ? row.model : null,
          finish: safeString(row.finish),
          media: Array.isArray(row.media) ? row.media : [],
        });
      } else if (Array.isArray(row.media) && row.media.length > 0) {
        rawItems.push({
          type: 'assistant',
          id: `asst:${baseId}`,
          cursor: safeString(row.cursor),
          occurredAt: row.occurredAt ?? null,
          text: '',
          model: row.model && typeof row.model === 'object' ? row.model : null,
          finish: safeString(row.finish),
          media: row.media,
        });
      }
      continue;
    }

    if (row.kind === 'tool') {
      if (row.callId) persistedToolCallIds.add(String(row.callId));
      rawItems.push({ type: 'step', step: buildToolStep(row, i, liveByCallId) });
      continue;
    }

    if (row.kind === 'event') {
      if (row.eventKey === 'workspace.changes') {
        const val = row.value && typeof row.value === 'object' ? row.value : {};
        const seq = val.seq ?? row.cursor;
        if (seq !== undefined && seq !== null && String(seq).length > 0) {
          // The summary endpoint addresses a turn, never an earlier revision.
          // Keep the newest occurrence in place and route older cursors there.
          const prior = changes.get(String(seq));
          const change = {
            type: 'file-changes',
            id: `changes:${seq}:${safeString(row.cursor) || i}`,
            seq,
            turn: val.turn ?? null,
            lifetime: safeString(val.lifetime) || 'session',
            cursor: safeString(row.cursor),
          };
          if (prior) {
            change.previousCursors = prior.previousCursors || [];
            if (prior.cursor) change.previousCursors.push(prior.cursor);
          }
          changes.set(String(seq), change);
          rawItems.push(change);
          continue;
        }
      }
      rawItems.push({ type: 'step', step: buildEventStep(row, i) });
      continue;
    }
  }

  for (let i = 0; i < (Array.isArray(commands) ? commands.length : 0); i += 1) {
    const cmd = commands[i];
    if (!cmd || typeof cmd !== 'object') continue;
    const state = safeString(cmd.state) || 'accepted';
    rawItems.push({
      type: 'step',
      step: {
        id: 'cmd:' + (safeString(cmd.requestId) || i),
        kind: 'command', status: state, statusLabel: stepStatus(state),
        ...commandFields(cmd),
      },
    });
  }

  // Group contiguous process steps without ever reordering formal prose!
  const segments = [];
  let pendingSteps = [];

  const flushGroup = (followedByProse) => {
    if (!pendingSteps.length) return;
    segments.push(new ProcessGroup(pendingSteps, followedByProse || !isRunning));
    pendingSteps = [];
  };

  for (const item of rawItems) {
    if (item.type === 'file-changes' && changes.get(String(item.seq)) !== item) continue;
    if (item.type === 'step') {
      pendingSteps.push(item.step);
    } else {
      flushGroup(item.type === 'assistant' || item.type === 'file-changes');
      segments.push(item);
    }
  }
  flushGroup(false);

  // Deduplicated liveTools that have not yet appeared in persisted rows
  const unmatchedLiveTools = [...liveByCallId.values(), ...anonymous].filter(t => !persistedToolCallIds.has(t.callId));

  return { segments, diagnosticsGaps, unmatchedLiveTools };
}
