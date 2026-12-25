import test from 'node:test';
import {generateKeyPairSync,sign} from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layout, atomicJson } from './layout.mjs';

function scratch(prefix) {
  // On Windows os.tmpdir() may sit inside the user profile, which directory() rejects.
  const base = process.platform === 'win32'
    ? (process.env.RUNNER_TEMP || join(process.env.PUBLIC || tmpdir(), 'RovewireTests'))
    : tmpdir();
  mkdirSync(base,{recursive:true});
  return realpathSync.native(mkdtempSync(join(base,prefix)));
}
const root=scratch('rw-connections-');
mkdirSync(join(root,'config'));
Object.assign(layout,{root,settingsFile:join(root,'config/settings.json')});
const {ManagedConnections}=await import('./hosts.mjs');
const {settings}=await import('./workspaces.mjs');
const builtinVersion=JSON.parse(readFileSync(new URL('../launcher/rules/catalog.json',import.meta.url),'utf8')).catalog_version;
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('single selection, scoped hot grants, failed B, busy cancellation and crash recovery',async()=>{
  const rows=['a','b','c'].map(id=>({installation_id:id,agent_id:id==='c'?'pi':'dsh',
    entry_path:process.execPath,kind:'native',presence:'present'}));
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const payload=JSON.stringify({format:'rovewire-windows-x64-r3-v1',adapters:{
    pi:{version:'0.0.2.26.1225.1',size_bytes:8,notes:'Update',sha256:'c'.repeat(64)},
    dsh:{version:'0.0.2.26.1225.1',size_bytes:8,notes:'修复',sha256:'b'.repeat(64)}}});
  const signed=JSON.stringify({payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')});
  const trust=manager=>{
    manager.updates.keys=[publicKey.export({format:'pem',type:'spki'})];
    manager.updates.download=async()=>signed;
  };
  let slots={}, generation=0, failB=false, busy=false, waiting, fault, downloaded=false;
  const options={dir:root,identity:'1'.repeat(64),busy:()=>busy,
    changed:()=>{if(manager.jobs.get('dsh')?.phase==='wait_confirmation') waiting.resolve();},
    desktop:{async invoke(method,params,{progress}={}) {
      if (method==='discovery.scan') return structuredClone(rows);
      if (method==='picker.workspace') return {path:root};
      if (method==='picker.adapter') return {selected:true};
      if (method==='adapter.verify'&&!downloaded) throw Object.assign(Error(),{code:'not_installed'});
      if (method==='adapter.install') {
        if (!params.offline) {
          assert.equal(params.asset.version,'0.0.2.26.1225.1');
          assert.equal(params.asset.sha256,(params.agent_id==='pi'?'c':'b').repeat(64));
        }
        progress({received:4,total:8});
        if (fault) throw Object.assign(Error(),{code:fault});
        downloaded=true;
      }
      return {adapter:process.execPath,adapter_version:params.asset?.version??builtinVersion};
    }},
    async command({op,agent_id:agent,launch,...args}) {
      const slot=slots[agent];
      if (op==='host.status') return slot??{state:'stopped'};
      if (op==='host.register') {
        assert.equal(slot,undefined);
        if (failB && launch.installation_id==='b') throw Object.assign(Error(),{code:'bad_ready'});
        return slots[agent]={host_ref:agent+'-'+(++generation),generation,state:'connected',
          installation_id:launch.installation_id,chat_ready:!!launch.workspaces.length,grants_revision:0};
      }
      assert.equal(slot.generation,args.generation);
      assert.equal(slot.host_ref,args.host_ref);
      if (op==='host.drain') return slots[agent]={...slot,state:'draining'};
      if (op==='host.unregister') {
        assert.equal(slot.state,'draining');
        delete slots[agent];
        return {state:'stopped'};
      }
      if(op==='host.inventory')return {roots:[]};
      assert.equal(op,'host.update_grants');
      assert.equal(args.expected_grants_revision,0);
      assert.deepEqual(args.workspaces[0].write,[options.identity]);
      return slots[agent]={...slot,chat_ready:true,grants_revision:args.grants_revision};
    }};
  let manager=new ManagedConnections(options);
  const act=(action,id)=>manager.action({action,id});
  await manager.scan();
  assert.equal(manager.snapshot().showOnboarding,true);
  await act('ignore','a');
  await manager.scan();
  assert.equal(manager.snapshot().installations[0].ignored,true);
  await act('restore','a');
  trust(manager);
  manager.updates.download=async()=>{throw Error('offline')};
  await assert.rejects(act('connect','a'),{code:'download_failed'});
  manager.updates.download=async()=>signed.replace('Update','tampered');
  await assert.rejects(act('connect','a'),{code:'invalid_index'});
  assert.deepEqual(slots,{});
  trust(manager);
  for (fault of ['download_failed','invalid_package']) {
    await assert.rejects(act('connect','a'),{code:fault});
    assert.deepEqual(manager.connections,{});
    assert.equal(manager.read('update-dsh',null),null);
  }
  fault=null;
  await act('offline','a');
  assert.equal(manager.snapshot().showOnboarding,false);
  assert.equal(slots.dsh.chat_ready,false);
  await manager.workspace('dsh');
  assert.equal(slots.dsh.chat_ready,true);
  downloaded=false;
  await act('connect','c');
  assert.equal(manager.connections.pi.adapter_version,'0.0.2.26.1225.1');
  assert.equal(manager.read('update-pi',null).payload,payload);
  const other=slots.pi;
  assert.equal(other.chat_ready,true);
  busy=true;
  waiting=Promise.withResolvers();
  const switching=act('connect','b');
  await waiting.promise;
  await act('cancel','b');
  await assert.rejects(switching,{code:'cancelled'});
  assert.equal(slots.dsh.installation_id,'a');
  busy=false;
  failB=true;
  await assert.rejects(act('connect','b'),{code:'bad_ready'});
  assert.equal(slots.dsh.installation_id,'a');
  failB=false;
  for (const id of ['b','a']) {
    await act('connect',id);
    assert.equal(slots.dsh.installation_id,id);
    assert.equal(slots.pi,other);
    assert.equal(manager.connections.dsh.installation_id,id);
  }
  const before=slots.dsh;
  const grants=structuredClone(manager.directories);
  busy=true;
  trust(manager);
  await act('check-updates');
  await act('update','dsh');
  assert.equal(manager.updates.current('dsh'),'0.0.2.26.1225.1');
  assert.equal(slots.dsh,before);
  assert.equal(manager.connections.dsh.adapter_version,builtinVersion);
  assert.deepEqual(manager.directories,grants);
  busy=false;
  slots={};
  atomicJson(join(root,'config/switches.json'),{schema_version:1,switches:{dsh:{from:'a',to:'b',phase:'release'}}});
  manager=new ManagedConnections(options);
  const Updates=manager.updates.constructor;
  manager.updates=new Updates(manager,manager.updates.known,[publicKey.export({format:'pem',type:'spki'})]);
  await manager.recover();
  assert.equal(manager.connections.dsh.adapter_version,'0.0.2.26.1225.1');
  assert.deepEqual(manager.directories,grants);
  assert.equal(slots.dsh.installation_id,'a');
  assert.equal(slots.dsh.chat_ready,true);
  assert.equal(slots.pi.installation_id,'c');
  assert.deepEqual(manager.journal,{});
  await act('later');
  assert.equal(settings().onboarding_completed,true);
  for (const name of ['connections','installations','switches','settings'])
    assert.equal(JSON.parse(readFileSync(join(root,'config',name+'.json'))).schema_version,1);
});

test('private inventory, opt-in sync, alias deduplication, late join, additive refresh and revoke',async()=>{
  const data=scratch('rw-managed-');
  try{
    mkdirSync(join(data,'config'));
    const project=join(data,'work'),alias=join(data,'alias'),other=join(data,'other');
    for(const p of [project,other,join(data,'.codex')])mkdirSync(p);
    symlinkSync(project,alias,'junction');
    const file=join(root,'config/settings.json');
    atomicJson(file,{schema_version:1,roots:[],scopes:{}});
    let found=[{path:project,count:2},{path:alias,count:1},{path:join(data,'.codex'),count:8}];
    const rows=['dsh','pi','codex'].map(agent_id=>({agent_id,installation_id:agent_id,entry_path:process.execPath}));
    const snapshots=new Map();
    let pick=other;
    const manager=new ManagedConnections({dir:data,identity:'a'.repeat(64),changed(){},busy:()=>false,
      desktop:{invoke(method){
        if(method==='discovery.scan')return rows;
        if(method==='picker.workspace')return {path:pick};
        return {adapter:process.execPath};
      }},
      command({op,agent_id:id,launch,workspaces,grants_revision}){
        if(op==='host.status')return {state:'stopped'};
        if(op==='host.inventory')return {roots:found};
        assert.ok(['host.register','host.update_grants'].includes(op));
        snapshots.set(id,launch?.workspaces??workspaces);
        return {installation_id:id,state:'connected',generation:1,host_ref:id,grants_revision:grants_revision??0};
      }});
    const act=(action,id)=>manager.action({action,id});
    await manager.scan();
    await act('connect','dsh');
    assert.deepEqual(manager.snapshot().directories,[]);
    assert.deepEqual(manager.snapshot().installations[0].counts,{workspaces:1,sessions:3});
    assert.ok(!JSON.stringify(manager.snapshot()).includes(project));
    await act('sync','dsh');
    const id=manager.grants()[0].workspace_id;
    await act('connect','pi');
    assert.deepEqual(snapshots.get('pi'),snapshots.get('dsh'));
    found=[];
    await act('sync','dsh');
    assert.equal(manager.grants()[0].workspace_id,id);
    await act('workspace');
    await act('connect','codex');
    pick=alias;
    await act('workspace');
    for(const grants of snapshots.values())assert.deepEqual(grants,manager.grants());
    assert.equal(manager.grants().length,2);
    await act('remove',id);
    assert.ok(existsSync(project));
    for(const grants of snapshots.values())assert.deepEqual(grants.map(g=>g.path),[other]);
    await act('remove',manager.grants()[0].workspace_id);
    assert.deepEqual(settings().directories,[]);
    for(const grants of snapshots.values())assert.deepEqual(grants,[]);
    for(pick of [join(data,'.codex'),'/','/etc'])await assert.rejects(act('workspace'),{code:'workspace_unavailable'});
  }finally{rmSync(data,{recursive:true,force:true})}
});

test('a pending Codex registration cannot block other agents or lose a concurrent sync; timeout rolls back',async t=>{
  const dir=scratch('rw-parallel-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'config'));
  const rows=['codex','pi','dsh'].map(agent_id=>({agent_id,installation_id:agent_id,entry_path:process.execPath}));
  const slots=new Map(),grants=new Map();
  let active=false;
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let first=true;
  const manager=new ManagedConnections({dir,identity:'a'.repeat(64),changed(){},busy:()=>active,
    desktop:{invoke:method=>method==='discovery.scan'?rows:{adapter:process.execPath}},
    async command({agent_id:id,op,launch,workspaces,grants_revision}){
      if(op==='host.status')return slots.get(id)??{state:'stopped'};
      if(op==='host.inventory')return {roots:[{path:join(dir,id),count:1}]};
      if(op==='host.register'&&id==='codex'&&first){
        first=false;
        started.resolve();
        await release.promise;
        throw Object.assign(Error(),{code:'timeout'});
      }
      assert.ok(['host.register','host.update_grants'].includes(op));
      grants.set(id,launch?.workspaces??workspaces);
      const slot={state:'connected',installation_id:id,host_ref:id,generation:1,grants_revision:grants_revision??0};
      slots.set(id,slot);
      return slot;
    }});
  for(const id of ['pi','dsh'])mkdirSync(join(dir,id));
  const act=(action,id)=>manager.action({action,id});
  await manager.scan();
  const connecting=act('connect','codex');
  await started.promise;
  await assert.rejects(act('connect','codex'),{code:'session_busy'});
  await Promise.all(['pi','dsh'].map(id=>act('connect',id)));
  await Promise.all(['pi','dsh'].map(id=>act('sync',id)));
  await Promise.all(manager.grantTasks.values());
  for(const id of ['pi','dsh'])assert.deepEqual(grants.get(id),manager.grants());
  assert.ok(manager.directories.some(d=>d.path===join(dir,'pi')));
  assert.ok(manager.directories.some(d=>d.path===join(dir,'dsh')));
  release.resolve();
  await assert.rejects(connecting,{code:'timeout'});
  assert.deepEqual(manager.read('switches'),{});
  assert.equal(manager.jobs.size,0);
  await act('connect','codex');
  assert.deepEqual(grants.get('codex'),manager.grants());
  assert.equal(manager.live.size,3);
  assert.equal(manager.errors.has('codex'),false);
  active=true;
  mkdirSync(join(dir,'codex'));
  const previous=grants.get('pi');
  await act('sync','codex');
  assert.equal(grants.get('pi'),previous);
  assert.equal(manager.live.has('pi'),true);
  active=false;
  manager.resumeGrants('pi');
  await Promise.all(manager.grantTasks.values());
  assert.deepEqual(grants.get('pi'),manager.grants());
});
