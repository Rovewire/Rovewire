import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createSocket } from 'node:dgram';
import { randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openOwner } from '../../apps/desktop/shared/service/desktop-ipc.mjs';
import { pathToFileURL } from 'node:url';
import { stage } from './stage.mjs';
import { waitFor } from '../../apps/desktop/shared/service/wait-for.mjs';
import { siteFixture } from './fixtures/site.mjs';
import { unpack } from './integration.mjs';
import { here, ip } from './paths.mjs';

const {ROVEWIRE_ADAPTER_INTEGRATION: zip, ROVEWIRE_GATEWAY_BIN: binary} = process.env;
const integration = {timeout:45000, skip:(!zip || !binary) && 'set ROVEWIRE_ADAPTER_INTEGRATION and ROVEWIRE_GATEWAY_BIN'};
const gatewayName = process.platform === 'win32' ? 'rovewire-gateway.exe' : 'rovewire-gateway';
const readJson = file => JSON.parse(readFileSync(file,'utf8'));

function scratch(t) {
  const path = mkdtempSync(join(tmpdir(),'rw-'));
  t.after(() => rmSync(path,{recursive:true,force:true}));
  return path;
}

// Act as the launcher and the Flutter window. The service always connects
// out to the owner's pipes, including when a request lane is replenished.
async function windowLanes(resources, data, endpoint, ticket) {
  const servers = [], sockets = new Set();
  const windows = process.platform === 'win32';
  const original = process.cwd();
  // A pipe name is a relative Unix socket on POSIX. Keep the path short
  // even when the test fixture itself is nested deep in a CI checkout.
  if (!windows) process.chdir(data);
  resources.close = () => {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) server.close();
    if (!windows) process.chdir(original);
  };
  const lanes = [];
  for (let index = 0; index < 2; index++) {
    const server = net.createServer();
    servers.push(server);
    const clients = on(server,'connection');
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.listen('\\\\.\\pipe\\Rovewire.Data.'+endpoint+'.'+index);
    await once(server,'listening');
    lanes.push(async request => {
      const {value:[socket]} = await clients.next();
      socket.write(ticket+request);
      socket.setEncoding('utf8');
      return socket;
    });
  }
  const headers = ' HTTP/1.0\r\nHost: workbench.invalid\r\nConnection: close\r\n';
  const stream = await lanes[0]('GET /api/events'+headers+'\r\n');
  const frames = stream[Symbol.asyncIterator]();
  let tail = '';
  async function take(delimiter) {
    while (!tail.includes(delimiter)) {
      const part = await frames.next();
      assert.equal(part.done,false);
      tail += part.value;
    }
    const end = tail.indexOf(delimiter);
    const text = tail.slice(0,end);
    tail = tail.slice(end+delimiter.length);
    return text;
  }
  assert.match(await take('\r\n\r\n'),/^HTTP\/1\.\d 200 /);
  async function event(name) {
    const [line,body] = (await take('\n\n')).split('\n');
    assert.equal(line,'event: '+name);
    return JSON.parse(body.slice(6));
  }
  const hello = await event('hello');
  async function request(route, body, expected = 200) {
    const data = body ? JSON.stringify(body) : '';
    const fields = body ? 'Content-Type: application/json\r\nContent-Length: '+Buffer.byteLength(data)+'\r\n' : '';
    const socket = await lanes[1]((body ? 'POST ' : 'GET ')+route+headers+
      'X-Rovewire-Client: '+hello.id+'\r\n'+fields+'\r\n'+data);
    let reply = '';
    for await (const chunk of socket) reply += chunk;
    assert.equal(Number(reply.split(' ')[1]),expected,route);
    assert.doesNotMatch(reply,/x-rovewire-session:/i);
    if (expected === 200) return JSON.parse(reply.slice(reply.indexOf('\r\n\r\n')+4));
  }
  let status = hello;
  while (status.gateway.state === 'starting') status = await event('status.changed');
  return {request,status};
}

async function desktop(t, mode = 'missing', managed = false, fault = false, previous) {
  const dir = previous?.dir ?? mkdtempSync(join(tmpdir(),'rw-'));
  const data = join(dir,'user data');
  const program = join(dir,'bundle');
  if (!previous) {
    await stage(program, mode === 'real' ? zip : undefined);
    const executable = join(program,'runtime',gatewayName);
    if (mode === 'real') copyFileSync(binary,executable);
    if (mode === 'broken') writeFileSync(executable,'invalid binary',{mode:0o600});
  }
  const dirs = [program, ...readdirSync(program,{recursive:true}).map(f => join(program,f)).filter(f => statSync(f).isDirectory())];
  if (process.platform !== 'win32') {
    for (const path of dirs) chmodSync(path,0o555);
    assert.equal(statSync(program).mode & 0o777,0o555);
  }
  const before = readdirSync(program,{recursive:true});
  const snapshot = () => before.map(f => {
    const {size,mtimeMs} = statSync(join(program,f));
    return [size,mtimeMs];
  });
  const initial = snapshot();
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\rw-' + randomUUID() : join(dir,previous?'reopen.sock':'launcher.sock');
  const server = net.createServer();
  server.listen(pipe);
  await once(server,'listening');
  const connected = once(server,'connection');
  const token = randomBytes(32).toString('hex');
  const fixture = new URL('./fixtures/gateway-exit.mjs',import.meta.url);
  if (fault==='first') fixture.searchParams.set('first','1');
  const preload = fault ? ['--import',fixture.href] : [];
  const child = spawn(process.execPath,[...preload,join(program,'service/main.mjs'),'--program-root',program,
    '--user-data-root',data,'--desktop-pipe',pipe,'--auth-fd','0'],{cwd:program,windowsHide:true,
    ...(fault && {stdio:['pipe','pipe','pipe','ipc']}),
    env:{...process.env,ROVEWIRE_GATEWAY_BIN:'invalid',ROVEWIRE_GATEWAY_DATA_DIR:program,
      ROVEWIRE_CODEX_INSTALLATION:'invalid',ROVEWIRE_ADAPTER_PACKAGES:'invalid'}});
  const exited = once(child,'close');
  const resources = {};
  let logs = '', socket;
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk => { logs += chunk; });
  t.after(() => {
    resources.close?.();
    socket?.destroy();
    server.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (previous) return;
    if (process.platform !== 'win32') for (const path of dirs) chmodSync(path,0o755);
    rmSync(dir,{recursive:true,force:true});
  });
  child.stdin.write(token.slice(0,10));
  child.stdin.end(token.slice(10));
  [socket] = await Promise.race([connected,exited.then(() => {throw Error('Early service exit');})]);
  const frames = socket[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function need(n) {
    while (buffer.length < n) {
      const {done,value} = await frames.next();
      assert.equal(done,false);
      buffer = Buffer.concat([buffer,value]);
    }
  }
  async function read() {
    await need(4);
    const length = buffer.readUInt32BE();
    assert.ok(length >= 1 && length <= 1048576);
    await need(4+length);
    const frame = JSON.parse(buffer.subarray(4,length+4));
    buffer = buffer.subarray(length+4);
    return frame;
  }
  function send(frame) {
    const bytes = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    socket.write(header.subarray(0,2));
    socket.write(Buffer.concat([header.subarray(2),bytes]));
  }
  const protocol = 'desktop_ipc_v2';
  const hello = await read();
  assert.ok(hello.token === token);
  delete hello.token;
  assert.deepEqual(hello,{type:'hello',protocol});
  const capabilities = ['service.ready','service.shutdown'];
  if (managed) capabilities.push('discovery.scan');
  send({type:'hello_ack',protocol,capabilities});
  const ready = await read();
  const {instance} = ready.params;
  assert.deepEqual(ready,{type:'request',method:'service.ready',id:'1',params:{instance,revision:3}});
  const endpoint = randomBytes(32).toString('hex'), ticket = randomBytes(32).toString('hex');
  const window = windowLanes(resources,data,endpoint,ticket);
  send({type:'result',id:'1',result:{instance,revision:3,endpoint,ticket}});
  if (managed) {
    const discovery = await read();
    assert.deepEqual(discovery,{type:'request',id:'2',method:'discovery.scan',params:{entries:[]}});
    send({type:'result',id:'2',result:[]});
  }
  const {request,status} = await window;
  assert.equal(status.instance,instance);
  assert.equal(status.workbench,undefined);
  assert.deepEqual(status.agents,{});
  assert.deepEqual((await request('/status')).gateway,status.gateway);
  await request('/',undefined,403);
  await request('/api/shutdown',{},403);
  async function shutdown(interrupted) {
    const id = randomBytes(32).toString('hex');
    send({type:'stop',id});
    const shutdownFrame = await read();
    assert.deepEqual(shutdownFrame,{type:'request',method:'service.shutdown',id:managed?'3':'2',params:{id}});
    const lock = join(data,'gateway/gateway.lock');
    // A hard exit can leave only the interrupted child's status record.
    // The OS guard is separate. Prove ownership can be reacquired on reopen.
    if (interrupted && existsSync(lock)) assert.equal(readJson(lock).pid,interrupted.pid);
    else assert.equal(existsSync(lock),false);
    send({type:'result',id:shutdownFrame.id,result:{}});
    assert.deepEqual(await exited,[0,null]);
    // Restore the POSIX pipe root before a second launch with the same data.
    resources.close();
    resources.close=undefined;
    logs += readFileSync(join(data,'logs/service.log'),'utf8');
    for (const secret of [token,ticket,id]) assert.ok(!logs.includes(secret));
    assert.deepEqual(readdirSync(program,{recursive:true}),before);
    assert.deepEqual(snapshot(),initial);
    assert.equal(readJson(join(data,'config/settings.json')).schema_version,1);
  }
  async function probe(role) {
    const response = once(child,'message',{signal:AbortSignal.timeout(5000)});
    child.send(role);
    return (await response)[0];
  }
  return {dir,status,request,shutdown,data,interrupt:probe,inventory:()=>probe('inventory'),servicePid:child.pid};
}

test('missing Gateway leaves window diagnostics and launcher shutdown available', {timeout:20000}, async t => {
  const {status,shutdown} = await desktop(t);
  assert.deepEqual(status.gateway,{state:'error',protocol_revision:3,error:'gateway_missing'});
  await shutdown();
});

test('an unusable gateway executable reports a startup diagnostic without losing the workbench', {timeout:20000}, async t => {
  const {status,shutdown} = await desktop(t,'broken');
  assert.deepEqual(status.gateway,{state:'error',protocol_revision:3,error:'gateway_identity_failed'});
  await shutdown();
});

test('read-only standalone bundle negotiates R3 without agents while both ports are occupied', integration, async t => {
  const tcp = net.createServer(socket => socket.destroy());
  tcp.listen(17860,ip);
  await once(tcp,'listening');
  t.after(() => tcp.close());
  const udp = createSocket('udp4');
  udp.bind(17864,ip);
  await once(udp,'listening');
  t.after(() => udp.close());
  const {status,data,request,shutdown} = await desktop(t,'real');
  assert.equal(status.gateway.state,'ready');
  assert.equal(existsSync(join(data,'gateway/gateway.lock')),true);
  const reply = await request('/api/exchange',{method:'host_exchange',revision:3,
    op:'host.describe',request_id:randomUUID(),target:{},body:{}});
  assert.deepEqual(reply.body.data.result,{hosts:[],failures:[]});
  assert.deepEqual((await request('/api/catalog')).workspaces,[]);
  await shutdown();
});

test('desktop discovery uses the same managed Gateway from onboarding through shutdown', integration, async t => {
  const {status,data,request,shutdown,servicePid} = await desktop(t,'real',true);
  assert.equal(status.gateway.state,'ready');
  assert.equal(status.connections.showOnboarding,true);
  const scan = await request('/api/connections',{action:'scan'});
  assert.deepEqual(scan.connections.installations,[]);
  const lock = join(data,'gateway/gateway.lock');
  const first = readFileSync(lock);
  const {pid} = JSON.parse(first);
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  if (process.platform === 'linux') {
    // A bridge-owned Gateway would have the intermediary as its parent.
    const proc = readFileSync(`/proc/${pid}/status`,'utf8');
    assert.equal(Number(proc.match(/^PPid:\s+(\d+)/m)?.[1]),servicePid);
  }
  assert.deepEqual((await request('/api/catalog')).workspaces,[]);
  assert.deepEqual(readFileSync(lock),first);
  await shutdown();
});

for (const role of ['bridge','owner']) {
  test('managed desktop recovers after losing only its '+role, integration, async t=>{
    const {status,request,shutdown,data,interrupt,inventory} = await desktop(t,'real',true,true);
    const original = await inventory();
    const lock = join(data,'gateway/gateway.lock');
    assert.equal(status.gateway.state,'ready');
    const first = readJson(lock);
    const before = performance.now();
    const child = await interrupt(role);
    assert.equal(child.role,role);
    assert.equal(child.pid===first.pid,role==='owner');
    const restored = await waitFor(async()=>{
      const current = await request('/status');
      assert.equal(current.instance,status.instance);
      if (!current.ready || current.gateway.state!=='ready') return false;
      const live=await inventory();
      if (!live.bridge || live.bridge===original.bridge || !live.owner) return false;
      if (role==='owner' && (!existsSync(lock) || readJson(lock).pid===first.pid)) return false;
      return (await request('/api/catalog')).sessions.length===0;
    },12000);
    assert.ok(restored,'the private service did not restore the gateway');
    assert.equal(first.pid===readJson(lock).pid,role==='bridge');
    assert.deepEqual((await request('/api/catalog')).workspaces,[]);
    assert.deepEqual((await request('/api/connections',{action:'scan'})).connections.installations,[]);
    t.diagnostic('service retained, gateway ready in '+Math.round(performance.now()-before)+' ms');
    await shutdown();
  });
}

test('managed desktop bounds repeated bridge exits and accepts a new retry budget', integration, async t=>{
  const {status,request,shutdown,interrupt,inventory}=await desktop(t,'real',true,true);
  const {owner}=await inventory();
  async function attached(previous) {
    return waitFor(async()=>{
      const live=await inventory();
      assert.equal(live.owner,owner);
      return live.bridge && live.bridge!==previous && (await request('/status')).ready;
    },12000);
  }
  for (let n=0;n<4;n++) assert.ok(await attached((await interrupt('bridge')).pid));
  const last=await interrupt('bridge');
  assert.ok(await waitFor(async()=>(await request('/status')).gateway.retryable,5000));
  assert.deepEqual(await inventory(),{owner});
  await request('/api/connections',{action:'retry-gateway',instance:status.instance});
  assert.ok(await attached(last.pid));
  await shutdown();
});

test('managed desktop recovers a failed initial handshake only on an explicit retry', integration, async t=>{
  const {status,request,shutdown}=await desktop(t,'real',true,'first');
  assert.equal(status.gateway.state,'error');
  assert.equal(status.gateway.retryable,true);
  assert.equal((await request('/status')).exitImpact,undefined);
  const retry={action:'retry-gateway',instance:status.instance};
  await request('/api/connections',{...retry,instance:randomUUID()},409);
  assert.equal((await request('/status')).gateway.state,'error');
  await request('/api/connections',retry);
  assert.ok(await waitFor(async()=>(await request('/status')).ready,12000));
  assert.equal((await request('/status')).gateway.retryable,undefined);
  assert.ok(await waitFor(async()=>(await request('/status')).exitImpact?.activeTasks===0,5000));
  assert.deepEqual((await request('/api/catalog')).workspaces,[]);
  await shutdown();
});

test('managed desktop shutdown wins over an interrupted gateway',integration,async t=>{
  const first=await desktop(t,'real',true,true);
  const interrupted=await first.interrupt('owner');
  await first.shutdown(interrupted);
  const next=await desktop(t,'real',true,false,first);
  assert.equal(next.data,first.data);
  assert.notEqual(next.status.instance,first.status.instance);
  assert.equal(next.status.gateway.state,'ready');
  assert.notEqual(readJson(join(next.data,'gateway/gateway.lock')).pid,interrupted.pid);
  assert.deepEqual((await next.request('/api/catalog')).workspaces,[]);
  await next.shutdown();
});

test('integration rejects truncated and same-length altered bytes before extraction', {skip:!zip}, async t => {
  const dir = scratch(t), bad = join(dir,'bad.zip');
  const bytes = readFileSync(zip);
  writeFileSync(bad,bytes.subarray(1));
  await assert.rejects(unpack(bad,dir), /length/);
  bytes[99] ^= 1;
  writeFileSync(bad,bytes);
  await assert.rejects(unpack(bad,dir), /SHA-256/);
  assert.deepEqual(readdirSync(dir),['bad.zip']);
});

test('a draining owner can release the lock without publishing another status', {skip:process.platform === 'win32'}, async t => {
  const env = {...process.env, ROVEWIRE_LOCAL_STATE: scratch(t), ROVEWIRE_GATEWAY_BIN:'/missing', ROVEWIRE_ADAPTER_INTEGRATION:''};
  env.ROVEWIRE_WEB_ROOT = siteFixture(env.ROVEWIRE_LOCAL_STATE);
  const invoke = action => spawnSync('../../start.sh', [action], { cwd: here, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(invoke('status').status, 3);
  try {
    // Force only the first serve attempt to return flock's contention code.
    // The retry must reach the real diagnostic endpoint, without a live host.
    const script = `
      import child from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = child.spawn;
      let attempts = 0;
      child.spawn = (...args) => {
        console.log('serve attempt', ++attempts);
        if (attempts === 1) return spawn('/bin/bash', ['-c', 'exit 75']);
        return spawn(...args);
      };
      syncBuiltinESMExports();
      process.argv[2] = 'start';
      await import('./service.mjs');
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
      { cwd: here, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /serve attempt 2/);
    assert.equal(JSON.parse(invoke('status').stdout).workbench.state, 'ready');
  } finally {
    assert.equal(invoke('stop').status, 0);
  }
});

test('bootstrap rejects overlapping roots, partial IPC options and noncanonical fd 0 credentials', async t => {
  const dir = scratch(t);
  const program = join(dir,'bundle');
  await stage(program);
  const entry = join(program,'service/main.mjs');
  const args = ['--program-root',program,'--user-data-root'];
  function reject(opts, input = '') {
    const result = spawnSync(process.execPath,[entry,...args,...opts],{input,encoding:'utf8',timeout:5000,windowsHide:true});
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.equal(result.stderr.trim(),'Rovewire service bootstrap failed');
  }
  reject([join(program,'data')]);
  assert.equal(existsSync(join(program,'data')),false);
  const data = join(dir,'state');
  reject([data,'--auth-fd','0']);
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\rw-' + randomUUID() : join(dir,'reject.sock');
  const server = net.createServer(socket => socket.destroy());
  server.listen(pipe);
  await once(server,'listening');
  t.after(() => server.close());
  for (const invalid of ['a'.repeat(63),'a'.repeat(64)+'\n','A'.repeat(64)]) {
    reject([data,'--desktop-pipe',pipe,'--auth-fd','0'],invalid);
  }
  assert.equal(existsSync(join(data,'gateway/gateway.json')),false);
});

test('development wrapper starts the shared zero-agent service with an explicit integration package',
  {...integration, skip:integration.skip || process.platform === 'win32'}, async t => {
    const dir = scratch(t);
    const env = {PATH:process.env.PATH, ROVEWIRE_LOCAL_STATE:dir, ROVEWIRE_ADAPTER_PACKAGES:join(dir,'absent'),
      ROVEWIRE_GATEWAY_BIN:resolve(binary)};
    env.ROVEWIRE_WEB_ROOT = siteFixture(dir);
    const runner = join(here,'run.sh');
    const child = spawn('/bin/bash',[runner,'serve','--adapter-integration',resolve(zip)],{env});
    const exited = once(child,'close');
    t.after(() => { if (child.exitCode === null) spawnSync('/bin/bash',[runner,'stop'],{env,timeout:20000}); });
    const [first] = await once(child.stdout,'data');
    const url = String(first).trim();
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(await (await fetch(url)).text(),'index.html');
    const statusResponse = await fetch(url+'status');
    const session = statusResponse.headers.get('x-rovewire-session');
    assert.match(session,/^[0-9a-f]{64}$/);
    const origin = new URL(url).origin;
    for (const headers of [{origin},{'X-Rovewire-Session':session},
      {origin:'null','X-Rovewire-Session':session},{origin,'X-Rovewire-Session':'invalid'}]) {
      assert.equal((await fetch(url+'api/shutdown',{method:'POST',headers,body:'{}'})).status,403);
    }
    assert.equal((await fetch(url,{headers:{origin:'null'}})).status,403);
    const events = await fetch(url+'api/events',{signal:AbortSignal.timeout(20000)});
    const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (!buffer.includes('"gateway":{"state":"ready"')) {
      const {value,done} = await reader.read();
      assert.equal(done,false);
      buffer += value;
      assert.ok(!buffer.includes('"gateway":{"state":"error"'));
    }
    await reader.cancel();
    const status = await (await fetch(url+'status')).json();
    assert.equal(status.workbench,undefined);
    assert.equal(status.gateway.state,'ready');
    assert.deepEqual(status.agents,{});
    assert.equal(spawnSync('/bin/bash',[runner,'stop'],{env,timeout:20000}).status,0);
    assert.deepEqual(await exited,[0,null]);
  });

test('a stalled managed adapter leaves the owner, a second agent and the tagged bridge usable',integration,async t=>{
  const dir=scratch(t), config=join(dir,'gateway.json');
  await unpack(zip,dir);
  const {GatewayTransport}=await import(pathToFileURL(join(dir,'common/dist/index.js')));
  const env={...process.env,ROVEWIRE_GATEWAY_DATA_DIR:dir};
  const identity=spawnSync(binary,['bridge','--config',config,'--print-identity'],{cwd:dir,env,encoding:'utf8'}).stdout.trim();
  assert.match(identity,/^[a-f0-9]{64}$/);
  writeFileSync(config,JSON.stringify({allowed_peers:[identity],database:join(dir,'core.db'),bind_addr:'127.0.0.1:0',relay:false}));
  const owner=await openOwner(binary,config,dir,env,()=>{});
  const link=new GatewayTransport({gatewayCommand:binary,gatewayArgs:['bridge','--config',config,'--attach-only'],
    cwd:dir,identity,env:{...env,ROVEWIRE_BRIDGE_TAGGED:'1'}});
  const gate=net.createServer();
  try{
    await link.connect();
    gate.listen(0,ip);
    await once(gate,'listening');
    const incoming=once(gate,'connection');
    const adapter=join(dir,'wait.mjs');
    writeFileSync(adapter,[
      "import {connect} from 'node:net';",
      "process.stdin.once('data',()=>connect("+gate.address().port+",'127.0.0.1').once('data',()=>{",
      "const bytes=Buffer.from(JSON.stringify({error:'timeout'}));",
      "const head=Buffer.alloc(4);head.writeUInt32BE(bytes.length);process.stdout.write(Buffer.concat([head,bytes]));",
      "}));"
    ].join('\n'));
    const register=()=>owner.command({op:'host.register',agent_id:'codex',node:process.execPath,adapter,
      launch:{agent_id:'codex',installation_id:'fixture',runtime_env:'native',schema_version:1,
        state_dir:dir,token_file:config,installation:{entry_path:process.execPath},
        listen:{host:ip,port:0},workspaces:[]}});
    const pending=assert.rejects(register(),{code:'timeout'});
    const [socket]=await incoming;
    const socketErrors=[];
    // Windows may reset this fixture socket while the intentionally stalled adapter is torn down.
    socket.on('error',error=>socketErrors.push(error));
    try{
      assert.equal((await owner.command({op:'host.status',agent_id:'pi'})).state,'stopped');
      const requests=Array.from({length:3},()=>link.hostExchange({op:'host.describe',target:{},body:{},request_id:randomUUID()}));
      for(const reply of await Promise.all(requests))assert.deepEqual(reply.result.hosts,[]);
      socket.end('release');
      await pending;
      assert.deepEqual(socketErrors.filter(error=>error.code!=='ECONNRESET'),[]);
      assert.equal((await owner.command({op:'host.status',agent_id:'codex'})).state,'stopped');
    }finally{socket.destroy();}
  }finally{
    gate.close();
    await link.close();
    await owner.close();
  }
});
