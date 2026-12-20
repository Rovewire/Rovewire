import { realpathSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { deliver, grantAttachments, saveCopy } from './files.mjs';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readFileSync, writeFileSync, mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { workbenchAsset } from './web-assets.mjs';
import { here, root, packages, gateway, model, provider, ip, credential } from './paths.mjs';
import {settings, updateSettings, saveSettings, prepareMounts, mounts, scopes} from './workspaces.mjs';
import { labels, configFor, credentials, bridge, hostSpec, stopHost, prepare, config, configure, controlGrants } from './hosts.mjs';
import { SessionHub } from './session-hub.mjs';
import { takeClaudeEnvironment } from './cli-hosts.mjs';

process.umask(0o077);
const control = process.platform === 'win32' ? '\\\\.\\pipe\\rovewire-agents-r3' : root + '/control.sock';
const action = process.argv[2];
const claudeEnvironment = action === 'serve' ? takeClaudeEnvironment() : {};
if (action === 'serve') {
  // The launcher holds the exclusive flock for the lifetime of this process.
  mkdirSync(root, { recursive: true });
  if (process.platform !== "win32" && lstatSync(control, { throwIfNoEntry: false })?.isSocket()) unlinkSync(control);
}
const names = Object.keys(labels);
const state = { pid: process.pid, instance: randomUUID(), ready: false, gateway: 'starting', model, ...Object.fromEntries(names.map(h => [h,{}])) };
for (const h of names) {
  state[h].credentials = credentials(h);
  const file = root + '/' + h + '.proof';
  if (existsSync(file)) state[h].proof = JSON.parse(readFileSync(file, 'utf8'));
}
const children = new Map();
const refs = Object.fromEntries(names.map(h => [h,labels[h].ref]));
let validRequest;
let transport, targets, closing, verifying;
let finishStartup;
const startup = new Promise(resolve => { finishStartup = resolve; });
const code = (err) => (typeof err?.code === 'string' && /^[a-z0-9_-]{1,60}$/i.test(err?.code) ? err.code : 'failed');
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
  attachments: (entry, ids) => grantAttachments(transport, entry, ids),
  refs, labels,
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
  const {ports, ipc} = labels[host];
  const row = state[host];
  row.credentials = credentials(host);
  for (const port of ports) {
    if (await reachable(port)) { row.status = 'port_busy_' + port; return false; }
  }
  let spec;
  try { spec = hostSpec(host,identity,claudeEnvironment); }
  catch (e) { row.status = code(e); return false; }
  const {args,env} = spec;
  const child = spawn(process.execPath, args, {
    cwd: spec.cwd ?? root + '/workspace',
    env: { PATH: '/usr/bin:/bin', ...env },
    stdio: spec.stdio ?? (ipc ? ['ignore','ignore','ignore','ipc'] : ['ignore','ignore','pipe']),
    detached: !(labels[host].cli && process.platform === 'win32'),
    windowsHide: true,
  });
  child.stderr?.on('data', chunk => {
    try {
      const err = JSON.parse(String(chunk));
      if (labels[host].cli) row.failure = {code:code(err)};
      else if (labels[host].isolated) row.failure = {code:code(err), remedy:err.remedy, detected_version:err.detected_version};
    } catch { /* Unstructured native output may contain private data. */ }
  });
  children.set(host, child);
  child.on('message', msg => {
    if (ipc && msg?.action === 'disabled') row.status = 'disabled';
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

async function check(host) {
  const row = state[host], host_ref = refs[host];
  if (closing || !children.has(host)) return;
  try {
    if (!hub.manifests.has(host_ref)) { row.status = 'handshake_failed'; return; }
    const {workspaces} = await call('catalog.list', {host_ref});
    row.status = workspaces.some(w => w.workspace_id === targets[host]) ? 'connected' : 'workspace_unavailable';
  } catch (err) { row.status = code(err); }
}
let changingWorkspaces = false, localIdentity;
async function start(prepared) {
  const probe = createSocket('udp4');
  probe.bind(17864, ip);
  try { await once(probe, 'listening'); }
  catch { throw Object.assign(Error('UDP conflict'), { code: 'port_busy_17864' }); }
  finally { probe.close(); }
  if (!names.length) throw Object.assign(Error(),{code:'missing_installation'});
  const identity = localIdentity = prepare();
  const preferences=settings();
  Object.assign(scopes,preferences.scopes);
  const plan = prepared ?? await prepareMounts(labels,configFor,identity,preferences,
    (host) => { state[host].status = 'workspace_unavailable'; });
  Object.assign(mounts,plan);
  const results = await Promise.all(names.map((h) => plan[h] ? launch(h, identity) : false));
  const hosts = names.filter((_, i) => results[i]);
  if (closing) return;
  if (!hosts.length) throw Error('no hosts');
  targets = configure(identity, hosts);
  const { GatewayTransport, validRequest:validate } = await bridge();
  validRequest = validate;
  transport = new GatewayTransport({
    gatewayCommand: gateway,
    gatewayArgs: ['bridge', '--config', config],
    identity,
    env: {
      ROVEWIRE_R3_CONTROL_GRANTS: controlGrants(identity, refs, targets),
    },
    connectTimeoutMs: 20000,
    requestTimeoutMs: 45000,
    shutdownTimeoutMs: 15000,
    onDiagnostic: (line) => log('gateway', /address already in use/i.test(line) ? 'port_busy_17864' : 'diagnostic'),
  });
  await transport.connect();
  state.gateway = 'connected';
  await hub.describe();
  for (const h of hosts) await check(h);
  if (!hosts.some(h => state[h].status === 'connected')) throw Object.assign(Error(),{code:'handshake_failed'});
  state.ready = true;
  hub.broadcast('status', hub.statusPayload());
  log('ready', JSON.stringify(state));
}

async function changeWorkspaces(input) {
  if (changingWorkspaces || !state.ready || closing || verifying) throw Object.assign(Error(),{code:'session_busy'});
  changingWorkspaces=true;
  try {
    const preferences=updateSettings(input,names);
    // Discovery can take seconds. Never block a conversation for a future grant.
    const busy=()=>hub.sessions.size || activeCalls || waiting.length || closing || verifying;
    if (busy()) {
      saveSettings(preferences);
      return {deferred:true};
    }
    const plan=await prepareMounts(labels,configFor,localIdentity,preferences,
      host=>{ if(host===input.host || mounts[host]) throw Object.assign(Error('工作区导入失败'),{code:'workspace_unavailable'}); });
    if(!Object.keys(plan).length || input.path && !Object.values(plan).some(entries=>
      entries.some(item=>item.root===realpathSync(input.path)))) throw Error('workspace_unavailable');
    saveSettings(preferences);
    // Never stop an attached conversation to change a grant snapshot.
    if (busy()) return {deferred:true};
    state.ready=false;
    await transport.close();
    for(const [host,child] of children)stopHost(labels[host],child);
    if(!await waitFor(()=>!children.size,8000))return {deferred:true};
    if(!closing)await start(plan);
    return {deferred:false};
  } finally { changingWorkspaces=false; }
}

async function stop() {
  if (closing) return;
  closing = true;
  state.ready = false;
  hub.close();
  web.close();
  await transport?.close().catch(() => {});
  for (const [host, child] of children) stopHost(labels[host], child);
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
      try { if (!res.write(': ping\n\n')) res.destroy(); } catch { clearInterval(keepalive); }
    }, 20000);
    keepalive.unref?.();
    res.on('close', () => clearInterval(keepalive));
    return;
  }

  const asset = req.method === 'GET' && workbenchAsset(pathname);
  if (asset) {
    if (!existsSync(asset.file)) return sendJson(res, 404, { status: 'error', code: 'not_found', message: 'Not found' });
    res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
    return res.end(readFileSync(asset.file));
  }

  try {
    if (changingWorkspaces && !state.ready) return sendJson(res,409,{code:'session_busy',message:'正在应用工作区设置'});
    if (req.method === 'POST' && pathname === '/api/workspaces') {
      const input=await readJsonBody(req);
      try { return sendJson(res,200,await changeWorkspaces(input)); }
      catch (err) {
        if(code(err)==='session_busy') throw err;
        return sendJson(res,422,{code:'workspace_unavailable',message:'无法应用工作区设置，请检查目录和插件状态'});
      }
    }
    if (req.method === 'GET' && pathname === '/api/catalog') {
      const data = await hub.catalog({
        hostFilter: url.searchParams.get('host') || '',
        workspaceFilter: url.searchParams.get('workspace') || '',
        query: url.searchParams.get('q') || '',
        page: url.searchParams.get('page') || '',
        limit: Number(url.searchParams.get('limit') || 50),
      });
      for (const w of data.workspaces) {
        const mount = mounts[w.host]?.find(m=>m.id===w.workspaceId);
        if(mount) Object.assign(w,{path:mount.root,groupId:mount.group});
      }
      data.importScopes = Object.fromEntries(names.map(host=>[host, scopes[host]??null]));
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/api/subscriptions') {
      hub.subscribe(req.headers['x-rovewire-client'], await readJsonBody(req));
      return sendJson(res,200,{status:'ok'});
    }
    if (req.method === 'POST' && pathname === '/api/exchange') {
      const x = await readJsonBody(req, 1048576);
      const {method, revision, ...request} = x;
      try {
        if (!validRequest?.(x)) throw Object.assign(Error(),{code:'invalid_request'});
        if (x.target.binding_id && hub.requireSession(x.target.binding_id).target.session_id !== x.target.session_id)
          throw Object.assign(Error(),{code:'grant_denied'});
        const exchange = () => transport.hostExchange(request);
        const data = ['session.bind','session.create'].includes(x.op)
          ? (await hub.openExchange(request, exchange)).data : await exchange();
        return sendJson(res,200,{status:'ok',body:{method,data}});
      } catch (err) {
        if (err.stage && err.effect) {
          const error = {code:code(err), message:code(err), stage:err.stage, retryable:err.retryable, effect:err.effect};
          return sendJson(res,200,{status:'ok',body:{method,data:{op:x.op,revision,request_id:x.request_id,error}}});
        }
        return sendJson(res,400,{status:'error',body:{code:code(err),message:code(err)}});
      }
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
        if (['models', 'permissions', 'changes','pending','release','reasoning'].includes(op)) return sendJson(res, 200, await hub.directory(sessionKey, op, body));
        if (op === 'submit') return sendJson(res, 200, await hub.submitMessage(sessionKey, body));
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
        if (labels[host].ipc) {
          child.send({ action: 'disable' });
          await waitFor(() => state[host].status === 'disabled', 10000);
        } else {
          child.kill('SIGTERM');
          await exited;
          state[host].status = 'disabled';
        }
        hub.broadcast('status', hub.statusPayload());
      }
    }
    let attempted;
    if ((cmd === 'verify' || names.some(h => cmd === 'verify-'+h)) && state.ready && !verifying && !closing) {
      const requested = names.filter(h => !labels[h].isolated && (cmd === 'verify' || cmd === 'verify-' + h));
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
