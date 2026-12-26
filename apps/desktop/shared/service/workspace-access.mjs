import { isAbsolute, relative, sep } from 'node:path';
import { directory } from './workspaces.mjs';
import { readWorkspaceFiles } from './workspace-files.mjs';

const denied = () => Object.assign(Error('Workspace unavailable'), { code: 'grant_denied' });

const wslShare = /^\\\\wsl\.localhost\\([^\\]+)\\(.+)$/i;
const linuxPath = share => '/' + share[2].replaceAll('\\', '/');

// Windows can change a WSL folder's synthetic birth time on first listing.
// For legacy zero-device WSL records only, compare the same case-sensitive
// path as newer pins. The live and applied grants must still match exactly.
function readIdentity({ path, identity }) {
  const share = path.match(wslShare);
  if (!share) return identity;
  let fields;
  try { fields = JSON.parse(identity); } catch { return identity; }
  if (!Array.isArray(fields) || fields.length !== 4) return identity;
  const [volume, device, id, stamp] = fields;
  if (volume !== share[1].toLowerCase() || device !== '0' ||
      typeof id !== 'string' || !/^-?[1-9]\d*$/.test(id) ||
      typeof stamp !== 'string' || !/^(?:0|-?[1-9]\d*)$/.test(stamp)) return identity;
  return JSON.stringify([volume, device, id, linuxPath(share)]);
}

// Match the handle we actually opened before accessing any child.
function matchesOpenedRoot(path, identity, stat) {
  const wsl = path.match(wslShare);
  const volume = wsl?.[1].toLowerCase() ?? '';
  const matches = stamp => identity === JSON.stringify([volume, String(stat.dev), String(stat.ino), stamp]);
  if (!stat.ino || stat.dev == null) return false;
  if (matches(String(stat.birthtimeNs))) return true;
  return wsl && matches(linuxPath(wsl));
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
    const { path: root, identity } = pin;
    const expected = readIdentity(pin);
    const verify = openedRoot => {
      if (signal.aborted && signal.reason?.name === 'TimeoutError') {
        throw Object.assign(Error('Read timed out'), { code: 'timeout' });
      }
      signal.throwIfAborted();
      if (pin.path !== root || pin.identity !== identity ||
          (openedRoot && !matchesOpenedRoot(root, expected, openedRoot))) throw denied();
      if (client.key !== key || client !== hub.clients.get(clientId) || session !== hub.sessions.get(key) ||
          session.target?.binding_id !== key || session.target.session_id !== sessionId || !session.state ||
          !['read', 'continue'].includes(session.mode) || session.hostRef !== hostRef || session.workspaceId !== workspaceId ||
          grant(session) !== pin) throw denied();
    };
    function checkRoot() {
      verify();
      let actual;
      try { actual = identify(root); } catch { throw denied(); }
      if (actual.path !== root || readIdentity(actual) !== expected) throw denied();
    }
    if (inFlight >= 4) throw Object.assign(Error('Busy'), { code: 'backpressure' });
    checkRoot();
    inFlight++;
    try {
      const result = await read({ root, verify, signal, excludedRoots: [serviceRoot] }, input);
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

  return { register, canBrowse, request, grant };
}
