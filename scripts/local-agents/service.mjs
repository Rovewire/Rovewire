import { createSocket } from 'node:dgram';
import { deliver, saveCopy } from './files.mjs';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readFileSync, writeFileSync, mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { here, root, packages, gateway, model, provider, ip, credential, repoRoot, webAppDir, uiPackageDir } from './paths.mjs';
import { installations, hostSpec, prepare, config, configure, controlGrants } from './hosts.mjs';
import { SessionHub } from './session-hub.mjs';

process.umask(0o077);
const control = root + '/control.sock';
const action = process.argv[2];
if (action === 'serve') {
  // The launcher holds the exclusive flock for the lifetime of this process.
  mkdirSync(root, { recursive: true });
  if (lstatSync(control, { throwIfNoEntry: false })?.isSocket()) unlinkSync(control);
}
const names = ['dsh', ...installations.map(i => i.host)];
const state = { pid: process.pid, instance: randomUUID(), ready: false, gateway: 'starting', model, dsh: {}, pi: {}, pi2: {} };
for (const h of names) {
  state[h].credentials = existsSync(credential(h));
  const file = root + '/' + h + '.proof';
  if (existsSync(file)) state[h].proof = JSON.parse(readFileSync(file, 'utf8'));
}
const children = new Map();
const refs = { dsh: 'dsh:local', ...Object.fromEntries(installations.map(i => [i.host, i.ref])) };
let transport, targets, closing, verifying;
let finishStartup;
const startup = new Promise(resolve => { finishStartup = resolve; });
const code = (err) => (/^[a-z0-9_-]{1,60}$/i.test(err?.code) ? err.code : 'failed');
const message = (err) => (err instanceof Error && err.message ? err.message : 'Host exchange failed');
const log = (...args) => console.log(new Date().toISOString(), ...args);

// Share simultaneous reads across tabs. Never coalesce writes or replay a failed call.
const catalogs = new Map();
function call(op, target, body = {}, request_id = randomUUID(), if_match = undefined) {
  if (op !== 'catalog.list') return exchange(op, target, body, request_id, if_match);
  const key = JSON.stringify([target, body, if_match]);
  if (!catalogs.has(key)) {
    catalogs.set(key, exchange(op, target, body, request_id, if_match).finally(() => catalogs.delete(key)));
  }
  return catalogs.get(key);
}

// The shared link accepts eight calls. Keep a slot available for Pause.
let activeCalls = 0;
const waiting = [];
async function exchange(op, target, body, request_id, if_match) {
  if (activeCalls >= (op === 'attempt.cancel' ? 8 : 7)) {
    if (waiting.length >= 64) throw Object.assign(Error('Gateway busy'), { code: 'backpressure' });
    await new Promise(resolve => waiting.push(resolve));
  } else activeCalls++;
  try {
    if (closing) throw Object.assign(Error('Service stopping'), { code: 'gateway_unavailable' });
    return await dispatch(op, target, body, request_id, if_match);
  } finally {
    if (waiting.length && activeCalls <= 7) waiting.shift()();
    else activeCalls--;
  }
}

async function dispatch(op, target, body, request_id, if_match) {
  if (!transport) throw Object.assign(Error('Gateway not connected'), { code: 'gateway_unavailable' });
  try {
    const req = { op, request_id, target, body, ...(if_match ? { if_match } : {}) };
    return (await transport.hostExchange(req)).result;
  } catch (err) {
    log(op, code(err));
    throw err;
  }
}

const hub = new SessionHub({
  call,
  refs,
  state,
  getTargets: () => targets ?? {},
  log,
});

async function waitFor(check, timeout) {
  const deadline = Date.now() + timeout;
  let interval = 40;
  do {
    if (await check()) return true;
    await delay(interval);
    interval = Math.min(interval * 2, 600);
  } while (Date.now() < deadline);
  return false;
}
function reachable(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, ip);
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(true)).once('error', () => done(false)).setTimeout(600, () => done(false));
  });
}
async function launch(host, identity) {
  const ports = host === 'dsh' ? [17861, 17862] : [installations.find(i => i.host === host).port];
  const row = state[host];
  row.credentials = existsSync(credential(host));
  for (const port of ports) {
    if (await reachable(port)) { row.status = 'port_busy_' + port; return false; }
  }
  const { args, env } = hostSpec(host, identity);
  const child = spawn(process.execPath, args, {
    cwd: root + '/workspace',
    env: { PATH: '/usr/bin:/bin', ...env },
    stdio: host === 'dsh' ? ['ignore','ignore','ignore','ipc'] : 'ignore',
    detached: true,
  });
  children.set(host, child);
  child.on('message', msg => {
    if (host === 'dsh' && msg?.action === 'disabled') row.status = 'disabled';
  });
  row.pid = child.pid;
  child.once('exit', (n, signal) => {
    row.status = 'exit_' + (signal ?? n);
    children.delete(host);
    log(host, row.status);
    hub.broadcast('status', hub.statusPayload());
  });
  const ready = await waitFor(
    async () => !children.has(host) || (await Promise.all(ports.map(reachable))).every(Boolean),
    45000
  );
  if (!ready) row.status = 'timeout_' + ports.join('_');
  return ready && children.has(host);
}

// Pi persists a native session only after its first turn. Use an ephemeral
// binding until an explicit verification has produced a durable session.
const probes = new Map();
async function probeModel(host) {
  const path = root + (host !== 'dsh' ? '/' + host + '.probe-session' : '/dsh.binding');
  const target = { host_ref: refs[host], workspace_id: targets[host] };
  let bound = probes.get(host);
  if (!bound && existsSync(path)) bound = JSON.parse(readFileSync(path, 'utf8'));
  if (!bound) {
    const { binding: { session_id, binding_id } } = await call('session.create', target, { profile: {} });
    bound = { session_id, binding_id };
    if (host === 'dsh') writeFileSync(path, JSON.stringify(bound), { flag: 'wx' });
  }
  probes.set(host, bound);
  const { models } = await call('model.list', bound);
  const selected = models.find((m) => m.model_id === model && m.provider === provider);
  return selected?.model_id;
}
async function check(host) {
  const row = state[host];
  if (closing || row.status === 'disabled' || !children.has(host) || !targets?.[host]) return;
  try {
    const { workspaces } = await call('catalog.list', { host_ref: refs[host] });
    const found = workspaces.find((w) => w.workspace_id === targets[host]);
    if (!found?.directions.includes('create')) { row.status = 'workspace_unavailable'; return; }
    row.catalogModel = await probeModel(host);
    if (row.status === 'disabled') return;
    row.status = row.catalogModel ? 'connected' : 'model_unavailable';
  } catch (error) { if (row.status !== 'disabled') row.status = code(error); }
}
async function start() {
  const probe = createSocket('udp4');
  probe.bind(17864, ip);
  try { await once(probe, 'listening'); }
  catch { throw Object.assign(Error('UDP conflict'), { code: 'port_busy_17864' }); }
  finally { probe.close(); }
  const identity = prepare();
  const results = await Promise.all(names.map((h) => launch(h, identity)));
  const hosts = names.filter((_, i) => results[i]);
  if (closing) return;
  if (!hosts.length) throw Error('no hosts');
  targets = configure(identity, hosts);
  const { GatewayTransport } = await import(packages + '/dsh/dist/gateway-transport.js');
  transport = new GatewayTransport({
    gatewayCommand: gateway,
    gatewayArgs: ['bridge', '--config', config],
    identity,
    env: {
      ROVEWIRE_R2_CONTROL_GRANTS: controlGrants(identity, refs, targets),
    },
    connectTimeoutMs: 20000,
    requestTimeoutMs: 45000,
    shutdownTimeoutMs: 15000,
    onDiagnostic: (line) => log('gateway', /address already in use/i.test(line) ? 'port_busy_17864' : 'diagnostic'),
  });
  await transport.connect();
  state.gateway = 'connected';
  for (const h of hosts) await check(h);
  state.ready = true;
  hub.broadcast('status', hub.statusPayload());
  log('ready', JSON.stringify(state));
  async function poll() {
    if (closing) return;
    if (!verifying) {
      try {
        await transport.connect();
        state.gateway = 'connected';
      } catch (e) { state.gateway = code(e); }
      for (const h of hosts) await check(h);
      hub.broadcast('status', hub.statusPayload());
    }
    if (!closing) setTimeout(poll, 5000).unref();
  }
  setTimeout(poll, 5000).unref();
}

async function stop() {
  if (closing) return;
  closing = true;
  state.ready = false;
  hub.close();
  web.close();
  await transport?.close().catch(() => {});
  for (const child of children.values()) {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
  }
  if (!await waitFor(() => !children.size, 8000)) {
    for (const child of children.values()) child.kill('SIGKILL');
    await Promise.all([...children.values()].map((child) => once(child, 'exit')));
  }
  state.gateway = 'stopped';
  server.close();
  log('stopped');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, limit = 131072) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(Error('Request body too large'), { code: 'payload_too_large' });
    chunks.push(chunk);
  }
  if (!bytes) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(Error('Expected JSON object'), { code: 'invalid_request' });
    }
    return parsed;
  } catch (err) {
    if (err?.code) throw err;
    throw Object.assign(Error('Malformed JSON body'), { code: 'invalid_request' });
  }
}

const brandDir = resolve(repoRoot, 'assets/brand/kit/01-Swift-vector');
const webStaticAssets = {
  '/favicon.svg': { file: resolve(brandDir, 'app-icon-dark.svg'), type: 'image/svg+xml' },
  '/wordmark.svg': { file: resolve(brandDir, 'horizontal-black.svg'), type: 'image/svg+xml' },
  '/': { file: resolve(webAppDir, 'index.html'), type: 'text/html' },
  '/index.html': { file: resolve(webAppDir, 'index.html'), type: 'text/html' },
  '/app.js': { file: resolve(webAppDir, 'app.js'), type: 'text/javascript' },
};

const uiStaticTypes = {
  '.js': 'text/javascript',
  '.css': 'text/css',
};

function resolveUiAsset(pathname) {
  const match = /^\/packages\/ui\/([a-z0-9._-]+(?:\.js|\.css))$/i.exec(pathname);
  if (!match) return null;
  const name = match[1];
  if (name.includes('..') || name.endsWith('.test.mjs')) return null;
  const ext = name.endsWith('.css') ? '.css' : '.js';
  const filePath = resolve(uiPackageDir, name);
  if (!existsSync(filePath)) return null;
  return { file: filePath, type: uiStaticTypes[ext] };
}

const web = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  const origin = req.headers.origin;
  const allowedOrigin = 'http://' + ip + ':17860';
  if (req.headers.host !== ip + ':17860') return res.writeHead(403).end();
  if (origin && origin !== allowedOrigin) return res.writeHead(403).end();
  if (req.method === 'POST' && origin !== allowedOrigin) return res.writeHead(403).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.writeHead(405).end();

  const url = new URL(req.url || '/', allowedOrigin);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/status') {
    return sendJson(res, 200, hub.statusPayload());
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    hub.addSseClient(res);
    const keepalive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(keepalive); }
    }, 20000);
    keepalive.unref?.();
    res.on('close', () => clearInterval(keepalive));
    return;
  }

  if (req.method === 'GET' && Object.hasOwn(webStaticAssets, pathname)) {
    const asset = webStaticAssets[pathname];
    if (!existsSync(asset.file)) return sendJson(res, 404, { status: 'error', code: 'not_found', message: 'Not found' });
    res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
    return res.end(readFileSync(asset.file));
  }

  if (req.method === 'GET' && pathname.startsWith('/packages/ui/')) {
    const asset = resolveUiAsset(pathname);
    if (!asset) return sendJson(res, 404, { status: 'error', code: 'not_found', message: 'Not found' });
    res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
    return res.end(readFileSync(asset.file));
  }

  try {
    if (req.method === 'GET' && pathname === '/api/catalog') {
      const data = await hub.catalog({
        hostFilter: url.searchParams.get('host') || '',
        workspaceFilter: url.searchParams.get('workspace') || '',
        query: url.searchParams.get('q') || '',
        page: url.searchParams.get('page') || '',
        limit: Number(url.searchParams.get('limit') || 50),
      });
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/api/files') {
      const { data, ...meta } = await readJsonBody(req, 12 * 1024 * 1024);
      return sendJson(res, 200, await deliver(transport, meta, Buffer.from(data, 'base64')));
    }
    if (req.method === 'POST' && pathname === '/api/save') {
      const { resource_id } = await readJsonBody(req);
      return sendJson(res, 200, await saveCopy(transport, resource_id));
    }
    if (req.method === 'POST' && pathname === '/api/sessions/create') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { status: 'ok', session: await hub.createSession(body) });
    }

    if (req.method === 'POST' && pathname === '/api/sessions/bind') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { status: 'ok', session: await hub.bindSession(body) });
    }

    const match = /^\/api\/sessions\/([^/]+)\/([a-z]+)$/.exec(pathname);
    if (match) {
      const sessionKey = decodeURIComponent(match[1]);
      const op = match[2];

      if (req.method === 'GET' && op === 'snapshot') {
        await startup;
        if (!state.ready) throw Object.assign(Error('Gateway unavailable'), { code: 'gateway_unavailable' });
        const entry = await hub.restore(sessionKey);
        await hub.syncSession(entry);
        return sendJson(res, 200, { status: 'ok', session: hub.snapshot(entry) });
      }
      if (req.method === 'GET' && op === 'history') {
        const result = await hub.historyOlder(sessionKey, {
          before: url.searchParams.get('before') || '',
          through: url.searchParams.get('through') || '',
        });
        return sendJson(res, 200, { status: 'ok', ...result });
      }
      if (req.method === 'GET' && op === 'candidates') {
        const result = await hub.inputCandidates(sessionKey, {
          kind: url.searchParams.get('kind') || 'file',
          query: url.searchParams.get('query') || '',
        });
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        if (['models', 'permissions', 'changes'].includes(op)) return sendJson(res, 200, await hub.directory(sessionKey, op, body));
        if (op === 'submit') {
          const ids = body.files ?? [];
          if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length) throw Object.assign(Error('每轮最多 8 个不同附件'), { code: 'invalid_request' });
          const entry = hub.requireSession(sessionKey);
          for (const resource_id of ids) await transport.transfer('grant', { ...entry.target, resource_id });
          return sendJson(res, 200, await hub.submitMessage(sessionKey, body));
        }
        if (op === 'lookup') return sendJson(res, 200, await hub.lookupRequest(sessionKey, body));
        if (op === 'cancel') return sendJson(res, 200, await hub.cancelTurn(sessionKey, body));
        if (op === 'queue') return sendJson(res, 200, await hub.updateQueue(sessionKey, body));
        if (op === 'respond') return sendJson(res, 200, await hub.respondInteraction(sessionKey, body));
        if (op === 'command') return sendJson(res, 200, await hub.invokeCommand(sessionKey, body));
      }
    }

    return sendJson(res, 404, { status: 'error', code: 'not_found', message: 'Not found' });
  } catch (err) {
    const errCode = code(err);
    const httpStatus = errCode === 'invalid_request' || errCode === 'unknown_command' ? 400
      : errCode === 'not_found' ? 404
      : errCode === 'grant_denied' ? 403
      : errCode === 'conflict' || errCode === 'stale_revision' || errCode === 'session_busy' ? 409
      : errCode === 'payload_too_large' ? 413
      : errCode === 'gateway_unavailable' ? 503
      : 422;
    return sendJson(res, httpStatus, { status: 'error', code: errCode, effect: err.effect, message: message(err) });
  }
});

const server = net.createServer((socket) => {
  socket.on('error', () => {}).setTimeout(5000, () => socket.destroy());
  socket.once('data', async (data) => {
    socket.setTimeout(0);
    const cmd = String(data);
    if (cmd === 'stop') await stop();
    if (cmd.startsWith('disable-')) {
      const host = cmd.slice(8);
      const child = children.get(host);
      if (child && !closing) {
        const exited = once(child, 'exit');
        if (host === 'dsh') {
          child.send({ action: 'disable' });
          await waitFor(() => state.dsh.status === 'disabled', 10000);
        } else {
          child.kill('SIGTERM');
          await exited;
          state[host].status = 'disabled';
        }
        hub.broadcast('status', hub.statusPayload());
      }
    }
    let attempted;
    if (['verify', 'verify-dsh', 'verify-pi'].includes(cmd) && state.ready && !verifying && !closing) {
      const requested = names.filter((h) => cmd === 'verify' || cmd === 'verify-' + h);
      attempted = requested.filter((h) => state[h].status === 'connected');
      verifying = true;
      try {
        const { verify } = await import('./verify.mjs');
        for (const h of attempted) {
          try { state[h].proof = await verify(h, { host_ref: refs[h], workspace_id: targets[h] }, call, log); }
          catch (e) { state[h].proof = { error: code(e) }; }
        }
      } finally { verifying = false; }
      if (attempted.length !== requested.length) attempted = undefined;
    }
    socket.end(JSON.stringify({ ...state, attempted }));
  });
});

function readStatus() {
  return new Promise((resolve) => {
    const socket = net.connect(control, () => socket.write('status'));
    let data = '';
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', () => resolve(null));
    socket.on('close', () => {
      try { resolve(JSON.parse(data)); } catch { resolve(null); }
    });
  });
}

async function ensureStarted() {
  let worker, current;
  await waitFor(async () => {
    current = await readStatus();
    if (current) return current.startupFailed || current.ready;
    // A stopping owner can close its socket before releasing the lock.
    // Re-contend only after flock reports contention. A concurrent winner
    // still holds the same lock for its entire lifetime.
    if (!worker || worker.exitCode === 75) {
      worker = spawn('/bin/bash', [here + 'run.sh', 'serve'], {
        detached: true, stdio: 'ignore',
      });
      worker.unref();
      return false;
    }
    return worker.exitCode !== null || worker.signalCode !== null;
  }, 95000);
  if (!current?.ready) {
    console.error('Rovewire startup failed', current?.gateway ?? 'check port 17860', './start.sh status');
    process.exitCode = 1;
    return;
  }
  console.log(current.instance);
}

if (action === 'start') {
  await ensureStarted();
} else if (action === 'serve') {
  server.on('error', () => process.exit(2));
  server.listen(control, async () => {
    try {
      web.listen(17860, ip);
      await once(web, 'listening');
      await start();
    } catch (e) {
      state.gateway = code(e);
      log('startup', JSON.stringify(state));
      if (!web.listening) await stop();
      else {
        state.ready = false;
        state.startupFailed = true;
        for (const h of names) state[h].status ??= 'not_started';
      }
    } finally { finishStartup(); }
  });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  const client = net.connect(control, () => client.write(action || 'status'));
  client.on('error', () => process.exit(3));
  let data = '';
  client.on('data', (chunk) => { data += chunk; });
  client.on('end', () => {
    console.log(data);
    const result = JSON.parse(data);
    if (action?.startsWith('disable-') && result[action.slice(8)]?.status !== 'disabled') process.exitCode = 6;
    if (!result.ready && action !== 'stop') process.exitCode = 4;
    if (action?.startsWith('verify') && (!result.attempted || !result.attempted.every((h) => result[h].proof?.verified))) process.exitCode = 5;
  });
}
