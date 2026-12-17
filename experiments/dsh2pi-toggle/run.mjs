#!/usr/bin/env node
// dsh2pi config-toggle harness.
//
// The harness owns Pi. The Gateway attaches to it and must leave it alive.
// Exercise the adapter directly with a loopback provider and isolated state.

import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  existsSync,
  rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { createServer, connect } from 'node:net';
import { pathToFileURL } from 'node:url';

const ADAPTER = process.env.PI_ROVEWIRE_DIR || join(import.meta.dirname, '../../../Rovewire-Adapter/packages/pi');
const GATEWAY_BIN = process.env.ROVEWIRE_GATEWAY_BIN;
const PEER_BIN = process.env.DSH_STDIO_PEER_BIN;
const SUMMARY_OUT = process.env.SUMMARY_OUT;

const PROVIDER_ID = 'dsh2pitogglemock';
const MODEL_ID = 'dsh2pi-toggle-model';
const INSTANCE_ID = 'dsh2pi-toggle';
const WS_ID = 'ws-toggle';
const HISTORY_MARKER = 'DSH2PI_TOGGLE_HISTORY_MARKER_a1';
const SECOND_MARKER = 'DSH2PI_TOGGLE_SECOND_MESSAGE_b2';
const TOKEN = randomBytes(32).toString('hex');

const PI_DIR = join(ADAPTER, 'node_modules/@earendil-works/pi-coding-agent');
const PI_PKG = join(PI_DIR, 'dist/index.js');
const PI_CLI = join(PI_DIR, 'dist/bundle/cli.js');
const ADAPTER_CLI = join(ADAPTER, 'dist/cli.js');
const MOCK_MODULE = join(ADAPTER, 'tests/support/mock-openai.mjs');
const CLIENT_MODULE = join(ADAPTER, 'dist/client.js');

const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ROOT_MATCH = null;

function fail(message) {
  throw new Error(message);
}

function requiredBins() {
  for (const [name, value] of [
    ['ROVEWIRE_GATEWAY_BIN', GATEWAY_BIN],
    ['DSH_STDIO_PEER_BIN', PEER_BIN]
  ]) {
    if (!value || !existsSync(value)) fail(`${name} is not set or missing: ${value}`);
  }
  for (const [label, path] of [
    ['adapter CLI', ADAPTER_CLI],
    ['Pi CLI bundle', PI_CLI],
    ['Pi package entry', PI_PKG],
    ['mock OpenAI module', MOCK_MODULE],
    ['adapter client', CLIENT_MODULE]
  ]) {
    if (!existsSync(path)) fail(`${label} missing: ${path}`);
  }
}

function freePort() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function tcpOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

async function waitPort(port, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await tcpOpen(port)) return;
    if (Date.now() > end) fail(`port ${port} did not open`);
    await sleep(100);
  }
}

async function waitPortClosed(port, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!(await tcpOpen(port))) return true;
    await sleep(100);
  }
  return false;
}

function psArgs() {
  const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  const rows = [];
  for (const line of out.split('\n')) {
    if (!line.includes('dist/cli.js serve')) continue;
    if (ROOT_MATCH && !line.includes(ROOT_MATCH)) continue;
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), args: m[2] });
  }
  return rows;
}

function argvOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, opts);
    let out = '';
    let err = '';
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

function walkJsonl(dir) {
  const files = [];
  const walk = (d) => {
    for (const entry of readdirSync(d)) {
      const p = join(d, entry);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (entry.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(dir);
  return files;
}

function jsonlWith(dir, marker) {
  return walkJsonl(dir).filter((p) => {
    try {
      return readFileSync(p, 'utf8').includes(marker);
    } catch {
      return false;
    }
  });
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex');
}

// --- Gateway process management -------------------------------------------

function startGateway(configPath) {
  const child = spawn(GATEWAY_BIN, [configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (err += d.toString()));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`gateway readiness timeout; stderr tail: ${err.slice(-3000)}`)),
      45000
    );
    const check = () => {
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out.slice(0, nl)));
      } catch (e) {
        reject(new Error(`bad gateway readiness frame: ${e.message}`));
      }
    };
    child.stdout.on('data', check);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      if (out.indexOf('\n') < 0) {
        clearTimeout(timer);
        reject(new Error(`gateway exited early (${code}); stderr tail: ${err.slice(-3000)}`));
      }
    });
    check();
  });
  return { child, ready, stderr: () => err };
}

async function stopGateway(gw) {
  if (!gw || gw.child.exitCode !== null) return;
  gw.child.kill('SIGINT');
  const exited = await Promise.race([
    new Promise((r) => gw.child.once('exit', () => r(true))),
    sleep(20000).then(() => false)
  ]);
  if (!exited) {
    gw.child.kill('SIGKILL');
    await Promise.race([
      new Promise((r) => gw.child.once('exit', () => r(true))),
      sleep(5000)
    ]);
  }
}

function gatewayUdp(addr) {
  const entry = (addr.addrs || []).find((a) => a && a.Ip);
  if (!entry) fail(`gateway readiness has no Ip address: ${JSON.stringify(addr)}`);
  return entry.Ip;
}

// --- Native API probe through the dsh_stdio_peer example -------------------

function framedPeer(args) {
  const child = spawn(PEER_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = Buffer.alloc(0);
  const queue = [];
  let waiter = null;
  let err = '';
  child.stderr.on('data', (d) => (err += d.toString()));
  child.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      queue.push(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
      buf = buf.subarray(4 + len);
    }
    if (waiter && queue.length) {
      const w = waiter;
      waiter = null;
      w();
    }
  });
  const next = (timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const grab = () => {
        clearTimeout(timer);
        resolve(queue.shift());
      };
      const timer = setTimeout(() => reject(new Error(`peer frame timeout; stderr: ${err}`)), timeoutMs);
      if (queue.length) grab();
      else waiter = grab;
    });
  const send = (obj) => {
    const body = Buffer.from(JSON.stringify(obj));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    child.stdin.write(Buffer.concat([header, body]));
  };
  return { child, next, send };
}

async function nativeLookup({ gatewayId, udp, keyFile }) {
  const peer = framedPeer(['connect', keyFile, gatewayId, udp]);
  try {
    await peer.next(); // readiness frame
    peer.send({ revision: '1', required: ['native_api', 'session_pull'], optional: [] });
    const hello = await peer.next();
    peer.send({ method: 'lookup', request_id: 'dsh2pi-toggle-lookup' });
    const lookup = await peer.next();
    return { hello, lookup };
  } finally {
    peer.child.kill('SIGKILL');
  }
}

// --- Main -----------------------------------------------------------------

async function main() {
  requiredBins();

  const { startMockOpenAI } = await import(pathToFileURL(MOCK_MODULE).href);
  const { PiHostClient } = await import(pathToFileURL(CLIENT_MODULE).href);

  const root = mkdtempSync(join(tmpdir(), 'dsh2pi-toggle-'));
  ROOT_MATCH = root;
  const DIRS = {
    root,
    agent: join(root, 'agent'),
    sessions: join(root, 'sessions'),
    state: join(root, 'state')
  };
  const WORKSPACE = join(root, 'workspace');
  const HOME = join(root, 'home');
  for (const d of [DIRS.agent, DIRS.sessions, DIRS.state, WORKSPACE, HOME]) mkdirSync(d);
  writeFileSync(join(root, 'token'), TOKEN);

  const keys = {};
  async function keygen(name) {
    const path = join(root, `${name}.key`);
    const { code, out, err } = await run(PEER_BIN, ['keygen', path]);
    if (code !== 0) fail(`keygen ${name} failed: ${err}`);
    return { path, id: out.trim().split('\n').pop() };
  }
  keys.primary = await keygen('primary');
  keys.peer2 = await keygen('readonly');
  keys.unknown = await keygen('unknown');

  const mock = await startMockOpenAI({ model: MODEL_ID });
  writeFileSync(
    join(DIRS.agent, 'models.json'),
    JSON.stringify({
      providers: {
        [PROVIDER_ID]: {
          baseUrl: mock.baseUrl,
          api: 'openai-completions',
          apiKey: 'dsh2pi-toggle-key',
          models: [
            {
              id: MODEL_ID,
              name: 'DSH2PI Toggle Mock',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096
            }
          ]
        }
      }
    })
  );

  const isolatedEnv = {
    PI_CODING_AGENT_DIR: DIRS.agent,
    PI_CODING_AGENT_SESSION_DIR: DIRS.sessions,
    HOME,
    USERPROFILE: HOME,
    XDG_CONFIG_HOME: join(HOME, '.config'),
    XDG_DATA_HOME: join(HOME, '.local/share'),
    XDG_STATE_HOME: join(HOME, '.local/state'),
    XDG_CACHE_HOME: join(HOME, '.cache')
  };

  function writeConfig(path, { adapterPort, gatewayPort, enabled, read, continuePeers, create }) {
    const cfg = {
      allowed_peers: [keys.primary.id],
      bind_addr: `127.0.0.1:${gatewayPort}`,
      pi_host: {
        enabled,
        instance_id: INSTANCE_ID,
        mode: 'attach',
        address: `127.0.0.1:${adapterPort}`,
        token_file: join(root, 'token'),
        data_dir: DIRS.state,
        agent_dir: DIRS.agent,
        session_dir: DIRS.sessions,
        workspaces: {
          [WS_ID]: {
            root: WORKSPACE,
            title: 'Toggle workspace',
            read_peers: read,
            continue_peers: continuePeers,
            create_peers: create
          }
        }
      }
    };
    writeFileSync(path, JSON.stringify(cfg, null, 2));
  }

  let adapter;
  async function startAdapter(config) {
    const host = JSON.parse(readFileSync(config, 'utf8')).pi_host;
    const { root: path, ...grants } = host.workspaces[WS_ID];
    adapter = spawn(process.execPath, [
      ADAPTER_CLI, 'serve', '--address', host.address, '--token-file', host.token_file,
      '--instance-id', host.instance_id, '--data-dir', host.data_dir, '--agent-dir', host.agent_dir,
      '--session-dir', host.session_dir, '--workspaces-json', JSON.stringify([{ id: WS_ID, path, ...grants }]),
      '--pi-cli', PI_CLI, '--pi-package', PI_PKG, '--provider', PROVIDER_ID, '--model', MODEL_ID, '--tools', 'bash'
    ], { env: { ...process.env, ...isolatedEnv }, stdio: ['ignore', 'ignore', 'inherit'] });
    await waitPort(Number(host.address.split(':')[1]));
  }

  async function stopAdapter(port) {
    if (!adapter) return;
    const child = adapter;
    adapter = undefined;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      child.kill('SIGTERM');
      await exited;
      clearTimeout(timer);
    }
    if (child.exitCode !== 0 || !(await waitPortClosed(port))) fail('external adapter did not stop cleanly');
  }

  const summary = {
    harness: 'dsh2pi-toggle',
    generated_at: new Date().toISOString(),
    scope: 'External Pi adapter, Gateway attach lifecycle and disabled Native API probe.',
    result: 'failed',
    phases: {},
    counters: {},
    errors
  };

  let gateway;
  let adapterPort;
  let nativeSessionId;
  let firstJsonl;

  try {
    // ---------- Phase 1: enabled + attach ----------
    adapterPort = await freePort();
    const gwPort1 = await freePort();
    const cfg1 = join(root, 'gateway-enabled.json');
    writeConfig(cfg1, {
      adapterPort,
      gatewayPort: gwPort1,
      enabled: true,
      read: [keys.primary.id],
      continuePeers: [keys.primary.id],
      create: [keys.primary.id]
    });

    await startAdapter(cfg1);
    gateway = startGateway(cfg1);
    await gateway.ready;

    const adapters = psArgs();
    if (adapters.length !== 1 || adapters[0].pid !== adapter.pid) fail(`expected exactly one adapter, found ${adapters.length}`);
    const adapterArgv = argvOf(adapters[0].pid);
    const adapterArgvText = adapterArgv.join('\u0000');
    const requiredFlags = [
      '--address',
      '--token-file',
      '--instance-id',
      '--data-dir',
      '--agent-dir',
      '--session-dir',
      '--workspaces-json'
    ];
    for (const flag of requiredFlags) {
      if (!adapterArgv.includes(flag)) fail(`adapter argv missing ${flag}`);
    }
    if (adapterArgvText.includes(TOKEN)) fail('token value leaked into adapter argv');
    if (!adapterArgvText.includes(`"id":"${WS_ID}"`)) fail('workspaces-json missing workspace id');
    if (!adapterArgv.includes(INSTANCE_ID)) fail('instance id not present in argv');

    const client1 = new PiHostClient({ port: adapterPort, token: TOKEN, peer: keys.primary.id, timeoutMs: 120000 });
    const firstDescription = await client1.describe();
    if (firstDescription.instance_id !== INSTANCE_ID) fail('unexpected Pi instance');
    const created = await client1.create({ op: 'create', workspace_id: WS_ID, request_id: 'p1-create' });
    nativeSessionId = created.native_session_id;
    const first = await client1.submit({
      op: 'submit',
      session_id: created.binding_id,
      request_id: 'p1-first',
      prompt: `${HISTORY_MARKER} answer the toggle first prompt`
    });
    if (first.outcome !== 'completed') fail(`first submit outcome ${first.outcome}`);
    const requestsAfterFirst = mock.requestCount;
    if (requestsAfterFirst !== 1) fail('mock provider expected one request for the first turn');
    const [jsonl] = jsonlWith(DIRS.sessions, HISTORY_MARKER);
    if (!jsonl) fail('no JSONL containing the history marker');
    firstJsonl = jsonl;

    summary.phases.enabled_attach = {
      gateway_started: true,
      adapter_processes: adapters.length,
      adapter_reachable: true,
      adapter_args: requiredFlags,
      token_value_in_argv: adapterArgvText.includes(TOKEN),
      instance_id: INSTANCE_ID,
      native_session_id: nativeSessionId,
      jsonl_file: basename(firstJsonl),
      history_marker_count: (readFileSync(firstJsonl, 'utf8').match(new RegExp(HISTORY_MARKER, 'g')) || []).length,
      provider_requests_first_turn: requestsAfterFirst
    };
    console.log('[phase1] enabled+attach ok; native session created and one real turn executed');

    await stopGateway(gateway);
    gateway = undefined;
    if (!(await tcpOpen(adapterPort)) || psArgs()[0]?.pid !== adapter.pid) fail('Gateway stopped the external Pi adapter');
    if ((await client1.status()).gateway.state !== 'offline') fail('Pi did not observe the Gateway stop');
    summary.phases.enabled_attach.external_adapter_survived = true;
    await stopAdapter(adapterPort);

    // ---------- Phase 2: restart + re-enable ----------
    const adapterPort2 = await freePort();
    const gwPort2 = await freePort();
    const cfg2 = join(root, 'gateway-reenabled.json');
    writeConfig(cfg2, {
      adapterPort: adapterPort2,
      gatewayPort: gwPort2,
      enabled: true,
      read: [keys.primary.id, keys.peer2.id],
      continuePeers: [keys.primary.id],
      create: []
    });

    const beforeRestart = mock.requestCount;
    await startAdapter(cfg2);
    gateway = startGateway(cfg2);
    await gateway.ready;
    const restarted = psArgs();
    if (restarted.length !== 1 || restarted[0].pid !== adapter.pid) fail('restart must run exactly one adapter');
    if (mock.requestCount !== beforeRestart) fail('restart itself triggered a provider request');

    const client2 = new PiHostClient({ port: adapterPort2, token: TOKEN, peer: keys.primary.id, timeoutMs: 120000 });
    const secondDescription = await client2.describe();
    if (secondDescription.instance_id !== firstDescription.instance_id) fail('Pi instance changed on restart');
    const catalog = await client2.catalog();
    const listed = catalog.sessions.find((s) => s.native_session_id === nativeSessionId);
    if (!listed) fail('restarted adapter did not recover the native session');
    const workspace = catalog.workspaces.find((w) => w.workspace_id === WS_ID);
    if (!workspace) fail('catalog missing workspace');
    if (workspace.can_create !== false) fail('workspace still reports can_create after removal');

    const opened = await client2.open({
      op: 'open',
      workspace_id: WS_ID,
      native_session_id: nativeSessionId,
      mode: 'continue'
    });
    const readBack = await client2.read(opened.binding_id, 0, 256);
    const markerCount = readBack.events.filter(
      (e) => e.event.type === 'user_input' && e.event.text.includes(HISTORY_MARKER)
    ).length;
    if (markerCount !== 1) fail(`history marker count after reopen was ${markerCount}`);

    const jsonlCountBefore = walkJsonl(DIRS.sessions).length;
    const second = await client2.submit({
      op: 'submit',
      session_id: opened.binding_id,
      request_id: 'p2-second',
      prompt: `${SECOND_MARKER} answer the toggle second prompt`
    });
    if (second.outcome !== 'completed') fail(`second submit outcome ${second.outcome}`);
    const [jsonl2] = jsonlWith(DIRS.sessions, SECOND_MARKER);
    if (!jsonl2) fail('second message not written to a JSONL');
    if (basename(jsonl2) !== basename(firstJsonl)) fail('second message went to a different JSONL file');
    const jsonlCountAfter = walkJsonl(DIRS.sessions).length;
    if (jsonlCountAfter !== jsonlCountBefore) fail('session inventory changed on second message');

    let createDeniedCode = null;
    try {
      await client2.create({ op: 'create', workspace_id: WS_ID, request_id: 'p2-create-denied' });
    } catch (e) {
      createDeniedCode = e.code;
    }
    if (createDeniedCode !== 'grant_denied') fail(`create was not denied with grant_denied (${createDeniedCode})`);

    const catalogAfter = await client2.catalog();
    const inventoryDelta = catalogAfter.sessions.length - catalog.sessions.length;
    if (inventoryDelta !== 0) fail('denied creation changed the session inventory');
    if (mock.requestCount !== beforeRestart + 1) fail('second turn must call the provider exactly once');

    summary.phases.restart_re_enable = {
      same_instance_id: true,
      catalog_session_found: true,
      workspace_can_create: workspace.can_create,
      history_marker_count: markerCount,
      second_message_same_jsonl: basename(jsonl2) === basename(firstJsonl),
      jsonl_inventory_delta: inventoryDelta,
      create_denied_code: createDeniedCode,
      provider_requests_before_restart: beforeRestart,
      provider_requests_after_second: mock.requestCount,
      provider_requests_from_second_turn: mock.requestCount - beforeRestart
    };
    console.log('[phase2] restart recovered instance/history; second message appended; create denied');

    // ---------- Phase 4: zero-execution auth (adapter still running) ----------
    const beforePhase4 = mock.requestCount;

    const unknownClient = new PiHostClient({ port: adapterPort2, token: TOKEN, peer: keys.unknown.id, timeoutMs: 30000 });
    let unknownCode = null;
    try {
      await unknownClient.catalog();
    } catch {
      /* catalog may be empty for unknown peers */
    }
    try {
      await unknownClient.submit({
        op: 'submit',
        session_id: opened.binding_id,
        request_id: 'p4-unknown',
        prompt: 'DSH2PI_TOGGLE_UNKNOWN_PEER_ATTEMPT'
      });
    } catch (e) {
      unknownCode = e.code;
    }
    if (unknownCode !== 'grant_denied') fail(`unknown peer submit not denied (${unknownCode})`);

    const readOnlyClient = new PiHostClient({ port: adapterPort2, token: TOKEN, peer: keys.peer2.id, timeoutMs: 30000 });
    const readOnlyCatalog = await readOnlyClient.catalog();
    if (readOnlyCatalog.sessions.length !== 1) fail('read-only peer catalog unexpected');
    let readOnlyOpenCode = null;
    try {
      await readOnlyClient.open({
        op: 'open',
        workspace_id: WS_ID,
        native_session_id: nativeSessionId,
        mode: 'continue'
      });
    } catch (e) {
      readOnlyOpenCode = e.code;
    }
    if (readOnlyOpenCode !== 'grant_denied') fail(`peer without continue grant was not denied (${readOnlyOpenCode})`);

    const replay = await client2.submit({
      op: 'submit',
      session_id: opened.binding_id,
      request_id: 'p2-second',
      prompt: `${SECOND_MARKER} answer the toggle second prompt`
    });
    if (replay.outcome !== 'completed') fail('same-request-id replay did not return the recorded result');
    const phase4Delta = mock.requestCount - beforePhase4;
    if (phase4Delta !== 0) fail(`auth failures or replay caused ${phase4Delta} provider requests`);

    summary.phases.zero_execution_auth = {
      unknown_peer_submit_code: unknownCode,
      peer_without_continue_open_code: readOnlyOpenCode,
      provider_requests_delta: phase4Delta,
      same_request_id_reexecuted: false,
      same_request_id_provider_delta: 0
    };
    console.log('[phase4] unknown/without-continue peers denied; no prompts; request replay not re-executed');

    await stopGateway(gateway);
    gateway = undefined;
    if (!(await tcpOpen(adapterPort2))) fail('external Pi adapter lost on second stop');
    if ((await client2.status()).gateway.state !== 'offline') fail('Pi missed the second Gateway stop');
    await stopAdapter(adapterPort2);

    // ---------- Phase 3: disabled ----------
    const adapterPort3 = adapterPort2; // nothing should bind it
    const gwPort3 = await freePort();
    const cfg3 = join(root, 'gateway-disabled.json');
    writeConfig(cfg3, {
      adapterPort: adapterPort3,
      gatewayPort: gwPort3,
      enabled: false,
      read: [keys.primary.id],
      continuePeers: [keys.primary.id],
      create: []
    });

    const beforeDisabled = mock.requestCount;
    gateway = startGateway(cfg3);
    const addr3 = await gateway.ready;
    // Complete an authenticated request before observing the disabled adapter.
    const { hello, lookup } = await nativeLookup({
      gatewayId: addr3.id,
      udp: gatewayUdp(addr3),
      keyFile: keys.primary.path
    });
    const disabledAdapters = psArgs().length;
    const disabledPortOpen = await tcpOpen(adapterPort3);
    let directConnectFailed = true;
    try {
      const c = new PiHostClient({ port: adapterPort3, token: TOKEN, peer: keys.primary.id, timeoutMs: 3000 });
      await c.catalog();
      directConnectFailed = false;
    } catch {
      directConnectFailed = true;
    }
    if (disabledAdapters !== 0) fail(`disabled config spawned ${disabledAdapters} adapters`);
    if (disabledPortOpen) fail('disabled config still has an adapter listening');
    if (!directConnectFailed) fail('direct adapter client connected while disabled');
    if (mock.requestCount !== beforeDisabled) fail('disabled config triggered provider requests');

    if (hello.status !== 'ok') fail('Native API hello was rejected');
    const capabilities = hello.body;
    if (!Array.isArray(capabilities) || capabilities.length !== 2) {
      fail(`unexpected capabilities: ${JSON.stringify(capabilities)}`);
    }
    for (const cap of ['native_api', 'session_pull']) {
      if (!capabilities.includes(cap)) fail(`capability ${cap} missing`);
    }
    if (lookup.status !== 'error' || lookup.body.code !== 'gateway_unavailable') {
      fail(`lookup did not return gateway_unavailable: ${JSON.stringify(lookup)}`);
    }

    summary.phases.disabled = {
      gateway_started: true,
      adapter_processes: disabledAdapters,
      adapter_port_open: disabledPortOpen,
      direct_client_connect_failed: directConnectFailed,
      provider_requests_delta: mock.requestCount - beforeDisabled,
      native_api_lookup_code: lookup.body.code,
      hello_selected_capabilities: capabilities,
      dsh_capabilities_unchanged: capabilities.length === 2
    };
    console.log('[phase3] disabled inert: no adapter, no listener, no prompts, Native API still serves');

    await stopGateway(gateway);
    gateway = undefined;

    summary.counters = {
      provider_requests_total: mock.requestCount,
      denied_operations: [createDeniedCode, unknownCode, readOnlyOpenCode].filter(code => code === 'grant_denied').length,
      adapters_observed_in_enabled_phases: adapters.length + restarted.length
    };
    summary.result = 'passed';
  } catch (e) {
    errors.push(e.message);
    summary.result = 'failed';
  } finally {
    if (gateway) await stopGateway(gateway);
    if (adapter) {
      adapter.kill('SIGKILL');
      if (adapter.exitCode === null && adapter.signalCode === null) await new Promise(resolve => adapter.once('exit', resolve));
    }
    try {
      await mock.close();
    } catch {
      /* ignore */
    }
    if (process.env.KEEP_TMP !== '1') {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else {
      console.error(`kept temp root: ${root}`);
    }
  }

  const json = JSON.stringify(summary, null, 2);
  if (SUMMARY_OUT) {
    mkdirSync(dirname(SUMMARY_OUT), { recursive: true });
    writeFileSync(SUMMARY_OUT, json + '\n');
  }
  console.log('\n=== SUMMARY ===');
  console.log(json);
  process.exit(summary.result === 'passed' ? 0 : 1);
}

main().catch((e) => {
  console.error('harness crashed:', e);
  process.exit(1);
});
