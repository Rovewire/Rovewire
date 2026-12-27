import { hasRemoteWorkspaceAccess, isRemoteHost } from './state.js';

// A change event only invalidates the active snapshot. One outstanding read
// plus a trailing frame is enough, even when several events arrive mid-read.
export function createRefreshQueue(read, schedule = requestAnimationFrame, cancel = cancelAnimationFrame) {
  let frame = null;
  let pending = false;
  let reading = false;
  let epoch = 0;

  function request() {
    pending = true;
    if (reading || frame !== null) return;
    const version = epoch;
    frame = schedule(async () => {
      frame = null;
      pending = false;
      reading = true;
      try {
        await read();
      } finally {
        if (version === epoch) {
          reading = false;
          if (pending) request();
        }
      }
    });
  }

  function reset() {
    epoch++;
    if (frame !== null) cancel(frame);
    frame = null;
    pending = reading = false;
  }

  return { request, reset };
}

// History reconciliation checks revisions, redactions and attachment access
// before reusing a rows array. Everything except live text and its cursor
// contributes to the view, including future fields from new hosts.
function controls({ rows, drafts, live, generation, ...rest }) {
  return JSON.stringify(rest);
}

export function onlyLiveText(previous, next) {
  return Boolean(previous && previous.rows === next.rows && controls(previous) === controls(next));
}

const identity = ['key', 'host', 'hostRef', 'workspaceId', 'sessionId', 'bindingId', 'nativeHandle', 'mode'];
export const sameTarget = (a, b) => Boolean(a && b && identity.every(k => a[k] === b[k]));

export function sameScope(previous, next) {
  return Boolean(previous && ['key', 'host', 'hostRef', 'workspaceId', 'sessionId', 'bindingId', 'viewId', 'epoch', 'mode']
    .every(key => previous[key] === next[key]) &&
    previous.permissions?.current === next.permissions?.current &&
    JSON.stringify(previous.features) === JSON.stringify(next.features) &&
    JSON.stringify(previous.capabilities?.operations) === JSON.stringify(next.capabilities?.operations));
}

// An SSE update can revoke a workspace before the next /status request
// completes. A simple offline transition alone is not a new installation.
export function retainsAccess(session, status) {
  if (isRemoteHost(session?.host)) return hasRemoteWorkspaceAccess(session,status,{allowOffline:true});
  const directories = status?.connections?.directories;
  if (Array.isArray(directories) && !directories.some(row => row.id === session.workspaceId && !row.offline)) return false;
  const hosts = status?.agents ?? status?.hosts;
  return !hosts || !session.hostRef || hosts[session.host]?.hostRef === session.hostRef;
}
