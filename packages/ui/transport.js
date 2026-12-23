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
  let updates = Promise.resolve();
  function resetClient(id) {
    session = undefined;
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
    const owner = client;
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
    if (owner && owner !== client && !stopping) {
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
    if (path === '/status') session = res.headers?.get('X-Rovewire-Session');
    return data;
  }

  const get = (path) => requestJson('GET', path);
  const post = (path, body = {}) => requestJson('POST', path, body);

  return {
    subscribe,
    connections(action,id) { return post('/api/connections',{action,id}); },
    pickWorkspace(agent) { return post('/api/agents/'+encodeURIComponent(agent)+'/pick-workspace'); },
    shutdown() { return post('/api/shutdown'); },
    async getStatus() {
      const status = await get('/status');
      if (status.revision !== 3 || status.method !== 'host_exchange' || status.capability !== 'host_session_v1_r3')
        throw Error('本机服务版本不兼容');
      return status;
    },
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

    getCatalog({ host = '', workspace = '', query = '', page = '', limit, signal } = {}) {
      const params = new URLSearchParams();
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

    bindSession({ host, workspaceId, nativeHandle, title, mode, signal }) {
      return requestJson('POST','/api/sessions/bind', { requestId:crypto.randomUUID(), host, workspaceId, nativeHandle, title, mode },signal);
    },

    getSnapshot(sessionKey, signal) {
      return requestJson('GET',`/api/sessions/${encodeURIComponent(sessionKey)}/snapshot`,undefined,signal);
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

    getCandidates(sessionKey, { kind = 'file', query = '' } = {}) {
      const params = new URLSearchParams({ kind, query });
      return get(`/api/sessions/${encodeURIComponent(sessionKey)}/candidates?${params.toString()}`);
    },

    submitMessage(sessionKey, payload) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/submit`, payload);
    },

    lookupRequest(sessionKey, { requestId }) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/lookup`, { requestId });
    },

    cancelTurn(sessionKey, { attemptId } = {}) {
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/cancel`, { attemptId, requestId:crypto.randomUUID() });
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
      const eventNames = ['changed', 'status.changed','connections.changed'];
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
