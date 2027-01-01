import { mergeLive } from './stream-state.mjs';
import { createTurnCompletion } from './turn-completion.mjs';
import { attachmentPolicy } from './transfer-policy.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { historyPage, readHistoryWindow } from './history-window.mjs';
import { navigationTitle, sessionActivity } from './session-activity.mjs';

const fail = code => { throw Object.assign(Error(code), { code }); };
// Raw opens expose the binding immediately. Workbench actions need the state
// published together with history by the first successful refresh.
const previewState = state => state?.truncated === true && state.head?.startsWith('history-preview-');
const requireState = entry => entry.state ?? fail('session_busy');
function unknownOutcome(requestId, cause) {
  const message = cause ? '已受理，请刷新核对' : '操作结果未知，请刷新核对';
  return Object.assign(Error(message, {cause}), {code:'outcome_unknown', effect:'unknown', requestId});
}
// Keep the existing recovery signal until the snapshot is usable. Only a
// matching receipt may tell a caller what the host has already acknowledged.
function refreshFailure(requestId, cause, entry, receipt) {
  const error = unknownOutcome(requestId, cause);
  error.stage = 'refresh';
  if (requestId && receipt?.receipt_id === requestId &&
      ((receipt.state === 'completed' && receipt.effect === 'applied') ||
       (receipt.state === 'accepted' && receipt.effect === 'admitted'))) {
    error.confirmed = {bindingId:entry.key, sessionId:entry.target.session_id,
      receipt:{receipt_id:requestId, state:receipt.state, effect:receipt.effect}};
  }
  return error;
}
const SESSION_LIMIT = 16;
const enabled = m => new Set(Object.keys(m.operations).filter(k => m.operations[k].enabled));
function permissionView(policy, items = []) {
  if (!policy) return;
  return { current:policy.preset_id ?? policy.current ?? policy.sandbox, live:policy.live === true, items };
}
const sameModel = (a,b) => a?.provider_id === b.provider_id && a?.model_id === b.model_id;
function sameModelState(a,b) {
  return a.head === b.head && a.profile_epoch === b.profile_epoch &&
    a.state === b.state && a.occupancy === b.occupancy && !!a.model && !!b.model &&
    sameModel(a.model,b.model) && a.model.thinking_level === b.model.thinking_level &&
    a.model.reasoning_effort === b.model.reasoning_effort;
}
// A native client can change the effective model without advancing history.
// Acknowledged permissions and execution modes are independent of that model.
function supersededModel(previous, current, requested) {
  return previous && current && requested && !sameModel(previous,current) && !sameModel(requested,current);
}
function pendingSettings(previous, op, body) {
  const settings = {...previous};
  if (op === 'model.select' || op === 'reasoning.select') {
    const model = {provider_id:body.provider_id, model_id:body.model_id};
    if (!sameModel(settings.model, model)) delete settings.effort;
    settings.model = model;
    if (op === 'reasoning.select') settings.effort = body.thinking_level ?? body.reasoning_effort;
  }
  if (op === 'permission.select') settings.presetId = body.selection.preset_id;
  if (op === 'mode.select') settings.modeId = body.mode_id;
  return settings;
}

const toolRow = (b, allowed) => ({
  kind: 'tool', callId: b.tool.call_id, name: b.tool.name, status: b.tool.status,
  ...(b.tool.parent_call_id && b.tool.root_call_id && {
    parentCallId:b.tool.parent_call_id, rootCallId:b.tool.root_call_id,
  }),
  ...(b.tool.phase === 'end' && b.tool.status === 'unknown' && {phase:'end'}),
  argumentsState: allowed ? b.tool.arguments_state : 'restricted',
  arguments: allowed && b.tool.arguments_state === 'available' ? b.tool.arguments : undefined,
  output: allowed && b.availability === 'available' ? b.tool.output : undefined,
  availability: allowed ? b.availability : 'restricted',
  restricted: !allowed || b.availability === 'restricted',
  ...(allowed && b.availability === 'available' && Number.isSafeInteger(b.tool.exit_code) && {exitCode:b.tool.exit_code}),
  ...(b.order != null && {order:b.order}),
  durationMs: b.tool.duration_ms, truncated: b.truncated,
});

// R3 can represent media as restricted text blocks. Keep the display intact
// and expose only the boundary after an intact prompt, never hidden content.
function restrictedUserTail(parts) {
  if (!Array.isArray(parts) || parts.length < 2) return;
  const [first, ...tail] = parts;
  if (first.kind !== 'text' || first.availability !== 'available' || first.truncated || typeof first.text !== 'string') return;
  if (tail.every(b => b.kind === 'text' && b.availability === 'restricted' && b.text == null && !b.truncated)) {
    return { textLength:first.text.length, count:tail.length };
  }
}

function mergeTool(prior, next) {
  // Visibility is independent of execution state, including late restrictions.
  if (next.argumentsState === 'restricted' || prior.argumentsState === 'restricted') {
    prior.arguments = next.arguments = undefined;
    prior.argumentsState = next.argumentsState = 'restricted';
  }
  if (next.restricted || prior.restricted) {
    prior.output = next.output = prior.exitCode = next.exitCode = undefined;
    prior.availability = next.availability = 'restricted';
    prior.restricted = next.restricted = true;
  }
  // A terminal with no recorded result must also stop the running indicator.
  const ended = row => row.phase === 'end' || ['completed','failed','error','cancelled'].includes(row.status);
  const terminal = ended(prior);
  if (terminal && !ended(next)) {
    if (!prior.arguments && next.arguments) {
      prior.arguments = next.arguments;
      prior.argumentsState = next.argumentsState;
    }
    if (prior.name === 'tool' && next.name) prior.name = next.name;
    if (!prior.parentCallId && next.parentCallId) {
      prior.parentCallId = next.parentCallId;
      prior.rootCallId = next.rootCallId;
    }
    return;
  }
  if (!next.name || next.name === 'tool') next.name = prior.name;
  if (terminal && next.output == null && next.availability === 'available') next.output = prior.output;
  if (next.arguments == null && prior.arguments != null &&
      next.argumentsState !== 'restricted') {
    next.arguments = prior.arguments;
    next.argumentsState = prior.argumentsState;
  }
  Object.assign(prior, next);
}

// An idle catalog or a completed tool does not prove the turn has ended.
// Only reuse the matching local view while it is at least as new as the catalog.
export function catalogTurnOutcome(entry, item) {
  if (!entry || entry.running || entry.writes || item.state !== 'idle' ||
      entry.state?.controls?.active_attempt_id || entry.state?.queue?.items?.length ||
      item.pending_interactions_summary?.count > 0) return;
  const last = entry.historyWindow?.records.at(-1);
  const p = last?.payload;
  if (last?.kind !== 'turn.changed' || !p?.turn_id || (last.turn_id && last.turn_id !== p.turn_id) ||
      !['completed','failed','interrupted','unknown'].includes(p.status)) return;
  if (Number(item.updated_at) > Math.max(Number(last.occurred_at) || 0, entry.lastActivity || 0)) return;
  return p.status;
}

export function renderHistoryRecords(records, allowed = true) {
  const rows = [];
  const toolsByCall = new Map();
  const messages = new Set();
  const usageById = new Map();

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.kind === 'usage.updated' && rec.payload && typeof rec.payload.usage_id === 'string') {
      usageById.set(rec.payload.usage_id, rec.payload);
    }
  }

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
    const cursor = String(rec.cursor ?? '');
    const occurredAt = Number.isFinite(Number(rec.occurred_at)) ? Number(rec.occurred_at) : undefined;

    if (rec.kind === 'message.committed') {
      if (p.message_id) {
        const key = JSON.stringify([p.role, p.message_id, p.revision ?? '1']);
        if (messages.has(key)) continue;
        messages.add(key);
      }
      const blocks = [], media = [], toolCalls = [], inline = [], textParts = [], reasoningParts = [];
      for (const part of p.blocks || []) {
        if (part.tool) {
          const row = toolRow(part, allowed);
          const previous = toolsByCall.get(row.callId);
          // An embedded tool reference owns position, even when a separate
          // execution event already supplied the arguments on this page.
          toolCalls.push(row.callId);
          blocks.push({kind:'tool', callId:row.callId});
          const reference = part.kind === 'tool_call' && part.tool.name === 'tool' &&
            part.tool.status === 'proposed' && part.tool.phase === 'start' && part.tool.arguments_state !== 'available';
          if (allowed && reference && !previous) {
            row.argumentsState = row.availability = 'not_recorded';
            row.restricted = false;
          }
          if (!previous) {
            toolsByCall.set(row.callId, row);
            inline.push(row);
          } else if (!reference) mergeTool(previous, row);
        } else if (['image', 'file'].includes(part.kind)) {
          media.push({ type: part.kind, resourceId: part.resource_id, availability: part.availability });
        } else {
          const available = (part.availability == null || part.availability === 'available') && typeof part.text === 'string';
          const text = available ? (part.truncated ? '[部分内容已截断] ' : '') + part.text : '[内容受限]';
          if (part.kind === 'reasoning') {
            if (available) reasoningParts.push(text);
            blocks.push({kind:part.kind, text, blockId:part.block_id,
              availability:available ? 'available' : part.availability === 'not_recorded' ? 'not_recorded' : 'restricted'});
          } else {
            textParts.push(text);
            blocks.push({kind:part.kind, text});
          }
        }
      }
      const usage = Array.isArray(p.usage_ids)
        ? p.usage_ids.map((id) => usageById.get(id)).filter(Boolean)
        : [];

      rows.push({
        kind: p.role === 'user' ? 'user' : 'assistant',
        cursor,
        occurredAt,
        messageId: String(p.message_id ?? cursor),
        revision: String(p.revision ?? '1'),
        text: textParts.join(''),
        reasoning: reasoningParts.join('\n'),
        reasoningState: reasoningParts.length ? 'available' :
          blocks.some(part => part.kind === 'reasoning' && part.availability === 'restricted') ? 'restricted' : 'not_recorded',
        toolCalls,
        blocks: p.role === 'assistant' && blocks.length ? blocks : undefined,
        clientMessageId: p.role === 'user' ? p.client_message_id : undefined,
        restrictedTail: p.role === 'user' ? restrictedUserTail(p.blocks) : undefined,
        media,
        model: p.model && typeof p.model === 'object' ? p.model : undefined,
        finish: typeof p.finish === 'string' ? p.finish : undefined,
        usage,
      });
      for (const row of inline) rows.push(Object.assign(row, {cursor}));
    } else if (['tool.changed','tool.result','tool.execution'].includes(rec.kind) && p.tool) {
      const row = toolRow(p, allowed);
      const prior = toolsByCall.get(row.callId);
      if (prior) {
        mergeTool(prior, row);
      } else {
        toolsByCall.set(row.callId,row);
        rows.push(Object.assign(row,{cursor}));
      }
    } else if (rec.kind === 'changes.updated') {
      rows.push({kind:'event', cursor, occurredAt, eventKey:'workspace.changes', value:{...p, seq:p.turn_id}});
    } else if (rec.kind === 'projection.changed') {
      const key = String(p.key ?? '');
      const val = p.value && typeof p.value === 'object' ? p.value : {};
      if (key === 'workspace.changes' || key === 'command' || key === 'compaction' || key === 'interaction.history') {
        rows.push({
          kind: 'event',
          cursor,
          occurredAt,
          eventKey: key,
          value: val,
        });
      }
    } else if (rec.kind === 'turn.changed' && typeof p.turn_id === 'string' && p.turn_id &&
        (!rec.turn_id || rec.turn_id === p.turn_id) && ['completed','failed','interrupted','unknown'].includes(p.status)) {
      rows.push({ kind:'turn', cursor, occurredAt, turnId:p.turn_id, attemptId:rec.attempt_id, status:p.status });
    } else if (rec.kind === 'gap.recorded') {
      const providerFailure = p.path === '/provider' && p.disposition === 'not_recorded' &&
        p.required === false && p.recoverable === true && (!rec.turn_id || rec.turn_id === rec.entity_id) &&
        ['authentication_required','provider_denied','rate_limited','provider_timeout','provider_unavailable',
          'model_unavailable','context_length_exceeded'].includes(p.code);
      const assistantFailure = p.path === '/assistant' && p.disposition === 'not_recorded' && p.required === false &&
        (rec.turn_id === undefined || rec.turn_id === rec.entity_id) &&
        ((p.code === 'authentication' && p.recoverable === true) ||
         (p.code === 'provider_ineligible' && p.recoverable === false));
      rows.push({
        kind: 'gap',
        cursor,
        occurredAt,
        code: String(p.code ?? 'gap'),
        ...((assistantFailure || providerFailure) && {failureTurnId:rec.entity_id, attemptId:rec.attempt_id}),
      });
    }
  }

  return rows;
}

export class SessionHub {
  #reserved = 0;
  #titleRevision = 0;
  #refreshHosts = new Set();
  #projections = new WeakMap();
  sessions = new Map();
  clients = new Map();
  manifests = new Map();
  constructor({call, runShared = handle => handle(), attachments, refs = {}, state = {}, getTargets, labels = {},
    activity = sessionActivity()}) {
    Object.assign(this, {call, runShared, attachments, refs, state, getTargets, labels, activity});
  }

  enableCompletionNotifications() {
    this.completions ??= createTurnCompletion({hub:this, notify:() => {
      const event = {id:randomUUID()};
      for (const client of this.clients.values()) {
        if (client.res) this.event(client, 'turn.completed', event);
      }
    }});
  }

  invalidateHost(hostRef) { this.#refreshHosts.add(hostRef); }

  async describe(hostRef) {
    if (!hostRef) {
      const {hosts, failures} = await this.call('host.describe', {});
      this.#refreshHosts.clear();
      this.manifests = new Map(hosts.map(h => [h.host_ref, h]));
      this.failures = failures;
      return;
    }
    // A new capability or a filtered catalog requires only the selected host.
    // Keep every other host's discovery state and pending refresh intact.
    const {hosts, failures = []} = await this.call('host.describe', {}, {host_refs:[hostRef]});
    const manifest = hosts.find(h => h.host_ref === hostRef);
    if (manifest) this.manifests.set(hostRef, manifest);
    else this.manifests.delete(hostRef);
    this.failures = [...(this.failures ?? []).filter(f => f.host_ref !== hostRef),
      ...failures.filter(f => f.host_ref === hostRef)];
    this.#refreshHosts.delete(hostRef);
  }

  exitImpact(connected = false) {
    let activeTasks = 0, pending = 0;
    for (const e of this.sessions.values()) {
      if (e.mode === 'read' || e.state?.occupancy === 'external_active') continue;
      if (e.running || e.writes || e.state?.controls?.active_attempt_id) activeTasks++;
      pending += e.pending?.length ?? 0;
      pending += e.state?.queue?.items?.length ?? 0;
    }
    return {activeTasks, pending, onlineDevices:connected ? 1 : 0};
  }

  statusPayload() {
    const local = this.localStatus();
    return this.combineStatus?.(local) ?? local;
  }

  localStatus() {
    // Process ownership, private launch data and raw verification responses
    // never enter the status, event stream or device inventory.
    const {instance, ready, gateway, connections, model, lan} = this.state;
    const revision = gateway?.protocol_revision === 4 ? 4 : 3;
    const hosts = {};
    const targets = this.getTargets?.() ?? {};
    for (const [host, hostRef] of Object.entries(this.refs)) {
      const manifest = this.manifests.get(hostRef);
      const row = this.state[host] ?? {};
      const proof = row.proof?.verified === true ? {verified:true}
        : row.proof?.error ? {error:'verification_failed'} : undefined;
      hosts[host] = {host, hostRef, label:this.labels[host]?.label ?? host,
        workspaceId:targets[host], version:manifest?.native_version,
        status:row.status, connected:row.status === 'connected' && !!manifest,
        credentials:typeof row.credentials === 'boolean' ? row.credentials : null, proof};
    }
    return {
      instance, ready:ready === true, model:typeof model === 'string' ? model : undefined,
      gateway:gateway && {state:gateway.state,protocol_revision:gateway.protocol_revision,error:gateway.error,
        ...(gateway.retryable && {retryable:true})},
      connections, lan:lan?.error ? {error:lan.error} : undefined,
      agents:hosts, hosts, environment:'本机 · ' + process.platform,
      failures:(this.failures ?? []).map(({host_ref,code})=>({host_ref,code})),
      method:'host_exchange', revision, capability:'host_session_v1_r' + revision,
    };
  }

  #updateBindings(hostRef, workspaceId, nativeHandle, title, persisted = false, revision = ++this.#titleRevision) {
    if (!nativeHandle) return;
    let first;
    for (const entry of this.sessions.values()) {
      if (entry.hostRef !== hostRef || entry.workspaceId !== workspaceId || entry.nativeHandle !== nativeHandle) continue;
      first ??= entry;
      if (persisted) entry.persisted = true;
      // A catalog response can race a completed rename, resume or rebind.
      if (revision < (entry.titleRevision ?? 0) || typeof title !== 'string' || !title) continue;
      entry.titleRevision = revision;
      if (title !== entry.title) {
        entry.title = title;
        this.hint(entry);
      }
    }
    return first;
  }

  async catalog({hostFilter, workspaceFilter, query, page, limit = 50, allowed} = {}) {
    const targets = Object.entries(this.refs).filter(([host]) => (!hostFilter || hostFilter === host) &&
      (!allowed || (workspaceFilter ? allowed.get(host)?.includes(workspaceFilter) : allowed.get(host)?.length)));
    if (targets.length) await this.describe(hostFilter ? targets[0][1] : undefined);
    const hosts = {}, sessions = [], workspaces = [];
    // Bound concurrent reads even when all agents are registered. Project
    // results in the original order and never overwrite a newer rename.
    const pending = targets.entries();
    const results = [];
    const read = async () => {
      for (const [i, [host,hostRef]] of pending) {
        if (!this.manifests.has(hostRef)) continue;
        const revision = ++this.#titleRevision;
        try {
          const data = await this.call('catalog.list', {host_ref:hostRef}, {
            ...(page && {page}), ...(query && {query}), limit,
            ...(workspaceFilter ? {workspace_ids:[workspaceFilter]} : allowed && {workspace_ids:allowed.get(host)}),
          });
          results[i] = {data, revision};
        } catch (error) { results[i] = {error}; }
      }
    };
    await Promise.all(Array.from({length:Math.min(3, targets.length)}, read));
    for (const [i, [host, hostRef]] of targets.entries()) {
      const m = this.manifests.get(hostRef);
      if (this.refs[host] !== hostRef || !m || !results[i]) { hosts[host] = {state:'offline'}; continue; }
      const {data:response, revision, error} = results[i];
      try {
        if (error) throw error;
        let data = response;
        if (allowed) {
          const visible = row => allowed.get(host).includes(row.workspace_id) &&
            (!workspaceFilter || row.workspace_id === workspaceFilter);
          data = {...data, workspaces:data.workspaces.filter(visible), sessions:data.sessions.filter(visible)};
        }
        const canCreate = m.operations['session.create'].enabled;
        const label = this.labels[host]?.label;
        hosts[host] = {host, hostRef, label, state:'ready', count:data.sessions.length, next:data.next, hasMore:data.has_more};
        for (const w of data.workspaces) workspaces.push({host, hostRef, workspaceId:w.workspace_id,
          label:this.labels[host]?.cli ? `${w.label || w.workspace_id} · ${label}` : w.label,
          canCreate, canRead:true, canContinue:m.operations['message.submit'].enabled});
        for (const item of data.sessions) {
          const title = navigationTitle(item.title);
          const e = this.#updateBindings(hostRef, item.workspace_id, item.native_handle, title, true, revision);
          const pending = item.pending_interactions_summary;
          sessions.push({host, hostRef, workspaceId:item.workspace_id, nativeHandle:item.native_handle,
            title:e?.title ?? title, forkedFrom:item.forked_from ?? null, mode:item.read_only ? 'read' : 'continue', occupancy:item.occupancy,
            boundKey:e?.key, sessionId:e?.target.session_id, running:item.state === 'busy',
            catalogState:item.state, awaiting:pending.count > 0, pendingCount:pending.count,
            turnOutcome:catalogTurnOutcome(e,item),
            lastActivity:this.activity.latest(hostRef,item.workspace_id,item.native_handle,item.updated_at)});
        }
      } catch (err) { hosts[host] = {state:'error', code:err.code}; }
    }
    for (const e of this.sessions.values()) {
      if (e.persisted || !this.manifests.has(e.hostRef) ||
        allowed && !allowed.get(e.host)?.includes(e.workspaceId) ||
        hostFilter && hostFilter !== e.host || workspaceFilter && workspaceFilter !== e.workspaceId ||
        query && !e.title.toLowerCase().includes(query.toLowerCase())) continue;
      sessions.unshift({host:e.host, hostRef:e.hostRef, workspaceId:e.workspaceId, title:e.title, ephemeral:true,
        lastActivity:e.lastActivity,
        forkedFrom:e.state?.forked_from ?? e.forkedFrom ?? null,
        mode:e.mode, boundKey:e.key, sessionId:e.target.session_id, occupancy:e.state?.occupancy});
    }
    return {environment:'本机 · ' + process.platform, gateway:this.state.gateway, hosts, sessions, workspaces};
  }

  #makeRoom() {
    if (this.sessions.size + this.#reserved < SESSION_LIMIT) return;
    const victim = [...this.sessions.values()].find(v =>
      v.persisted && !v.controller && !v.flight && !v.running && !v.reopening);
    if (!victim) fail('backpressure');
    this.sessions.delete(victim.key);
    return victim;
  }

  async #lookupOpen(entry, requestId) {
    // Lookup rechecks the original grants without rebuilding if_match
    // from a discovery epoch that may have changed during the open.
    const {found, result} = await this.call('request.lookup', {}, {original_request_id:requestId});
    const receipt = result?.receipt;
    if (!found || receipt?.receipt_id !== requestId || receipt.state !== 'completed' || receipt.effect !== 'applied' ||
        result.binding_id !== entry.key || result.session_id !== entry.target.session_id)
      throw unknownOutcome(requestId);
    return {result};
  }

  async openExchange({op, target, body, request_id, source}, exchange, {sync = false} = {}) {
    // Only resume an acknowledged workbench open whose first read failed.
    // A fresh bind (and every raw exchange) still goes through normal admission.
    const intent = sync && request_id && JSON.stringify([request_id, op, target, body, source]);
    const retry = intent && [...this.sessions.values()].find(e => e.failedOpen === intent);
    // A bind can reuse a slot, but the host must still check current access.
    const existing = retry || op === 'session.bind' && body.native_handle && [...this.sessions.values()].find(e =>
      e.hostRef === target.host_ref && e.workspaceId === target.workspace_id &&
      e.nativeHandle === body.native_handle && e.mode === body.mode);
    let retired, data, entry;
    if (existing) existing.reopening = (existing.reopening ?? 0) + 1;
    else {
      retired = this.#makeRoom();
      this.#reserved++;
    }
    try {
      try {
        data = retry ? await this.#lookupOpen(retry, request_id) : await exchange();
        if (retry && this.sessions.get(retry.key) !== retry) fail('stale_binding');
        if (sync && data.result.receipt?.effect === 'unknown') throw unknownOutcome(request_id);
      } finally {
        // Consume the reservation synchronously in register, without another await.
        if (existing) existing.reopening--;
        else this.#reserved--;
      }
      const key = data.result.binding_id;
      const known = this.sessions.has(key);
      if (!known && retired && retired.key === key) this.sessions.set(key, retired);
      // A replayed receipt may predate a newer catalog title on this binding.
      entry = retry ? this.requireSession(key) : this.register(target, data.result);
      if (!known) {
        if (retired) this.completions?.forget(retired);
        retired = undefined;
      }
    } finally {
      if (retired && !this.sessions.has(retired.key)) this.sessions.set(retired.key, retired);
    }
    if (sync) {
      try { await this.syncSession(entry); }
      catch (cause) {
        if (intent) entry.failedOpen = intent;
        throw refreshFailure(request_id, cause, entry, data.result.receipt);
      }
      if (retry && entry.failedOpen === intent) delete entry.failedOpen;
    }
    return {data, entry};
  }

  register(target, opened) {
    const host = Object.keys(this.refs).find(h => this.refs[h] === target.host_ref);
    if (!host) fail('grant_denied');
    // A new CLI can report its first model or preset directory during open.
    // Its binding manifest is scoped to one grant and cannot be reused for discovery.
    if (opened.manifest.profile_epoch !== this.manifests.get(target.host_ref)?.profile_epoch)
      this.#refreshHosts.add(target.host_ref);
    const key = opened.binding_id;
    const title = navigationTitle(opened.session.title);
    this.#updateBindings(target.host_ref, target.workspace_id, opened.session.native_handle, title, opened.persisted);
    if (this.sessions.has(key)) return this.requireSession(key);
    const e = {key, host, hostRef:target.host_ref, workspaceId:target.workspace_id, mode:opened.mode,
      title:title || "新会话", titleRevision:this.#titleRevision, nativeHandle:opened.session.native_handle, persisted:opened.persisted,
      forkedFrom:opened.session.forked_from ?? null,
      target:{binding_id:key, session_id:opened.session_id}, features:enabled(opened.manifest), pending:[],
      changes:new Map(), generation:0};
    this.#makeRoom();
    this.sessions.set(key, e);
    return e;
  }

  async open({host, workspaceId, requestId = randomUUID()}, op, body) {
    const host_ref = this.refs[host];
    if (!host_ref || !workspaceId) fail('workspace_unavailable');
    const target = {host_ref, workspace_id:workspaceId};
    const {entry:e} = await this.openExchange({op, target, body, request_id:requestId}, async () => {
      if (!this.manifests.has(host_ref) || this.#refreshHosts.has(host_ref)) await this.describe(host_ref);
      const manifest = this.manifests.get(host_ref);
      if (!manifest) fail('workspace_unavailable');
      return {result:await this.call(op, target, body, requestId, {profile_epoch:manifest.profile_epoch})};
    }, {sync:true});
    return this.snapshot(e);
  }
  createSession(input) { return this.open(input, 'session.create', {profile:{}}); }
  bindSession(input) { return this.open(input, 'session.bind', {native_handle:input.nativeHandle, mode:input.mode}); }
  async forkSession(key, body = {}) {
    // Fork the latest completed turn of the bound session into a new gateway
    // binding. The parent stays untouched and the new binding gets its own slot.
    const source = this.requireSession(key);
    if (!source.state) fail('stale_binding');
    if (source.mode === 'read' || !source.features?.has('session.fork_latest')) fail('unsupported_capability');
    const requestId = body?.requestId ?? randomUUID();
    if (typeof requestId !== 'string' || !requestId) fail('invalid_request');
    const target = {session_id:source.target.session_id, binding_id:source.key};
    const where = {host_ref:source.hostRef, workspace_id:source.workspaceId};
    const request = {op:'session.fork_latest', target:where, body:{}, request_id:requestId, source:target};
    const {entry} = await this.openExchange(request, async () => {
      const result = await this.call('session.fork_latest', target, {}, requestId,
        {profile_epoch:source.state.profile_epoch});
      if (result.manifest?.host_ref !== source.hostRef || result.session?.workspace_id !== source.workspaceId)
        throw unknownOutcome(requestId);
      return {result};
    }, {sync:true});
    return this.snapshot(entry);
  }
  requireSession(key) {
    const e = this.sessions.get(key) ?? fail('stale_binding');
    this.sessions.delete(key);
    this.sessions.set(key,e);
    return e;
  }
  restore(key) { return this.requireSession(key); }

  async readSnapshot(key, clientId, tag) {
    const e = this.requireSession(key);
    const client = this.clients.get(clientId);
    // Only a subscriber consuming its own live notification may use the
    // already validated cut. Manual reads and other tabs still refresh.
    if (client?.key === key && client.frame && e.running && e.live?.active) {
      client.frame = false;
    } else await this.syncSession(e);
    const snapshot = this.snapshot(e);
    // Local subscribers can compare the immutable history projection itself.
    // A LAN observer separately tags its grant-filtered rows after translation.
    if (client?.res && client.key === key && this.clients.get(clientId) === client &&
        this.sessions.get(key) === e) {
      if (this.#projections.get(e.historyWindow)?.rows !== snapshot.rows) {
        client.window = null;
      } else {
        if (client.window?.rows.deref() !== snapshot.rows)
          client.window = {rows:new WeakRef(snapshot.rows),tag:randomUUID()};
        snapshot.rowsScope = 'local';
        snapshot.rowsTag = client.window.tag;
        if (tag === client.window.tag) {
          delete snapshot.rows;
          snapshot.rowsUnchanged = true;
        }
      }
    }
    return snapshot;
  }

  async syncSession(e) {
    if (e.flight) return e.flight;
    // Tabs and subscription watchers share the entire refresh, including
    // any reads after the first response and cleanup after a failed read.
    e.flight = this.runShared(async () => {
      try { await this.read(e); }
      finally {
        e.flight = null;
        if (!e.running) this.onIdle?.(e.host);
      }
    });
    return e.flight;
  }
  #forgetPending(e) {
    e.pending = [];
    e.claim = null;
    e.followPending = false;
    e.pendingRequest = null;
  }

  #resetDirectories(e) {
    this.completions?.forget(e);
    // A grant or history view can change while a read or selection is in
    // flight, even if the replacement has the same head and model IDs.
    e.directoryEpoch = (e.directoryEpoch ?? 0) + 1;
    e.modelCheck = e.intent = null;
    e.presets = e.presetRead = undefined;
    e.changes?.clear();
    this.#forgetPending(e);
  }

  async #readPending(e, follow = false) {
    // Native questions can be withdrawn or replaced without changing their
    // count or kind. Never reuse a previous card after a failed refresh.
    const request = e.pendingRequest = {};
    const prior = e.pending;
    try {
      const data = await this.call('interaction.read', e.target, e.claim ? {claim_id:e.claim} : {});
      if (e.pendingRequest !== request || this.sessions.get(e.key) !== e) fail('stale_revision');
      e.pending = data.pending;
    } catch (error) {
      if (e.pendingRequest === request) e.pending = [];
      throw error;
    } finally {
      if (e.pendingRequest === request) {
        e.pendingRequest = null;
        if (follow && this.sessions.get(e.key) === e && (prior.length !== e.pending.length ||
            prior.some((item,i) => item.interaction_id !== e.pending[i].interaction_id ||
              item.revision !== e.pending[i].revision))) this.hint(e);
      }
    }
  }

  #invalidateView(e) {
    this.#projections.delete(e.historyWindow);
    e.historyWindow = {records:[],cut:'0'};
    e.live = e.liveRead = null;
    this.#resetDirectories(e);
    e.generation = (e.generation ?? 0) + 1;
    for (const client of this.clients.values()) if (client.key === e.key) {
      client.frame = false;
      client.window = null;
    }
  }

  #denyRead(e, error) {
    if (error.code !== 'grant_denied' && error.code !== 'stale_binding') return;
    if (this.sessions.get(e.key) !== e) return;
    this.#invalidateView(e);
    // Also retire controls, plan, model and queued text. A new grant may
    // reuse the same binding ID, but must never reuse this entry.
    this.sessions.delete(e.key);
    e.controller?.abort();
    e.state = null;
    e.running = false;
    this.hint(e);
  }

  async read(e) {
    const mode = e.mode;
    let epoch = e.directoryEpoch;
    const current = () => e.directoryEpoch === epoch && mode === e.mode;
    const read = async (...args) => {
      if (!current()) fail('stale_revision');
      try {
        const data = await this.call(...args);
        if (!current()) fail('stale_revision');
        return data;
      } catch (error) {
        if (!current()) fail('stale_revision');
        this.#denyRead(e,error);
        throw error;
      }
    };
    let state = await read('state.read', e.target);
    if (state.capabilities.profile_epoch !== state.profile_epoch) fail('stale_revision');
    const features = enabled(state.capabilities);
    const running = state.state === 'busy';
    if (e.state && e.state.profile_epoch !== state.profile_epoch) {
      this.#refreshHosts.add(e.hostRef);
      // An empty sync delta cannot revoke the previous page. Drop it before
      // awaiting the new grant's read, including when that read fails.
      this.#invalidateView(e);
      epoch = e.directoryEpoch;
    }
    const canList = features.has('permission.list') && state.permissions && e.mode !== 'read';
    // A resync can replace only the replay cursor. Defer user choices until
    // the same view, grant and head are confirmed. Never restore old data.
    let deferred;
    const historyWindow = await readHistoryWindow({...e, features, preview:previewState(state)}, read, reason => {
      if (!current()) fail('stale_revision');
      const view = e.historyWindow?.view_id, intent = e.intent;
      this.#invalidateView(e);
      epoch = e.directoryEpoch;
      if (reason === 'resync' && view && intent)
        deferred = {view, intent, epoch:e.directoryEpoch, mode:e.mode};
    }).catch(error=>{
      if (error.code==='history_unavailable' && previewState(e.state) && current()) {
        if (!e.previewFailed) {
          this.#invalidateView(e);
          epoch = e.directoryEpoch;
          e.previewFailed = true;
          this.hint(e);
        }
        return null;
      }
      throw error;
    });
    if (!current()) fail('stale_revision');
    if (!historyWindow) return;
    // A read can replace the provisional cursor with the canonical one.
    // Fetch the new head before making the composer writable.
    if (previewState(state) && historyWindow.view_id!==e.historyWindow?.view_id) {
      const updated=await read('state.read',e.target);
      if (updated.profile_epoch!==state.profile_epoch || updated.state!==state.state) fail('stale_revision');
      state=updated;
    }
    if (historyWindow.resync_required) {
      this.#invalidateView(e);
      fail('stale_cursor');
    }
    const canStream = running && features.has('live.baseline');
    const changedAttempt = state.controls.active_attempt_id !== e.state?.controls?.active_attempt_id ||
      state.controls.turn_id !== e.state?.controls?.turn_id || state.profile_epoch !== e.state?.profile_epoch;
    // Read-only observers may have no attempt IDs. In that case never carry
    // uncommitted output across a state change without a new baseline.
    const viewChanged = e.historyWindow != null && historyWindow.view_id !== e.historyWindow.view_id;
    if (viewChanged && e.historyWindow.view_id != null) this.#resetDirectories(e);
    if (!canStream || viewChanged || changedAttempt || (!state.controls.active_attempt_id && state.revision !== e.state?.revision))
      e.live = e.liveRead = null;
    if (deferred && !e.intent && deferred.mode === e.mode && deferred.epoch === e.directoryEpoch &&
        deferred.view === historyWindow.view_id && deferred.intent.head === state.head &&
        deferred.intent.epoch === state.profile_epoch) e.intent = deferred.intent;
    if (e.intent && (state.head !== e.intent.head || state.profile_epoch !== e.intent.epoch)) {
      e.notice = '会话已推进，待应用设置已结束，请核对实际设置';
      e.intent = null;
    } else if (supersededModel(e.state?.model, state.model, e.intent?.settings.model)) {
      const {model,effort,...settings} = e.intent.settings;
      e.intent = Object.keys(settings).length ? {...e.intent,settings} : null;
    }
    if ((!e.claiming && (!state.pending_interactions_summary.count || !state.controls.can_respond)) ||
        changedAttempt) {
      this.#forgetPending(e);
    }
    // A host may support images while its generated provider profile only accepts text.
    const profile = this.labels[e.host]?.localModel;
    const profileExcludesImages = profile && (profile.imageInput !== true ||
      state.model?.provider_id !== profile.provider || state.model?.model_id !== profile.model);
    const imageInputDisabled = Boolean(state.capabilities.content?.includes('image') &&
      (state.model?.image_input === false || profileExcludesImages));
    const content = imageInputDisabled ? state.capabilities.content.filter(type => type !== 'image') : state.capabilities.content;
    if (!canList || viewChanged || e.state?.permissions?.revision !== state.permissions.revision ||
        e.state?.profile_epoch !== state.profile_epoch) {
      e.presets = e.presetRead = undefined;
      e.presetRetryAt = 0;
    }
    if (e.historyWindow && historyWindow.cut !== e.historyWindow.cut &&
        historyWindow.view_id === e.historyWindow.view_id && historyWindow.records.length) this.#activity(e);
    Object.assign(e, {state, features, running, historyWindow, previewFailed:false, generation:e.generation+1,
      forkedFrom:state.forked_from ?? e.forkedFrom ?? null,
      imageInputDisabled, content, attachmentPolicy:attachmentPolicy({...state.capabilities, content})});
    this.completions?.observe(e);
    // Committed history and the receipt are usable before transient output.
    if (canStream && !e.live && !e.liveRead) void this.#loadLive(e).catch(() => {});
    // The effective setting comes from state.read. Fetch selectable options
    // separately so a slow native directory cannot delay a snapshot or receipt.
    if (canList && !e.presets && !e.presetRead && !(e.presetRetryAt > Date.now()))
      void this.#loadPresets(e).catch(() => {});
    // Only an explicit open waits for the cards. A background refresh must
    // not hold an accepted answer, retry it or claim any other question.
    if (e.followPending && !e.pendingRequest) void this.#readPending(e,true).catch(() => {});
  }

  async historyOlder(key, {before, through}) {
    const e = this.requireSession(key);
    const view_id = e.historyWindow?.view_id ?? fail('session_busy');
    const epoch = e.state?.profile_epoch;
    const {mode, directoryEpoch} = e;
    const current = () => this.sessions.get(key) === e && view_id === e.historyWindow?.view_id &&
      epoch === e.state?.profile_epoch && directoryEpoch === e.directoryEpoch && mode === e.mode;
    let page;
    try { page = await historyPage(this.call, e.target, {before, through, view_id}); }
    catch (error) {
      if (!current()) fail('stale_cursor');
      this.#denyRead(e,error);
      throw error;
    }
    if (!current()) fail('stale_cursor');
    if (page.resync_required || page.view_id !== view_id) {
      this.#invalidateView(e);
      this.hint(e);
      fail('stale_cursor');
    }
    return {rows:renderHistoryRecords(page.records, e.mode === 'continue'), cut:page.cut, hasMore:page.has_more, next:page.next};
  }

  // history-window replaces a page on any committed edit. Its object
  // identity, not the cursor, fences this one-page streaming projection.
  // A closed subscription, different grant or oversized page never hits.
  #rows(e) {
    const page = e.historyWindow, epoch = e.state.profile_epoch;
    const active = e.live?.active && e.controller && !e.controller.signal.aborted;
    const previous = this.#projections.get(page);
    if (active && previous && previous.key === e.key && previous.mode === e.mode &&
        previous.epoch === epoch && previous.view === page.view_id) return previous.rows;
    this.#projections.delete(page);
    const rows = renderHistoryRecords(page.records,e.mode === 'continue');
    if (active && Buffer.byteLength(JSON.stringify(rows)) <= 256 * 1024) {
      this.#projections.set(page,{key:e.key,mode:e.mode,epoch,view:page.view_id,rows});
    }
    return rows;
  }

  snapshot(e) {
    const s = requireState(e), m = s.capabilities, ops = m.operations, c = s.controls;
    const q = s.queue, candidateKinds = ops['input.candidates']?.enabled ? ops['input.candidates'].kinds : [];
    const h = e.historyWindow, blocks = e.live?.blocks ?? [];
    const allowed = e.mode === 'continue';
    const history = this.#rows(e);
    const rows = e.live?.truncated
      ? [...history,{kind:'gap', code:'window_limit', cursor:h.cut}] : history;
    return {
      key:e.key, host:e.host, hostRef:e.hostRef, workspaceId:e.workspaceId, nativeHandle:e.nativeHandle,
      sessionId:e.target.session_id, bindingId:e.key, title:e.title, mode:e.mode, persisted:e.persisted,
      lastActivity:e.lastActivity,
      forkedFrom:s.forked_from ?? e.forkedFrom ?? null,
      epoch:s.profile_epoch, head:s.head, viewId:h.view_id, generation:e.generation, features:[...e.features],
      controls:c, source:c.source, activeAttemptId:c.active_attempt_id, occupancy:s.occupancy, running:e.running,
      runningEnterMode:this.labels[e.host]?.runningEnterMode,
      submitModes:ops['message.submit'].enabled ? ops['message.submit'].modes : [],
      attachmentPolicy:e.attachmentPolicy, imageInputDisabled:e.imageInputDisabled,
      capabilities:{commands:candidateKinds.includes('command'), files:candidateKinds.includes('file'),
        candidateKinds, content:e.content, operations:ops},
      scopeEffect:ops['model.select'].scopes[0], model:s.model && {...s.model, provider:s.model.provider_id},
      thinkingLevel:s.model?.thinking_level ?? s.model?.reasoning_effort,
      permissions:permissionView(s.permissions, e.presets ?? s.permissions?.items),
      executionMode:s.mode, plan:s.plan,
      queue:(q?.items ?? []).map(i => ({...i, id:i.queue_id, text:i.content?.map(p => p.text).join('')})),
      queueStatus:q?.status, queueRevision:q?.queue_revision, expiredQueue:q?.expired_queue ?? [],
      summary:s.pending_interactions_summary, pendingKinds:s.pending_interactions_summary.kinds, pending:e.pending,
      ...(e.intent && {pendingSettings:structuredClone(e.intent.settings)}),
      notice:e.intent ? '待下次发送生效' : e.notice, commands:[], telemetry:{recent:[]},
      ...(previewState(s) && {historyPreview:e.previewFailed ? 'failed':'checking'}),
      rows, cut:h.cut, next:previewState(s) ? null:h.next, hasMore:!previewState(s) && h.has_more, live:{epoch:e.live?.epoch, after:e.live?.after},
      drafts:blocks.filter(b => !b.tool), liveTools:blocks.filter(b => b.tool).map(b => toolRow(b, allowed)),
    };
  }

  #activity(entry) {
    this.activity.record(entry);
    // An idle watcher may be several seconds into its backoff. The first
    // post-admission state read can still say idle, before the agent starts.
    if (!entry.live?.active) entry.wake?.abort();
    this.onActivity?.(entry);
  }

  async write(e, op, body, id, match = {}) {
    e.writes = (e.writes ?? 0) + 1;
    try { return await this.#commit(e, op, body, id, match); }
    finally { e.writes--; }
  }

  async #commit(e, op, body, id, match) {
    const {head, profile_epoch:epoch, model} = requireState(e);
    const directoryEpoch = e.directoryEpoch;
    if (!e.features.has(op) || e.mode === 'read') fail('unsupported_capability');
    const requestId = id || randomUUID();
    const result = await this.call(op, e.target, body, requestId, {profile_epoch:epoch, ...match});
    if (result.receipt?.effect === 'unknown') throw unknownOutcome(requestId);
    if (['failed','expired'].includes(result.receipt?.state)) fail(result.receipt.state);
    if (['message.submit','interaction.respond','command.invoke'].includes(op) &&
        ['accepted','completed'].includes(result.receipt?.state)) this.#activity(e);
    if (op === 'attempt.cancel') this.#forgetPending(e);
    if (op === 'interaction.respond') {
      e.pendingRequest = null;
      e.pending = [];
    }
    if (result.receipt?.state === 'accepted' && op.endsWith('.select') &&
        e.directoryEpoch === directoryEpoch && e.state.head === head && e.state.profile_epoch === epoch &&
        !supersededModel(model, e.state.model, body.provider_id ? body : null)) {
      // Some hosts apply the selected settings together on the next turn.
      // Preserve their observed state and track only acknowledged choices.
      e.intent = {head, epoch, settings:pendingSettings(e.intent?.settings, op, body)};
    }
    if (op === 'session.rename') this.#updateBindings(e.hostRef, e.workspaceId, e.nativeHandle, result.title);
    if (op === 'session.resume' && e.nativeHandle && result.session?.native_handle === e.nativeHandle &&
        result.session.workspace_id === e.workspaceId) {
      this.#updateBindings(e.hostRef, e.workspaceId, e.nativeHandle, navigationTitle(result.session.title));
    }
    if (op === 'session.release' && e.intent) {
      e.intent = null;
      e.notice = '已交回，未生效设置已作废';
    }
    await e.flight?.catch(() => {});
    try { await this.syncSession(e); }
    catch (cause) { throw refreshFailure(requestId, cause, e, result.receipt); }
    this.hint(e);
    return {status:'ok', requestId, result, snapshot:this.snapshot(e), activeAttemptId:result.receipt?.attempt_id};
  }

  async submitMessage(key, {requestId, text, mode, attemptId, acknowledgedQueueRevision, files = []}) {
    const e = this.requireSession(key);
    const s = requireState(e);
    const submit = s.capabilities.operations['message.submit'];
    const lane = submit.placements.find(l => l.mode === mode);
    if (!requestId || typeof text !== 'string' || !text.trim() || (!lane && mode !== 'start')) fail('invalid_request');
    if (!submit.enabled || !submit.modes.includes(mode) || e.mode === 'read') fail('unsupported_capability');
    if (mode==='steer' && (!s.controls.can_steer || !attemptId || attemptId!==s.controls.active_attempt_id))
      fail('stale_revision');
    if (lane?.requires_turn && (!s.controls.turn_id || !attemptId || attemptId!==s.controls.active_attempt_id))
      fail('stale_revision');
    if (lane?.requires_queue_revision && (!s.queue?.queue_revision ||
        acknowledgedQueueRevision && acknowledgedQueueRevision!==s.queue.queue_revision)) fail('stale_revision');
    const match = {head:s.head};
    if (lane?.requires_turn) Object.assign(match, {turn_id:s.controls.turn_id, attempt_id:attemptId});
    if (lane?.requires_queue_revision) match.queue_revision = s.queue?.queue_revision;
    if (mode === 'start' && (s.queue?.status === 'unknown' || s.queue?.items.length &&
        acknowledgedQueueRevision !== s.queue.queue_revision)) fail('stale_revision');
    if (!Array.isArray(files)) fail('invalid_request');
    if (files.length && mode !== 'start') fail('unsupported_semantics');
    let parts = [];
    if (files.length) {
      const {head, profile_epoch} = s;
      const {provider_id, model_id, revision, image_input} = s.model ?? {};
      const changed = state => state.head !== head || state.profile_epoch !== profile_epoch ||
        state.model?.revision !== revision || state.model?.provider_id !== provider_id ||
        state.model?.model_id !== model_id || state.model?.image_input !== image_input;
      parts = await this.attachments(e, files);
      if (this.sessions.get(key) !== e) fail('stale_binding');
      if (changed(e.state)) fail('stale_revision');
      // A shared sync may have started before the grants. Read the host again
      // without replacing the cached history, pending questions or settings.
      const current = await this.call('state.read', e.target);
      if (this.sessions.get(key) !== e) fail('stale_binding');
      if (current.capabilities.profile_epoch !== profile_epoch || changed(current) || changed(e.state)) {
        this.hint(e);
        fail('stale_revision');
      }
    }
    const content = [{id:'text', type:'text', text}, ...parts];
    return this.write(e, 'message.submit', {client_message_id:requestId, mode, content,
      ...(acknowledgedQueueRevision && {acknowledged_queue_revision:acknowledgedQueueRevision})}, requestId, match);
  }

  async lookupRequest(key, {requestId}) {
    const e = this.requireSession(key);
    const lookup = await this.call('request.lookup', {}, {original_request_id:requestId});
    await this.syncSession(e);
    return {lookup:{...lookup, outcome:lookup.result?.receipt ?? lookup.receipt}, snapshot:this.snapshot(e)};
  }
  cancelTurn(key, {attemptId, requestId}) {
    const e = this.requireSession(key);
    const {controls} = requireState(e);
    if (!controls.can_cancel) fail('unsupported_capability');
    return this.write(e, 'attempt.cancel', {attempt_id:attemptId}, requestId,
      {attempt_id:attemptId, turn_id:controls.turn_id});
  }
  updateQueue(key, {action, itemId, text, requestId, queueRevision}) {
    const e = this.requireSession(key);
    const {controls} = requireState(e);
    return this.write(e, 'queue.update', {action, item_id:itemId,
      ...(action === 'edit' && {content:[{type:'text',id:'text',text}]})}, requestId, {queue_revision:queueRevision,
        ...(action==='steer' && {turn_id:controls.turn_id,attempt_id:controls.active_attempt_id})});
  }
  async respondInteraction(key, {interactionId, revision, requestId, ...answer}) {
    const e = this.requireSession(key);
    const token=JSON.stringify([e.state?.profile_epoch,interactionId,revision]);
    const answers=e.answered??=new Map();
    if (answers.has(token)) fail('stale_revision');
    answers.set(token,requestId);
    try {
      const result=await this.write(e, 'interaction.respond', {interaction_id:interactionId, revision, answer,
        ...(e.claim && {claim_id:e.claim})}, requestId, {interaction_revision:revision});
      if (answers.size>256) answers.delete(answers.keys().next().value);
      return result;
    } catch (error) {
      // A lost receipt requires lookup. A definite refusal permits a
      // corrected answer while the owner still exposes this revision.
      if (error.code!=='outcome_unknown' && error.effect!=='unknown') answers.delete(token);
      throw error;
    }
  }
  async inputCandidates(key, {kind, query, page}) {
    const e = this.requireSession(key);
    const {directoryEpoch, mode} = e;
    const available = () => {
      const f = requireState(e).capabilities.operations['input.candidates'];
      return f?.enabled && f.kinds.includes(kind);
    };
    if (!available()) return {supported:false, candidates:[]};
    const result = await this.call('input.candidates', e.target, {kind, query, ...(page && {page})});
    if (this.sessions.get(key) !== e || !available()) fail('stale_binding');
    if (directoryEpoch !== e.directoryEpoch || mode !== e.mode) fail('stale_revision');
    if (result.has_more && (!result.next || result.next === page)) fail('stale_cursor');
    return {supported:true, candidates:result.items,
      ...(result.has_more && {hasMore:true, next:result.next})};
  }
  invokeCommand(key, {commandId, arguments:args = '', requestId}) {
    const e = this.requireSession(key);
    return this.write(e, 'command.invoke', {command_id:commandId, arguments:args}, requestId, {head:requireState(e).head});
  }

  async #loadLive(e) {
    const request = e.liveRead = {};
    try {
      const base = await this.runShared(() => this.call('live.baseline', e.target));
      if (e.liveRead !== request || this.sessions.get(e.key) !== e || !base?.active) return;
      const {turn_id, active_attempt_id} = e.state.controls;
      if ((turn_id && base.turn_id !== turn_id) ||
          (active_attempt_id && base.attempt_id !== active_attempt_id)) return;
      e.live = base;
      e.generation++;
      if (e.features.has('live.pull')) e.wake?.abort();
      this.hint(e);
    } catch (error) {
      if (e.liveRead === request) this.#denyRead(e,error);
      throw error;
    } finally {
      if (e.liveRead === request) e.liveRead = null;
    }
  }

  #loadPresets(e) {
    if (e.presetRead) return e.presetRead;
    const lookup = this.runShared(() => this.permissionCatalog(e)).then(data => {
      if (e.presetRead !== lookup) fail('stale_revision');
      if (data.current.revision === e.state.permissions?.revision) {
        const first = !e.presets;
        e.presets = data.items;
        if (first && this.sessions.get(e.key) === e) this.hint(e);
      }
      return data;
    }).finally(() => {
      if (e.presetRead === lookup) {
        e.presetRead = undefined;
        // Suppress repeated failed prefetches during a live stream. An explicit
        // directory request always retries immediately.
        if (!e.presets) e.presetRetryAt = Date.now() + 5000;
      }
    });
    e.presetRead = lookup;
    return lookup;
  }

  async permissionCatalog(e) {
    const first = await this.call('permission.list', e.target, {});
    const items = [...first.items], seen = new Set();
    let page = first;
    while (page.has_more) {
      if (!page.next || seen.has(page.next)) fail('stale_cursor');
      seen.add(page.next);
      page = await this.call('permission.list', e.target, {page:page.next});
      if (page.current.revision !== first.current.revision) fail('stale_revision');
      items.push(...page.items);
    }
    return {current:first.current, items};
  }

  #observeModelRevision(e, state) {
    // A native model picker can finish between state.read and model.list.
    // Refresh only the selection precondition, without delaying the list or
    // replacing the snapshot. Never adopt a different model or effort.
    const prior = state.model;
    if (!prior?.revision || e.running || e.mode === 'read' || !sameModelState(e.state,state) ||
        e.state.model.revision !== prior.revision ||
        !(e.features.has('model.select') || e.features.has('reasoning.select'))) return;
    const cancel = new AbortController();
    const ready = Promise.withResolvers();
    const timer = setTimeout(() => { ready.resolve(); cancel.abort(); }, 1000).unref();
    e.modelCheck = {state, revision:ready.promise};
    void this.runShared(async () => {
      try {
        const fresh = await this.call('state.read',e.target,{},undefined,undefined,cancel.signal);
        if (fresh.capabilities.profile_epoch === state.profile_epoch && sameModelState(fresh,state))
          ready.resolve(fresh.model.revision);
      } catch { /* Keep the original precondition when the optional check is unavailable. */ }
      finally { clearTimeout(timer); ready.resolve(); }
    });
  }

  async #reasoningCatalog(e, checkCurrent) {
    const state = requireState(e), active = state.model;
    const pending = e.intent?.settings;
    const model = pending?.model ?? active;
    if (!model?.model_id || !model.provider_id || !e.features.has('model.list')) fail('unsupported_capability');
    const seen = new Set();
    let page;
    do {
      const data = await this.call('model.list', e.target, {provider_id:model.provider_id, ...(page && {page})});
      checkCurrent();
      const selected = data.models.find(item => sameModel(item, model));
      if (selected) {
        this.#observeModelRevision(e,state);
        return {
          current:sameModel(active, model) ? active.thinking_level ?? active.reasoning_effort : null,
          ...(pending?.effort !== undefined && {pending:pending.effort}),
          efforts:selected.efforts, model:selected,
        };
      }
      if (!data.has_more) fail('model_unavailable');
      page = data.next;
      if (!page || seen.has(page)) fail('stale_cursor');
      seen.add(page);
    } while (true);
  }

  async directory(key, op, body = {}) {
    const e = this.requireSession(key), s = requireState(e);
    const {directoryEpoch, mode, intent} = e;
    const checkCurrent = () => {
      if (this.sessions.get(key) !== e || mode !== e.mode || directoryEpoch !== e.directoryEpoch ||
          s.profile_epoch !== e.state?.profile_epoch) fail('stale_revision');
      if ((op === 'reasoning' || op === 'models') &&
          (intent !== e.intent || (s !== e.state && !sameModelState(e.state,s)))) fail('stale_revision');
    };
    if (op === 'pending') {
      if (s.capabilities.claim_mode === 'explicit' && s.pending_interactions_summary.claimable) {
        if (e.claiming) fail('session_busy');
        const request = e.pendingRequest = {};
        e.claiming = true;
        e.claim = null;
        e.pending = [];
        e.followPending = false;
        try {
          const r = await this.write(e, 'interaction.claim', {}, body.requestId);
          if (e.pendingRequest !== request || this.sessions.get(key) !== e) fail('stale_revision');
          e.claim = r.result.claim_id;
        } finally { e.claiming = false; }
      }
      await this.#readPending(e);
      e.followPending = true;
      return {snapshot:this.snapshot(e)};
    }
    if (op === 'release' || op === 'resume') return this.write(e, 'session.'+op, {}, body.requestId);
    if (op === 'rename' || op === 'archive' || op === 'compact') {
      if (e.running) fail('session_busy');
      if (body.confirm !== true || !body.requestId) fail('invalid_request');
      if (op === 'rename') {
        if (typeof body.title !== 'string' || !body.title.trim()) fail('invalid_request');
        return this.write(e,'session.rename',{title:body.title},body.requestId);
      }
      if (op === 'archive') {
        if (typeof body.archived !== 'boolean') fail('invalid_request');
        return this.write(e,'session.archive',{archived:body.archived},body.requestId);
      }
      if (body.instructions !== undefined && typeof body.instructions !== 'string') fail('invalid_request');
      return this.write(e,'context.compact',body.instructions === undefined ? {} : {instructions:body.instructions},
        body.requestId,{head:s.head});
    }
    if (op === 'changes') {
      const turn_id = String(body.seq);
      if (body.action === 'summary') {
        const data = await this.call('changes.summary', e.target, {turn_id});
        checkCurrent();
        if (e.changes.size >= 8) e.changes.delete(e.changes.keys().next().value);
        e.changes.set(turn_id, data);
        return {result:{value:{...data, data}}};
      }
      const summary = e.changes.get(turn_id);
      const file_id = summary?.files[body.index]?.file_id;
      if (!file_id) fail('invalid_request');
      const data = await this.call('changes.diff', e.target, {turn_id, file_id, change_id:summary.change_id});
      checkCurrent();
      if (e.changes.get(turn_id)?.change_id !== summary.change_id) fail('stale_revision');
      return {result:{value:{...data, data}}};
    }
    if (body.action !== undefined && !['catalog', 'list', 'select'].includes(body.action)) fail('invalid_request');
    if (op === 'modes') {
      if (!e.features.has('mode.list')) fail('unsupported_capability');
      if (body.action !== 'select') {
        const result = await this.call('mode.list', e.target, body.page ? {page:body.page} : {});
        checkCurrent();
        if (s.mode?.revision !== e.state.mode?.revision) fail('stale_revision');
        return {result};
      }
      if (e.running) fail('session_busy');
      if (!s.mode || !e.features.has('mode.select')) fail('unsupported_capability');
      if (body.confirm !== true || !body.requestId || typeof body.id !== 'string' || !body.id ||
          (body.scope !== undefined && body.scope !== 'session')) fail('invalid_request');
      return this.write(e, 'mode.select', {scope:'session', mode_id:body.id}, body.requestId,
        {entity_revision:s.mode.revision});
    }
    const name = {models:'model', permissions:'permission', reasoning:'reasoning'}[op];
    if (!name) fail('invalid_request');
    if (body.action === 'select') {
      if (e.running) fail('session_busy');
      if (body.confirm !== true || !body.requestId) fail('invalid_request');
      const scopes = s.capabilities.operations[name+'.select']?.scopes;
      let entity_revision = (name === 'permission' ? s.permissions : s.model)?.revision;
      if (!scopes?.length || !entity_revision) fail('unsupported_capability');
      const scope = body.scope ?? scopes[0];
      if (!scopes.includes(scope)) fail('unsupported_semantics');
      const validId = id => typeof id === 'string' && id.length > 0;
      let input;
      if (name === 'permission') {
        if (!validId(body.id)) fail('invalid_request');
        input = {selection:{preset_id:body.id}};
      } else {
        const model = body.model ?? (name === 'reasoning' ? e.intent?.settings?.model ?? s.model : undefined);
        const provider_id = model?.provider_id ?? model?.provider, model_id = model?.model_id;
        if (!validId(provider_id) || !validId(model_id)) fail('invalid_request');
        input = {provider_id, model_id};
        if (name === 'reasoning') {
          if (!validId(body.effort)) fail('invalid_request');
          if (!sameModel(e.intent?.settings?.model ?? s.model, input)) fail('stale_revision');
          // Pi accepts a thinking level even before the first level is set.
          input[e.host === 'pi' || s.model.thinking_level != null ? 'thinking_level' : 'reasoning_effort'] = body.effort;
        }
        const check = e.modelCheck;
        if (check?.state.model.revision === entity_revision && sameModelState(s,check.state)) {
          const checked = await check.revision;
          checkCurrent();
          if (![entity_revision,checked].includes(e.state.model.revision)) fail('stale_revision');
          entity_revision = checked ?? entity_revision;
        }
      }
      return this.write(e, name+'.select', {scope,...input}, body.requestId, {entity_revision});
    }
    if (op === 'reasoning') return {result:await this.#reasoningCatalog(e, checkCurrent)};
    if (op === 'models') {
      const data = await this.call('model.list', e.target, body.page ? {page:body.page} : {});
      checkCurrent();
      if (!body.page) this.#observeModelRevision(e,s);
      return {result:{...data, models:data.models.map(m =>
        ({...m, name:m.label, provider:m.provider_id, selectable:m.available}))}};
    }
    const data = await this.#loadPresets(e);
    checkCurrent();
    if (s.permissions?.revision !== e.state.permissions?.revision) fail('stale_revision');
    return {result:{value:permissionView(data.current, data.items)}};
  }

  addSseClient(res) {
    if (this.clients.size >= 16) return res.end();
    const id = randomUUID();
    const client = {res, key:null};
    this.clients.set(id,client);
    res.on('close', () => { this.clients.delete(id); this.unwatch(client.key); });
    this.event(client, 'hello', {id, ...this.statusPayload()});
    return id;
  }
  addObserver(notify) {
    if (this.clients.size >= 16) fail('backpressure');
    const id = randomUUID();
    const client = {key:null,notify};
    this.clients.set(id,client);
    return {id, close:() => { this.clients.delete(id); this.unwatch(client.key); }};
  }
  event(client, name, data) {
    if (client.notify) {
      if (name === 'changed') client.notify(data.binding_id);
      return;
    }
    const res = client.res;
    if (res.writableEnded || res.destroyed) return;
    // write(false) means the bytes were accepted. A catalog-sized hello
    // often crosses the high-water mark. Retain only the latest invalidation
    // of each type for this client's single active subscription until drain.
    if (client.deferred && name !== 'service.stopping') {
      // Independent turn ends have separate identities. Bound any backlog
      // without displacing the latest catalog or session invalidation.
      if (name === 'turn.completed' && client.deferred.size >= 128) return;
      const key = name === 'turn.completed' ? data.id : name;
      client.deferred.set(key,[name,data]);
      return;
    }
    if (res.write('event: '+name+'\ndata: '+JSON.stringify(data)+'\n\n') ||
        name === 'service.stopping') return;
    client.deferred = new Map();
    res.once('drain', () => {
      const pending = client.deferred;
      client.deferred = null;
      for (const [type,payload] of pending.values()) this.event(client,type,payload);
    });
  }
  broadcast(type) {
    if (type === 'status') for (const c of this.clients.values()) this.event(c, 'status.changed', this.statusPayload());
  }
  hint(e) {
    for (const c of this.clients.values()) if (c.key === e.key) {
      c.frame = !!e.live?.active;
      this.event(c, 'changed', {binding_id:e.key});
    }
  }
  subscribe(id, payload) {
    const client = this.clients.get(id);
    if (!client) fail('grant_denied');
    if (typeof payload.visible !== 'boolean' || Object.keys(payload).length !== 2) fail('invalid_request');
    const e = this.requireSession(payload.binding_id);
    if (payload.visible && !e.controller) {
      const active = [...this.sessions.values()].filter(v => v.controller && v.hostRef === e.hostRef);
      if (active.length >= 4) fail('backpressure');
    }
    const prev = client.key;
    if (!payload.visible && prev !== e.key) return;
    client.key = payload.visible ? e.key : null;
    if (client.key !== prev) {
      client.frame = false;
      client.window = null;
    }
    this.unwatch(prev);
    if (client.key && !e.controller) {
      e.controller = new AbortController();
      void this.watch(e, e.controller.signal);
    }
  }
  unwatch(key) {
    if ([...this.clients.values()].some(c => c.key === key)) return;
    const e = this.sessions.get(key);
    e?.controller?.abort();
    if (e) {
      this.#projections.delete(e.historyWindow);
      e.controller = null;
      this.#forgetPending(e);
    }
  }
  async #waitForLive(e, signal, wait) {
    const wake = e.wake = new AbortController();
    const until = AbortSignal.any([signal,wake.signal]);
    // A poll already dispatched still owns its scheduler slot. Its reply
    // need not delay the first live pull when a baseline becomes available.
    const ready = Promise.withResolvers();
    until.addEventListener('abort', ready.resolve, {once:true});
    try { await Promise.race([ready.promise,wait(until)]); }
    finally {
      if (e.wake === wake) e.wake = null;
      wake.abort();
    }
  }
  async watch(e, signal) {
    let backoff = 150;
    let nextRefresh = 0, boundary = false;
    let lastActivity = e.lastActivity;
    const signature = () => JSON.stringify([e.state?.revision,e.state?.head,e.state?.occupancy,
      e.state?.pending_interactions_summary,e.pending?.map(p=>[p.interaction_id,p.revision]),
      e.historyWindow?.view_id,e.historyWindow?.cut]);
    const streaming = () => e.live?.active && e.features.has('live.pull');
    while (!signal.aborted) {
      const before = signature();
      const start = Date.now();
      const base = e.live;
      try {
        if (streaming()) {
          const page = await this.call('live.pull', e.target,
            {epoch:base.epoch,after:base.after,wait_ms:1500},undefined,undefined,signal);
          if (signal.aborted) return;
          if (base !== e.live) continue;
          e.live = mergeLive(base, page);
          if (e.live && page.frames.length) {
            // A concurrent action can return an older draft between two
            // durable reads. Give each delivered cut its own ordering fence.
            e.generation++;
            this.hint(e);
            // Forward text immediately. State and durable history reads can
            // enumerate an entire native thread, so keep them off the token
            // clock. Reconcile block boundaries without waiting for a timer.
            const now = performance.now();
            boundary ||= page.frames.some(frame =>
              frame.kind !== 'content.delta' && frame.kind !== 'usage.updated');
            if (!page.has_more && !e.flight && (boundary || now >= nextRefresh)) {
              boundary = false;
              nextRefresh = now + 500;
              void this.syncSession(e).then(() => {
                if (!signal.aborted && signature() !== before) this.hint(e);
              }).catch(() => {});
            }
            backoff = 150;
            continue;
          }
          await this.syncSession(e);
        } else {
          if (e.state && e.features.has('state.wait')) {
            await this.#waitForLive(e,signal,until => this.call('state.wait',e.target,
              {after:e.state.revision,timeout_ms:e.liveRead ? 500 : 3000},undefined,undefined,until));
          }
          if (!signal.aborted && !streaming()) await this.syncSession(e);
        }
        if (signal.aborted) return;
        const changed = signature() !== before;
        if (changed || e.live?.epoch !== base?.epoch) {
          if (changed || !e.live) this.hint(e);
          backoff = 150;
          continue;
        }
      } catch (error) {
        if (!signal.aborted && base === e.live) {
          this.#denyRead(e,error);
          e.live = null;
        }
      }
      if (lastActivity !== e.lastActivity) {
        lastActivity = e.lastActivity;
        backoff = 150;
      }
      const remaining = backoff - (Date.now()-start);
      if (remaining > 0 && !signal.aborted)
        await this.#waitForLive(e,signal,until => delay(remaining, null, {signal:until})).catch(() => {});
      backoff = Math.min(previewState(e.state) ? 600 : 5000, backoff * 2);
    }
  }
  close() {
    this.completions?.close();
    this.#projections = new WeakMap();
    for (const e of this.sessions.values()) e.controller?.abort();
    for (const c of this.clients.values()) {
      this.event(c, 'service.stopping', {});
      c.res?.end();
    }
    this.clients.clear();
  }
}
