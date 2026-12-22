import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layout, atomicJson } from './layout.mjs';

const root=mkdtempSync(join(tmpdir(),'rw-connections-'));
mkdirSync(join(root,'config'));
Object.assign(layout,{root,settingsFile:join(root,'config/settings.json')});
const {ManagedConnections}=await import('./hosts.mjs');
const {settings}=await import('./workspaces.mjs');
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('single selection, scoped hot grants, failed B, busy cancellation and crash recovery',async()=>{
  const rows=['a','b','c'].map(id=>({installation_id:id,agent_id:id==='c'?'pi':'dsh',
    entry_path:process.execPath,kind:'native',presence:'present'}));
  let slots={}, generation=0, failB=false, busy=false, waiting, fault, downloaded=false;
  const options={dir:root,identity:'1'.repeat(64),busy:()=>busy,
    changed:()=>{if(manager.jobs.get('dsh')?.phase==='wait_confirmation') waiting.resolve();},
    desktop:{async invoke(method,params,{progress}={}) {
      if (method==='discovery.scan') return structuredClone(rows);
      if (method==='picker.workspace') return {path:root};
      if (method==='picker.adapter') return {selected:true};
      if (method==='adapter.verify'&&!downloaded) throw Object.assign(Error(),{code:'not_installed'});
      if (method==='adapter.install') {
        progress({received:4,total:8});
        if (fault) throw Object.assign(Error(),{code:fault});
        downloaded=true;
      }
      return {adapter:process.execPath,adapter_version:'0.0.1'};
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
  for (fault of ['download_failed','invalid_package']) {
    await assert.rejects(act('connect','a'),{code:fault});
    assert.deepEqual(manager.connections,{});
  }
  fault=null;
  await act('offline','a');
  assert.equal(manager.snapshot().showOnboarding,false);
  assert.equal(slots.dsh.chat_ready,false);
  await manager.workspace('dsh');
  assert.equal(slots.dsh.chat_ready,true);
  await act('connect','c');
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
  slots={};
  atomicJson(join(root,'config/switches.json'),{schema_version:1,switches:{dsh:{from:'a',to:'b',phase:'release'}}});
  manager=new ManagedConnections(options);
  await manager.recover();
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
  const data=mkdtempSync(join(tmpdir(),'rw-managed-'));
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
