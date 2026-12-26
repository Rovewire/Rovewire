import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LanPairing } from './lan-pairing.mjs';
import { deviceProfile, proof, rotationMs } from './lan-trust.mjs';
import { waitFor } from './wait-for.mjs';

const gateway = process.env.ROVEWIRE_GATEWAY_BIN;
const real = {skip: !gateway && 'Set ROVEWIRE_GATEWAY_BIN to test two real QUIC endpoints', timeout:60_000};
const workspaces = [{id:'a',name:'Rovewire'},{id:'b',name:'Notes'}];
const act = (endpoint,action,fields) => endpoint.action({action,...fields},'settings');
const inspect = endpoint => act(endpoint,'inspect');
async function until(condition, step) {
  assert.ok(await waitFor(condition,10_000),step);
}

const local = {id:'a'.repeat(64),name:'Host',platform:'linux'};
const remote = {id:'b'.repeat(64),name:'Laptop',platform:'linux'};
const ip = '127.0.0.1';

// Drive the actual handshake callbacks without opening sockets. Each wire
// gets its own link numbers and can be lost independently of the UI client.
function harness(t, options = {}) {
  const wires = [];
  const profile = {local, peer:null, save(peer) { this.peer = peer; }};
  const endpoint = new LanPairing({profile, host:ip, workspaces:()=>workspaces,
    changed(){}, detached(){}, receive(){},
    async wireFactory(events) {
      const wire = {events, port:41000, sent:[], closed:[], allow(){},
        async qr(text) { this.invite = JSON.parse(text); return ['1']; },
        send(link,data) { this.sent.push({link,data}); },
        close(link) { this.closed.push(link); events.closed(link); },
        shutdown() { this.stopped = true; events.lost(); },
      };
      wires.push(wire);
      return wire;
    },
    discovery:async () => ({browse(){},close(){}}),
    ...options,
  });
  t.after(()=>endpoint.stop());
  async function apply(link, device = remote) {
    const {events,invite:{token,code}} = wires.at(-1);
    const request = randomUUID();
    events.opened({link,id:device.id,ip});
    events.message(link,{t:'pair',token,request,device,port:42000,
      proof:proof(code,local.id,device.id,token,request,'controller')});
    const {id,approvalId} = (await inspect(endpoint)).pending;
    return {id,approvalId};
  }
  return {endpoint,wires,apply};
}

test('consent applies to one request even when the same device reapplies between polls',async t=>{
  const {endpoint,wires,apply} = harness(t);
  await act(endpoint,'invite',{flow:1});
  const old = await apply(1);
  wires[0].close(1);
  const current = await apply(2);
  assert.notEqual(old.approvalId,current.approvalId);
  for (const action of ['accept','deny']) {
    await assert.rejects(act(endpoint,action,{...old,workspaces:['a']}),{code:'stale_revision'});
  }
  assert.equal(endpoint.peer,null);
  assert.equal((await inspect(endpoint)).pending.approvalId,current.approvalId);
  await act(endpoint,'accept',{...current,workspaces:[]});
  assert.deepEqual(endpoint.peer.workspaces,[]);
  assert.equal(wires[0].sent.find(row=>row.data.t === 'approved').link,2);
});

test('stale settings cannot reinstate revoked grants or manage a replacement peer',async t=>{
  const {endpoint,wires,apply} = harness(t);
  await act(endpoint,'invite',{flow:1});
  const first = await act(endpoint,'accept',{...await apply(1),workspaces:['a','b']});
  const revision = first.peer.revision;
  assert.notEqual(revision,endpoint.peer.association);
  const updated = await act(endpoint,'grants',{revision,workspaces:['b']});
  await assert.rejects(act(endpoint,'grants',{revision,workspaces:['a']}),{code:'stale_revision'});
  assert.deepEqual(endpoint.peer.workspaces,[workspaces[1]]);
  await act(endpoint,'unpair',{revision:updated.peer.revision});
  wires[0].close(1);
  await act(endpoint,'invite',{flow:2});
  const other = {...remote,id:'c'.repeat(64)};
  await act(endpoint,'accept',{...await apply(1,other),workspaces:[]});
  for (const action of ['grants','disconnect','unpair','retry']) {
    await assert.rejects(act(endpoint,action,{revision:updated.peer.revision,workspaces:['a']}),{code:'stale_revision'});
  }
  assert.equal(endpoint.peer.id,other.id);
  assert.deepEqual(endpoint.peer.workspaces,[]);
  assert.ok(endpoint.connected);
});

test('an old or reordered cancel cannot close a new flow or revive an abandoned one',async t=>{
  const {endpoint,wires} = harness(t);
  await act(endpoint,'discover',{flow:1});
  await act(endpoint,'invite',{flow:2});
  await act(endpoint,'cancel',{flow:1});
  assert.ok((await act(endpoint,'inspect',{flow:2})).invite);
  await assert.rejects(act(endpoint,'join',{flow:1}),{code:'invite_closed'});
  await assert.rejects(act(endpoint,'discover',{flow:1}),{code:'invite_closed'});
  await act(endpoint,'cancel',{flow:2});
  await act(endpoint,'cancel',{flow:3});
  await assert.rejects(act(endpoint,'invite',{flow:3}),{code:'invite_closed'});
  assert.ok(wires.every(w=>w.stopped));
});

test('cancelling during startup releases a late listener without starting discovery',async t=>{
  const ready = Promise.withResolvers();
  let stopped = false, browsed = false;
  const {endpoint} = harness(t,{wireFactory:()=>ready.promise,discovery:()=>{ browsed = true; }});
  const start = act(endpoint,'discover',{flow:1});
  await act(endpoint,'cancel',{flow:1});
  ready.resolve({shutdown(){ stopped = true; }});
  await assert.rejects(start,{code:'disconnected'});
  assert.ok(stopped);
  assert.equal(browsed,false);
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'rw-lan-pair-'));
  const endpoints = new Set(), discoveryPort = randomInt(44000, 49000);
  let time = Date.now();
  t.after(() => {
    for (const endpoint of endpoints) endpoint.stop();
    rmSync(dir,{recursive:true,force:true});
  });
  function launch(key,name) {
    const root = join(dir,key), inbox = [];
    const endpoint = new LanPairing({root,gateway,host:'127.0.0.1',discoveryPort,
      profile:deviceProfile(root,name), workspaces:()=>workspaces, now:()=>time,
      changed(){}, detached(){}, receive:payload=>inbox.push(payload)});
    endpoints.add(endpoint);
    endpoint.inbox = inbox;
    endpoint.start();
    return endpoint;
  }
  return {launch,rotate:()=>{time+=rotationMs;}};
}

test('discover, rotate, verify both proofs, approve scopes and reconnect persisted desktop peers',real,async t=>{
  const {launch,rotate} = setup(t);
  const host = launch('host','书房电脑'), other = launch('other','书房电脑'), client = launch('client','Laptop');
  const first = await act(host,'invite',{flow:1});
  assert.ok(first.invite?.qr?.length>20);
  assert.equal((await host.action({action:'inspect'},'unrelated-tab')).invite,undefined);
  assert.equal(host.status().invite,undefined);
  assert.equal(JSON.stringify(host.status()).includes(first.invite.code),false);
  rotate();
  const {invite} = await act(host,'invite',{flow:1});
  assert.ok(invite.code !== first.invite.code);
  assert.ok(JSON.stringify(invite.qr) !== JSON.stringify(first.invite.qr));
  await act(other,'invite',{flow:1});
  await act(client,'discover',{flow:1});
  await until(async()=> (await inspect(client)).discovered.length === 2,'discover two distinct computers with the same name');
  const id = host.local.id;
  const request = code=>act(client,'join',{flow:1,id,code});
  await request(invite.code.toLowerCase());
  await until(async()=> (await inspect(client)).error === 'invalid_code','case-sensitive proof');
  assert.equal((await inspect(host)).pending,undefined);
  await request(invite.code);
  await until(async()=> (await inspect(host)).pending?.id === client.local.id,'pending owner approval');
  assert.equal((await inspect(other)).pending,undefined);
  assert.throws(()=>client.send({t:'request'}),{code:'disconnected'});
  const {id:controller,approvalId} = (await inspect(host)).pending;
  await assert.rejects(act(host,'accept',{id:controller,approvalId,workspaces:['unknown']}),{code:'workspace_unavailable'});
  await act(host,'accept',{id:controller,approvalId,workspaces:['a']});
  await until(()=>client.connected && host.connected,'approved desktop pair');
  assert.deepEqual(client.status().peer.workspaces,workspaces.slice(0,1));
  assert.equal((await inspect(host)).invite,undefined);
  assert.equal(client.peer.role,'controller');
  assert.equal(host.peer.role,'host');
  rotate();
  host.send({t:'update',text:'a'.repeat(6000)});
  client.send({t:'ack'});
  await until(()=>client.inbox[0]?.text.length === 6000 && host.inbox[0]?.t === 'ack','paired bidirectional data after invite expiry');
  await act(host,'grants',{revision:host.status().peer.revision,workspaces:['b']});
  await until(()=>client.peer.workspaces[0].id === 'b','new grants propagated');
  await assert.rejects(act(client,'grants',{revision:client.status().peer.revision,workspaces:['a']}),{code:'invalid_request'});
  other.stop();
  host.stop();
  client.stop();
  const restarted = launch('host','书房电脑'), laptop = launch('client','Laptop');
  await until(()=>restarted.connected && laptop.connected,'simultaneous automatic reconnect');
  assert.equal(restarted.local.id,id);
  assert.deepEqual(laptop.peer.workspaces,workspaces.slice(1));
  await act(laptop,'disconnect',{revision:laptop.status().peer.revision});
  await until(()=>!restarted.connected && !laptop.connected,'pause connection');
  assert.equal(laptop.status().peer.state,'paused');
  await act(laptop,'retry',{revision:laptop.status().peer.revision});
  await until(()=>restarted.connected && laptop.connected,'manual retry');
  await act(restarted,'unpair',{revision:restarted.status().peer.revision});
  await until(()=>!laptop.peer && !restarted.peer,'remove both grants');
  assert.equal(deviceProfile(laptop.root).peer,null);
  assert.equal(deviceProfile(restarted.root).peer,null);
});
