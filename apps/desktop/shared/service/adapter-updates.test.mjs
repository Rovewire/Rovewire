import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {AdapterUpdates, decodeIndex, rank, validVersion} from './adapter-updates.mjs';
import {readFileSync} from 'node:fs';
const builtin=JSON.parse(readFileSync(new URL('../launcher/rules/catalog.json',import.meta.url),'utf8')).catalog_version;

const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const keys=[publicKey.export({format:'pem',type:'spki'})];
const known=new Set(['pi','codex','dsh']);
const asset={version:'0.0.10.26.1225.1',notes:'修复连接',size_bytes:42,sha256:'a'.repeat(64)};
function index(pi=asset) {
  const payload=JSON.stringify({format:'rovewire-windows-x64-r3-v1',
    adapters:{pi,codex:asset,dsh:asset,unknown:{}}});
  return JSON.stringify({payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')});
}
function setup() {
  const data=new Map(), calls=[];
  const m={jobs:new Map(),live:new Map([['pi',{host_ref:'running'}]]),
    connections:{pi:{adapter_version:'0.0.1'},codex:{adapter_version:'0.0.1'}},
    read:id=>data.get(id),save:(id,value)=>data.set(id,value),changed(){},
    desktop:{async invoke(method,{agent_id,asset},{progress}) {
      calls.push([method,agent_id,asset.version]);
      progress({received:21,total:42});
      if (m.fail===agent_id) throw Object.assign(Error(),{code:'invalid_package'});
    }}};
  const updates=new AdapterUpdates(m,known,keys,async()=>index());
  return {updates,m,calls,data};
}

test('signed discovery is passive, hides unknown agents and isolates failures and active sessions',async()=>{
  const {updates,m,calls,data}=setup();
  await updates.refresh();
  assert.deepEqual(updates.snapshot().rows.map(r=>[r.id,r.available]),[['pi',true],['codex',true],['dsh',false]]);
  await updates.install('unknown');
  assert.deepEqual(calls,[]);
  m.fail='pi';
  await updates.install('all');
  assert.equal(calls.length,2);
  assert.equal(updates.current('pi'),'0.0.1');
  assert.equal(updates.snapshot().rows[0].error,'invalid_package');
  assert.equal(updates.current('codex'),'0.0.10.26.1225.1');
  m.fail=null;
  await updates.install('pi');
  assert.equal(updates.current('pi'),'0.0.10.26.1225.1');
  assert.equal(m.live.get('pi').host_ref,'running');
  assert.equal(updates.snapshot().rows[0].active,'0.0.1');
  const restart=new AdapterUpdates(m,known,keys,async()=>index({...asset,version:'0.0.9.26.1225.1'}));
  await restart.refresh();
  assert.equal(restart.current('pi'),'0.0.10.26.1225.1');
  assert.equal(restart.snapshot().rows[0].available,false);
  data.get('update-pi').payload+=' ';
  assert.equal(new AdapterUpdates(m,known,keys).installed.has('pi'),false);
});

test('offline, invalid signature, invalid metadata and absent pins cannot authorize an install',async()=>{
  const {updates,m,calls}=setup();
  for (const raw of [index().replace('修复','替换'),index({...asset,sha256:'../'}),'{}','{']) {
    updates.download=async()=>raw;
    await updates.refresh();
    assert.ok(updates.snapshot().builtin && updates.snapshot().invalid);
    await updates.install('all');
  }
  updates.download=async()=>{throw Error('offline')};
  await updates.refresh();
  assert.equal(updates.snapshot().invalid,false);
  await new AdapterUpdates(m,known,[],async()=>calls.push('fetch')).refresh();
  assert.deepEqual(calls,[]);
});

test('parallel clicks cannot commit two releases or change the receipt during download',async()=>{
  const {updates,m}=setup();
  await updates.refresh();
  const gate=Promise.withResolvers();
  let count=0;
  m.desktop.invoke=async(_method,_params,{progress})=>{
    count++;
    progress({received:1,total:4});
    await gate.promise;
  };
  const pending=updates.install('pi');
  assert.equal(updates.snapshot().rows[0].percent,25);
  await updates.install('pi');
  updates.download=async()=>'{}';
  await updates.refresh();
  gate.resolve();
  await pending;
  assert.equal(count,1);
  assert.equal(new AdapterUpdates(m,known,keys).current('pi'),'0.0.10.26.1225.1');
});

test('initial install reports a six-part connection version, updates, and rejects the baseline as a receipt',async()=>{
  const data=new Map();
  const m={jobs:new Map(),live:new Map(),
    connections:{pi:{adapter_version:'0.0.1.26.1224.1'},codex:{adapter_version:'0.0.1.26.1224.1'}},
    read:id=>data.get(id) ?? null,save:(id,value)=>data.set(id,value),changed(){},
    desktop:{async invoke(){}}};
  const payload=JSON.stringify({format:'rovewire-windows-x64-r3-v1',adapters:{
    pi:{version:'0.0.1.26.1225.1',notes:'修复连接',size_bytes:42,sha256:'a'.repeat(64)},
    codex:{version:'0.0.1.26.1224.1',notes:'保持版本',size_bytes:42,sha256:'b'.repeat(64)},
  }});
  const signed=JSON.stringify({payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')});
  const updates=new AdapterUpdates(m,known,keys,async()=>signed);
  await updates.refresh();
  assert.equal(updates.current('pi'),'0.0.1.26.1224.1');
  assert.equal(updates.current('codex'),'0.0.1.26.1224.1');
  assert.equal(updates.current('dsh'),undefined);
  const rows=updates.snapshot().rows;
  const pi=rows.find(row=>row.id==='pi');
  const codex=rows.find(row=>row.id==='codex');
  assert.equal(pi.current,'0.0.1.26.1224.1');
  assert.equal(pi.available,true);
  assert.equal(codex.current,'0.0.1.26.1224.1');
  assert.equal(codex.available,false);
  assert.equal(updates.previous('pi',builtin),undefined);
  await updates.install('pi');
  assert.equal(updates.current('pi'),'0.0.1.26.1225.1');
  assert.equal(updates.snapshot().rows.find(row=>row.id==='pi').available,false);
  assert.equal(updates.current('codex'),'0.0.1.26.1224.1');

  const janPayload=JSON.stringify({format:'rovewire-windows-x64-r3-v1',adapters:{
    pi:{version:'0.0.1.26.0105.1',notes:'年初版本',size_bytes:42,sha256:'c'.repeat(64)},
  }});
  const decoded=decodeIndex({payload:janPayload,signature:sign(null,Buffer.from(janPayload),privateKey).toString('base64')},keys,known);
  assert.equal(decoded.get('pi').version,'0.0.1.26.0105.1');
});

test('version validation and ranking cover one to six numeric segments',()=>{
  for (const version of ['0.0.1','0.0.1.26.1224.1','1','1.2.3.4.5.6']) assert.equal(validVersion.test(version),true,version);
  for (const version of ['0.0.1.26.1224.1.1','1234567.0.1','0.0.1-beta','']) assert.equal(validVersion.test(version),false,version);
  const ordered=['0.0.1','0.0.1.26.1224.1','0.0.1.26.1224.2','0.0.1.26.1224.10','0.0.1.26.1225.1','0.0.2'];
  for (let i=1;i<ordered.length;i++) assert.ok(rank(ordered[i-1])<rank(ordered[i]),ordered[i-1]+' < '+ordered[i]);
  assert.equal(rank('0.0.1'),rank('0.0.1.0.0.0'));
});

test('latest signed release is cleared on offline or invalid version responses',async t=>{
  const {m,calls}=setup();
  let reply=index();
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(reply,{status:reply?200:404}));
  const updates=new AdapterUpdates(m,known,keys);
  await updates.refresh();
  assert.equal(fetch.mock.calls[0].arguments[0],
    'https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/index.json');
  assert.ok(updates.snapshot().rows[0].available);
  reply=null;
  await updates.refresh();
  assert.ok(updates.snapshot().offline);
  await updates.install('all');
  for (const version of ['1.2.3','1.2.3.4.5.6.7','0.0.1.26.1234567.1','../1']) {
    reply=index({...asset,version});
    await updates.refresh();
    assert.ok(updates.snapshot().invalid);
    await updates.install('all');
  }
  assert.deepEqual(calls,[]);
});

test('first installs share an in-flight signed offer without requiring an installed adapter',async()=>{
  const {updates}=setup();
  const gate=Promise.withResolvers();
  let requests=0;
  updates.download=()=>{ requests++; return gate.promise; };
  const startup=updates.refresh();
  const first=updates.firstInstall('dsh');
  assert.equal(updates.current('dsh'),undefined);
  gate.resolve(index());
  await startup;
  const selected=await first;
  assert.equal(requests,1);
  assert.deepEqual(selected.asset,asset);
  assert.deepEqual(decodeIndex(selected.receipt,keys,known).get('dsh'),asset);
  updates.download=async()=>index({...asset,version:'0.0.0.0.0.1'});
  await assert.rejects(updates.firstInstall('pi'),/invalid_index/);
  await assert.rejects(updates.firstInstall('unknown'),/invalid_index/);
});
