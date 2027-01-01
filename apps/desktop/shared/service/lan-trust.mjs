import { createHmac, createPrivateKey, createPublicKey, sign, verify, generateKeyPairSync, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { atomicJson } from './layout.mjs';

export const lanError = code => Object.assign(Error(code), { code });
export const isId = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const isPort = n => Number.isInteger(n) && n > 0 && n <= 65535;
// Keep case significant but avoid the most easily confused glyphs in manual entry.
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export const rotationMs = 180_000;

export function deviceInfo({ id, name, platform }) {
  if (!isId(id) || typeof name !== 'string' || !name.trim() || name.length > 80 ||
      /[\p{Cc}\p{Cf}\\/]/u.test(name) || typeof platform !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(platform)) {
    throw lanError('invalid_device');
  }
  return { id, name: name.trim(), platform };
}

function privateFile(path, max) {
  const stat = lstatSync(path, {throwIfNoEntry:false});
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max ||
      (process.platform !== 'win32' && (stat.mode & 0o077))) throw lanError('invalid_identity');
  return readFileSync(path);
}

// A separate device identity keeps remote authority independent of the owner
// pipe and of every local Gateway client. Only the private child pipe gets d.
export function deviceProfile(root, name = hostname()) {
  const dir = join(root, 'config');
  mkdirSync(dir, {recursive:true, mode:0o700});
  if (!lstatSync(dir).isDirectory()) throw lanError('invalid_identity');
  const identity = join(dir, 'lan-device.pk8');
  const record = join(dir, 'lan-peer.json');
  const der = privateFile(identity, 256);
  let initialized = Boolean(der);
  const key = der ? createPrivateKey({key:der, type:'pkcs8', format:'der'})
    : generateKeyPairSync('ed25519').privateKey;
  const { crv, d, x } = key.export({format:'jwk'});
  if (crv !== 'Ed25519') throw lanError('invalid_identity');
  const local = deviceInfo({ id:Buffer.from(x, 'base64url').toString('hex'), name, platform:process.platform });
  const raw = privateFile(record, 4 * 1024 * 1024);
  const data = raw && JSON.parse(raw);
  if (data && (data.owner !== local.id || ![1,2].includes(data.version))) throw lanError('invalid_identity');
  return {
    local, peer:data?.peer ?? null, networks:data?.version === 2 ? data.networks : undefined,
    saveNetworks(networks,peer) {
      const state = {version:2,owner:local.id,networks,peer};
      if (Buffer.byteLength(JSON.stringify(state,null,2)) >= 4 * 1024 * 1024) throw lanError('backpressure');
      atomicJson(record,state);
      this.networks = networks;
      this.peer = peer;
    },
    signPresence(statement) {
      return sign(null,presenceBytes(statement),key).toString('base64url');
    },
    init() {
      if (!initialized) {
        writeFileSync(identity, key.export({type:'pkcs8', format:'der'}), {flag:'wx', mode:0o600});
        initialized = true;
      }
      return Buffer.from(d, 'base64url').toString('base64');
    },
    save(peer) {
      atomicJson(record, {version:1, owner:local.id, peer});
      this.peer = peer;
    },
  };
}

function presenceBytes({network,device,ticket,time,online,t,payload}) {
  if (t==='directory') return Buffer.from(JSON.stringify(['rovewire/lan/directory/1',network,device,ticket,time,payload]));
  return Buffer.from(JSON.stringify(['rovewire/lan/presence/1',network,device,ticket,time,online]));
}

export function verifyPresence(statement,now) {
  const {device,time,online,signature} = statement;
  if (!isId(device) || typeof online!=='boolean' || !Number.isSafeInteger(time) ||
      time>now+5000 || time<=now-20000 || typeof signature!=='string' || signature.length!==86) return false;
  const key = createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:Buffer.from(device,'hex').toString('base64url')}});
  return verify(null,presenceBytes(statement),key,Buffer.from(signature,'base64url'));
}

export function newInvite(now) {
  let code;
  do {
    code = Array.from({length:16}, () => alphabet[randomInt(alphabet.length)]).join('');
  } while (!/[A-Z]/.test(code) || !/[a-z]/.test(code) || !/[0-9]/.test(code));
  return { token:randomUUID(), code, expiresAt:now + rotationMs, failures:0 };
}

// Bind the one-time proof to both authenticated QUIC identities, the
// invitation and a fresh request. Never send the typed code to a candidate.
export function proof(code, host, controller, token, request, side) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9]{16}$/.test(code)) throw lanError('invalid_code');
  return createHmac('sha256', code)
    .update(JSON.stringify(['rovewire/lan/1', host, controller, token, request, side]))
    .digest('hex');
}

export function matchesProof(expected, actual) {
  return isId(actual) && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

// A failed outgoing round never disables the independent incoming listener.
export const retryDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
export function reconnect({dial, change, now = Date.now, schedule = setTimeout, cancel = clearTimeout}) {
  let timer, generation = 0;
  function stop() {
    generation++;
    cancel(timer);
    timer = undefined;
  }
  function start(immediate) {
    stop();
    const current = generation;
    function next(attempt) {
      if (current !== generation) return;
      if (attempt > retryDelays.length) return change({state:'exhausted'});
      if (!attempt) return run(attempt);
      const ms = retryDelays[attempt-1];
      timer = schedule(() => run(attempt), ms);
      timer?.unref?.();
      change({state:'retrying', attempt, nextRetryAt:now()+ms});
    }
    async function run(attempt) {
      if (current !== generation) return;
      try { await dial(); }
      catch { next(attempt+1); }
    }
    next(immediate ? 0 : 1);
  }
  return { start, stop };
}
