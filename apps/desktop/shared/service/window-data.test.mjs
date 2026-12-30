import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { attachWindow, dataLanes, windowBinding } from './window-data.mjs';

const secret = () => randomBytes(32).toString('hex');
const binding = {endpoint:secret(), ticket:secret()};
const id = randomUUID();
const client = 'X-Rovewire-Client: ' + id + '\r\n';
const get = (path, headers = client) =>
  'GET ' + path + ' HTTP/1.0\r\nHost: workbench.invalid\r\nConnection: close\r\n' + headers + '\r\n';

test('only a matching launch instance and two distinct secrets can bind', () => {
  const reply = {instance:id, revision:3, ...binding};
  assert.deepEqual(windowBinding(reply,id),binding);
  for (const change of [{instance:randomUUID()},{revision:2},{ticket:binding.endpoint},
      {ticket:undefined},{endpoint:'pipe'},{instance:''}]) {
    assert.throws(() => windowBinding({...reply,...change},id),/Invalid window binding/);
  }
  assert.throws(() => windowBinding(undefined,undefined),/Invalid window binding/);
  assert.throws(() => windowBinding({...reply,instance:'x'},'x'),/Invalid window binding/);
});

// Use real stream sockets with the renderer as server, just as on Windows.
// There is no port, address, browser asset server or public control endpoint.
async function windowFixture(t) {
  const pending = Array.from({length:dataLanes}, () => []);
  const clients = new Map();
  const pipes = [];
  const sockets = new Set();
  const dir = process.platform === 'win32' ? null : mkdtempSync(join(tmpdir(),'rw-'));
  const web = http.createServer(async (req,res) => {
    if (!bridge.accept(req,clients)) return res.writeHead(403).end();
    if (req.url === '/api/events') {
      clients.set(id,{res});
      res.on('close',() => clients.delete(id));
      res.writeHead(200,{'Content-Type':'text/event-stream',Connection:'close'});
      return res.write('event: hello\ndata: '+JSON.stringify({id,revision:3})+'\n\n');
    }
    let size = 0;
    for await (const bytes of req) size += bytes.length;
    res.end(JSON.stringify({ok:true,size}));
  });
  let bridge;
  t.after(async () => {
    bridge?.close();
    for (const s of sockets) s.destroy();
    await Promise.all(pipes.map(p => new Promise(resolve => p.server.close(resolve))));
    if (dir) rmdirSync(dir);
  });
  for (let i=0; i<dataLanes; i++) {
    const path = dir ? join(dir,String(i)) : '\\\\.\\pipe\\Rovewire.Test.' + randomUUID();
    const server = net.createServer(s => {
      sockets.add(s);
      s.on('error',()=>s.destroy());
      s.on('close',()=>sockets.delete(s));
      if (typeof pending[i][0] === 'function') pending[i].shift()(s);
      else pending[i].push(s);
    });
    pipes.push({server,path});
    server.listen(path);
    await once(server,'listening');
  }
  bridge = attachWindow(web,binding,path => {
    const index = Number(path.split('.').at(-1));
    assert.equal(path,'\\\\.\\pipe\\Rovewire.Data.' + binding.endpoint + '.' + index);
    return net.connect(pipes[index].path);
  });
  assert.equal(web.listening,false);
  const take = i => pending[i].length && typeof pending[i][0] !== 'function'
    ? pending[i].shift() : new Promise(resolve=>pending[i].push(resolve));
  async function exchange(i,request,proof = binding.ticket) {
    const socket = await take(i);
    const parts = [];
    socket.on('data',buf=>parts.push(buf));
    const done = once(socket,'close');
    socket.write(proof.slice(0,31));
    socket.write(proof.slice(31)+request);
    await done;
    return Buffer.concat(parts).toString();
  }
  async function hello() {
    const s = await take(0);
    s.write(binding.ticket + get('/api/events',''));
    let event = '';
    while (!event.endsWith('\n\n')) event += (await once(s,'data'))[0];
    assert.match(event,/200 OK/);
    assert.doesNotMatch(event,/chunked|X-Rovewire-Session/i);
    assert.ok(event.includes(id));
    return s;
  }
  return {exchange, hello, clients};
}

test('isolated streams require proof and a live subscription, then reconnect', {timeout:15000}, async t => {
  const {exchange,hello,clients} = await windowFixture(t);
  assert.equal(await exchange(1,get('/status'),secret()),'');
  assert.match(await exchange(1,get('/status')),/403 Forbidden/);
  const subscription = await hello();
  const checks = [
    get('/status',''),get('/status',client+client),get('/status',client+'Origin: http://workbench.invalid\r\n'),
    get('/status?extra=1'),get('/api/events',''),get('/api/catalog?q=a&q=b'),get('/api/catalog?other=1'),
    get('/api/usage?path=other'),get('/api/usage?start=a&start=b'),
    get('/api/sessions/key/snapshot?other=1'),get('/api/sessions/key/snapshot?rowsTag=a&rowsTag=b'),
    get('/api/sessions/x%2Fy/snapshot'),get('/status').replace('1.0','1.1'),
    get('/index.html'),get('/api/shutdown'),get('/status').replace('/status','//other/status'),
    'POST /api/shutdown HTTP/1.0\r\nHost: workbench.invalid\r\nConnection: close\r\n'+
      client+'Content-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
  ];
  for (const input of checks) assert.match(await exchange(2,input),/403 Forbidden/);
  const payload = JSON.stringify({data:'x'.repeat(1100000)});
  const upload = 'POST /api/files HTTP/1.0\r\nHost: workbench.invalid\r\nConnection: close\r\n'+
    client+'Content-Type: application/json\r\nContent-Length: '+payload.length+'\r\n\r\n'+payload;
  const responses = await Promise.all([get('/status'),get('/api/catalog?q=a&limit=20'),
    get('/api/sessions/key/snapshot'),get('/api/sessions/key/history?before=abc'),upload]
    .map((r,i)=>exchange(i+1,r)));
  for (const response of responses) assert.match(response,/200 OK/);
  assert.ok(responses[4].includes(String(payload.length)));
  assert.match(await exchange(1,get('/api/usage?start=2026-01-01&end=2026-02-01')),/200 OK/);
  assert.match(await exchange(1,get('/api/sessions/key/snapshot?rowsTag='+randomUUID())),/200 OK/);
  const closed = once(clients.get(id).res,'close');
  subscription.destroy();
  await closed;
  assert.match(await exchange(1,get('/status')),/403 Forbidden/);
  assert.match(await exchange(0,get('/status')),/403 Forbidden/);
  await hello();
  assert.match(await exchange(1,get('/status')),/200 OK/);
});
