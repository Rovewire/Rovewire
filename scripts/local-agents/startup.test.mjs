import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { createSocket } from 'node:dgram';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openOwner } from '../../apps/desktop/shared/service/desktop-ipc.mjs';
import { pathToFileURL } from 'node:url';
import { stage } from './stage.mjs';
import { unpack } from './integration.mjs';
import { here, ip } from './paths.mjs';

const {ROVEWIRE_ADAPTER_INTEGRATION: zip, ROVEWIRE_GATEWAY_BIN: binary} = process.env;
const integration = {timeout:45000, skip:(!zip || !binary) && 'set ROVEWIRE_ADAPTER_INTEGRATION and ROVEWIRE_GATEWAY_BIN'};
const gatewayName = process.platform === 'win32' ? 'rovewire-gateway.exe' : 'rovewire-gateway';
const readJson = file => JSON.parse(readFileSync(file,'utf8'));
const auth = 'X-Rovewire-Session';

function scratch(t) {
  const path = mkdtempSync(join(tmpdir(),'rw-'));
  t.after(() => rmSync(path,{recursive:true,force:true}));
  return path;
}

async function desktop(t, mode = 'missing') {
  const dir = mkdtempSync(join(tmpdir(),'rw-'));
  const data = join(dir,'user data');
  const program = join(dir,'bundle');
  await stage(program, mode === 'real' ? zip : undefined);
  const executable = join(program,'runtime',gatewayName);
  if (mode === 'real') copyFileSync(binary,executable);
  if (mode === 'broken') writeFileSync(executable,'invalid binary',{mode:0o600});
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
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\rw-' + randomUUID() : join(dir,'launcher.sock');
  const server = net.createServer();
  server.listen(pipe);
  await once(server,'listening');
  const connected = once(server,'connection');
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath,[join(program,'service/main.mjs'),'--program-root',program,
    '--user-data-root',data,'--desktop-pipe',pipe,'--auth-fd','0'],{cwd:program,windowsHide:true,
    env:{...process.env,ROVEWIRE_GATEWAY_BIN:'invalid',ROVEWIRE_GATEWAY_DATA_DIR:program,
      ROVEWIRE_CODEX_INSTALLATION:'invalid',ROVEWIRE_ADAPTER_PACKAGES:'invalid'}});
  const exited = once(child,'close');
  let logs = '', socket;
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk => { logs += chunk; });
  t.after(() => {
    socket?.destroy();
    server.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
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
  const protocol = 'desktop_ipc_v1';
  const hello = await read();
  assert.ok(hello.token === token);
  delete hello.token;
  assert.deepEqual(hello,{type:'hello',protocol});
  send({type:'hello_ack',protocol,capabilities:['service.ready','browser.open','service.shutdown']});
  const ready = await read();
  const url = ready.params.url;
  assert.match(url,/^http:\/\/127\.0\.0\.1:[1-9]\d*\/$/);
  assert.deepEqual(ready,{type:'request',method:'service.ready',id:'1',params:{url}});
  const origin = new URL(url).origin;
  assert.match(await (await fetch(url)).text(),/app\.js/);
  for (const path of ['app.js','packages/ui/state.js','packages/ui/style.css','favicon.svg'])
    assert.equal((await fetch(url+path)).status,200);
  const res = await fetch(url+'status');
  const session = res.headers.get(auth);
  assert.match(session,/^[0-9a-f]{64}$/);
  assert.deepEqual((await res.json()).workbench,{state:'ready',url});
  const stream = await fetch(url+'api/events',{signal:AbortSignal.timeout(30000)});
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let tail = '';
  async function event(name) {
    while (!tail.includes('\n\n')) {
      const part = await reader.read();
      assert.equal(part.done,false);
      tail += part.value;
    }
    const [line,body] = tail.split('\n');
    tail = tail.slice(tail.indexOf('\n\n')+2);
    assert.equal(line,'event: '+name);
    const status = JSON.parse(body.slice(6));
    assert.deepEqual(status.workbench,{state:'ready',url});
    assert.deepEqual(status.agents,{});
    assert.equal(status.gateway.protocol_revision,3);
    return status;
  }
  const first = await event('hello');
  assert.equal(first.gateway.state,'starting');
  send({type:'error',id:'1',code:'browser_open_failed'});
  assert.deepEqual(await read(),{type:'request',method:'browser.open',id:'2'});
  send({type:'result',id:'2',result:{}});
  let status;
  do { status = await event('status.changed'); } while (status.gateway.state === 'starting');
  await reader.cancel();
  assert.deepEqual((await (await fetch(url+'status')).json()).gateway,status.gateway);
  const headers = {origin,[auth]:session};
  const post = (route, body, options = headers) => fetch(url+route,{method:'POST',headers:options,body:JSON.stringify(body)});
  async function shutdown() {
    assert.equal((await post('api/shutdown',{})).status,202);
    assert.deepEqual(await read(),{type:'request',method:'service.shutdown',id:'3'});
    assert.equal(existsSync(join(data,'gateway/gateway.lock')),false);
    const start = performance.now();
    send({type:'result',id:'3',result:{}});
    assert.deepEqual(await exited,[0,null]);
    assert.ok(performance.now()-start < 5000);
    logs += readFileSync(join(data,'logs/service.log'),'utf8');
    assert.ok(!logs.includes(token) && !logs.includes(session));
    assert.deepEqual(readdirSync(program,{recursive:true}),before);
    assert.deepEqual(snapshot(),initial);
    assert.equal(readJson(join(data,'config/settings.json')).schema_version,1);
  }
  return {status,headers,post,shutdown,data,url};
}

test('missing Gateway leaves HTTP, SSE, diagnostics and authenticated shutdown available', {timeout:20000}, async t => {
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
  const {status,url,data,post,headers,shutdown} = await desktop(t,'real');
  assert.notEqual(new URL(url).port,'17860');
  assert.equal(status.gateway.state,'ready');
  assert.equal(readJson(join(data,'gateway/gateway.json')).bind_addr,'127.0.0.1:0');
  assert.equal(existsSync(join(data,'gateway/gateway.lock')),true);
  const reply = await (await post('api/exchange',{method:'host_exchange',revision:3,
    op:'host.describe',request_id:randomUUID(),target:{},body:{}})).json();
  assert.deepEqual(reply.body.data.result,{hosts:[],failures:[]});
  assert.deepEqual((await (await fetch(url+'api/catalog')).json()).workspaces,[]);
  for (const wrong of [{origin:headers.origin},{...headers,origin:'null'},{...headers,origin:'http://127.0.0.1:17860'},
    {[auth]:headers[auth]},{...headers,[auth]:'bogus'}])
    assert.equal((await post('api/shutdown',{},wrong)).status,403);
  const response = await new Promise((resolve,reject) => http.get(url+'status',
    {headers:{Host:'127.0.0.1:17860'}},resolve).on('error',reject));
  assert.equal(response.statusCode,403);
  response.resume();
  await shutdown();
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
    const runner = join(here,'run.sh');
    const child = spawn('/bin/bash',[runner,'serve','--adapter-integration',resolve(zip)],{env});
    const exited = once(child,'close');
    t.after(() => { if (child.exitCode === null) spawnSync('/bin/bash',[runner,'stop'],{env,timeout:20000}); });
    const [first] = await once(child.stdout,'data');
    const url = String(first).trim();
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/);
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
    assert.equal(status.workbench.url,url);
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
