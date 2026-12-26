import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LanPairing } from './lan-pairing.mjs';
import { deviceProfile, rotationMs } from './lan-trust.mjs';
import { waitFor } from './wait-for.mjs';

const gateway = process.env.ROVEWIRE_GATEWAY_BIN;
const real = {skip: !gateway && 'Set ROVEWIRE_GATEWAY_BIN to test two real QUIC endpoints', timeout:60_000};
const workspaces = [{id:'a',name:'Rovewire'},{id:'b',name:'Notes'}];
const act = (endpoint,action,fields) => endpoint.action({action,...fields},'settings');
const inspect = endpoint => act(endpoint,'inspect');
async function until(condition, step) {
  assert.ok(await waitFor(condition,10_000),step);
}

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
  const first = await act(host,'invite');
  assert.ok(first.invite?.qr?.length>20);
  assert.equal((await host.action({action:'inspect'},'unrelated-tab')).invite,undefined);
  assert.equal(host.status().invite,undefined);
  assert.equal(JSON.stringify(host.status()).includes(first.invite.code),false);
  rotate();
  const {invite} = await act(host,'invite');
  assert.ok(invite.code !== first.invite.code);
  assert.ok(JSON.stringify(invite.qr) !== JSON.stringify(first.invite.qr));
  await act(other,'invite');
  await act(client,'discover');
  await until(async()=> (await inspect(client)).discovered.length === 2,'discover two distinct computers with the same name');
  const id = host.local.id;
  const request = code=>act(client,'join',{id,code});
  await request(invite.code.toLowerCase());
  await until(async()=> (await inspect(client)).error === 'invalid_code','case-sensitive proof');
  assert.equal((await inspect(host)).pending,undefined);
  await request(invite.code);
  await until(async()=> (await inspect(host)).pending?.id === client.local.id,'pending owner approval');
  assert.equal((await inspect(other)).pending,undefined);
  assert.throws(()=>client.send({t:'request'}),{code:'disconnected'});
  await assert.rejects(act(host,'accept',{id:client.local.id,workspaces:['unknown']}),{code:'workspace_unavailable'});
  await act(host,'accept',{id:client.local.id,workspaces:['a']});
  await until(()=>client.connected && host.connected,'approved desktop pair');
  assert.deepEqual(client.status().peer.workspaces,workspaces.slice(0,1));
  assert.equal((await inspect(host)).invite,undefined);
  assert.equal(client.peer.role,'controller');
  assert.equal(host.peer.role,'host');
  rotate();
  host.send({t:'update',text:'a'.repeat(6000)});
  client.send({t:'ack'});
  await until(()=>client.inbox[0]?.text.length === 6000 && host.inbox[0]?.t === 'ack','paired bidirectional data after invite expiry');
  await act(host,'grants',{workspaces:['b']});
  await until(()=>client.peer.workspaces[0].id === 'b','new grants propagated');
  await assert.rejects(act(client,'grants',{workspaces:['a']}),{code:'invalid_request'});
  other.stop();
  host.stop();
  client.stop();
  const restarted = launch('host','书房电脑'), laptop = launch('client','Laptop');
  await until(()=>restarted.connected && laptop.connected,'simultaneous automatic reconnect');
  assert.equal(restarted.local.id,id);
  assert.deepEqual(laptop.peer.workspaces,workspaces.slice(1));
  await act(laptop,'disconnect');
  await until(()=>!restarted.connected && !laptop.connected,'pause connection');
  assert.equal(laptop.status().peer.state,'paused');
  await act(laptop,'retry');
  await until(()=>restarted.connected && laptop.connected,'manual retry');
  await act(restarted,'unpair');
  await until(()=>!laptop.peer && !restarted.peer,'remove both grants');
  assert.equal(deviceProfile(laptop.root).peer,null);
  assert.equal(deviceProfile(restarted.root).peer,null);
});
