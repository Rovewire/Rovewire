import { isAbsolute, relative, sep } from 'node:path';
import { directory } from './workspaces.mjs';
import { readWorkspaceFiles } from './workspace-files.mjs';

const denied = () => Object.assign(Error('Workspace unavailable'), { code: 'grant_denied' });

// directory() checks the complete grant before and after each read. Also
// match the handle we actually opened to that pin before accessing children.
// A WSL pin may use the case-sensitive Linux path instead of a birth time
// synthesized by Windows. Neither form may change the volume or file ID.
function matchesOpenedRoot({ path, identity }, stat) {
  const wsl = path.match(/^\\\\wsl\.localhost\\([^\\]+)\\/i);
  const volume = wsl?.[1].toLowerCase() ?? '';
  const matches = stamp => identity === JSON.stringify([volume, String(stat.dev), String(stat.ino), stamp]);
  if (!stat.ino || stat.dev == null) return false;
  if (matches(String(stat.birthtimeNs))) return true;
  return wsl && matches('/' + path.slice(wsl[0].length).replaceAll('\\', '/'));
}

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
    // The isolated demo creates its example project directly under the
    // local data directory. No other service storage is a file workspace.
    const path = relative(serviceRoot, item.root);
    if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep) &&
        (manager || path !== 'workspace')) return;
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
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw denied();
    const { sessionId, hostRef, workspaceId, ...input } = body;
    if (!session || client?.key !== key || !session.state || session.key !== key || session.target?.binding_id !== key ||
        !['read', 'continue'].includes(session.mode) || !sessionId || sessionId !== session.target.session_id ||
        session.hostRef !== hostRef || session.workspaceId !== workspaceId) throw denied();
    const pin = grant(session);
    if (!pin) throw denied();
    const verify = openedRoot => {
      if (signal.aborted && signal.reason?.name === 'TimeoutError') {
        throw Object.assign(Error('Read timed out'), { code: 'timeout' });
      }
      signal.throwIfAborted();
      if (openedRoot && !matchesOpenedRoot(pin, openedRoot)) throw denied();
      if (client.key !== key || client !== hub.clients.get(clientId) || session !== hub.sessions.get(key) ||
          session.target?.binding_id !== key || session.target.session_id !== sessionId || !session.state ||
          !['read', 'continue'].includes(session.mode) || session.hostRef !== hostRef || session.workspaceId !== workspaceId ||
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
