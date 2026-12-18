import { createSocket } from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readFileSync, writeFileSync, mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { here, root, packages, gateway, model, provider, ip } from './paths.mjs';
import { hostSpec, prepare, config, configure } from './hosts.mjs';

process.umask(0o077);
const control = root + '/control.sock';
const action = process.argv[2];
if (action === 'serve') {
  // The launcher holds the exclusive flock for the lifetime of this process.
  mkdirSync(root,{recursive:true});
  if (lstatSync(control,{throwIfNoEntry:false})?.isSocket()) unlinkSync(control);
}
const names = ['dsh','pi'];
const state = { pid: process.pid, instance: randomUUID(), ready: false, gateway: 'starting', model, dsh: {}, pi: {} };
for (const h of names) {
  const file = root + '/' + h + '.proof';
  if (existsSync(file)) state[h].proof = JSON.parse(readFileSync(file,'utf8'));
}
const children = new Map();
const refs = { dsh: 'dsh:local', pi: 'pi-rovewire:' + createHash('sha256').update('rw-local-pi').digest('hex').slice(0,24) };
let transport, targets, closing, verifying;
const code = err => /^[a-z0-9_-]{1,60}$/i.test(err.code) ? err.code : 'failed';
const log = (...args) => console.log(new Date().toISOString(), ...args);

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
  return new Promise(resolve => {
    const socket = net.connect(port, ip);
    const done = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(true)).once('error', () => done(false)).setTimeout(600, () => done(false));
  });
}
async function launch(host, identity) {
  const ports = host === 'dsh' ? [17861,17862] : [17863];
  const row = state[host];
  row.credentials = existsSync(packages + '/' + host + '/.env.local-agents');
  for (const port of ports) {
    if (await reachable(port)) { row.status = 'port_busy_' + port; return false; }
  }
  const {args, env} = hostSpec(host, identity);
  const child = spawn(process.execPath, args, { cwd: root + '/workspace', env: { PATH: '/usr/bin:/bin', ...env },
    stdio: 'ignore', detached: true });
  children.set(host, child);
  row.pid = child.pid;
  child.once('exit', (n,signal) => {
    row.status = 'exit_' + (signal ?? n);
    children.delete(host);
    log(host, row.status);
  });
  const ready = await waitFor(async () => !children.has(host) ||
    (await Promise.all(ports.map(reachable))).every(Boolean), 45000);
  if (!ready) row.status = 'timeout_' + ports.join('_');
  return ready && children.has(host);
}

async function call(op, target, body = {}, request_id = randomUUID()) {
  try { return (await transport.hostExchange({ op, request_id, target, body })).result; }
  catch (err) { log(op, code(err)); throw err; }
}
// Pi persists a native session only after its first turn. Use an ephemeral
// binding until an explicit verification has produced a durable session.
const probes = new Map();
async function probeModel(host) {
  const path = root + (host === 'pi' ? '/pi.probe-session' : '/dsh.binding');
  const target = { host_ref: refs[host], workspace_id: targets[host] };
  let bound = probes.get(host);
  if (!bound && existsSync(path)) bound = JSON.parse(readFileSync(path, 'utf8'));
  if (!bound) {
    const {binding:{session_id,binding_id}} = await call('session.create',target,{profile:{}});
    bound = {session_id,binding_id};
    if (host === 'dsh') writeFileSync(path, JSON.stringify(bound), {flag:'wx'});
  }
  probes.set(host, bound);
  const {models} = await call('model.list', bound);
  const selected = models.find(m=>m.model_id===model && m.provider===provider);
  return selected?.model_id;
}
async function check(host) {
  const row = state[host];
  if (closing || !children.has(host) || !targets?.[host]) return;
  try {
    const {workspaces} = await call('catalog.list', { host_ref: refs[host] });
    const found = workspaces.find(w => w.workspace_id === targets[host]);
    if (!found?.directions.includes('create')) { row.status = 'workspace_unavailable'; return; }
    row.catalogModel = await probeModel(host);
    row.status = row.catalogModel ? 'connected' : 'model_unavailable';
  } catch (error) { row.status = code(error); }
}
async function start() {
  const probe = createSocket('udp4');
  probe.bind(17864,ip);
  try { await once(probe,'listening'); }
  catch { throw Object.assign(Error('UDP conflict'),{code:'port_busy_17864'}); }
  finally { probe.close(); }
  const identity = prepare();
  const results = await Promise.all(names.map(h => launch(h, identity)));
  const hosts = names.filter((_,i) => results[i]);
  if (closing) return;
  if (!hosts.length) throw Error('no hosts');
  targets = configure(identity, hosts);
  const { GatewayTransport } = await import(packages + '/dsh/dist/gateway-transport.js');
  transport = new GatewayTransport({
    gatewayCommand: gateway, gatewayArgs: ['bridge','--config',config], identity,
    env: { ROVEWIRE_R2_BRIDGES: hosts.join(',') }, hostSessions: true, hostSessionR2: true,
    connectTimeoutMs: 20000, requestTimeoutMs: 30000, shutdownTimeoutMs: 15000,
    onDiagnostic: line => log('gateway', /address already in use/i.test(line) ? 'port_busy_17864' : 'diagnostic')
  });
  await transport.connect();
  state.gateway = 'connected';
  for (const h of hosts) await check(h);
  state.ready = true;
  log('ready', JSON.stringify(state));
  async function poll() {
    if (closing) return;
    if (!verifying) {
      try {
        await transport.connect();
        state.gateway = 'connected';
      } catch (e) { state.gateway = code(e); }
      for (const h of hosts) await check(h);
    }
    if (!closing) setTimeout(poll, 5000).unref();
  }
  setTimeout(poll, 5000).unref();
}

async function stop() {
  if (closing) return;
  closing = true;
  state.ready = false;
  web.close();
  await transport?.close().catch(() => {});
  for (const child of children.values()) {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
  }
  if (!await waitFor(() => !children.size, 8000)) {
    for (const child of children.values()) child.kill('SIGKILL');
    await Promise.all([...children.values()].map(child => once(child,'exit')));
  }
  state.gateway = 'stopped';
  server.close();
  log('stopped');
}
const web = http.createServer((req,res) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  if (req.headers.host !== ip + ':17860' || req.method !== 'GET' ||
      (req.headers.origin && req.headers.origin !== 'http://' + ip + ':17860')) return res.writeHead(403).end();
  if (req.url === '/status') return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(state));
  const asset = { '/':'index.html', '/status.js':'status.js', '/style.css':'style.css' }[req.url];
  if (typeof asset !== 'string') return res.writeHead(404).end();
  const type = asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html';
  res.writeHead(200,{'Content-Type':type + '; charset=utf-8'}).end(readFileSync(here + asset));
});

const server = net.createServer(socket => {
  socket.on('error',()=>{}).setTimeout(5000,()=>socket.destroy());
  socket.once('data',async data=>{
    socket.setTimeout(0);
    const cmd = String(data);
    if (cmd === 'stop') await stop();
    let attempted;
    if (['verify','verify-dsh','verify-pi'].includes(cmd) && state.ready && !verifying && !closing) {
      const requested = names.filter(h => cmd === 'verify' || cmd === 'verify-' + h);
      attempted = requested.filter(h => state[h].status === 'connected');
      verifying = true;
      try {
        const { verify } = await import('./verify.mjs');
        for (const h of attempted) {
          try { state[h].proof = await verify(h, {host_ref:refs[h],workspace_id:targets[h]},call,log); }
          catch(e) { state[h].proof = {error:code(e)}; }
        }
      } finally { verifying = false; }
      if (attempted.length !== requested.length) attempted = undefined;
    }
    socket.end(JSON.stringify({...state,attempted}));
  });
});
function readStatus() {
  return new Promise(resolve => {
    const socket = net.connect(control, () => socket.write('status'));
    let data = '';
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('data', chunk => data += chunk);
    socket.on('error', () => resolve(null));
    socket.on('close', () => {
      try { resolve(JSON.parse(data)); } catch { resolve(null); }
    });
  });
}

async function ensureStarted() {
  let worker;
  if (!await readStatus()) {
    // Concurrent launchers can race here. flock admits just one owner.
    worker = spawn('/bin/bash', [here + 'run.sh', 'serve'], {
      detached: true, stdio: 'ignore'
    });
    worker.unref();
  }
  let current;
  await waitFor(async () => {
    current = await readStatus();
    // Exit 75 means a different launcher won the lock and is still starting.
    return current?.ready || (!current && worker && worker.exitCode !== null && worker.exitCode !== 75);
  }, 95000);
  if (!current?.ready) {
    console.error('Rovewire did not become ready. Check port 17860 and ./start.sh status.');
    process.exitCode = 1;
    return;
  }
  console.log(current.instance);
}

if (action === 'start') {
  await ensureStarted();
} else if (action === 'serve') {
  server.on('error',()=>process.exit(2));
  server.listen(control,async()=>{
    try {
      web.listen(17860,ip);
      await once(web,'listening');
      await start();
    } catch(e) {
      state.gateway = code(e);
      log('startup',JSON.stringify(state));
      if (!web.listening) await stop();
      else state.ready = true;
    }
  });
  process.on('SIGTERM',stop);
  process.on('SIGINT',stop);
} else {
  const client = net.connect(control,()=>client.write(action || 'status'));
  client.on('error',()=>process.exit(3));
  let data = '';
  client.on('data',chunk=>data+=chunk);
  client.on('end',()=>{
    console.log(data);
    const result = JSON.parse(data);
    if (!result.ready && action !== 'stop') process.exitCode=4;
    if (action?.startsWith('verify') && (!result.attempted || !result.attempted.every(h=>result[h].proof?.verified))) process.exitCode=5;
  });
}
