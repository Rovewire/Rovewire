import { directory } from './workspaces.mjs';
import { readWorkspaceFiles } from './workspace-files.mjs';

const denied = () => Object.assign(Error('Workspace unavailable'), { code: 'grant_denied' });

// Only the local service resolves a binding into a root. No path supplied by
// a tab, a transcript, or an Agent can be used as a mount point.
export function createWorkspaceAccess({ hub, refs, state, mounts, managed, serviceRoot,
  read = readWorkspaceFiles, identify = directory }) {
  const pins = new WeakMap();
  let inFlight = 0;

  // Development mounts have no directory records. Pin them at grant time,
  // not on the first visit to a potentially replaced directory.
  function register(plan) {
    const roots = new Map();
    for (const items of Object.values(plan)) for (const item of items) {
      if (!roots.has(item.root)) {
        let pin;
        try { pin = identify(item.root); } catch { /* Unavailable or protected mount. */ }
        roots.set(item.root, pin);
      }
      const pin = roots.get(item.root);
      if (pin && pin.path === item.root) pins.set(item, pin);
    }
  }

  function grant({ host, hostRef, workspaceId }) {
    if (!state.ready || !hostRef || refs[host] !== hostRef || state[host]?.status !== 'connected') return;
    const item = mounts[host]?.find(row => row.id === workspaceId);
    if (!item) return;
    const manager = managed();
    if (!manager) return pins.get(item);
    const live = manager.live.get(host);
    if (manager.revoking || live?.host_ref !== hostRef || live.state !== 'connected') return;
    const valid = row => row.workspace_id === workspaceId && row.path === item.root && !row.offline;
    const current = manager.directories.find(valid);
    // A newly imported directory is not usable until the corresponding
    // installation has actually accepted that grant.
    if (current?.identity && manager.applied.get(host)?.some(row => valid(row) && row.identity === current.identity)) {
      return current;
    }
  }

  function canBrowse(workspace) {
    return workspace.canRead === true && Boolean(grant(workspace));
  }

  async function request({ key, clientId, body, signal }) {
    const session = hub.sessions.get(key);
    const client = hub.clients.get(clientId);
    const { sessionId, hostRef, workspaceId, ...input } = body;
    if (!session || client?.key !== key || !session.state || session.key !== key || session.target?.binding_id !== key ||
        !['read', 'continue'].includes(session.mode) || !sessionId || sessionId !== session.target.session_id ||
        session.hostRef !== hostRef || session.workspaceId !== workspaceId) throw denied();
    const pin = grant(session);
    if (!pin) throw denied();
    const verify = () => {
      signal.throwIfAborted();
      if (client.key !== key || client !== hub.clients.get(clientId) || session !== hub.sessions.get(key) ||
          session.target.session_id !== sessionId || session.hostRef !== hostRef || session.workspaceId !== workspaceId ||
          grant(session) !== pin) throw denied();
    };
    function checkRoot() {
      verify();
      let actual;
      try { actual = identify(pin.path); } catch { throw denied(); }
      if (actual.path !== pin.path || actual.identity !== pin.identity) throw denied();
    }
    if (inFlight >= 4) throw Object.assign(Error('Busy'), { code: 'backpressure' });
    checkRoot();
    inFlight++;
    try {
      const result = await read({ root: pin.path, verify, signal, excludedRoots: [serviceRoot] }, input);
      checkRoot();
      return result;
    } catch (error) {
      // A blocked file in an otherwise valid workspace should clear only
      // that preview. Loss of the binding must clear the entire file view.
      checkRoot();
      if (error.code === 'grant_denied' && input.action === 'preview') {
        throw Object.assign(Error('Preview unavailable'), { code: 'preview_unavailable' });
      }
      throw error;
    } finally {
      inFlight--;
    }
  }

  return { register, canBrowse, request };
}

