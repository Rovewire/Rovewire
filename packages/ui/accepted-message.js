import { retainsAccess } from './session-refresh.js';
import { hasUserEcho } from './state.js';

const STORAGE_KEY = 'rw_tab_accepted_v1';
const LIFETIME = 30 * 60 * 1000;
const LIMIT = 8;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 1024;

function identity(instance, session) {
  if (session?.mode !== 'continue') return null;
  const { host, hostRef, workspaceId, sessionId, key, epoch, bindingId = null, viewId = null } = session;
  // A permission change can invalidate a local copy without changing the
  // session key or the history cursor. Persist only the selected preset ID.
  const permission = session.permissions?.current ?? session.permission ?? null;
  if (![instance, host, hostRef, workspaceId, sessionId, key, epoch].every(id) ||
      (bindingId !== null && !id(bindingId)) || (viewId !== null && !id(viewId)) ||
      (permission !== null && !id(permission))) return null;
  return { instance, host, hostRef, workspaceId, sessionId, key, epoch, bindingId, viewId, permission, mode: 'continue' };
}

function scope(status, session) {
  const current = identity(status?.instance, session);
  return current && retainsAccess(current, status) ? current : null;
}

function matches(status, session, saved) {
  const current = scope(status, session);
  return Boolean(current && saved && Object.keys(current).every(field => current[field] === saved[field]));
}

function fresh(at, now) {
  return Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < LIFETIME;
}

// Keep a display copy only. Attachment kinds allow echo matching, but a saved
// resource ID must never grant access to a file after a reload.
function snapshot(send, acceptedScope, now) {
  if (!acceptedScope || send?.mode !== 'start' || send.queued || send.failed) return null;
  const { requestId, text, at, cut, fileKinds = [], attemptId } = send;
  if (!id(requestId) || !fresh(at, now) || typeof text !== 'string' || text.length > 128 * 1024 || !text.trim() ||
      !(typeof cut === 'string' || Number.isSafeInteger(cut)) || !/^\d{1,20}$/.test(cut) ||
      !Array.isArray(fileKinds) || fileKinds.length > 128 || !fileKinds.every(kind => kind === 'file' || kind === 'image')) return null;
  return { requestId, text, at, cut, mode: 'start', queued: false, fileKinds: [...fileKinds],
    ...(id(attemptId) && { attemptId }), ...(send.executionFailed === true && { executionFailed: true }), acceptedScope };
}

function displayCopy(entry) {
  return { ...entry, files: [], fileKinds: [...entry.fileKinds], acceptedScope: { ...entry.acceptedScope } };
}

export function createAcceptedMessages({ storage, now = Date.now } = {}) {
  const entries = new Map();

  function flush() {
    try {
      if (entries.size) storage?.setItem(STORAGE_KEY, JSON.stringify([...entries.values()]));
      else storage?.removeItem(STORAGE_KEY);
    } catch {
      // Keep this page usable on quota errors, without reviving an old entry.
      try { storage?.removeItem(STORAGE_KEY); } catch { /* Storage is blocked. */ }
    }
  }

  function clear() {
    entries.clear();
    flush();
  }

  try {
    storage ??= globalThis.sessionStorage;
    const saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(saved)) clear();
    else {
      for (const item of saved.slice(-LIMIT)) {
        const target = item?.acceptedScope;
        const entry = snapshot(item, identity(target?.instance, target), now());
        if (entry) entries.set(entry.acceptedScope.key, entry);
      }
      if (entries.size !== saved.length) flush();
    }
  } catch { clear(); }

  function discard(key, requestId) {
    if (requestId !== undefined && entries.get(key)?.requestId !== requestId) return;
    if (entries.delete(key)) flush();
  }

  function prune(status) {
    const size = entries.size;
    const time = now();
    for (const [key, { at, acceptedScope }] of entries) {
      if (!fresh(at, time) || status?.instance !== acceptedScope.instance || !retainsAccess(acceptedScope, status)) {
        entries.delete(key);
      }
    }
    if (size !== entries.size) flush();
  }

  // Call only after a confirmed admission for this exact binding. This cache
  // never owns the editor, a pending receipt, or a transport operation.
  function save(status, session, send) {
    prune(status);
    const target = scope(status, session);
    if (!target || !Array.isArray(session.rows) || send?.mode !== 'start' || send.queued || send.failed) return null;
    if (send.acceptedScope && !matches(status, session, send.acceptedScope)) return null;
    const previous = entries.get(target.key);
    if (previous && previous.at > send.at) return null;
    const entry = snapshot(send, target, now());
    if (!entry || hasUserEcho(session.rows, entry)) {
      discard(target.key);
      return null;
    }
    entries.delete(target.key);
    entries.set(target.key, entry);
    if (entries.size > LIMIT) entries.delete(entries.keys().next().value);
    flush();
    return displayCopy(entry);
  }

  function restore(status, session) {
    const entry = entries.get(session?.key);
    if (!entry) return null;
    if (!fresh(entry.at, now()) || !matches(status, session, entry.acceptedScope) ||
        !Array.isArray(session.rows) || hasUserEcho(session.rows, entry)) {
      discard(session.key);
      return null;
    }
    return displayCopy(entry);
  }

  return { scope, matches, save, restore, discard, prune, clear };
}
