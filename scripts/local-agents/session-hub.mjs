import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { readHistoryWindow } from './history-window.mjs';
import { attachmentPolicy } from '../../packages/ui/attachments.js';
import { root, packages, dshBin, piDist, runtimeVersion } from './paths.mjs';

const { SessionPreview } = await import(packages + '/dsh/dist/session-preview.js');

const dshVersion = runtimeVersion(dshBin, '@deepseek-ai/dsh');
const piVersion = runtimeVersion(piDist + '/cli.js', '@earendil-works/pi-coding-agent');

const TRACE_FILE = root + '/stream-trace.jsonl';

function errCode(err) {
  return typeof err?.code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(err.code) ? err.code : 'execution_failed';
}

function errMsg(err) {
  return err instanceof Error && err.message ? err.message : 'Host exchange failed';
}

function appendTrace(entry) {
  try {
    appendFileSync(TRACE_FILE, JSON.stringify({ at: Date.now(), ...entry }) + '\n');
  } catch {
    // Trace write failure must not break live chat.
  }
}

function extractTextParts(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

export function renderHistoryRecords(records) {
  const rows = [];
  const toolsByCall = new Map();
  const usageById = new Map();

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.kind === 'usage.reported' && rec.payload && typeof rec.payload.usage_id === 'string') {
      usageById.set(rec.payload.usage_id, rec.payload);
    }
  }

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
    const cursor = String(rec.cursor ?? '');
    const occurredAt = Number.isFinite(Number(rec.occurred_at)) ? Number(rec.occurred_at) : undefined;

    if (rec.kind === 'message.committed') {
      const parts = Array.isArray(p.content) ? p.content : [];
      const textParts = [];
      const reasoningParts = [];
      const toolCalls = [];
      // Preserve block order without copying raw tool arguments or private metadata.
      const blocks = [];
      const media = [];

      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          textParts.push(part.text);
          blocks.push({ kind: 'text', text: part.text });
        } else if (part.type === 'reasoning') {
          const text = typeof part.text === 'string' ? part.text : '[思考内容受限]';
          reasoningParts.push(text);
          blocks.push({ kind: 'reasoning', text });
        } else if (part.type === 'tool_call' && typeof part.call_id === 'string') {
          toolCalls.push(part.call_id);
          blocks.push({ kind: 'tool', callId: part.call_id });
        } else if (part.type === 'image' || part.type === 'file') {
          media.push({ type: part.type, resourceId: part.resource_id ?? '', availability: part.availability });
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
        reasoningState: !reasoningParts.length ? 'not_recorded' :
          parts.some(part => part?.type === 'reasoning' && typeof part.text !== 'string') ? 'restricted' : 'available',
        toolCalls,
        blocks: p.role === 'assistant' && toolCalls.length ? blocks : undefined,
        clientMessageId: p.role === 'user' ? p.client_message_id : undefined,
        media,
        model: p.model && typeof p.model === 'object' ? p.model : undefined,
        finish: typeof p.finish === 'string' ? p.finish : undefined,
        usage,
      });
    } else if (rec.kind === 'tool.changed') {
      const callId = String(p.call_id ?? cursor);
      let row = toolsByCall.get(callId);
      if (!row) {
        row = {
          kind: 'tool',
          cursor,
          occurredAt,
          callId,
          name: String(p.name ?? 'Tool'),
          status: String(p.status ?? 'running'),
          output: '',
          restricted: false,
        };
        toolsByCall.set(callId, row);
        rows.push(row);
      } else {
        if (typeof p.name === 'string') row.name = p.name;
        if (typeof p.status === 'string') row.status = p.status;
      }
      row.argumentsState = p.arguments_state ?? 'not_recorded';
      row.arguments = p.arguments;
    } else if (rec.kind === 'tool.result') {
      const callId = String(p.call_id ?? cursor);
      const output = extractTextParts(p.content) || (typeof p.summary === 'string' ? p.summary : '');
      const restricted = p.availability === 'restricted' || Array.isArray(p.availability) && p.availability.includes('restricted') && !output;
      let row = toolsByCall.get(callId);
      if (!row) {
        row = {
          kind: 'tool',
          cursor,
          occurredAt,
          callId,
          name: typeof p.name === 'string' ? p.name : 'Tool',
          status: String(p.status ?? 'completed'),
          output,
          restricted,
        };
        toolsByCall.set(callId, row);
        rows.push(row);
      } else {
        row.status = String(p.status ?? 'completed');
        if (output) row.output = output;
        row.restricted = restricted;
      }
      row.availability = restricted ? 'restricted' : p.availability ?? (output ? 'available' : 'not_recorded');
      row.details = p.details;
      row.error = p.error;
      row.durationMs = p.duration_ms;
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
    } else if (rec.kind === 'gap.recorded') {
      rows.push({
        kind: 'gap',
        cursor,
        occurredAt,
        code: String(p.code ?? 'gap'),
      });
    }
  }

  return rows;
}

export class SessionHub {
  constructor({ call, attachments, refs, state, getTargets, log }) {
    this.call = call;
    this.attachments = attachments;
    this.refs = refs;
    this.state = state;
    this.getTargets = getTargets;
    this.log = log;
    this.sessions = new Map();
    this.indexPath = root + '/session-index.json';
    try {
      this.index = new Map(JSON.parse(readFileSync(this.indexPath, 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.index = new Map();
    }
    this.restoring = new Map();
    this.byHandle = new Map();
    this.clients = new Set();
    this.eventSeq = 0;
    this.closed = false;
  }

  close() {
    this.closed = true;
    for (const entry of this.sessions.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
    for (const res of this.clients) {
      try { res.end(); } catch {}
    }
    this.clients.clear();
  }

  addSseClient(res) {
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
    const status = this.statusPayload();
    const signature = JSON.stringify(status);
    if (this.clients.size === 1) this.lastStatus = signature;
    if (this.lastStatus !== signature) this.broadcast('status', status);
    else this.sendEvent(res, 'status', status);
  }

  sendEvent(res, type, payload) {
    try {
      const data = JSON.stringify({ seq: ++this.eventSeq, at: Date.now(), type, ...payload });
      res.write(`event: ${type}\ndata: ${data}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  broadcast(type, payload) {
    if (!this.clients.size) return;
    // Keep health probes and SSE keepalives independent of UI invalidation.
    if (type === 'status') {
      const signature = JSON.stringify(payload);
      if (this.lastStatus === signature) return;
      this.lastStatus = signature;
    }
    const data = JSON.stringify({ seq: ++this.eventSeq, at: Date.now(), type, ...payload });
    const frame = `event: ${type}\ndata: ${data}\n\n`;
    for (const res of [...this.clients]) {
      try {
        res.write(frame);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  statusPayload() {
    const targets = this.getTargets?.() ?? {};
    return {
      ...this.state,
      hosts: {
        dsh: {
          host: 'dsh',
          label: 'DSH',
          version: dshVersion,
          hostRef: this.refs.dsh,
          workspaceId: targets.dsh ?? null,
          connected: this.state.dsh?.status === 'connected',
          status: this.state.dsh?.status ?? 'starting',
          credentials: this.state.dsh?.credentials ?? false,
          catalogModel: this.state.dsh?.catalogModel ?? null,
          proof: this.state.dsh?.proof ?? null,
          nativeUrl: 'http://127.0.0.1:17861/',
        },
        ...Object.fromEntries(['pi', 'pi2'].map(host => [host, {
          host, label: host === 'pi' ? 'Pi' : 'Pi 2', version: piVersion, hostRef: this.refs[host],
          workspaceId: targets[host] ?? null, connected: this.state[host]?.status === 'connected',
          status: this.state[host]?.status ?? 'starting', credentials: this.state[host]?.credentials,
          catalogModel: this.state[host]?.catalogModel ?? null, proof: this.state[host]?.proof ?? null, nativeUrl: null,
        }])),
      },
    };
  }

  isHostConnected(host) {
    return this.state.gateway === 'connected' && this.state[host]?.status === 'connected';
  }

  async catalog({ hostFilter = '', workspaceFilter = '', query = '', page = '', limit = 50 } = {}) {
    const allHosts = ['dsh', 'pi', 'pi2'].filter((h) => !hostFilter || hostFilter === h);
    const results = {};
    const workspaces = [];
    const sessions = [];
    const seenKeys = new Set();

    await Promise.all(
      allHosts.map(async (host) => {
        if (!this.isHostConnected(host)) {
          results[host] = {
            host,
            hostRef: this.refs[host],
            state: 'offline',
            reason: this.state[host]?.status || this.state.gateway || 'offline',
            workspaces: [],
            sessions: [],
            hasMore: false,
          };
          return;
        }
        try {
          const body = { limit: Math.min(200, Math.max(1, Number(limit) || 50)) };
          if (query) body.query = query;
          if (page && hostFilter === host) body.page = page;
          if (workspaceFilter) body.workspace_ids = [workspaceFilter];
          const data = await this.call('catalog.list', { host_ref: this.refs[host] }, body);
          const wsList = Array.isArray(data.workspaces) ? data.workspaces : [];
          const sesList = Array.isArray(data.sessions) ? data.sessions : [];
          results[host] = {
            host,
            hostRef: this.refs[host],
            state: 'ready',
            workspaces: wsList,
            count: sesList.length,
            hasMore: data.has_more === true,
            next: typeof data.next === 'string' ? data.next : null,
          };
          for (const w of wsList) {
            const dirs = Array.isArray(w.directions) ? w.directions : [];
            workspaces.push({
              host,
              hostRef: this.refs[host],
              workspaceId: w.workspace_id,
              label: `${host.toUpperCase()} / Rovewire`,
              directions: dirs,
              canRead: dirs.includes('read'),
              canContinue: dirs.includes('continue'),
              canCreate: dirs.includes('create'),
            });
          }
          for (const item of sesList) {
            const dirs = wsList.find((w) => w.workspace_id === item.workspace_id)?.directions ?? [];
            if (!dirs.includes('read')) continue;
            const handleKey = `${host}:${item.workspace_id}:${item.native_handle}`;
            const boundKey = this.byHandle.get(handleKey);
            const bound = boundKey ? this.sessions.get(boundKey) : null;
            if (bound) seenKeys.add(bound.key);
            const awaiting = bound
              ? bound.pending.length > 0 || bound.pendingKinds.length > 0
              : false;
            const running = bound ? bound.running : item.state === 'busy';
            sessions.push({
              host,
              hostRef: this.refs[host],
              workspaceId: item.workspace_id,
              nativeHandle: item.native_handle,
              boundKey: bound?.key ?? null,
              sessionId: bound?.target.session_id ?? null,
              title: bound?.title || item.title || '未命名会话',
              mode: !item.read_only && dirs.includes('continue') ? 'continue' : 'read',
              running,
              awaiting,
              pendingCount: bound?.pending.length ?? 0,
              queueCount: Array.isArray(bound?.queue) ? bound.queue.length : 0,
              catalogState: item.state === 'busy' ? 'busy' : 'idle',
              lastActivity: bound?.lastActivity ?? 0,
              ephemeral: false,
            });
          }
        } catch (err) {
          results[host] = {
            host,
            hostRef: this.refs[host],
            state: 'error',
            error: { code: errCode(err), message: errMsg(err) },
            workspaces: [],
            sessions: [],
            hasMore: false,
          };
        }
      })
    );

    // Include newly created bound sessions not yet persisted in catalog (e.g. Pi before turn 1).
    const qLower = query.trim().toLowerCase();
    for (const bound of this.sessions.values()) {
      if (seenKeys.has(bound.key)) continue;
      if (hostFilter && bound.host !== hostFilter) continue;
      if (workspaceFilter && bound.workspaceId !== workspaceFilter) continue;
      if (qLower && !bound.title.toLowerCase().includes(qLower) && !bound.target.session_id.toLowerCase().includes(qLower)) continue;
      sessions.unshift({
        host: bound.host,
        hostRef: this.refs[bound.host],
        workspaceId: bound.workspaceId,
        nativeHandle: bound.nativeHandle,
        boundKey: bound.key,
        sessionId: bound.target.session_id,
        title: bound.title,
        mode: bound.mode,
        running: bound.running,
        awaiting: bound.pending.length > 0 || bound.pendingKinds.length > 0,
        pendingCount: bound.pending.length,
        queueCount: Array.isArray(bound.queue) ? bound.queue.length : 0,
        catalogState: bound.running ? 'busy' : 'idle',
        lastActivity: bound.lastActivity,
        ephemeral: !bound.nativeHandle,
      });
    }

    return {
      environment: '本机 · WSL Ubuntu',
      gateway: this.state.gateway,
      hosts: results,
      workspaces,
      sessions,
    };
  }

  async createSession({ host, workspaceId }) {
    if (!['dsh', 'pi', 'pi2'].includes(host)) throw Object.assign(Error('Unknown host'), { code: 'invalid_request' });
    if (!this.isHostConnected(host)) throw Object.assign(Error(`${host.toUpperCase()} 当前离线`), { code: 'gateway_unavailable' });
    const targets = this.getTargets?.() ?? {};
    const ws = workspaceId || targets[host];
    if (!ws) throw Object.assign(Error('未找到可用工作区'), { code: 'not_found' });

    const opened = await this.call('session.create', { host_ref: this.refs[host], workspace_id: ws }, { profile: {} });
    const title = `${host.toUpperCase()} 新会话 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    const entry = this.registerBinding({ host, workspaceId: ws, nativeHandle: null, title, opened });
    await this.initializeSession(entry);
    return this.snapshot(entry);
  }

  async bindSession({ host, workspaceId, nativeHandle, title, mode = 'continue' }) {
    if (!['dsh', 'pi', 'pi2'].includes(host)) throw Object.assign(Error('Unknown host'), { code: 'invalid_request' });
    if (!this.isHostConnected(host)) throw Object.assign(Error(`${host.toUpperCase()} 当前离线`), { code: 'gateway_unavailable' });
    const handleKey = `${host}:${workspaceId}:${nativeHandle}`;
    const existingKey = this.byHandle.get(handleKey);
    if (existingKey && this.sessions.has(existingKey)) {
      const entry = this.sessions.get(existingKey);
      await this.syncSession(entry);
      return this.snapshot(entry);
    }
    const opened = await this.call(
      'session.bind',
      { host_ref: this.refs[host], workspace_id: workspaceId },
      { native_handle: nativeHandle, mode: mode === 'read' ? 'read' : 'continue' }
    );
    const entry = this.registerBinding({
      host,
      workspaceId,
      nativeHandle,
      title: title || `${host.toUpperCase()} 会话`,
      opened,
    });
    this.byHandle.set(handleKey, entry.key);
    await this.initializeSession(entry);
    return this.snapshot(entry);
  }

  registerBinding({ host, workspaceId, nativeHandle, title, opened }) {
    const binding = opened.binding;
    const sessionId = String(binding.session_id);
    const bindingId = String(binding.binding_id);
    const key = `${host}:${sessionId}`;
    const existing = this.sessions.get(key);
    if (existing) return existing;

    const featuresList = Array.isArray(binding.profile?.features) ? binding.profile.features : [];
    const features = new Set(featuresList.map((f) => String(f.name)));
    const submitFeature = featuresList.find((f) => f.name === 'message.submit');
    const submitModes = Array.isArray(submitFeature?.modes) ? submitFeature.modes.map(String) : [];

    nativeHandle ??= opened.session?.native_handle;
    const entry = {
      key,
      host,
      hostRef: this.refs[host],
      workspaceId,
      nativeHandle,
      title,
      mode: String(binding.mode || 'continue'),
      target: { session_id: sessionId, binding_id: bindingId },
      epoch: String(binding.profile?.epoch || '1'),
      features,
      submitModes,
      attachmentPolicy: attachmentPolicy(binding.profile),
      preview: new SessionPreview(),
      liveTools: new Map(),
      running: false,
      activeAttemptId: null,
      pendingStartRequestId: null,
      lastStateSig: '',
      queue: [],
      expiredQueue: this.index.get(key)?.expiredQueue ?? [],
      queueRevision: null,
      pending: [],
      pendingKinds: [],
      rows: [],
      cut: '0',
      hasMore: false,
      next: null,
      commands: [],
      telemetry: { active: null, recent: [] },
      lastActivity: Date.now(),
      lastStateAt: 0,
      lastHistoryAt: 0,
      polling: false,
      timer: null,
      watchUntil: Date.now() + 120000,
    };
    if (nativeHandle) {
      this.byHandle.set(host + ':' + workspaceId + ':' + nativeHandle, key);
      this.persist(entry, this.index.get(key)?.pendingQueue ?? []);
    }
    this.sessions.set(key, entry);
    return entry;
  }

  // Persist only routing metadata and volatile queue identities, never prompts.
  persist(entry, pendingQueue) {
    const { host, hostRef, workspaceId, nativeHandle, mode, expiredQueue } = entry;
    const record = { host, hostRef, workspaceId, nativeHandle, mode, expiredQueue, pendingQueue };
    if (JSON.stringify(this.index.get(entry.key)) === JSON.stringify(record)) return;
    const next = new Map(this.index).set(entry.key, record);
    const tmp = this.indexPath + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify([...next]), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, this.indexPath);
    this.index = next;
  }

  async restore(key) {
    if (this.restoring.has(key)) return this.restoring.get(key);
    if (this.sessions.has(key)) return this.requireSession(key);
    const saved = this.index.get(key);
    if (saved && !this.isHostConnected(saved.host)) {
      throw Object.assign(Error('Host offline'), { code: 'gateway_unavailable' });
    }
    if (!saved?.nativeHandle || this.refs[saved.host] !== saved.hostRef ||
        this.getTargets()[saved.host] !== saved.workspaceId) return this.requireSession(key);
    const opening = this.bindSession(saved).then(session => {
      if (session.key !== key) throw Object.assign(Error('Session changed'), { code: 'stale_binding' });
      return this.requireSession(key);
    }).finally(() => this.restoring.delete(key));
    this.restoring.set(key, opening);
    return opening;
  }

  requireSession(key) {
    const entry = this.sessions.get(key);
    if (!entry) throw Object.assign(Error('会话尚未绑定，请先从目录打开或新建'), { code: 'not_found' });
    if (!this.isHostConnected(entry.host)) {
      throw Object.assign(Error(`${entry.host.toUpperCase()} 当前离线`), { code: 'gateway_unavailable' });
    }
    entry.watchUntil = Date.now() + 180000;
    return entry;
  }

  async initializeSession(entry) {
    await this.ensureLiveBaseline(entry);
    await this.refreshState(entry);
    await this.refreshHistory(entry);
    this.scheduleWatch(entry, entry.running ? 90 : 2500);
  }

  async syncSession(entry) {
    entry.watchUntil = Date.now() + 180000;
    if (!entry.preview.hasBaseline && entry.features.has('live.baseline')) {
      await this.ensureLiveBaseline(entry);
    }
    await this.refreshState(entry);
    if (entry.running) await this.pullLive(entry);
    await this.refreshHistory(entry);
    this.scheduleWatch(entry, entry.running ? 90 : 2500);
  }

  async ensureLiveBaseline(entry) {
    return entry.ensureLiveBaselineJob ??= this._ensureLiveBaseline(entry).finally(() => { entry.ensureLiveBaselineJob = null; });
  }

  async _ensureLiveBaseline(entry) {
    if (!entry.features.has('live.baseline')) return;
    try {
      const base = await this.call('live.baseline', entry.target, {});
      entry.preview.baseline(base);
    } catch (err) {
      this.log(entry.host, 'live.baseline', errCode(err));
    }
  }

  async refreshState(entry) {
    return entry.refreshStateJob ??= this._refreshState(entry).finally(() => { entry.refreshStateJob = null; });
  }

  async _refreshState(entry) {
    const canInteractions = entry.features.has('interaction.respond');
    const canControls = entry.host === 'dsh' && entry.features.has('attempt.cancel');
    let stateRes;
    if (entry.host === 'dsh') {
      const keys = ['session.state', 'session.pending_kinds', 'session.queue', 'session.model', 'session.permissions'];
      if (canInteractions) keys.push('session.interactions');
      if (canControls) keys.push('session.controls');
      const match = canInteractions || canControls ? { profile_epoch: entry.epoch } : undefined;
      try {
        stateRes = await this.call('state.read', entry.target, { keys }, undefined, match);
      } catch (err) {
        if (errCode(err) === 'grant_denied' || errCode(err) === 'stale_revision') {
          stateRes = await this.call('state.read', entry.target, { keys: ['session.state', 'session.pending_kinds', 'session.queue', 'session.model', 'session.permissions'] });
        } else {
          throw err;
        }
      }
    } else {
      // Pi returns interaction_expired on state.read(session.interactions) when no runtime process is open yet.
      if (canInteractions) {
        try {
          stateRes = await this.call(
            'state.read',
            entry.target,
            { keys: ['session.state', 'session.interactions'] },
            undefined,
            { profile_epoch: entry.epoch }
          );
        } catch (err) {
          if (errCode(err) === 'interaction_expired') {
            stateRes = await this.call('state.read', entry.target, {});
            stateRes.pending = [];
          } else {
            throw err;
          }
        }
      } else {
        stateRes = await this.call('state.read', entry.target, {});
      }
    }

    entry.model = stateRes.model ?? (entry.model && entry.host !== 'dsh' ? { ...entry.model, source: 'cached' } : null);
    entry.thinkingLevel = stateRes.thinking_level ?? null;
    entry.permissions = stateRes.permissions ?? null;
    entry.capabilities = stateRes.capabilities ?? {
      commands: entry.features.has('command.invoke'),
      files: entry.features.has('input.candidates'),
      changes: false,
      modelSelect: entry.features.has('model.select'),
    };
    const projections = Array.isArray(stateRes.projections) ? stateRes.projections : [];
    const stateProj = projections.find((p) => p.key === 'session.state');
    const pendingKindsProj = projections.find((p) => p.key === 'session.pending_kinds');
    const wasRunning = entry.running;
    let busy = stateProj?.value === 'busy';

    // Pi starts turns asynchronously; while the start request is still queued/running in Core,
    // keep running=true and preserve activeAttemptId so live streaming and Pause work reliably.
    if (entry.host !== 'dsh' && !busy && entry.pendingStartRequestId) {
      try {
        const lk = await this.call('request.lookup', entry.target, { original_request_id: entry.pendingStartRequestId });
        const st = String(lk?.outcome?.state ?? '');
        if (lk?.found && ['queued', 'accepted', 'running'].includes(st)) {
          busy = true;
          if (!entry.activeAttemptId && typeof lk.outcome?.attempt_id === 'string') {
            entry.activeAttemptId = lk.outcome.attempt_id;
          }
        } else {
          entry.pendingStartRequestId = null;
        }
      } catch {
        // Keep current state until next tick if lookup transiently fails.
      }
    }

    entry.running = busy;
    entry.pendingKinds = Array.isArray(pendingKindsProj?.value) ? pendingKindsProj.value : [];
    entry.pending = Array.isArray(stateRes.pending) ? stateRes.pending : [];
    if (entry.host === 'dsh') {
      entry.queue = Array.isArray(stateRes.queue) ? stateRes.queue : [];
      entry.queueRevision = typeof stateRes.queue_revision === 'string' ? stateRes.queue_revision : null;
      entry.source = stateRes.controls?.source ?? 'unknown';
      const activeId = stateRes.controls?.active_attempt_id;
      entry.activeAttemptId = typeof activeId === 'string' ? activeId : null;
    } else {
      entry.queueStatus = stateRes.queue_status;
      entry.queueRevision = stateRes.queue_revision ?? null;
      entry.queue = stateRes.queue ?? [];
      const saved = this.index.get(entry.key);
      if (saved && ['current','inactive'].includes(entry.queueStatus)) {
        const lost = saved.pendingQueue.filter(i => i.epoch !== stateRes.queue_epoch);
        entry.expiredQueue = [...entry.expiredQueue, ...lost.map(i => ({ ...i, state: 'expired', autoExecute: false }))].slice(-64);
        this.persist(entry, entry.queue.map(i => ({ epoch: stateRes.queue_epoch, id: i.queue_id,
          requestId: saved.pendingQueue.find(old => old.id === i.queue_id)?.requestId })));
      }
    }
    if (entry.host !== 'dsh' && !busy) {
      entry.activeAttemptId = null;
      entry.pendingStartRequestId = null;
    }
    entry.lastStateAt = Date.now();

    if (wasRunning && !busy) {
      // Pull any trailing live frames before pausing, then commit final history.
      await this.pullLive(entry);
      entry.preview.pause();
      entry.liveTools.clear();
      // An in-flight poll can predate the final commit. Drain it before
      // reading the settled tail, even when the session is about to go idle.
      if (entry.refreshHistoryJob) await entry.refreshHistoryJob;
      await this.refreshHistory(entry);
      this.finalizeTelemetry(entry, 'idle');
    }

    const statePayload = {
      sessionKey: entry.key,
      host: entry.host,
      running: entry.running,
      source: entry.host === 'dsh' ? entry.source : entry.activeAttemptId ? 'panel' : 'unknown',
      activeAttemptId: entry.activeAttemptId,
      queue: entry.queue,
      model: entry.model,
      scopeEffect: entry.host === 'dsh' ? 'session_and_host_default' : 'session',
      thinkingLevel: entry.thinkingLevel,
      permissions: entry.permissions,
      capabilities: entry.capabilities,
      live: entry.preview.position,
      liveTools: [...entry.liveTools.values()],
      queueStatus: entry.queueStatus,
      expiredQueue: entry.expiredQueue,
      queueRevision: entry.queueRevision,
      pending: entry.pending,
      pendingKinds: entry.pendingKinds,
    };
    // The live cursor is already carried by live.delta. Its movement alone
    // should not invalidate the header, composer and controls.
    const sig = JSON.stringify({ ...statePayload, live: undefined });
    if (sig !== entry.lastStateSig) {
      entry.lastStateSig = sig;
      this.broadcast('session.state', statePayload);
    }
    return stateRes;
  }

  async pullLive(entry) {
    return entry.pullLiveJob ??= this._pullLive(entry).finally(() => { entry.pullLiveJob = null; });
  }

  async _pullLive(entry) {
    if (!entry.features.has('live.pull')) return { frames: 0, ended: false };
    if (!entry.preview.hasBaseline) {
      await this.ensureLiveBaseline(entry);
      if (!entry.preview.hasBaseline) return { frames: 0, ended: false };
    }
    try {
      let totalFrames = 0;
      let ended = false;
      let hasMore = true;
      let loops = 0;
      while (hasMore && loops < 8) {
        loops += 1;
        const pulled = await this.call('live.pull', entry.target, { ...entry.preview.position, limit: 256 });
        const frames = Array.isArray(pulled.frames) ? pulled.frames : [];
        hasMore = pulled.has_more === true;
        if (!frames.length) break;
        const accepted = entry.preview.apply(pulled);
        if (!accepted.length) break;
        totalFrames += accepted.length;
        const now = Date.now();
        let batchEnded = false;
        for (const { frame, chars } of accepted) {
          if (frame.kind === 'tool.execution') {
            entry.liveTools.set(frame.payload.call_id, frame.payload);
            if (entry.liveTools.size > 64) entry.liveTools.delete(entry.liveTools.keys().next().value);
          }
          if (frame.kind === 'stream.ended') batchEnded = true;
          this.recordFrameTelemetry(entry, frame, now, chars);
        }
        // Commit the preceding assistant message before displaying a tool
        // or the next stream from the same pull batch.
        if (batchEnded) {
          ended = true;
          await this.refreshHistory(entry);
        }
        const drafts = entry.preview.drafts();
        const active = entry.telemetry.active;
        this.broadcast('live.delta', {
          sessionKey: entry.key,
          host: entry.host,
          drafts,
          live: entry.preview.position,
          liveTools: [...entry.liveTools.values()],
          ended,
          frameCount: totalFrames,
          telemetry: active
            ? {
                requestId: active.requestId,
                deltaCount: active.deltaCount,
                firstDeltaMs: active.firstDeltaAt ? active.firstDeltaAt - active.submitAt : null,
                lastDeltaMs: active.lastDeltaAt ? active.lastDeltaAt - active.submitAt : null,
                totalChars: active.totalChars,
              }
            : null,
        });
      }
      if (ended) {
        entry.lastActivity = Date.now();
        this.finalizeTelemetry(entry, 'stream.ended');
      }
      return { frames: totalFrames, ended };
    } catch (err) {
      const code = errCode(err);
      if (code === 'stale_cursor') {
        entry.preview.pause();
        await this.ensureLiveBaseline(entry);
        this.broadcast('live.reset', {
          sessionKey: entry.key,
          host: entry.host,
          live: entry.preview.position,
          drafts: entry.preview.drafts(),
        });
      }
      return { frames: 0, ended: false };
    }
  }

  recordFrameTelemetry(entry, frame, now, chars) {
    let active = entry.telemetry.active;
    if (!active && (frame.kind === 'stream.started' || frame.kind === 'content.delta')) {
      active = {
        requestId: 'observed-' + randomUUID().slice(0, 8),
        host: entry.host,
        sessionKey: entry.key,
        submitAt: now,
        firstDeltaAt: null,
        lastDeltaAt: null,
        streamEndedAt: null,
        committedAt: null,
        deltaCount: 0,
        totalChars: 0,
        samples: [],
      };
      entry.telemetry.active = active;
    }
    if (!active) return;
    if (chars != null) active.totalChars = chars;
    if (frame.kind === 'content.delta' && frame.payload?.type === 'text' && typeof frame.payload.text === 'string' && frame.payload.text.length > 0) {
      if (!active.firstDeltaAt) active.firstDeltaAt = now;
      active.lastDeltaAt = now;
      active.deltaCount += 1;

      const sample = {
        seq: active.deltaCount,
        msFromSubmit: now - active.submitAt,
        deltaLen: [...frame.payload.text].length,
        totalChars: active.totalChars,
        snippet: frame.payload.text.slice(0, 40),
      };
      if (active.samples.length < 12) active.samples.push(sample);
      else active.samples[11] = sample;
    } else if (frame.kind === 'stream.ended') {
      active.streamEndedAt = now;
    }
  }

  finalizeTelemetry(entry, reason) {
    const active = entry.telemetry.active;
    if (!active) return;
    active.committedAt = Date.now();
    active.settledBy = reason;
    const lastAssistant = [...entry.rows].reverse().find((r) => r.kind === 'assistant');
    active.finalAssistantMessageId = lastAssistant?.messageId ?? null;
    active.finalChars = [...(lastAssistant?.text ?? '')].length;
    entry.telemetry.recent.push(active);
    if (entry.telemetry.recent.length > 20) entry.telemetry.recent.shift();
    appendTrace(active);
    entry.telemetry.active = null;
  }

  async refreshHistory(entry) {
    return entry.refreshHistoryJob ??= this._refreshHistory(entry).finally(() => { entry.refreshHistoryJob = null; });
  }

  async _refreshHistory(entry) {
    try {
      const data = await readHistoryWindow(entry, this.call);
      if (data === entry.historyWindow) {
        entry.lastHistoryAt = Date.now();
        return;
      }
      if (BigInt(data.cut) < BigInt(entry.cut)) return;
      const records = Array.isArray(data.records) ? data.records : [];
      for (const rec of records) {
        if (rec.kind === 'message.committed' && rec.payload) {
          entry.preview.commit(String(rec.payload.message_id ?? ''), String(rec.payload.stream_id ?? ''));
        }
      }
      const rows = renderHistoryRecords(records);
      const changed = rows.length !== entry.rows.length || String(data.cut) !== entry.cut ||
        rows.at(-1)?.text !== entry.rows.at(-1)?.text;
      entry.historyWindow = data;
      entry.rows = rows;
      if (!entry.thinkingLevel && entry.host !== 'dsh') {
        entry.thinkingLevel = records.findLast(r => r.kind === 'projection.changed' &&
          r.payload?.key === 'thinking_level')?.payload.value?.effort ?? null;
      }
      if (!entry.model && entry.host !== 'dsh') {
        const choice = records.findLast(r => r.kind === 'projection.changed' && r.payload?.key === 'model'
          || r.kind === 'message.committed' && r.payload?.model);
        const cached = choice?.payload.model ?? choice?.payload.value;
        if (cached) entry.model = { ...cached, source: 'cached' };
      }
      entry.cut = String(data.cut ?? '0');
      entry.hasMore = data.has_more === true;
      entry.next = typeof data.next === 'string' ? data.next : null;
      entry.lastHistoryAt = Date.now();
      if (changed) {
        entry.lastActivity = Date.now();
        this.broadcast('history.update', {
          sessionKey: entry.key,
          host: entry.host,
          rows: entry.rows,
          cut: entry.cut,
          hasMore: entry.hasMore,
          next: entry.next,
          drafts: entry.running ? entry.preview.drafts() : [],
          telemetry: {
            active: entry.telemetry.active,
            recent: entry.telemetry.recent.slice(-5),
          },
        });
      }
    } catch (err) {
      if (errCode(err) !== 'execution_failed') {
        this.log(entry.host, 'history.refresh', errCode(err));
      }
    }
  }

  async historyOlder(key, { before, through }) {
    const entry = this.requireSession(key);
    const body = { limit: 50 };
    if (before) body.before = String(before);
    if (through) body.through = String(through);
    const data = await this.call('history.page', entry.target, body);
    const records = Array.isArray(data.records) ? data.records : [];
    return {
      rows: renderHistoryRecords(records),
      cut: String(data.cut ?? '0'),
      hasMore: data.has_more === true,
      next: typeof data.next === 'string' ? data.next : null,
    };
  }

  scheduleWatch(entry, delayMs) {
    if (this.closed) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.watchTick(entry), delayMs);
    entry.timer.unref?.();
  }

  async watchTick(entry) {
    if (this.closed || entry.polling) return;
    if (!this.isHostConnected(entry.host)) {
      this.scheduleWatch(entry, 3000);
      return;
    }
    const activeCommands = entry.commands.filter((c) => !c.settled);
    const keepAlive = entry.running || entry.pending.length > 0 || activeCommands.length > 0 ||
      Date.now() < entry.watchUntil;
    if (!keepAlive) return;

    entry.polling = true;
    try {
      const now = Date.now();
      if (entry.running || activeCommands.length > 0) {
        await this.pullLive(entry);
        if (now - entry.lastStateAt >= 500) {
          await this.refreshState(entry);
        }
        if (now - entry.lastHistoryAt >= 1100) {
          await this.refreshHistory(entry);
        }
        for (const cmd of activeCommands) {
          await this.pollCommandStatus(entry, cmd);
        }
      } else {
        // Keep DSH 60s interaction lease fresh while open, and detect external runs or native answers.
        if (now - entry.lastStateAt >= 12000 || entry.pending.length > 0) {
          await this.refreshState(entry);
        }
      }
    } catch (err) {
      this.log(entry.host, 'watchTick', errCode(err));
    } finally {
      entry.polling = false;
      const hasActive = entry.running || entry.commands.some((c) => !c.settled);
      const nextDelay = hasActive ? 90 : entry.pending.length > 0 ? 700 : 2500;
      this.scheduleWatch(entry, nextDelay);
    }
  }

  async pollCommandStatus(entry, cmd) {
    try {
      const lookup = await this.call('request.lookup', entry.target, { original_request_id: cmd.requestId });
      if (!lookup.found) return;
      const outcome = lookup.outcome ?? {};
      const state = String(outcome.state ?? cmd.state);
      cmd.state = state;
      if (['completed', 'failed', 'cancelled'].includes(state)) {
        cmd.settled = true;
        cmd.settledAt = Date.now();
        this.broadcast('command.update', { sessionKey: entry.key, command: cmd });
        await this.refreshHistory(entry);
      }
    } catch {
      // Retry on next tick.
    }
  }

  async submitMessage(key, { requestId, text, mode, attemptId, acknowledgedQueueRevision, files = [] }) {
    const entry = this.requireSession(key);
    if (entry.mode === 'read') {
      throw Object.assign(Error('当前会话为只读绑定，禁止提交'), { code: 'grant_denied' });
    }
    if (typeof text !== 'string' || !text.trim()) {
      throw Object.assign(Error('请输入非空消息'), { code: 'invalid_request' });
    }
    if (text.trimStart().startsWith('/')) {
      throw Object.assign(
        Error('行首 / 属于命令语法；未知或未确认的 / 命令不会擅自发给模型。请从命令菜单选择宿主支持的命令。'),
        { code: 'unknown_command' }
      );
    }

    const reqId = typeof requestId === 'string' && requestId ? requestId : randomUUID();
    if (entry.host !== 'dsh' && !entry.running) {
      await this.refreshState(entry);
      if (entry.queueStatus === 'unknown' || (entry.queue.length &&
          acknowledgedQueueRevision !== entry.queueRevision)) {
        throw Object.assign(Error('Check pending queue before sending'), { code: 'stale_revision' });
      }
    }
    if (!entry.preview.hasBaseline) await this.ensureLiveBaseline(entry);

    let effectiveMode;
    let match;
    if (entry.host === 'dsh') {
      effectiveMode = mode === 'steer' ? 'steer' : 'queue';
    } else {
      if (entry.running && (attemptId || entry.activeAttemptId)) {
        effectiveMode = mode === 'steer' ? 'steer' : 'follow_up';
        match = { attempt_id: attemptId || entry.activeAttemptId };
      } else {
        effectiveMode = 'start';
      }
    }

    const attachments = Array.isArray(files) && !files.length ? [] : await this.attachments(entry, files);
    const submitAt = Date.now();
    if (!entry.telemetry.active) {
      entry.telemetry.active = {
        requestId: reqId,
        host: entry.host,
        sessionKey: entry.key,
        mode: effectiveMode,
        submitAt,
        firstDeltaAt: null,
        lastDeltaAt: null,
        streamEndedAt: null,
        committedAt: null,
        deltaCount: 0,
        totalChars: 0,
        samples: [],
      };
    }

    try {
      const receipt = await this.call(
        'message.submit',
        entry.target,
        {
          client_message_id: reqId,
          mode: effectiveMode,
          content: [{ id: 'text-0', type: 'text', text }, ...attachments],
        },
        reqId,
        match
      );
      if (receipt.queue_id && receipt.state === 'queued') {
        const prior = this.index.get(entry.key)?.pendingQueue ?? [];
        this.persist(entry, [...prior.filter(i => i.id !== receipt.queue_id),
          { epoch: receipt.queue_epoch, id: receipt.queue_id, requestId: reqId }]);
      }
      entry.running = true;
      entry.lastStateSig = '';
      entry.lastActivity = Date.now();
      if (typeof receipt.attempt_id === 'string' && receipt.attempt_id) {
        entry.activeAttemptId = receipt.attempt_id;
      }
      if (entry.host !== 'dsh' && effectiveMode === 'start') {
        entry.pendingStartRequestId = reqId;
      }
      // Start polling immediately. Do not hold the HTTP receipt for history I/O.
      this.scheduleWatch(entry, 0);
      void this.refreshHistory(entry);
      return {
        status: 'ok',
        requestId: reqId,
        mode: effectiveMode,
        receipt,
        source: entry.host === 'dsh' ? entry.source : entry.activeAttemptId ? 'panel' : 'unknown',
      activeAttemptId: entry.activeAttemptId,
      };
    } catch (err) {
      if (entry.telemetry.active?.requestId === reqId) {
        entry.telemetry.active = null;
      }
      throw err;
    }
  }

  async lookupRequest(key, { requestId }) {
    const entry = this.requireSession(key);
    if (typeof requestId !== 'string' || !requestId) {
      throw Object.assign(Error('Missing requestId'), { code: 'invalid_request' });
    }
    const res = await this.call('request.lookup', entry.target, { original_request_id: requestId });
    await this.syncSession(entry);
    return { status: 'ok', lookup: res, snapshot: this.snapshot(entry) };
  }

  async cancelTurn(key, { attemptId } = {}) {
    const entry = this.requireSession(key);
    if (!entry.features.has('attempt.cancel')) {
      throw Object.assign(Error('当前会话未授权 attempt.cancel'), { code: 'unsupported_capability' });
    }
    await this.refreshState(entry);
    const targetAttempt = entry.host === 'dsh'
      ? (entry.activeAttemptId || attemptId)
      : (attemptId || entry.activeAttemptId);

    if (!targetAttempt) {
      return {
        status: 'already_settled',
        message: '当前没有正在运行的执行轮次（可能已自然结束）',
        snapshot: this.snapshot(entry),
      };
    }

    const reqId = randomUUID();
    try {
      const receipt = await this.call(
        'attempt.cancel',
        entry.target,
        { attempt_id: targetAttempt },
        reqId,
        { attempt_id: targetAttempt }
      );
      if (entry.host !== 'dsh') {
        entry.pendingStartRequestId = null;
        entry.activeAttemptId = null;
      }
      await this.refreshState(entry);
      await this.refreshHistory(entry);
      this.finalizeTelemetry(entry, 'cancelled');
      return {
        status: 'cancelled',
        requestId: reqId,
        receipt,
        evidence: receipt.evidence ?? null,
        snapshot: this.snapshot(entry),
      };
    } catch (err) {
      const code = errCode(err);
      await this.refreshState(entry).catch(() => {});
      await this.refreshHistory(entry).catch(() => {});
      if (code === 'stale_revision' || code === 'conflict') {
        return {
          status: 'target_changed',
          code,
          message: '目标执行轮次已变化或已结束，未误停新轮次',
          snapshot: this.snapshot(entry),
        };
      }
      if (code === 'outcome_unknown') {
        return {
          status: 'outcome_unknown',
          code,
          message: '已发送停止请求，但尚未收到宿主中止确认，请稍后刷新状态核对',
          snapshot: this.snapshot(entry),
        };
      }
      throw err;
    }
  }

  async updateQueue(key, { action, itemId, text, requestId }) {
    const entry = this.requireSession(key);
    if (!entry.features.has('queue.update')) {
      throw Object.assign(Error('当前宿主不支持队列修改'), { code: 'unsupported_capability' });
    }
    if (!entry.queueRevision) await this.refreshState(entry);
    const body = { action, item_id: itemId };
    if (action === 'edit') {
      body.content = [{ id: 'text-0', type: 'text', text: String(text ?? '') }];
    }
    const res = await this.call(
      'queue.update',
      entry.target,
      body,
      requestId || randomUUID(),
      { entity_revision: entry.queueRevision }
    );
    await this.refreshState(entry);
    return { status: 'ok', result: res, snapshot: this.snapshot(entry) };
  }

  async respondInteraction(key, { interactionId, revision, decision, value, answers, requestId }) {
    const entry = this.requireSession(key);
    if (!entry.features.has('interaction.respond')) {
      throw Object.assign(Error('当前会话未授权 interaction.respond'), { code: 'unsupported_capability' });
    }
    const body = { interaction_id: interactionId, revision: String(revision) };
    if (decision !== undefined) body.decision = decision;
    if (value !== undefined) body.value = value;
    if (answers !== undefined) body.answers = answers;
    const res = await this.call(
      'interaction.respond',
      entry.target,
      body,
      requestId || randomUUID(),
      { profile_epoch: entry.epoch, interaction_revision: String(revision) }
    );
    await this.refreshState(entry);
    this.scheduleWatch(entry, 90);
    return { status: 'ok', result: res, snapshot: this.snapshot(entry) };
  }

  async directory(key, op, body) {
    const entry = this.requireSession(key);
    const select = body.action === 'select';
    const model = op === 'models';
    const feature = model ? (select ? 'model.select' : 'model.list') : 'extension.invoke';
    if (!entry.features.has(feature) || (!model && entry.host !== 'dsh')) {
      throw Object.assign(Error('Unavailable'), { code: 'unsupported_capability' });
    }
    const valid = model || op === 'permissions' ? ['catalog', 'select'] : ['summary','diff'];
    if (!valid.includes(body.action) || (select && (!body.requestId || body.confirm !== true))) {
      throw Object.assign(Error('Invalid action or missing confirmation'), { code: 'invalid_request' });
    }
    const request = model ? (select ? { model: body.model, scope: body.scope } : { page: body.page }) :
      { namespace: op === 'permissions' ? 'rovewire.permissions' : 'rovewire.workspace.changes',
        version: 1, action: body.action, value: select ? { id: body.id } : { seq: body.seq, index: body.index } };
    const result = await this.call(feature, entry.target, request, body.requestId, { profile_epoch: entry.epoch });
    if (select) await this.refreshState(entry);
    return { status: 'ok', result, ...(select ? { snapshot: this.snapshot(entry) } : {}) };
  }

  async inputCandidates(key, { kind, query = '' }) {
    const entry = this.requireSession(key);
    if (!entry.features.has('input.candidates') || (entry.host === 'dsh' && kind === 'session')) {
      return {
        status: 'ok',
        supported: false,
        reason: 'protocol_unsupported',
        host: entry.host,
        kind,
        candidates: [],
        message: '当前绑定不支持此类候选。',
      };
    }
    const res = await this.call('input.candidates', entry.target, { kind, query });
    return {
      status: 'ok',
      supported: true,
      host: entry.host,
      kind,
      candidates: Array.isArray(res.candidates) ? res.candidates : [],
    };
  }

  async invokeCommand(key, { commandId, arguments: args = '', requestId }) {
    const entry = this.requireSession(key);
    if (!entry.features.has('command.invoke')) {
      return {
        status: 'error',
        code: 'unsupported_capability',
        reason: 'protocol_unsupported',
        message: '当前绑定不支持命令。',
      };
    }
    const reqId = requestId || randomUUID();
    const trimmedArgs = typeof args === 'string' ? args.trim() : '';
    const receipt = await this.call(
      'command.invoke',
      entry.target,
      { command_id: String(commandId), arguments: trimmedArgs },
      reqId
    );
    const record = {
      requestId: reqId,
      commandId: String(commandId),
      arguments: trimmedArgs,
      taskId: receipt.task_id ?? null,
      attemptId: receipt.attempt_id ?? null,
      state: String(receipt.state ?? 'accepted'),
      settled: ['completed', 'failed', 'cancelled'].includes(String(receipt.state)),
      at: Date.now(),
    };
    await this.refreshHistory(entry);
    entry.commands.push(record);
    if (entry.commands.length > 30) entry.commands.shift();
    if (typeof receipt.attempt_id === 'string' && receipt.attempt_id) {
      entry.activeAttemptId = receipt.attempt_id;
    }
    this.broadcast('command.update', { sessionKey: entry.key, command: record });
    this.scheduleWatch(entry, 80);
    return { status: 'ok', receipt, command: record };
  }

  snapshot(entry) {
    return {
      key: entry.key,
      host: entry.host,
      hostRef: entry.hostRef,
      workspaceId: entry.workspaceId,
      nativeHandle: entry.nativeHandle,
      title: entry.title,
      mode: entry.mode,
      sessionId: entry.target.session_id,
      bindingId: entry.target.binding_id,
      epoch: entry.epoch,
      features: [...entry.features],
      submitModes: entry.submitModes,
      attachmentPolicy: entry.attachmentPolicy,
      running: entry.running,
      source: entry.host === 'dsh' ? entry.source : entry.activeAttemptId ? 'panel' : 'unknown',
      activeAttemptId: entry.activeAttemptId,
      queue: entry.queue,
      model: entry.model,
      scopeEffect: entry.host === 'dsh' ? 'session_and_host_default' : 'session',
      thinkingLevel: entry.thinkingLevel,
      permissions: entry.permissions,
      capabilities: entry.capabilities,
      live: entry.preview.position,
      liveTools: [...entry.liveTools.values()],
      queueStatus: entry.queueStatus,
      expiredQueue: entry.expiredQueue,
      queueRevision: entry.queueRevision,
      pending: entry.pending,
      pendingKinds: entry.pendingKinds,
      rows: entry.rows,
      drafts: entry.running ? entry.preview.drafts() : [],
      cut: entry.cut,
      hasMore: entry.hasMore,
      next: entry.next,
      commands: entry.commands,
      telemetry: {
        active: entry.telemetry.active,
        recent: entry.telemetry.recent.slice(-5),
      },
    };
  }
}
