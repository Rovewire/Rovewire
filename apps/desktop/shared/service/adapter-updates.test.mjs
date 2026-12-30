import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {AdapterUpdates, decodeIndex, rank, validVersion} from './adapter-updates.mjs';
import {readFileSync} from 'node:fs';
const indexName=process.arch==='arm64'?'index-arm64.json':'index.json';
const catalog=JSON.parse(readFileSync(new URL(process.arch==='arm64'?'../launcher/rules/arm64/catalog.json':'../launcher/rules/catalog.json',import.meta.url),'utf8'));
const builtin=catalog.catalog_version;
const {legacy,session_host}=JSON.parse(readFileSync(
  new URL('../../../../scripts/distribution/adapter-ids.json',import.meta.url),'utf8'));
const all=[...legacy,...session_host];

const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const keys=[publicKey.export({format:'pem',type:'spki'})];
const known=new Set(['pi','codex','dsh']);
const asset={version:'0.0.10.26.1225.1',notes:'修复连接',size_bytes:42,sha256:'a'.repeat(64)};
function index(pi=asset) {
  return signedIndex({pi,codex:asset,dsh:asset,unknown:{}});
}
function signedIndex(adapters) {
  const payload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters});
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
      return {adapter:process.execPath,adapter_version:asset.version};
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
  data.get('update-pi').current.payload+=' ';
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
    return {adapter:process.execPath,adapter_version:_params.asset.version};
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
    desktop:{async invoke(_method,{asset}){ return {adapter:process.execPath,adapter_version:asset.version}; }}};
  const payload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters:{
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

  const janPayload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters:{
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
    'https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/'+indexName);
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

function pairedAssets() {
  return Object.fromEntries(Object.entries(catalog.adapters).map(([id,{artifacts:[pin]}])=>[
    id,{version:builtin,notes:'Paired release',size_bytes:pin.size_bytes,sha256:pin.sha256},
  ]));
}

test('the packaged receipt covers every frozen pin and binds the exact envelope bytes',()=>{
  const {m,calls}=setup();
  const updates=new AdapterUpdates(m,new Set(all),keys,()=>assert.fail('unexpected network access'));
  const assets=pairedAssets();
  const index=signedIndex(assets)+'\n';
  const probe={bundled:true,index};
  assert.equal(updates.bundledInstall('pi',{bundled:false}),undefined);
  for (const [id,asset] of Object.entries(assets)) {
    const selection=updates.bundledInstall(id,probe,asset);
    assert.deepEqual(selection,{asset,receipt:JSON.parse(index),
      index_sha256:createHash('sha256').update(index).digest('hex')});
    assert.deepEqual(updates.decodeReceipt(id,selection.receipt).asset,asset);
  }
  assert.deepEqual(calls,[]);
  assert.equal(updates.installed.size,0);
  assert.equal(updates.catalog,undefined);
});

test('a bad packaged probe or an unpaired signed entry cannot select a local release',()=>{
  const {m}=setup();
  const updates=new AdapterUpdates(m,new Set(all),keys);
  const assets=pairedAssets(), index=signedIndex(assets);
  const bad=probe=>assert.throws(()=>updates.bundledInstall('pi',probe),{code:'invalid_index'});
  for (const probe of [undefined,{}, {bundled:false,index}, {bundled:true}, {bundled:true,index:{}},
    {bundled:true,index:'{'}, {bundled:true,index:index+' '.repeat(65536)},
    {bundled:true,index:index.replace('Paired','Edited')},
    {bundled:true,index:JSON.stringify({...JSON.parse(index),url:'other'})}]) bad(probe);
  const {dsh,...partial}=assets;
  for (const entries of [partial,{...assets,other:dsh},
    ...[{version:'0.0.0.0.0.1'},{version:asset.version},{size_bytes:dsh.size_bytes+1},
      {sha256:'0'.repeat(64)},{url:'other'},{notes:''}].map(change=>({...assets,dsh:{...dsh,...change}}))]) {
    bad({bundled:true,index:signedIndex(entries)});
  }
  const probe={bundled:true,index};
  for (const selected of [asset,{...assets.pi,size_bytes:1},{...assets.pi,sha256:'a'.repeat(64)}])
    assert.throws(()=>updates.bundledInstall('pi',probe,selected),{code:'invalid_index'});
  assert.throws(()=>updates.bundledInstall('../pi',probe),{code:'invalid_index'});
  updates.keys=[];
  bad(probe);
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

test('signed five-agent and fifteen-agent catalogs retain the same verification boundary',async()=>{
  const names=new Set(all);
  const {m}=setup();
  const bundle=ids=>signedIndex(Object.fromEntries(ids.map(id=>[id,asset])));
  const releases=new AdapterUpdates(m,names,keys,async()=>bundle(legacy));
  await releases.refresh();
  assert.deepEqual([...releases.catalog.keys()],legacy);
  await assert.rejects(releases.firstInstall('kilo'),/invalid_index/);
  releases.download=async()=>bundle(all);
  assert.deepEqual((await releases.firstInstall('kilo')).asset,asset);
  assert.deepEqual([...releases.catalog.keys()],all);
  for (const raw of [
    bundle(all).replace('kimi-code','other'),
    signedIndex({pi:asset,hermes:{...asset,sha256:'untrusted'}}),
    signedIndex({'qoder-cn':asset}),
  ]) {
    releases.download=async()=>raw;
    await releases.refresh();
    assert.equal(releases.catalog,undefined);
    assert.equal(releases.snapshot().invalid,true);
  }
});

test('only agents in the launcher catalog can fall back to its version without a receipt',()=>{
  const {m}=setup();
  const names=new Set(all);
  for (const id of names) m.connections[id]={adapter_version:builtin};
  for (const bundled of [undefined,legacy,all]) {
    const updates=new AdapterUpdates(m,names,keys,undefined,bundled);
    const expected=new Set(bundled??Object.keys(catalog.adapters));
    for (const id of names) {
      assert.equal(updates.current(id),builtin,id);
      assert.equal(updates.needsReceipt(id),!expected.has(id),id);
      if (expected.has(id)) {
        assert.equal(updates.selectedAsset(id),undefined,id);
        assert.equal(updates.previous(id,builtin),undefined,id);
      } else {
        assert.throws(()=>updates.selectedAsset(id),{code:'invalid_package'},id);
        assert.throws(()=>updates.previous(id,builtin),/invalid_index/,id);
      }
    }
  }
  const legacyBuild=new AdapterUpdates(m,names,keys,undefined,legacy);
  delete m.connections.pi.adapter_version;
  delete m.connections.zcode.adapter_version;
  assert.equal(legacyBuild.current('pi'),builtin);
  assert.equal(legacyBuild.current('zcode'),undefined);
  assert.throws(()=>legacyBuild.selectedAsset('zcode'),{code:'invalid_package'});
});

test('a separately installed baseline needs its exact signed release again after receipt loss',async t=>{
  const {m,data}=setup();
  const names=new Set(all);
  const open=()=>new AdapterUpdates(m,names,keys,undefined,legacy);
  const pinned={...asset,version:builtin};
  const receipt=JSON.parse(signedIndex({zcode:pinned}));
  const first=open();
  first.select('zcode',first.offlineInstall('zcode',receipt));
  m.connections.zcode={adapter_version:builtin};
  assert.deepEqual(open().selectedAsset('zcode'),pinned);
  data.delete('update-zcode');
  const updates=open();
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify(receipt)));
  assert.equal(updates.needsReceipt('zcode'),true);
  assert.throws(()=>updates.selectedAsset('zcode'),{code:'invalid_package'});
  await assert.rejects(updates.repairReceipt('zcode',{offline:true}),{code:'invalid_package'});
  for (const index of [JSON.parse(signedIndex({zcode:asset})),JSON.parse(signedIndex({pi:pinned})),
    {...receipt,payload:receipt.payload+' '}]) {
    await assert.rejects(updates.repairReceipt('zcode',{offline:true,index}),{code:'invalid_index'});
  }
  assert.deepEqual(await updates.repairReceipt('zcode',{offline:true,index:receipt}),{asset:pinned,receipt});
  assert.equal(fetch.mock.callCount(),0);
  const repaired=await updates.repairReceipt('zcode');
  assert.deepEqual(repaired,{asset:pinned,receipt});
  assert.equal(fetch.mock.callCount(),1);
  assert.equal(fetch.mock.calls[0].arguments[0],
    `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${builtin}/${indexName}`);
  assert.equal(data.has('update-zcode'),false);
  updates.select('zcode',repaired);
  assert.deepEqual(data.get('update-zcode'),{current:receipt,previous:null});
  const restored=open();
  assert.deepEqual(restored.selectedAsset('zcode'),pinned);
  assert.deepEqual(restored.previous('zcode',builtin),pinned);
  data.set('update-zcode',{current:{...receipt,payload:receipt.payload+' '},previous:receipt});
  const damaged=open();
  assert.equal(damaged.needsReceipt('zcode'),true);
  assert.deepEqual(await damaged.repairReceipt('zcode',{offline:true}),repaired);
  assert.equal(fetch.mock.callCount(),1);
});

test('a local builtin marker cannot create an unbundled selection, rollback or cache target',async()=>{
  const {m,data,calls}=setup();
  m.connections.kilo={adapter_version:builtin};
  const marker={builtin};
  data.set('update-kilo',{current:marker,previous:marker});
  const updates=new AdapterUpdates(m,new Set(all),keys,async()=>signedIndex({kilo:asset}),legacy);
  assert.equal(updates.needsReceipt('kilo'),true);
  assert.throws(()=>updates.select('kilo',{receipt:marker}),{code:'invalid_package'});
  await updates.refresh();
  await updates.install('kilo');
  assert.deepEqual(updates.selectedAsset('kilo'),asset);
  assert.equal(data.get('update-kilo').previous,null);
  assert.equal(updates.canRollback('kilo'),false);
  await assert.rejects(updates.rollback('kilo'),{code:'invalid_request'});
  assert.throws(()=>updates.previous('kilo',builtin),/invalid_index/);
  delete m.connections.kilo;
  m.desktop.supports=method=>method==='adapter.remove';
  m.desktop.invoke=async(method,params)=>{ calls.push([method,params]); return {removed:true}; };
  assert.deepEqual(await updates.remove('kilo',builtin),{cache:'retained',removed:1});
  assert.deepEqual(calls,[['adapter.install','kilo',asset.version],['adapter.remove',{agent_id:'kilo',asset}]]);
});

test('update all stages one archive at a time and rejects a mismatched launcher version',async()=>{
  const {updates,m,data}=setup();
  await updates.refresh();
  const release=Promise.withResolvers();
  const calls=[];
  m.desktop.invoke=async(method,{agent_id,asset})=>{
    assert.equal(method,'adapter.install');
    calls.push(agent_id);
    if (agent_id==='pi') {
      await release.promise;
      return {adapter:process.execPath,adapter_version:'0.0.1'};
    }
    return {adapter:process.execPath,adapter_version:asset.version};
  };
  const pending=updates.install('all');
  assert.deepEqual(calls,['pi']);
  assert.equal(updates.jobs.size,1);
  release.resolve();
  await pending;
  assert.deepEqual(calls,['pi','codex']);
  assert.equal(updates.failures.get('pi'),'invalid_package');
  assert.equal(data.has('update-pi'),false);
  assert.equal(updates.current('codex'),asset.version);
});

test('rollback verifies the last committed selection without downloading or restarting any host',async()=>{
  const {m,data}=setup();
  const v1={...asset,version:'1.0.0.26.1225.1'};
  const v2={...asset,version:'2.0.0.26.1225.1',sha256:'b'.repeat(64)};
  const v3={...asset,version:'3.0.0.26.1225.1',sha256:'c'.repeat(64)};
  m.connections.pi.adapter_version=v1.version;
  data.set('update-pi',JSON.parse(index(v1)));
  const updates=new AdapterUpdates(m,known,keys);
  for (const next of [v2,v3]) {
    updates.download=async()=>index(next);
    await updates.refresh();
    await updates.install('pi');
    assert.equal(updates.snapshot().rows[0].rollback,v1.version);
  }
  m.connections.pi.adapter_version=v3.version;
  const original=m.live.get('pi');
  const offline=new AdapterUpdates(m,known,keys,()=>assert.fail('offline rollback downloaded an index'));
  const pair=data.get('update-pi');
  assert.equal(data.has('running-pi'),false);
  data.set('update-pi',{...pair,previous:{...pair.previous,payload:pair.previous.payload+' '}});
  await assert.rejects(offline.rollback('pi'),{code:'invalid_package'});
  assert.equal(offline.current('pi'),v3.version);
  data.set('update-pi',pair);
  m.jobs.set('pi',{});
  await assert.rejects(offline.rollback('pi'),{code:'session_busy'});
  m.jobs.clear();
  let invalid=true;
  m.desktop.invoke=async(method,params)=>{
    assert.equal(method,'adapter.verify');
    assert.deepEqual(params,{agent_id:'pi',asset:v1});
    return {adapter:process.execPath,adapter_version:invalid?v2.version:v1.version};
  };
  await assert.rejects(offline.rollback('pi'),{code:'invalid_package'});
  assert.equal(offline.current('pi'),v3.version);
  invalid=false;
  await offline.rollback('pi');
  assert.equal(m.live.get('pi'),original);
  assert.equal(offline.snapshot().rows[0].active,v3.version);
  assert.equal(offline.current('pi'),v1.version);
  assert.deepEqual(offline.previous('pi',v3.version),v3);
  const reopened=new AdapterUpdates(m,known,keys);
  assert.equal(reopened.current('pi'),v1.version);
  assert.deepEqual(reopened.previous('pi',v3.version),v3);
  assert.equal(reopened.current('codex'),'0.0.1');
  await assert.rejects(reopened.rollback('pi'),{code:'invalid_request'});
});

test('an offline bundled selection can be restored only through the built-in catalog',async()=>{
  const {updates,m}=setup();
  m.connections.pi.adapter_version=builtin;
  await updates.refresh();
  await updates.install('pi');
  assert.equal(updates.current('pi'),asset.version);
  m.desktop.invoke=async(method,params)=>{
    assert.equal(method,'adapter.verify');
    assert.deepEqual(params,{agent_id:'pi'});
    return {adapter:process.execPath,adapter_version:builtin};
  };
  await updates.rollback('pi');
  assert.equal(new AdapterUpdates(m,known,keys).current('pi'),builtin);
});

test('legacy rollback migrates both receipts atomically and a failed write survives restart and retry',async()=>{
  const {m,data}=setup();
  const old={...asset,version:'1.0.0.26.1225.1'};
  const active={...asset,version:'2.0.0.26.1225.1',sha256:'b'.repeat(64)};
  const selected=JSON.parse(index(active)),fallback=JSON.parse(index(old));
  m.connections.pi.adapter_version=active.version;
  data.set('update-pi',selected);
  data.set('running-pi',fallback);
  const writes=[];
  let fail=true;
  m.save=(name,value)=>{
    writes.push(name);
    if (fail) throw Object.assign(Error(),{code:'installation_io'});
    data.set(name,value);
  };
  m.desktop.invoke=async(method,params)=>{
    assert.equal(method,'adapter.verify');
    assert.deepEqual(params,{agent_id:'pi',asset:old});
    return {adapter:process.execPath,adapter_version:old.version};
  };
  const updates=new AdapterUpdates(m,known,keys);
  assert.deepEqual(writes,[]);
  await assert.rejects(updates.rollback('pi'),{code:'installation_io'});
  assert.deepEqual(writes,['update-pi']);
  assert.equal(updates.current('pi'),active.version);
  assert.equal(updates.snapshot().rows[0].rollback,old.version);
  assert.deepEqual(data.get('update-pi'),selected);
  assert.deepEqual(data.get('running-pi'),fallback);
  fail=false;
  const retry=new AdapterUpdates(m,known,keys);
  await retry.rollback('pi');
  assert.deepEqual(writes,['update-pi','update-pi']);
  assert.deepEqual(data.get('update-pi'),{current:fallback,previous:selected});
  assert.deepEqual(data.get('running-pi'),fallback);
  const reopened=new AdapterUpdates(m,known,keys);
  assert.equal(reopened.current('pi'),old.version);
  assert.deepEqual(reopened.previous('pi',active.version),active);
  assert.equal(reopened.canRollback('pi'),false);
  reopened.forget('pi');
  assert.deepEqual(data.get('update-pi'),{current:null,previous:null});
  assert.equal(new AdapterUpdates(m,known,keys).prior.has('pi'),false);
});

test('failed rotation of a paired selection keeps the prior release available for rollback',async()=>{
  const {m,data}=setup();
  const prior={...asset,version:'1.0.0.26.1225.1'};
  const current={...asset,version:'2.0.0.26.1225.1',sha256:'b'.repeat(64)};
  const next=index({...asset,version:'3.0.0.26.1225.1',sha256:'c'.repeat(64)});
  const pair={current:JSON.parse(index(current)),previous:JSON.parse(index(prior))};
  data.set('update-pi',pair);
  m.connections.pi.adapter_version=current.version;
  const updates=new AdapterUpdates(m,known,keys,async()=>next);
  await updates.refresh();
  const save=m.save;
  m.save=()=>{ throw Object.assign(Error(),{code:'installation_io'}); };
  await updates.install('pi');
  assert.equal(updates.failures.get('pi'),'installation_io');
  assert.equal(updates.current('pi'),current.version);
  assert.deepEqual(updates.previous('pi',prior.version),prior);
  assert.deepEqual(data.get('update-pi'),pair);
  m.save=save;
  await updates.install('pi');
  assert.deepEqual(data.get('update-pi'),{current:JSON.parse(next),previous:pair.current});
  assert.equal(updates.snapshot().rows[0].rollback,current.version);
});

test('removal uses only verified receipts and does not restore a host on cache failure',async()=>{
  const {updates,m,calls,data}=setup();
  const previous={...asset,version:'0.0.9.26.1225.1',sha256:'b'.repeat(64)};
  m.connections.pi.adapter_version=previous.version;
  data.set('update-pi',{current:JSON.parse(index(asset)),previous:JSON.parse(index(previous))});
  const recovered=new AdapterUpdates(m,known,keys);
  m.desktop.supports=method=>method==='adapter.remove';
  m.desktop.invoke=async(method,args)=>{
    calls.push([method,args.agent_id,args.asset.sha256]);
    if (args.asset.version===previous.version) throw Error('changed file');
    return {removed:true};
  };
  await assert.rejects(recovered.remove('pi',previous.version),{code:'session_busy'});
  delete m.connections.pi;
  await assert.rejects(recovered.remove('pi',previous.version),{code:'session_busy'});
  assert.deepEqual(calls,[]);
  m.live.delete('pi');
  assert.deepEqual(await recovered.remove('pi',previous.version),{cache:'retained',removed:1});
  assert.deepEqual(calls,[['adapter.remove','pi',asset.sha256],['adapter.remove','pi',previous.sha256]]);
  assert.deepEqual(data.get('update-pi'),{current:null,previous:null});
  assert.equal(recovered.current('pi'),undefined);
  assert.equal(updates.current('pi'),undefined);
});

test('older launchers and missing receipts leave package files untouched',async()=>{
  const {updates,m,calls}=setup();
  m.live.clear();
  delete m.connections.pi;
  assert.deepEqual(await updates.remove('pi',builtin),{cache:'unsupported'});
  m.desktop.supports=()=>true;
  delete m.connections.codex;
  assert.deepEqual(await updates.remove('codex',asset.version),{cache:'retained',removed:0});
  assert.deepEqual(calls,[]);
});

test('receipt repair verifies the selected release tag and leaves the latest offer intact',async t=>{
  const {m,data}=setup();
  m.connections.pi.adapter_version=asset.version;
  const newer={...asset,version:'2.0.0.26.1225.1',sha256:'b'.repeat(64)};
  let raw=index(newer);
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(raw));
  const updates=new AdapterUpdates(m,known,keys);
  await updates.refresh();
  await assert.rejects(updates.repairReceipt('pi',{offline:true}),{code:'invalid_package'});
  assert.equal(fetch.mock.calls.length,1);
  for (raw of [index(newer),index().replace('修复','篡改'),signedIndex({dsh:asset}),'{']) {
    await assert.rejects(updates.repairReceipt('pi'),{code:'invalid_index'});
  }
  raw=index();
  assert.deepEqual(await updates.repairReceipt('pi'),{asset,receipt:JSON.parse(raw)});
  for (const call of fetch.mock.calls.slice(1))
    assert.equal(call.arguments[0],`https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${asset.version}/${indexName}`);
  assert.deepEqual(updates.catalog.get('pi'),newer);
  assert.equal(updates.snapshot().rows[0].available,true);
  assert.equal(data.has('update-pi'),false);
  assert.equal(updates.installed.has('pi'),false);
});

test('offline repair can reuse the signed active receipt if the staged receipt is corrupt',async()=>{
  const {m,data}=setup();
  m.connections.pi.adapter_version=asset.version;
  const previous=JSON.parse(index());
  data.set('update-pi',{current:{...previous,payload:previous.payload+' '},previous});
  const updates=new AdapterUpdates(m,known,keys,()=>assert.fail('offline repair requested a release'));
  assert.equal(updates.needsReceipt('pi'),true);
  assert.deepEqual(await updates.repairReceipt('pi',{offline:true}),{asset,receipt:previous});
  m.connections.pi.adapter_version='2.0.0.26.1225.1';
  await assert.rejects(updates.repairReceipt('pi',{offline:true}),{code:'invalid_package'});
});

test('a failed receipt clear after removal cannot leave an installed or updatable selection',async()=>{
  const {m,data,calls}=setup();
  m.connections.pi.adapter_version=asset.version;
  const pair={current:JSON.parse(index()),previous:{builtin}};
  data.set('update-pi',pair);
  const updates=new AdapterUpdates(m,known,keys,async()=>index({...asset,version:'2.0.0.26.1225.1'}));
  await updates.refresh();
  updates.failures.set('pi','installation_io');
  m.live.delete('pi');
  delete m.connections.pi;
  m.save=()=>{ throw Object.assign(Error(),{code:'EACCES'}); };
  m.desktop.supports=()=>true;
  m.desktop.invoke=async method=>{ calls.push(method); return {removed:true}; };
  assert.deepEqual(await updates.remove('pi',asset.version),{cache:'retained',removed:0});
  assert.deepEqual(data.get('update-pi'),pair);
  for (const map of [updates.installed,updates.prior,updates.failures]) assert.equal(map.has('pi'),false);
  assert.equal(updates.current('pi'),undefined);
  assert.equal(updates.snapshot().rows[0].available,false);
  await updates.install('pi');
  assert.deepEqual(calls,[]);
  assert.equal(new AdapterUpdates(m,known,keys).current('pi'),undefined);
});
