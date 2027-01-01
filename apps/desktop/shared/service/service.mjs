import { deliver, grantAttachments, readDelivery, saveCopy } from './files.mjs';
import { LanDesktop } from './lan-desktop.mjs';
import { remoteId } from './lan-index.mjs';
import { lanError } from './lan-trust.mjs';
import { sessionAction, sessionRead } from './session-api.mjs';
import { historyProgress } from './history-window.mjs';
import { sessionActivity } from './session-activity.mjs';
import { tokenUsage, usageRoots } from './token-usage.mjs';
import http from 'node:http';
import net from 'node:net';
import { createGatewayScheduler } from './gateway-scheduler.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor } from './wait-for.mjs';
import { realpathSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { attachWindow, privateOrigin } from './window-data.mjs';
import { root, gateway, gatewayDir, model, ip, development } from './paths.mjs';
import {settings, updateSettings, saveSettings, prepareMounts, mounts, scopes} from './workspaces.mjs';
import { openOwner } from './desktop-ipc.mjs';
import { layout, runtimeNode } from './layout.mjs';
import { toNamespacedPath } from 'node:path';
import { requestValidator, sessionRevision, sessionReply } from './request-validation.mjs';
import { ManagedConnections, labels, configFor, credentials, bridge, hostSpec, stopHost, prepare, config, configure, controlGrants } from './hosts.mjs';
import { SessionHub } from './session-hub.mjs';
import { createWorkspaceAccess } from './workspace-access.mjs';
import { takeClaudeEnvironment } from './cli-hosts.mjs';

const sessionToken = randomBytes(32).toString('hex');
const readUsage = tokenUsage();
const usageEnv = {CODEX_HOME:process.env.CODEX_HOME, CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,
  PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR};
const claudeEnvironment = takeClaudeEnvironment();
const shutdown = new AbortController();
let manager, owner, desktop, verifyHost, originUrl, starting, lan, windowData, siteAsset;
const names = Object.keys(labels);
const state = { pid: process.pid, instance: randomUUID(), ready: false, gateway: {state:'starting', protocol_revision:3}, model, ...Object.fromEntries(names.map(h => [h,{}])) };
for (const h of names) {
  state[h].credentials = credentials(h);
  const file = root + '/' + h + '.proof';
  if (existsSync(file)) state[h].proof = JSON.parse(readFileSync(file, 'utf8'));
}
const children = new Map();
const refs = Object.fromEntries(names.map(h => [h,labels[h].ref]));
let validRequest;
let transport, targets, closing, verifying, restoringHosts, retryGateway;
const code = (err) => (typeof err?.code === 'string' && /^[a-z0-9_-]{1,60}$/i.test(err?.code) ? err.code : 'failed');
function log(...args) {
  const line = [new Date().toISOString(), ...args].join(' ');
  if (development) console.log(line);
  else {
    try { appendFileSync(root + '/logs/service.log', line + '\n'); }
    catch { /* Logging must not prevent shutdown. */ }
  }
}

function gatewayError(error) {
  if (closing) return;
  state.ready = false;
  hub.completions?.reset();
  state.startupFailed = true;
  state.gateway = {state:'error', protocol_revision:state.gateway.protocol_revision, error:code(error),
    ...(retryGateway && {retryable:true})};
  log('gateway', state.gateway.error);
  lan?.publish();
  hub.broadcast('status');
}

// Mirror the Gateway's bounded startup and history deadline. Allow for
// transport shutdown and return of a definitive native error.
const loading = new Set(['session.create','session.bind','session.resume','session.fork_latest',
  'session.rename','model.select','reasoning.select','permission.select','mode.select',
  'message.submit','queue.update','command.invoke','context.compact',
  'sync.snapshot','sync.pull','state.read','history.page']);
async function hostExchange(request, clientRevision) {
  const link = transport, revision = state.gateway.protocol_revision;
  const reply = await link.hostExchange(request,
    loading.has(request.op) ? {timeoutMs:115000} : undefined);
  if (link !== transport) throw Object.assign(Error('Gateway changed'), {code:'outcome_unknown',effect:'unknown'});
  return sessionReply(request, reply, revision, clientRevision);
}

const scheduler = createGatewayScheduler(dispatch);
const {call} = scheduler;
// Transfers share the same eight-call link. Pin all chunks to the original link.
function fileLink(link) {
  return {transfer: (...args) => scheduler.run('file_transfer', () => link.transfer(...args))};
}

async function dispatch(op, target, body, request_id, if_match) {
  if (!transport) throw Object.assign(Error('Gateway not connected'), { code: 'gateway_unavailable' });
  try {
    manager?.requireWorkspace(target);
    const req = { op, request_id, target, body, ...(if_match ? { if_match } : {}) };
    return (await hostExchange(req)).result;
  } catch (err) {
    if (!historyProgress(err)) log(op, code(err));
    throw err;
  }
}

const hub = new SessionHub({
  call,
  activity:sessionActivity(root),
  runShared: scheduler.runShared,
  attachments: (entry, ids) => grantAttachments(fileLink(transport), entry, ids),
  refs, labels,
  state,
  getTargets: () => targets ?? {},
  log,
});
const workspaceAccess = createWorkspaceAccess({
  hub, refs, state, mounts, managed: () => manager, serviceRoot: root,
});

function startLan(options) {
  try {
    lan = new LanDesktop({
      root, gateway, hub, mounts, workspaceAccess, scheduler, ...options,
      inventoryReady:()=>state.startupFailed || (state.ready && !restoringHosts),
      registerWorkspace:(path,verify)=>{
        if (!manager || !state.ready || closing) throw lanError('workspace_unavailable');
        return manager.workspace(null,null,false,{path,verify});
      },
      deliver:(meta,bytes)=>deliver(fileLink(transport),meta,bytes),
      readFile:id=>readDelivery(fileLink(transport),id),
      exchange:(input,verify)=>{
        if (!validRequest?.(input)) throw lanError('invalid_request');
        const {method,revision,...request} = input;
        return scheduler.run(input.op,()=>{ verify(); return hostExchange(request, revision); },input.body,{target:input.target});
      },
    });
    lan.pairing.start();
  } catch {
    // A damaged identity must not disable access to the local workbench.
    state.lan = {error:'invalid_identity'};
  }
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
  if (closing) return false;
  const child = spawn(toNamespacedPath(runtimeNode()), args, {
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
  child.on('error', err => { row.failure = {code:code(err)}; });
  child.once('close', (n, signal) => {
    row.status = 'exit_' + (signal ?? n);
    children.delete(host);
    log(host, row.status);
    if (!closing) lan?.publish();
    hub.broadcast('status');
  });
  const ready = await waitFor(
    async () => closing || !children.has(host) || (await Promise.all(ports.map(reachable))).every(Boolean),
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
  state.ready = false;
  state.startupFailed = false;
  state.gateway = {state:'starting', protocol_revision:3};
  hub.broadcast('status');
  const preferences = settings();
  if (!existsSync(gateway)) throw Object.assign(Error(), {code:'gateway_missing'});
  const identity = localIdentity = await prepare();
  if (closing) return;
  Object.assign(scopes,preferences.scopes);
  const plan = prepared ?? await prepareMounts(labels,configFor,identity,preferences,
    (host) => { state[host].status = 'workspace_unavailable'; });
  Object.assign(mounts,plan);
  workspaceAccess.register(plan);
  if (closing) return;
  const results = await Promise.all(names.map((h) => plan[h] ? launch(h, identity) : false));
  const hosts = names.filter((_, i) => results[i]);
  if (closing) return;
  targets = configure(identity, hosts);
  const api = await bridge();
  if (closing) return;
  const { GatewayTransport } = api;
  const validLegacy = requestValidator(api, development);
  let pid, lostOwner=false;
  const recoveries=[];
  function disconnected() {
    if (!state.ready || closing) return;
    if (manager) beginRecovery();
    else gatewayError({code:'disconnected'});
  }
  function beginRecovery() {
    // A bridge that reaches ready and immediately exits must not create an
    // unbounded spawn loop. An explicit user action starts a fresh budget.
    const now=performance.now();
    if (retryGateway) recoveries.length=0;
    while (recoveries.length && now-recoveries[0]>=60000) recoveries.shift();
    if (recoveries.length>=4) return failed({code:'gateway_unavailable'});
    recoveries.push(now);
    retryGateway=undefined;
    state.ready=false;
    state.startupFailed=false;
    state.gateway={state:'starting',protocol_revision:state.gateway.protocol_revision};
    hub.completions?.reset();
    lan?.publish();
    hub.broadcast('status');
    starting=restore().catch(failed);
  }
  function failed(error) {
    if (closing) return;
    retryGateway=beginRecovery;
    gatewayError(error);
  }
  async function connect(ownerPid) {
    const link = new GatewayTransport({
      gatewayCommand: gateway,
      cwd: gatewayDir,
      gatewayArgs: ['bridge', '--config', config, ...(ownerPid?['--attach-only','--owner-pid',String(ownerPid)]:[])],
      identity,
      env: {
        // Both owned and attached bridges support tagged replies. A slow
        // exchange must not block a different agent on the same stdio link.
        ROVEWIRE_BRIDGE_TAGGED:'1',
        ROVEWIRE_R3_CONTROL_GRANTS: controlGrants(identity, refs, targets),
      },
      connectTimeoutMs: 20000,
      requestTimeoutMs: 45000,
      shutdownTimeoutMs: 15000,
      onDiagnostic(line) {
        // The diagnostic precedes the transport's endpoint identity check.
        if (line.startsWith('link lost:')) queueMicrotask(()=>{
          if (transport===link && link.state==='disconnected') disconnected();
        });
      },
    });
    transport=link;
    const hello = await link.connect({signal:shutdown.signal});
    state.gateway.protocol_revision = sessionRevision(hello, api);
    validRequest = input => input?.revision === 4
      ? state.gateway.protocol_revision === 4 && api.validR4Request(input)
      : validLegacy(input);
    await hub.describe();
  }
  async function own() {
    const env={...process.env,HOME:layout.nativeHome,USERPROFILE:layout.nativeHome};
    lostOwner=false;
    try {
      owner=await openOwner(gateway,config,gatewayDir,env,()=>{
        lostOwner=true;
        disconnected();
      },{startupSignal:shutdown.signal,attach:child=>{ pid=child; return connect(child); }});
    } catch (error) {
      lostOwner=true;
      await transport?.close().catch(()=>{});
      throw error;
    }
  }
  function recoverHosts() {
    if (!manager) {
      manager=candidate;
      hub.onIdle=agent=>{if(!closing)manager.resumeGrants(agent);};
      void manager.updates.refresh();
    }
    restoringHosts = true;
    void manager.recover().catch(gatewayError).finally(()=>{
      restoringHosts = false;
      if (!closing) lan?.publish();
    });
    publishConnections();
  }
  function ready() {
    if (closing || lostOwner || transport.state!=='ready') throw Object.assign(Error(),{code:'disconnected'});
    state.gateway = {state:'ready', protocol_revision:state.gateway.protocol_revision};
    state.startupFailed = false;
    state.ready = true;
    lan?.publish();
    hub.broadcast('status');
    log('gateway ready', 'agents', hosts.length);
  }
  async function restore() {
    // A bridge loss does not end a task. Reattach to the original owner
    // unless its private control pipe also closed. Never replay requests.
    let last;
    for (const backoff of [0,250,1000,3000]) {
      if (closing) return;
      if (backoff) await delay(backoff,undefined,{signal:shutdown.signal});
      const previous=transport;
      transport=undefined;
      await previous?.close().catch(()=>{});
      try {
        const drained=await waitFor(()=>closing || !scheduler.busy,5000);
        if (closing) return;
        if (!drained) throw Object.assign(Error(),{code:'session_busy'});
        if (lostOwner) {
          await owner?.close();
          const idle=await waitFor(()=>closing || !manager?.ownerBusy,5000);
          if (closing) return;
          if (!idle) throw Object.assign(Error(),{code:'session_busy'});
          manager?.resetAfterOwnerExit();
          await own();
          if (closing) return;
          recoverHosts();
        } else await connect(pid);
        ready();
        return;
      } catch (error) {
        last=error;
        log('gateway recovery',code(error));
      }
    }
    throw last;
  }
  let candidate;
  if (!desktop?.invoke) {
    await connect();
  } else {
    candidate=new ManagedConnections({dir:root,desktop,identity,hub,
      command:(input,signal)=>owner.command(input,signal),
      changed:publishConnections,
    });
    candidate.primeOnboarding();
    // The desktop owns the control channel from the first handshake. A
    // bridge-owned Gateway cannot be promoted without dropping the link.
    try { await own(); }
    catch (error) { failed(error); return; }
    if (closing) return;
    recoverHosts();
  }
  const pending=hosts.values();
  await Promise.all(Array.from({length:Math.min(3,hosts.length)},async()=>{
    for (const h of pending) await check(h);
  }));
  ready();
}

function publishConnections(refresh=false) {
  state.connections=manager.snapshot();
  if (refresh) {
    for (const [host,ref] of Object.entries(refs)) {
      if (manager.live.get(host)?.host_ref===ref) continue;
      for (const [key,s] of hub.sessions) if (s.hostRef===ref) {
        hub.completions?.forget(s);
        s.controller?.abort();
        hub.sessions.delete(key);
      }
      hub.manifests.delete(ref);
      if (hub.failures) hub.failures=hub.failures.filter(f=>f.host_ref!==ref);
      delete refs[host];
      delete targets[host];
      delete mounts[host];
      delete labels[host];
      delete state[host];
    }
    for (const [host,slot] of manager.live) {
      refs[host]=slot.host_ref;
      labels[host]={label:manager.rows.find(r=>r.agent_id===host)?.label};
      mounts[host]=manager.grants().map(g=>({id:g.workspace_id,group:g.workspace_id,root:g.path}));
      targets[host]=mounts[host][0]?.id;
      for(const [key,s] of hub.sessions)if(s.host===host&&!mounts[host].some(m=>m.id===s.workspaceId)){
        hub.completions?.forget(s);
        s.controller?.abort();
        hub.sessions.delete(key);
      }
      state[host]={status:slot.state};
    }
  }
  if (!state.ready) return;
  if (refresh) lan?.publish();
  for (const client of hub.clients.values()) hub.event(client,'connections.changed',state.connections);
  if (refresh) hub.broadcast('status');
}

async function changeWorkspaces(input) {
  if (changingWorkspaces || !state.ready || closing || verifying) throw Object.assign(Error(),{code:'session_busy'});
  changingWorkspaces=true;
  try {
    const preferences=updateSettings(input,names);
    // Discovery can take seconds. Never block a conversation for a future grant.
    const busy=()=>hub.sessions.size || scheduler.busy || closing || verifying;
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
    if(!closing) {
      starting = start(plan).catch(gatewayError);
      await starting;
      if (!state.ready) throw Error('Gateway unavailable');
    }
    return {deferred:false};
  } finally { changingWorkspaces=false; }
}

async function stop() {
  if (closing) return;
  closing = true;
  shutdown.abort();
  const lanClosed = lan?.stop();
  scheduler.close();
  state.ready = false;
  hub.close();
  windowData?.close();
  if (web.listening) {
    web.close();
    web.closeIdleConnections();
  }
  if (server.listening) server.close();
  await starting;
  await transport?.close().catch(() => {});
  await owner?.close().catch(()=>{});
  for (const [host, child] of children) stopHost(labels[host], child);
  if (!await waitFor(() => !children.size, 8000)) {
    for (const child of children.values()) child.kill('SIGKILL');
    await Promise.all([...children.values()].map((child) => once(child, 'close')));
  }
  if (siteAsset) web.closeAllConnections();
  await lanClosed;
  log('stopped');
  if (desktop && !desktop.socket.destroyed) {
    try { await desktop.shutdown(); }
    catch { process.exitCode = 1; }
    // No more work after the Launcher's final response.
    process.exit(process.exitCode ?? 0);
  }
}

function sendJson(res, status, data) {
  const text = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text) });
  res.end(text);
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
  res.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'");
  if (closing) return res.writeHead(503).end();
  const allowedOrigin = originUrl.origin;
  if (desktop) {
    if (!windowData?.accept(req,hub.clients)) return res.writeHead(403).end();
  } else {
    const origin = req.headers.origin;
    if (!siteAsset || req.headers.host !== originUrl.host || (origin !== undefined && origin !== allowedOrigin))
      return res.writeHead(403).end();
    if (req.method === 'POST' && (origin !== allowedOrigin || req.headers['x-rovewire-session'] !== sessionToken))
      return res.writeHead(403).end();
  }
  if (req.method !== 'GET' && req.method !== 'POST') return res.writeHead(405).end();

  let url;
  try { url = new URL(req.url, allowedOrigin); }
  catch { return res.writeHead(400).end(); }
  if (url.origin !== allowedOrigin) return res.writeHead(403).end();
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/status') {
    if (siteAsset) res.setHeader('X-Rovewire-Session', sessionToken);
    return sendJson(res, 200, { ...hub.statusPayload(), mediaPlayback: !!siteAsset,
      ...(desktop && state.ready && !restoringHosts &&
        {exitImpact:hub.exitImpact(lan?.pairing.connected===true)}) });
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: desktop ? 'close' : 'keep-alive',
    });
    res.flushHeaders?.();
    const id = hub.addSseClient(res);
    if (id) res.once('close',()=>lan?.closeClient(id));
    const keepalive = setInterval(() => {
      try { if (!res.writableNeedDrain) res.write(': ping\n\n'); } catch { clearInterval(keepalive); }
    }, 20000);
    keepalive.unref?.();
    res.on('close', () => clearInterval(keepalive));
    return;
  }

  try {
    if (siteAsset && req.method === 'GET' && await siteAsset(pathname,res)) return;
    if (siteAsset && req.method === 'POST' && pathname === '/api/shutdown') {
      await readJsonBody(req);
      res.once('finish', () => void stop());
      return sendJson(res, 202, {status:'stopping'});
    }
    if (req.method === 'POST' && pathname === '/api/pairing') {
      const id = req.headers['x-rovewire-client'];
      const input = await readJsonBody(req);
      if (!lan) throw lanError('invalid_identity');
      if (!hub.clients.get(id)?.res || typeof input?.action !== 'string') throw lanError('grant_denied');
      return sendJson(res,200,await lan.pairing.action(input,id));
    }
    if (!state.ready && retryGateway && req.method==='POST' && pathname==='/api/connections') {
      const input=await readJsonBody(req);
      if (input.action!=='retry-gateway' || input.instance!==state.instance)
        return sendJson(res,409,{code:'gateway_unavailable'});
      retryGateway?.();
      return sendJson(res,200,{});
    }
    if (!state.ready) throw Object.assign(Error('Gateway unavailable'), {code:'gateway_unavailable'});
    if (req.method === 'GET' && pathname === '/api/usage') {
      const id = req.headers['x-rovewire-client'];
      const client = hub.clients.get(id);
      if (!client?.res) throw Object.assign(Error(),{code:'grant_denied'});
      const active = () => manager
        ? [...manager.live].filter(([,slot])=>slot.state==='connected').map(([id])=>id)
        : names;
      const agents = new Set(active());
      const roots = usageRoots(layout,agents,configFor,usageEnv);
      const {days,cursor} = await readUsage(client,roots,url.searchParams);
      if (hub.clients.get(id) !== client) throw Object.assign(Error(),{code:'grant_denied'});
      const current = new Set(active());
      return sendJson(res,200,{days:days.filter(row=>current.has(row.agent)),cursor});
    }
    const pick = /^\/api\/agents\/([a-z-]+)\/pick-workspace$/.exec(pathname);
    if (manager && req.method==='POST' && (pathname==='/api/connections'||pick)) {
      const input=await readJsonBody(req);
      try {
        const result=await manager.action(pick?{action:'workspace',agent:pick[1]}:{action:input.action,id:input.id});
        if (pick || ['connect','offline','sync','workspace','enable','rollback'].includes(input.action)) {
          const agent=pick?.[1] ?? manager.rows.find(row=>row.installation_id===input.id)?.agent_id ?? input.id;
          // The action is committed. Discovery failure in a different agent
          // must not turn this into an apparent failed installation.
          if (manager.live.has(agent)) await manager.refreshManifest(agent);
        }
        if (pick) {
          const {workspaces}=await call('catalog.list',{host_ref:refs[pick[1]]});
          if (!workspaces.some(w=>w.workspace_id===result.workspaceId))
            return sendJson(res,422,{code:'workspace_unregistered',message:'请在 Agent 中打开此目录后重试。'});
        }
        return sendJson(res,200,{...result,connections:manager.snapshot()});
      } catch(e) {
        return sendJson(res,422,{code:code(e),message:code(e)});
      }
    }
    if (changingWorkspaces) return sendJson(res,409,{code:'session_busy',message:'正在应用工作区设置'});
    if (req.method === 'POST' && pathname === '/api/workspaces') {
      if (manager||!names.length) return sendJson(res,409,{code:'no_agents'});
      const input=await readJsonBody(req);
      try { return sendJson(res,200,await changeWorkspaces(input)); }
      catch (err) {
        if(code(err)==='session_busy') throw err;
        return sendJson(res,422,{code:'workspace_unavailable',message:'无法应用工作区设置，请检查目录和插件状态'});
      }
    }
    if (req.method === 'POST' && pathname === '/api/subscriptions') {
      const id = req.headers['x-rovewire-client'], body = await readJsonBody(req);
      if (lan) await lan.subscribe(id,body);
      else hub.subscribe(id,body);
      return sendJson(res,200,{status:'ok'});
    }
    // Subscription watchers and service lifecycle work outlive the HTTP request.
    return await scheduler.forClient(res, sessionRequest);
  } catch (err) {
    const errCode = code(err);
    const httpStatus = errCode === 'invalid_request' || errCode === 'unknown_command' ? 400
      : errCode === 'not_found' ? 404
      : errCode === 'grant_denied' ? 403
      : errCode === 'conflict' || errCode === 'stale_revision' || errCode === 'session_busy' ? 409
      : errCode === 'payload_too_large' ? 413
      : errCode === 'gateway_unavailable' ? 503
      : 422;
    return sendJson(res, httpStatus, {
      status:'error', code:errCode, effect:err.effect, message:errCode,
      historyProgress:historyProgress(err),
      ...(errCode === 'outcome_unknown' && {
        requestId:err.requestId,
        ...(err.stage === 'refresh' && {stage:'refresh', refreshCode:code(err.cause), confirmed:err.confirmed}),
      }),
    });
  }

  async function sessionRequest() {
    const client = req.headers['x-rovewire-client'];
    if (req.method === 'GET' && pathname === '/api/catalog') {
      const query = {
        hostFilter: url.searchParams.get('host') || '',
        workspaceFilter: url.searchParams.get('workspace') || '',
        query: url.searchParams.get('q') || '',
        page: url.searchParams.get('page') || '',
        limit: Number(url.searchParams.get('limit') || 50),
      };
      const read = input => hub.catalog(input);
      const localOnly = url.searchParams.get('device') === 'local';
      const data = await (lan && !localOnly ? lan.catalog(query,read) : read(query));
      if (manager) {
        // A catalog requested before a revoke or switch may arrive after it.
        const visible = row => row.deviceId || (refs[row.host] === row.hostRef &&
          mounts[row.host]?.some(m => m.id === row.workspaceId));
        data.workspaces = data.workspaces.filter(visible);
        data.sessions = data.sessions.filter(visible);
        for (const info of Object.values(data.hosts)) {
          if (info.state === 'ready') info.count = data.sessions.filter(s => !s.ephemeral && s.hostRef === info.hostRef).length;
        }
      }
      for (const w of data.workspaces) {
        if (w.deviceId) continue;
        const mount = mounts[w.host]?.find(m=>m.id===w.workspaceId);
        if(mount) Object.assign(w,{path:mount.root,groupId:mount.group,...(manager&&{label:mount.root.split(/[\\/]/).pop()})});
        if (workspaceAccess.canBrowse(w)) w.canBrowseFiles = true;
      }
      if (!manager) data.importScopes = Object.fromEntries(names.map(host=>[host, scopes[host]??null]));
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/api/exchange') {
      const x = await readJsonBody(req, 1048576);
      const {method, revision, ...request} = x;
      try {
        if (lan && remoteId(x.target?.binding_id)) {
          const data = await lan.request('exchange',x.target.binding_id,x,client);
          return sendJson(res,200,{status:'ok',body:{method,data}});
        }
        if (!validRequest?.(x)) throw Object.assign(Error(),{code:'invalid_request'});
        const requireTarget = () => {
          manager?.requireWorkspace(x.target);
          if (x.target.binding_id && hub.requireSession(x.target.binding_id).target.session_id !== x.target.session_id)
            throw Object.assign(Error(),{code:'grant_denied'});
        };
        requireTarget();
        const exchange = () => scheduler.run(x.op, () => {
          // A binding or a workspace grant may have changed during admission.
          requireTarget();
          return hostExchange(request, revision);
        }, x.body, {target:x.target});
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
      return sendJson(res, 200, await deliver(fileLink(transport), meta, Buffer.from(data, 'base64')));
    }
    if (req.method === 'POST' && pathname === '/api/save') {
      const { resource_id } = await readJsonBody(req);
      return sendJson(res, 200, await saveCopy(fileLink(transport), resource_id));
    }
    if (req.method === 'POST' && pathname === '/api/sessions/create') {
      const body = await readJsonBody(req);
      if (lan && remoteId(body.host)) return sendJson(res,200,await lan.request('create',null,body,client));
      return sendJson(res, 200, { status: 'ok', session: await hub.createSession(body) });
    }

    if (req.method === 'POST' && pathname === '/api/sessions/bind') {
      const body = await readJsonBody(req);
      if (lan && remoteId(body.host)) return sendJson(res,200,await lan.request('bind',null,body,client));
      return sendJson(res, 200, { status: 'ok', session: await hub.bindSession(body) });
    }

    const match = /^\/api\/sessions\/([^/]+)\/([a-z]+)$/.exec(pathname);
    if (match) {
      const sessionKey = decodeURIComponent(match[1]);
      const op = match[2];
      const remote = lan && remoteId(sessionKey);

      if (req.method === 'POST' && op === 'workspace') {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
          const body = await readJsonBody(req, 16384);
          if (remote) return sendJson(res,200,await lan.request(op,sessionKey,body,client));
          const result = await workspaceAccess.request({
            key: sessionKey, clientId: req.headers['x-rovewire-client'], body,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
          });
          return sendJson(res, 200, result);
        } catch (error) {
          if (controller.signal.aborted) return;
          // File-system errors can contain machine-specific absolute paths.
          const allowed = ['invalid_request', 'not_found', 'grant_denied', 'stale_cursor',
            'workspace_unavailable', 'preview_unavailable', 'backpressure', 'payload_too_large', 'timeout'];
          const reason = allowed.includes(error?.code) ? error.code : 'workspace_unavailable';
          throw Object.assign(Error(reason), { code: reason });
        }
      }

      if (req.method === 'GET' && ['snapshot','history','candidates'].includes(op)) {
        const param = name=>url.searchParams.get(name) || '';
        const query = op === 'history' ? {before:param('before'),through:param('through')} :
          op === 'candidates' ? {kind:param('kind') || 'file',query:param('query'),
            ...(param('page') && {page:param('page')})} :
          /^[0-9a-f-]{36}$/.test(param('rowsTag')) ? {rowsTag:param('rowsTag')} : {};
        const result = remote ? await lan.request(op,sessionKey,query,client)
          : await sessionRead(hub,sessionKey,op,query,client);
        return sendJson(res,200,result);
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const local = () => sessionAction(hub,sessionKey,op,body);
        const result = remote ? await lan.request(op,sessionKey,body,client)
          : hub.completions ? await hub.completions.local(sessionKey,op,body,local) : await local();
        return sendJson(res,200,result);
      }
    }

    return sendJson(res, 404, { status: 'error', code: 'not_found', message: 'Not found' });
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
        hub.broadcast('status');
      }
    }
    let attempted;
    if ((cmd === 'verify' || names.some(h => cmd === 'verify-'+h)) && state.ready && !verifying && !closing) {
      const requested = names.filter(h => !labels[h].isolated && (cmd === 'verify' || cmd === 'verify-' + h));
      attempted = requested.filter((h) => state[h].status === 'connected');
      verifying = true;
      try {
        for (const h of attempted) {
          try { state[h].proof = await verifyHost(h, { host_ref: refs[h], workspace_id: targets[h] }, call, log); }
          catch (e) { state[h].proof = { error: code(e) }; }
        }
      } finally { verifying = false; }
      if (attempted.length !== requested.length) attempted = undefined;
    }
    socket.end(JSON.stringify({ ...state, attempted }));
  });
});

function serviceState() {
  return {
    instance:state.instance,
    service:closing ? 'stopping' : 'ready',
    ready:state.ready,
    gateway:state.gateway.state,
    activeTasks:hub.exitImpact().activeTasks,
    pairedOnline:lan?.pairing.connected === true,
    ...(state.gateway.error && {error:state.gateway.error}),
  };
}

export async function serve(options = {}) {
  ({desktop, verifyHost} = options);
  const site = options.site;
  if ([!!site, !!desktop, !!options.headless].filter(Boolean).length !== 1 ||
      (!site && (options.control || options.port != null || verifyHost))) throw Error('Invalid service mode');
  startLan(options.lan);
  try {
    if (site) {
      siteAsset = site;
      if (options.control) {
        server.listen(options.control);
        await once(server, 'listening');
      }
      try {
        web.listen(options.port ?? 17860, ip);
        await once(web, 'listening');
      } catch (err) {
        if (err.code !== 'EADDRINUSE') throw err;
        web.listen(0, ip);
        await once(web, 'listening');
      }
      originUrl = new URL('http://' + ip + ':' + web.address().port + '/');
      state.workbench = {state:'ready', url:originUrl.href};
      console.log(originUrl.href);
    } else if (desktop) {
      originUrl = privateOrigin;
      desktop.socket.once('close', () => {
        if (!closing) { process.exitCode = 1; void stop(); }
      });
      const binding = await desktop.ready(state.instance, stop);
      if (!closing) {
        hub.enableCompletionNotifications();
        windowData = attachWindow(web,binding);
      }
    }
    if (!closing) {
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      starting = start().catch(gatewayError);
    }
    return {status:serviceState, stop, initialized:starting};
  } catch (err) {
    desktop?.socket.destroy();
    await stop();
    throw err;
  }
}
