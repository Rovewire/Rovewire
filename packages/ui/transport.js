/**
 * Thin Transport Layer for Rovewire Local Multi-Agent Workbench (R3).
 *
 * All HTTP (`/status`, `/api/*`) and SSE (`/api/events`) calls are strictly
 * encapsulated here so UI views and state controllers never depend on `fetch`
 * or `EventSource` directly. Migrating to a cross-platform WebView desktop
 * shell only requires swapping this module for an IPC transport.
 */

import { hostProblem } from './agent-connections.js';

export function createHttpTransport({ baseUrl = '' } = {}) {
  const prefix = baseUrl.replace(/\/+$/, '');

  let client, desired, subscribed, session;
  let epoch = 0;
  let mediaPlayback = false;
  let updates = Promise.resolve();
  function resetClient(id) {
    epoch++;
    session = undefined;
    mediaPlayback = false;
    client = id;
    desired = subscribed = null;
    updates = Promise.resolve();
  }
  function subscribe(binding) {
    const owner = client;
    desired = binding;
    updates = updates.then(async () => {
      if (!owner || owner !== client || subscribed === desired) return;
      const next = desired;
      await requestJson('POST','/api/subscriptions',{binding_id:next || subscribed,visible:Boolean(next)});
      if (owner === client) subscribed = next;
    }).catch(() => { if (owner === client) subscribed = null; });
    return updates;
  }
  async function requestJson(method, path, body, signal) {
    const requestEpoch = epoch;
    const init = {
      method,
      signal, headers: { Accept: 'application/json', ...(client && {'X-Rovewire-Client':client}) },
    };
    if (method === 'POST' && session) init.headers['X-Rovewire-Session'] = session;
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(prefix + path, init);
    const data = await res.json().catch(() => ({}));
    // A successful shutdown can end the SSE stream before its HTTP reply arrives.
    const stopping = path === '/api/shutdown' && res.status === 202 && data.status === 'stopping';
    if (requestEpoch !== epoch && !stopping) {
      throw Object.assign(Error('连接已切换，请检查操作结果。'), { effect: 'unknown' });
    }
    if (!res.ok) {
      const err = new Error(data.body?.message || data.message || `HTTP ${res.status}`);
      err.code = data.body?.code || data.code || (res.status === 404 ? 'not_found' : 'http_error');
      err.message = hostProblem(err.code, err.message);
      err.effect = data.effect;
      err.status = res.status;
      err.data = data;
      throw err;
    }
    if (path === '/status') {
      session = undefined;
      mediaPlayback = false;
      if (data?.revision !== 3 || data.method !== 'host_exchange' || data.capability !== 'host_session_v1_r3')
        throw Error('本机服务版本不兼容');
      session = res.headers?.get('X-Rovewire-Session');
      mediaPlayback = data.mediaPlayback === true;
    }
    return data;
  }

  const get = (path) => requestJson('GET', path);
  const post = (path, body = {}) => requestJson('POST', path, body);

  // A new SSE hello invalidates the previous service session. Discovery and
  // setup must wait for this client's status, even if the old gateway was ready.
  const sessionReady = () => Boolean(client && session);
  async function manage(path, body) {
    if (!sessionReady()) throw Object.assign(Error('本机服务授权尚未就绪'), { code: 'session_required' });
    return post(path, body);
  }

  return {
    subscribe,
    get sessionReady() { return sessionReady(); },
    pairing(input) { return manage('/api/pairing', input); },
    connections(action,id) { return manage('/api/connections',{action,id}); },
    pickWorkspace(agent) { return manage('/api/agents/'+encodeURIComponent(agent)+'/pick-workspace'); },
    shutdown() { return manage('/api/shutdown'); },
    getStatus() { return get('/status'); },
    async exchange(request, signal) {
      const reply = await requestJson('POST','/api/exchange',request,signal);
      const data = reply.body?.data;
      if (reply.body?.method !== request.method || data?.revision !== 3 || data.request_id !== request.request_id ||
          data.op !== request.op) throw Error('请求与回执不匹配');
      if (data.error) throw Object.assign(Error(data.error.message),data.error);
      return data.result;
    },
    control(key, op, body = {}) {
      return post('/api/sessions/'+encodeURIComponent(key)+'/'+op,{requestId:crypto.randomUUID(), ...body});
    },

    getCatalog({ host = '', workspace = '', query = '', page = '', limit, signal, localOnly } = {}) {
      const params = new URLSearchParams();
      if (localOnly) params.set('device', 'local');
      if (host) params.set('host', host);
      if (workspace) params.set('workspace', workspace);
      if (query) params.set('q', query);
      if (page) params.set('page', page);
      if (limit) params.set('limit', String(limit));
      const qs = params.toString();
      return requestJson('GET', '/api/catalog' + (qs ? `?${qs}` : ''), undefined, signal);
    },

    updateWorkspaces(input) { return post('/api/workspaces', input); },
    createSession({ host, workspaceId }) {
      const body = { host, requestId:crypto.randomUUID() };
      if (workspaceId) body.workspaceId = workspaceId;
      return post('/api/sessions/create', body);
    },

    bindSession({ host, workspaceId, nativeHandle, title, mode, signal, requestId = crypto.randomUUID() }) {
      return requestJson('POST','/api/sessions/bind', { requestId, host, workspaceId, nativeHandle, title, mode },signal);
    },

    async getSnapshot(sessionKey, signal) {
      try {
        return await requestJson('GET',`/api/sessions/${encodeURIComponent(sessionKey)}/snapshot`,undefined,signal);
      } catch (error) {
        // Only an explicit rejection of this read identifies a retired binding.
        if (error.code === 'stale_binding') error.staleSnapshotKey = sessionKey;
        throw error;
      }
    },

    forkSession(sessionKey) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/fork`, {});
    },

    getHistoryOlder(sessionKey, { before = '', through = '' } = {}) {
      const params = new URLSearchParams();
      if (before) params.set('before', before);
      if (through) params.set('through', through);
      return get(`/api/sessions/${encodeURIComponent(sessionKey)}/history?${params.toString()}`);
    },

    getCandidates(sessionKey, { kind = 'file', query = '', signal } = {}) {
      const params = new URLSearchParams({ kind, query });
      return requestJson('GET', `/api/sessions/${encodeURIComponent(sessionKey)}/candidates?${params.toString()}`, undefined, signal);
    },

    async readWorkspace({ key, sessionId, hostRef, workspaceId }, input, signal) {
      // A panel opened during session activation must follow the subscription.
      const owner = client;
      await updates;
      signal?.throwIfAborted();
      if (!owner || owner !== client || key !== desired || key !== subscribed) {
        throw Object.assign(Error('当前会话不可用'), { code: 'grant_denied' });
      }
      return requestJson('POST', '/api/sessions/' + encodeURIComponent(key) + '/workspace',
        { ...input, sessionId, hostRef, workspaceId }, signal);
    },

    submitMessage(sessionKey, payload) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/submit`, payload);
    },

    lookupRequest(sessionKey, { requestId }, signal) {
      return requestJson('POST', `/api/sessions/${encodeURIComponent(sessionKey)}/lookup`, { requestId }, signal);
    },

    cancelTurn(sessionKey, { attemptId, requestId = crypto.randomUUID() } = {}) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/cancel`, { attemptId, requestId });
    },

    updateQueue(sessionKey, payload) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/queue`, payload);
    },

    respondInteraction(sessionKey, payload) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/respond`, payload);
    },

    invokeCommand(sessionKey, payload) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/command`, payload);
    },

    listModels(sessionKey, { page } = {}) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/models`, {
        action: 'catalog',
        ...(page ? { page } : {}),
      });
    },

    selectModel(sessionKey, { model, scope, requestId, confirm = true }) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/models`, {
        action: 'select',
        model,
        scope,
        requestId,
        confirm,
      });
    },

    listPermissions(sessionKey) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/permissions`, {
        action: 'catalog',
      });
    },

    selectPermission(sessionKey, { id, requestId, confirm = true }) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/permissions`, {
        action: 'select',
        scope: 'session',
        id,
        requestId,
        confirm,
      });
    },

    getChangesSummary(sessionKey, { seq }) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/changes`, {
        action: 'summary',
        seq,
      });
    },

    getChangesDiff(sessionKey, { seq, index }) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/changes`, {
        action: 'diff',
        seq,
        index,
      });
    },

    deliverFile(payload) {
      return post('/api/files', payload);
    },

    get mediaPlayback() { return mediaPlayback; },

    // R3 reads are bound to a specific session and an expected digest.
    // A bare history ID or a path in Markdown is not sufficient.
    canReadMedia(session, item) {
      return Boolean(session?.bindingId && session.sessionId && session.features?.includes('resource.read') &&
        session.capabilities?.operations?.['resource.read']?.enabled !== false &&
        item?.resourceId && (item.bytes == null || (Number.isSafeInteger(item.bytes) &&
          item.bytes >= 0 && item.bytes <= 8 * 1024 * 1024)) && /^[a-f0-9]{64}$/.test(item.sha256));
    },

    async readMedia({ session, item, signal }) {
      if (!this.canReadMedia(session, item)) throw Error('缺少附件读取权限或校验信息');
      const parts = [];
      let offset = 0;
      const limit = item.bytes ?? 8 * 1024 * 1024;
      const owner = client;
      for (;;) {
        signal.throwIfAborted();
        const max = Math.min(262144, Math.max(1, limit - offset));
        const chunk = await this.exchange({
          method: 'host_exchange', revision: 3, request_id: crypto.randomUUID(), op: 'resource.read',
          target: { binding_id: session.bindingId, session_id: session.sessionId },
          body: { resource_id: item.resourceId, offset: String(offset), max_bytes: max, expected_sha256: item.sha256 },
        }, signal);
        if (client !== owner || chunk?.offset !== String(offset) || chunk.sha256 !== item.sha256 ||
            typeof chunk.eof !== 'boolean' || typeof chunk.data !== 'string' || chunk.data.length > 4 * Math.ceil(max / 3)) {
          throw Error('附件分块校验失败');
        }
        const bytes = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
        offset += bytes.length;
        if (bytes.length > max || offset > limit || chunk.next_offset !== String(offset) ||
            (!chunk.eof && (!bytes.length || offset === limit))) throw Error('附件读取进度不一致');
        parts.push(bytes);
        if (chunk.eof) return new Blob(parts);
      }
    },

    saveFileCopy({ resource_id }) {
      return post('/api/save', { resource_id });
    },

    connectEvents(handlers = {}) {
      const es = new EventSource(prefix + '/api/events');
      es.addEventListener('hello', event => {
        const hello = JSON.parse(event.data);
        if (hello.revision !== 3 || !hello.id) { es.close(); return; }
        // Only the workbench can decide which binding is valid for this service instance.
        resetClient(hello.id);
        handlers.onOpen?.();
      });
      es.addEventListener('service.stopping', () => {
        es.close();
        resetClient(null);
        handlers.onShutdown?.();
      });
      es.onerror = () => { resetClient(null); handlers.onError?.(); };
      const eventNames = ['changed', 'status.changed','connections.changed','catalog.changed'];
      for (const name of eventNames) {
        es.addEventListener(name, (event) => {
          try {
            const payload = JSON.parse(event.data);
            handlers.onEvent?.(name, payload);
          } catch {
            // Ignore malformed SSE frames.
          }
        });
      }

      return {
        close() {
          es.close();
        },
      };
    },
  };
}
