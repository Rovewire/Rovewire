/**
 * Thin Transport Layer for Rovewire Local Multi-Agent Workbench (R3-alpha).
 *
 * All HTTP (`/status`, `/api/*`) and SSE (`/api/events`) calls are strictly
 * encapsulated here so UI views and state controllers never depend on `fetch`
 * or `EventSource` directly. Migrating to a cross-platform WebView desktop
 * shell only requires swapping this module for an IPC transport.
 */

export function createHttpTransport({ baseUrl = '' } = {}) {
  const prefix = baseUrl.replace(/\/+$/, '');

  async function requestJson(method, path, body) {
    const init = {
      method,
      headers: { Accept: 'application/json' },
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(prefix + path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || `HTTP ${res.status}`);
      err.code = data.code || (res.status === 404 ? 'not_found' : 'http_error');
      err.effect = data.effect;
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  const get = (path) => requestJson('GET', path);
  const post = (path, body = {}) => requestJson('POST', path, body);

  return {
    getStatus() {
      return get('/status');
    },

    getCatalog({ host = '', workspace = '', query = '', page = '', limit } = {}) {
      const params = new URLSearchParams();
      if (host) params.set('host', host);
      if (workspace) params.set('workspace', workspace);
      if (query) params.set('q', query);
      if (page) params.set('page', page);
      if (limit) params.set('limit', String(limit));
      const qs = params.toString();
      return get('/api/catalog' + (qs ? `?${qs}` : ''));
    },

    createSession({ host, workspaceId }) {
      const body = { host };
      if (workspaceId) body.workspaceId = workspaceId;
      return post('/api/sessions/create', body);
    },

    bindSession({ host, workspaceId, nativeHandle, title, mode }) {
      return post('/api/sessions/bind', { host, workspaceId, nativeHandle, title, mode });
    },

    getSnapshot(sessionKey) {
      return get(`/api/sessions/${encodeURIComponent(sessionKey)}/snapshot`);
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
      return post(`/api/sessions/${encodeURIComponent(sessionKey)}/cancel`, { attemptId });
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
      es.onopen = () => handlers.onOpen?.();
      es.onerror = () => handlers.onError?.();

      const eventNames = [
        'status',
        'session.state',
        'live.delta',
        'live.reset',
        'history.update',
        'command.update',
      ];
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
