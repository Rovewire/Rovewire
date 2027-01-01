import test from 'node:test';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, symlinkSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layout, atomicJson } from './layout.mjs';
import { AdapterUpdates } from './adapter-updates.mjs';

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
const {ManagedConnections,controlGrants}=await import('./hosts.mjs');
const {SessionHub}=await import('./session-hub.mjs');
const {settings}=await import('./workspaces.mjs');
const frozen=JSON.parse(readFileSync(new URL(process.arch==='arm64'?'../launcher/rules/arm64/catalog.json':'../launcher/rules/catalog.json',import.meta.url),'utf8'));
const builtinVersion=frozen.catalog_version;
const [major,minor,patch]=builtinVersion.split('.').map(Number);
const newerVersion=[major,minor,patch+1,26,1225,1].join('.');
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('first onboarding overlaps discovery once and a manual scan always fetches fresh rows',async()=>{
  const dir = scratch('rw-new-');
  try {
    mkdirSync(join(dir,'config'));
    const calls=[];
    const desktop={async invoke(method,params){
      calls.push([method,params]);
      return [{installation_id:'i'+calls.length,agent_id:'dsh',presence:'present'}];
    }};
    const manager = new ManagedConnections({dir,desktop,changed:()=>{}});
    manager.primeOnboarding();
    manager.primeOnboarding();
    assert.deepEqual(calls,[['discovery.scan',{entries:[]}]]);
    assert.equal(manager.rows.length,0);
    assert.equal(existsSync(join(dir,'config/installations.json')),false);
    await manager.action({action:'scan'});
    assert.equal(manager.rows[0].installation_id,'i1');
    assert.equal(calls.length,1);
    await manager.action({action:'scan'});
    assert.equal(calls.length,2);
    assert.equal(manager.rows[0].presence,'missing');
    assert.equal(manager.rows[1].installation_id,'i2');
    manager.primeOnboarding();
    assert.equal(calls.length,2);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('single selection, scoped hot grants, failed B, busy cancellation and crash recovery',async()=>{
  const rows=['a','b','c'].map(id=>({installation_id:id,agent_id:id==='c'?'pi':'dsh',
    entry_path:process.execPath,kind:'native',presence:'present'}));
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const payload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters:{
    pi:{version:newerVersion,size_bytes:8,notes:'Update',sha256:'c'.repeat(64)},
    dsh:{version:newerVersion,size_bytes:8,notes:'修复',sha256:'b'.repeat(64)}}});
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
      if (method==='adapter.verify' && params.bundled) return {bundled:false};
      if (method==='adapter.verify'&&!downloaded) throw Object.assign(Error(),{code:'not_installed'});
      if (method==='adapter.install') {
        if (!params.offline) {
          assert.equal(params.asset.version,newerVersion);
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
  assert.equal(manager.connections.pi.adapter_version,newerVersion);
  const receipt=manager.read('update-pi',null);
  assert.equal(receipt.current.payload,payload);
  assert.equal(receipt.previous,null);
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
  assert.equal(manager.updates.current('dsh'),newerVersion);
  assert.equal(slots.dsh,before);
  assert.equal(manager.connections.dsh.adapter_version,builtinVersion);
  assert.deepEqual(manager.directories,grants);
  busy=false;
  slots={};
  atomicJson(join(root,'config/switches.json'),{schema_version:1,switches:{dsh:{from:'a',to:'b',phase:'release'}}});
  manager=new ManagedConnections(options);
  manager.updates=new AdapterUpdates(manager,manager.updates.known,[publicKey.export({format:'pem',type:'spki'})]);
  await manager.recover();
  assert.equal(manager.connections.dsh.adapter_version,newerVersion);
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
      desktop:{invoke(method,params){
        if(method==='discovery.scan')return rows;
        if(method==='picker.workspace')return {path:pick};
        if(method==='adapter.verify' && params.bundled)return {bundled:false};
        return {adapter:process.execPath,adapter_version:builtinVersion};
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
    desktop:{invoke:(method,params)=>method==='discovery.scan'?rows:
      params.bundled?{bundled:false}:{adapter:process.execPath,adapter_version:builtinVersion}},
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

const {legacy,session_host:additional}=JSON.parse(readFileSync(
  new URL('../../../../scripts/distribution/adapter-ids.json',import.meta.url)));
const supported=['dsh','pi','antigravity','codex','claude-code',...additional];

// The fixture launcher supplies a built-in archive for every supported agent,
// independently of which archives shipped in the frozen production catalog.
function fixtureUpdates(manager) {
  const {known,keys,download}=manager.updates;
  return new AdapterUpdates(manager,known,keys,download,supported);
}
function fixtureManager(options) {
  const manager=new ManagedConnections(options);
  manager.updates=fixtureUpdates(manager);
  return manager;
}

// Exercise the production launcher and owner boundaries without starting a CLI.
function managedFixture(t,agents=additional,hub) {
  const dir=scratch('rw-plugins-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'config'));
  atomicJson(join(root,'config/settings.json'),{schema_version:1,roots:[],scopes:{}});
  const rows=agents.map(agent_id=>({
    agent_id,installation_id:agent_id+'-1',entry_path:process.execPath,
    kind:'npm',package_root:join(dir,'node_modules','@vendor',agent_id),presence:'present',
  }));
  const slots=new Map(),grants=new Map(),launches=[],commands=[],invocations=[],phases=new Set();
  const fixture={dir,rows,slots,grants,launches,commands,invocations,phases,busy:new Set(),roots:[]};
  let generation=0;
  const manager=fixtureManager({dir,identity:'a'.repeat(64),
    hub,busy:hub?undefined:agent=>fixture.busy.has(agent),
    changed(){ for (const job of manager.jobs.values()) phases.add(job.phase); },
    desktop:{async invoke(method,params){
      invocations.push({method,params});
      if (method==='adapter.verify' && params.bundled) return fixture.probe?.()??{bundled:false};
      const response=await fixture.onInvoke?.(method,params);
      if (response) return response;
      if (method==='discovery.scan') return structuredClone(rows);
      if (method==='picker.workspace') return {path:fixture.project};
      assert.equal(method,'adapter.verify');
      return {adapter:join(dir,'adapters',params.agent_id,'launch.mjs'),
        adapter_version:params.asset?.version??builtinVersion};
    }},
    async command(request,signal){
      const {op,agent_id:id,launch}=request;
      commands.push([id,op]);
      const slot=slots.get(id);
      const response=await fixture.onCommand?.(request,signal);
      if (response) return response;
      if (op==='host.status') return slot??{state:'stopped'};
      if (op==='host.register') {
        assert.equal(slot,undefined);
        launches.push(request);
        grants.set(id,launch.workspaces);
        const ready={host_ref:id+':managed-'+(++generation),generation,state:'connected',
          installation_id:launch.installation_id,grants_revision:0,version:'1.0.0'};
        slots.set(id,ready);
        return ready;
      }
      assert.equal(request.generation,slot.generation);
      assert.equal(request.host_ref,slot.host_ref);
      if (op==='host.inventory') return {roots:fixture.roots};
      if (op==='host.unregister') {
        slots.delete(id);
        grants.delete(id);
        return {state:'stopped'};
      }
      let next;
      if (op==='host.drain') next={...slot,state:'draining'};
      else if (op==='host.resume') next={...slot,state:'connected'};
      else {
        assert.equal(op,'host.update_grants');
        assert.equal(request.expected_grants_revision,slot.grants_revision);
        assert.equal(request.grants_revision,slot.grants_revision+1);
        grants.set(id,request.workspaces);
        next={...slot,grants_revision:request.grants_revision};
      }
      slots.set(id,next);
      return next;
    }});
  return Object.assign(fixture,{manager,act:(action,id)=>manager.action({action,id})});
}

test('remote registration checks a real directory, publishes one grant and rejects a replacement',async t=>{
  const f=managedFixture(t,['kilo']);
  const {manager,act,grants}=f;
  const path=join(f.dir,'remote project');
  mkdirSync(path);
  await manager.scan();
  await act('connect','kilo-1');
  const register=verify=>manager.workspace(null,null,false,{path,verify});
  await assert.rejects(register(()=>{throw Object.assign(Error(),{code:'grant_denied'});}),{code:'grant_denied'});
  assert.deepEqual(grants.get('kilo'),[]);
  assert.equal(manager.directories.length,0);
  const {workspaceId}=await register(()=>{});
  assert.equal((await register(()=>{})).workspaceId,workspaceId);
  assert.deepEqual(grants.get('kilo').map(item=>item.workspace_id),[workspaceId]);
  assert.equal(f.invocations.some(({method})=>method==='picker.workspace'),false);
  const original=manager.directories[0].identity;
  renameSync(path,join(f.dir,'previous'));
  mkdirSync(path);
  await assert.rejects(register(()=>{}),{code:'workspace_unavailable'});
  assert.equal(manager.directories[0].identity,original);
  await manager.refreshDirectories();
  assert.deepEqual(grants.get('kilo'),[]);
  assert.equal(settings().directories[0]?.identity,original);
});

for (const drained of [false,true]) {
  test('lost drain and status replies preserve the committed generation (drained='+drained+')',async t=>{
    const f=managedFixture(t,['kilo']);
    const {manager,act,slots,commands}=f;
    f.rows.push({...f.rows[0],installation_id:'kilo-2'});
    await manager.scan();
    await act('connect','kilo-1');
    const original=slots.get('kilo');
    const applied=manager.applied.get('kilo');
    let interrupted=false;
    f.onCommand=({op})=>{
      if (op==='host.drain') {
        interrupted=true;
        if (drained) slots.set('kilo',{...original,state:'draining'});
        throw Object.assign(Error(),{code:'timeout'});
      }
      if (interrupted && op==='host.status') throw Object.assign(Error(),{code:'gateway_unavailable'});
    };
    const switching=drained ? act('connect','kilo-2') : act('disable','kilo');
    await assert.rejects(switching,{code:'recovery_required'});
    assert.equal(manager.read('connections').kilo.enabled,true);
    assert.equal(manager.read('connections').kilo.generation,original.generation);
    assert.equal(manager.snapshot().installations[0].connected,false);
    assert.equal(manager.pendingReleases.size,0);
    assert.equal(manager.applied.get('kilo'),applied);
    await manager.recoverExits();
    const actual=slots.get('kilo');
    slots.set('kilo',{...actual,host_ref:'kilo:other'});
    f.onCommand=({op})=>{
      if (op==='host.resume') {
        // The resume reached the owner but its acknowledgement did not.
        slots.set('kilo',original);
        throw Object.assign(Error(),{code:'timeout'});
      }
    };
    const boundary=commands.length;
    await manager.recoverExits();
    assert.deepEqual(commands.slice(boundary),[['kilo','host.status']]);
    slots.set('kilo',actual);
    await manager.recoverExits();
    await manager.recoverExits();
    assert.deepEqual(manager.live.get('kilo'),original);
    assert.equal(manager.applied.get('kilo'),applied);
    assert.equal(manager.errors.has('kilo-1'),false);
    assert.equal(commands.filter(([,op])=>op==='host.resume').length,Number(drained));
    assert.ok(!commands.some(([,op])=>op==='host.unregister'));
    assert.equal(f.launches.length,1);
    f.onCommand=undefined;
    await act('disable','kilo');
    assert.equal(slots.size,0);
  });
}

test('a lost unregister reply only finishes release after the same owner confirms it',async t=>{
  const f=managedFixture(t,['hermes']);
  const {manager,act,slots,launches}=f;
  await manager.scan();
  await act('connect','hermes-1');
  const original=slots.get('hermes');
  const releasing={...original,state:'releasing'};
  let attempts=0;
  f.onCommand=({op})=>{
    if (op==='host.unregister') {
      slots.set('hermes',releasing);
      attempts++;
      throw Object.assign(Error(),{code:'timeout'});
    }
    if (attempts===1 && op==='host.status') throw Object.assign(Error(),{code:'timeout'});
  };
  await assert.rejects(act('disable','hermes'),{code:'recovery_required'});
  assert.equal(manager.pendingReleases.size,0);
  f.onCommand=({op})=>{
    if (op==='host.unregister' && ++attempts===2) throw Object.assign(Error(),{code:'release_pending'});
  };
  await manager.recoverExits();
  assert.deepEqual(manager.pendingReleases.get('hermes').slot,releasing);
  assert.equal(manager.live.has('hermes'),false);
  slots.set('hermes',{...releasing,generation:original.generation+1});
  await manager.recoverExits();
  slots.set('hermes',original);
  await manager.recoverExits();
  assert.equal(attempts,2);
  slots.set('hermes',releasing);
  await manager.recoverExits();
  await manager.recoverExits();
  assert.equal(attempts,3);
  assert.equal(manager.pendingReleases.size,0);
  assert.equal(launches.length,2);
  assert.equal(manager.read('connections').hermes.generation,slots.get('hermes').generation);
  assert.equal(manager.live.get('hermes').state,'connected');
});

test('cancelling a switch after a pending release restores the committed selection once',async t=>{
  const f=managedFixture(t,['cline']);
  const {manager,act,slots,launches}=f;
  f.rows.push({...f.rows[0],installation_id:'cline-2'});
  await manager.scan();
  await act('connect','cline-1');
  f.onCommand=({op})=>{
    if (op==='host.unregister') {
      slots.set('cline',{...slots.get('cline'),state:'releasing'});
      throw Object.assign(Error(),{code:'release_pending'});
    }
  };
  await assert.rejects(act('disable','cline'),{code:'release_pending'});
  f.onCommand=async({op})=>{
    if (op==='host.unregister') await act('cancel','cline-2');
  };
  await assert.rejects(act('connect','cline-2'),{code:'cancelled'});
  await manager.recoverExits();
  assert.deepEqual(launches.map(r=>r.launch.installation_id),['cline-1','cline-1']);
  assert.equal(manager.pendingReleases.size,0);
  assert.equal(manager.live.get('cline'),slots.get('cline'));
  assert.equal(manager.read('connections').cline.generation,slots.get('cline').generation);
});

test('failed start with a lost status reply waits for a confirmed empty slot before restoring',async t=>{
  const f=managedFixture(t,['qoder']);
  const {manager,act,commands,slots}=f;
  f.rows.push({...f.rows[0],installation_id:'qoder-2'});
  await manager.scan();
  await act('connect','qoder-1');
  const previous=slots.get('qoder');
  let failed=false;
  f.onCommand=({op,launch})=>{
    if (launch?.installation_id==='qoder-2') {
      failed=true;
      throw Object.assign(Error(),{code:'bad_ready'});
    }
    if (failed && op==='host.status') throw Object.assign(Error(),{code:'timeout'});
  };
  await assert.rejects(act('connect','qoder-2'),{code:'release_pending'});
  assert.equal(manager.live.size,0);
  const boundary=commands.length;
  f.onCommand=({op})=>op==='host.status' ? previous : undefined;
  await manager.recoverExits();
  assert.deepEqual(commands.slice(boundary),[['qoder','host.status']]);
  f.onCommand=undefined;
  await manager.recoverExits();
  await manager.recoverExits();
  assert.deepEqual(f.launches.map(r=>r.launch.installation_id),['qoder-1','qoder-1']);
  assert.equal(manager.errors.has('qoder-2'),false);
  assert.equal(manager.read('connections').qoder.generation,slots.get('qoder').generation);
  assert.equal(manager.pendingReleases.size,0);
});

test('an installation ID without a registration receipt cannot authorize cleanup of a live owner',async t=>{
  const f=managedFixture(t,['cursor']);
  await f.manager.scan();
  const other={state:'connected',installation_id:'cursor-1',generation:7,host_ref:'cursor:other',grants_revision:0};
  f.onCommand=({op})=>{
    if (op==='host.register') {
      f.slots.set('cursor',other);
      throw Object.assign(Error(),{code:'timeout'});
    }
  };
  await assert.rejects(f.act('connect','cursor-1'),{code:'recovery_required'});
  await f.manager.recoverExits();
  assert.equal(f.slots.get('cursor'),other);
  assert.equal(f.manager.pendingReleases.size,0);
  assert.ok(!f.commands.some(([,op])=>op==='host.unregister'));
});

test('a confirmed Codex waiting registration remains cancellable after a lost status reply',async t=>{
  const f=managedFixture(t,['codex']);
  await f.manager.scan();
  const waiting={state:'waiting_for_desktop_exit',installation_id:'codex-1',generation:1,host_ref:'codex:waiting'};
  f.onCommand=({op})=>{
    if (op==='host.register') {
      f.slots.set('codex',waiting);
      return waiting;
    }
    if (op==='host.status' && f.slots.has('codex')) throw Object.assign(Error(),{code:'timeout'});
  };
  await assert.rejects(f.act('connect','codex-1'),{code:'release_pending'});
  assert.deepEqual(f.manager.pendingReleases.get('codex').slot,waiting);
  f.onCommand=undefined;
  await f.manager.recoverExits();
  assert.equal(f.slots.size,0);
  assert.equal(f.manager.pendingReleases.size,0);
  assert.equal(f.manager.connections.codex,undefined);
  assert.equal(f.commands.filter(([,op])=>op==='host.unregister').length,1);
});

test('a restore that fails after registration retains its own release fence without a restart loop',async t=>{
  const f=managedFixture(t,['opencode']);
  const {manager,act,slots,launches}=f;
  f.rows.push({...f.rows[0],installation_id:'opencode-2'});
  f.project=join(f.dir,'added-during-restore');
  mkdirSync(f.project);
  await manager.scan();
  await act('connect','opencode-1');
  f.onCommand=async({op,launch})=>{
    if (launch?.installation_id==='opencode-2') throw Object.assign(Error(),{code:'bad_ready'});
    if (launch?.installation_id==='opencode-1') await act('workspace');
    if (op==='host.update_grants') {
      slots.set('opencode',{...slots.get('opencode'),state:'recovery_required'});
      throw Object.assign(Error(),{code:'timeout'});
    }
  };
  await assert.rejects(act('connect','opencode-2'),{code:'release_pending'});
  const restored=slots.get('opencode');
  assert.equal(manager.pendingReleases.get('opencode').slot.host_ref,restored.host_ref);
  assert.notEqual(manager.read('connections').opencode.generation,restored.generation);
  await manager.recoverExits();
  await manager.recoverExits();
  assert.equal(manager.pendingReleases.size,0);
  assert.equal(slots.size,0);
  assert.equal(launches.length,2);
  await act('disable','opencode');
  assert.equal(manager.read('connections').opencode.enabled,false);
});

test('the connection manager accepts exactly the packaged agent IDs',t=>{
  const {manager}=managedFixture(t);
  assert.deepEqual(manager.updates.known,new Set([...legacy,...additional]));
});

test('a missing volume is isolated at registration and returns to all agents on reconnect',async t=>{
  const f=managedFixture(t,['kilo','cline']);
  const {manager,act,grants}=f;
  const project=join(f.dir,'portable'),away=join(f.dir,'detached'),local=join(f.dir,'local');
  mkdirSync(project);
  mkdirSync(local);
  await manager.scan();
  await act('connect','kilo-1');
  f.project=project;
  const {workspaceId}=await act('workspace');
  f.project=local;
  const {workspaceId:localId}=await act('workspace');
  const saved=settings().directories;
  renameSync(project,away);
  await act('connect','cline-1');
  await Promise.all(manager.grantTasks.values());
  assert.equal(manager.snapshot().directories.find(d=>d.id===workspaceId).offline,true);
  for(const id of ['kilo','cline'])assert.deepEqual(grants.get(id).map(g=>g.workspace_id),[localId]);
  assert.deepEqual(settings().directories,saved);
  await act('disable','cline');
  renameSync(away,project);
  await act('enable','cline');
  await Promise.all(manager.grantTasks.values());
  assert.deepEqual(manager.directories,saved);
  assert.deepEqual(manager.grants().map(g=>g.workspace_id),[workspaceId,localId]);
  for(const id of ['kilo','cline'])assert.deepEqual(grants.get(id),manager.grants());
});

test('concurrent enables share one volume check but only wait for their own grant result',async t=>{
  const f=managedFixture(t,['kilo','cline']);
  const {manager,act,grants}=f;
  f.project=join(f.dir,'portable');
  mkdirSync(f.project);
  await manager.scan();
  await act('workspace');
  await act('connect','kilo-1');
  await act('connect','cline-1');
  renameSync(f.project,join(f.dir,'detached'));
  const check=t.mock.method(manager,'availability');
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  f.onCommand=async({op,agent_id})=>{
    if(op==='host.update_grants'&&agent_id==='kilo'){
      started.resolve();
      await release.promise;
      throw Object.assign(Error(),{code:'timeout'});
    }
  };
  const slow=assert.rejects(act('enable','kilo'),{code:'timeout'});
  const fast=act('enable','cline');
  await started.promise;
  let retry;
  try{
    await fast;
    assert.equal(check.mock.callCount(),1);
    assert.deepEqual(grants.get('cline'),[]);
    assert.equal(manager.grantTasks.has('kilo'),true);
    // A second observation sees no change but Kilo still owes its acknowledgement.
    retry=assert.rejects(act('enable','kilo'),{code:'timeout'});
    await act('enable','cline');
    assert.equal(check.mock.callCount(),2);
  }finally{
    release.resolve();
    await Promise.all([slow,retry]);
  }
  assert.equal(manager.errors.get('kilo-1'),'recovery_required');
  assert.equal(manager.live.get('cline').state,'connected');
  assert.equal(manager.errors.has('cline-1'),false);
});

test('a joining busy Pi needs confirmation and a revoke waits for a late grant revision',async t=>{
  const f=managedFixture(t,['kilo','pi']);
  const {manager,act,grants}=f;
  f.project=join(f.dir,'portable');
  const away=join(f.dir,'detached');
  mkdirSync(f.project);
  await manager.scan();
  const {workspaceId}=await act('workspace');
  renameSync(f.project,away);
  await act('connect','kilo-1');
  await act('connect','pi-1');
  renameSync(away,f.project);
  f.busy.add('pi');
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const revisions=[];
  f.onCommand=async({op,agent_id,workspaces})=>{
    if(op!=='host.update_grants'||agent_id!=='kilo')return;
    revisions.push(workspaces.map(g=>g.workspace_id));
    if(workspaces.length){
      started.resolve();
      await release.promise;
    }
  };
  const enabling=act('enable','kilo');
  const confirmation=assert.rejects(act('enable','pi'),{code:'wait_confirmation'});
  await started.promise;
  await confirmation;
  assert.deepEqual(grants.get('pi'),[]);
  const withdrawn=Promise.withResolvers();
  t.mock.method(manager,'changed',()=>{
    if(manager.revoking&&!manager.directories.length)withdrawn.resolve();
  });
  const removing=act('remove',workspaceId).then(()=>{
    assert.equal(manager.applied.get('kilo'),manager.directories);
    assert.deepEqual(grants.get('kilo'),[]);
  });
  await withdrawn.promise;
  try{
    assert.ok(manager.revoking);
    assert.deepEqual(manager.grants(),[]);
  }finally{
    release.resolve();
    await Promise.all([enabling,removing]);
  }
  assert.deepEqual(revisions,[[workspaceId],[]]);
  assert.deepEqual(settings().directories,[]);
});

test('sync cannot silently repin a replacement and an explicit pick gives it a new ID',async t=>{
  const f=managedFixture(t,['kilo','cline']);
  const {manager,act,grants}=f;
  const original=join(f.dir,'original'),project=join(f.dir,'work'),local=join(f.dir,'other');
  mkdirSync(project);
  mkdirSync(local);
  await manager.scan();
  await act('connect','kilo-1');
  await act('connect','cline-1');
  f.project=project;
  const {workspaceId}=await act('workspace');
  const [saved]=settings().directories;
  renameSync(project,original);
  mkdirSync(project);
  f.roots=[{path:project,count:3},{path:local,count:2}];
  const start=f.commands.length;
  await act('sync','kilo-1');
  await Promise.all(manager.grantTasks.values());
  const sync=f.commands.slice(start);
  assert.deepEqual(sync.filter(([,op])=>op==='host.inventory'),[['kilo','host.inventory']]);
  assert.deepEqual(sync.filter(([,op])=>op==='host.update_grants').map(([id])=>id).sort(),['cline','kilo']);
  assert.deepEqual(manager.directories[0],{...saved,offline:true});
  assert.deepEqual(settings().directories[0],saved);
  for(const id of ['kilo','cline'])assert.deepEqual(grants.get(id).map(g=>g.path),[local]);
  const {workspaceId:replacement}=await act('workspace');
  assert.notEqual(replacement,workspaceId);
  assert.equal(manager.directories.length,2);
  assert.equal(manager.directories.some(d=>d.workspace_id===workspaceId),false);
  assert.notEqual(manager.directories.find(d=>d.workspace_id===replacement).identity,saved.identity);
  for(const id of ['kilo','cline'])assert.deepEqual(grants.get(id),manager.grants());
  assert.ok(existsSync(original));
});

test('a saved offline grant can return on sync without importing a different root under its ID',async t=>{
  const f=managedFixture(t,['cursor']);
  const {manager,act}=f;
  const project=join(f.dir,'original'),away=join(f.dir,'moved');
  mkdirSync(project);
  f.project=project;
  await manager.scan();
  const {workspaceId}=await act('workspace');
  renameSync(project,away);
  const restored=fixtureManager({dir:f.dir,identity:manager.identity,desktop:manager.desktop,
    command:manager.command,busy:manager.busy,changed(){}});
  await restored.recover();
  await restored.action({action:'connect',id:'cursor-1'});
  assert.deepEqual(f.grants.get('cursor'),[]);
  assert.equal(restored.snapshot().directories[0].offline,true);
  renameSync(away,project);
  await restored.action({action:'sync',id:'cursor-1'});
  assert.deepEqual(f.grants.get('cursor').map(g=>g.workspace_id),[workspaceId]);
  renameSync(project,away);
  f.project=away;
  const {workspaceId:movedId}=await restored.action({action:'workspace'});
  assert.notEqual(movedId,workspaceId);
  assert.deepEqual(f.grants.get('cursor').map(g=>[g.workspace_id,g.path]),[[movedId,away]]);
  assert.deepEqual(settings().directories.map(g=>g.workspace_id),[movedId]);
});

test('removing an offline grant prevents its revival and leaves other workspaces usable',async t=>{
  const f=managedFixture(t,['cursor']);
  const {manager,act}=f;
  const project=join(f.dir,'project'),away=join(f.dir,'offline');
  mkdirSync(project);
  await manager.scan();
  f.project=project;
  const {workspaceId}=await act('workspace');
  renameSync(project,away);
  f.project=join(f.dir,'local');
  mkdirSync(f.project);
  const {workspaceId:localId}=await act('workspace');
  assert.equal(manager.directories.find(d=>d.workspace_id===workspaceId).offline,true);
  await act('remove',workspaceId);
  renameSync(away,project);
  await act('connect','cursor-1');
  assert.deepEqual(f.grants.get('cursor').map(d=>d.workspace_id),[localId]);
  assert.deepEqual(settings().directories.map(d=>d.workspace_id),[localId]);
  assert.ok(existsSync(project));
});

test('recovery serializes all fifteen trusted selections and respects changes while queued',async t=>{
  const f=managedFixture(t,supported);
  const {manager,act,launches}=f;
  await manager.scan();
  assert.deepEqual(manager.snapshot().adapters.rows.map(row=>row.id),supported);
  for (const row of f.rows) manager.connections[row.agent_id]={installation_id:row.installation_id,
    enabled:true,adapter_id:row.agent_id,adapter_version:builtinVersion};
  manager.connections['qoder-cn']={installation_id:'untrusted',enabled:true};
  manager.rows.push({agent_id:'qoder-cn',installation_id:'untrusted',entry_path:process.execPath});
  await assert.rejects(act('connect','untrusted'),{code:'invalid_request'});
  await act('ignore','cursor-1');
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let active=0,peak=0;
  f.onCommand=async({op,agent_id})=>{
    if (op!=='host.register') return;
    peak=Math.max(peak,++active);
    try {
      if (agent_id==='dsh') { started.resolve(); await release.promise; }
      if (agent_id==='hermes') throw Object.assign(Error(),{code:'authentication_required'});
    } finally { active--; }
  };
  const recovering=manager.recover();
  await started.promise;
  assert.deepEqual([...manager.jobs.keys()],['dsh']);
  await act('disable','qoder');
  release.resolve();
  await recovering;
  assert.equal(peak,1);
  assert.deepEqual(launches.map(l=>l.agent_id),supported.filter(id=>!['hermes','qoder','cursor'].includes(id)));
  assert.equal(manager.errors.get('hermes-1'),'authentication_required');
  assert.equal(f.phases.has('wait_confirmation'),false);
  assert.ok(f.invocations.every(({method})=>['discovery.scan','adapter.verify'].includes(method)));
  assert.ok(f.commands.every(([agent])=>supported.includes(agent)));
  assert.equal(manager.read('connections').qoder.enabled,false);
  assert.equal(manager.jobs.size,0);
});

test('a pending recovery inventory cannot block the next installation or overwrite a later disable',async t=>{
  const f=managedFixture(t,['hermes','zcode']);
  const {manager,act}=f;
  await manager.scan();
  for (const row of f.rows) manager.connections[row.agent_id]={installation_id:row.installation_id,
    enabled:true,adapter_id:row.agent_id,adapter_version:builtinVersion};
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),second=Promise.withResolvers();
  const scans=[];
  f.onCommand=async({op,agent_id})=>{
    if(op==='host.register' && agent_id==='zcode') second.resolve(true);
    if(op!=='host.inventory') return;
    scans.push(agent_id);
    if(agent_id==='hermes'){
      entered.resolve();
      await release.promise;
      return {roots:[]};
    }
  };
  const recovering=manager.recover();
  try {
    await entered.promise;
    // The fixture simulates discovery and verification in memory.
    assert.ok(await Promise.race([second.promise,new Promise(resolve=>setImmediate(resolve))]));
    assert.deepEqual(scans,['hermes']);
    const restoring=()=>manager.snapshot().installations.filter(i=>i.restoring).map(i=>i.agent);
    assert.deepEqual(restoring(),['hermes','zcode']);
    await act('disable','hermes');
    assert.deepEqual(restoring(),['zcode']);
  } finally {
    release.resolve();
    await recovering;
  }
  assert.equal(manager.counts.has('hermes-1'),false);
  assert.equal(manager.connections.hermes.enabled,false);
  assert.deepEqual(scans,['hermes','zcode']);
  assert.equal(manager.snapshot().installations.some(i=>i.restoring),false);
  assert.equal(manager.live.get('zcode').state,'connected');
});

test('a slow startup manifest cannot block registration or survive a disable',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const described=[];
  const hub=new SessionHub({async call(op,target,body){
    const [host_ref]=body.host_refs;
    described.push(host_ref);
    if (described.length===1) {
      entered.resolve();
      await release.promise;
    }
    if (host_ref===manager.live.get('zcode')?.host_ref) throw Error('unavailable');
    return {hosts:[{host_ref}],failures:[]};
  }});
  const invalidated=t.mock.method(hub,'invalidateHost');
  const f=managedFixture(t,['hermes','zcode','kilo'],hub);
  const {manager,act}=f;
  await manager.scan();
  for (const row of f.rows) manager.connections[row.agent_id]={installation_id:row.installation_id,
    enabled:true,adapter_id:row.agent_id,adapter_version:builtinVersion};
  const recovering=manager.recover();
  let refs;
  try {
    await entered.promise;
    // Empty inventories and in-memory launcher replies complete in one turn.
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(manager.counts.size,3);
    refs=f.rows.map(row=>manager.live.get(row.agent_id).host_ref);
    assert.deepEqual(described,[refs[0]]);
    await act('disable','hermes');
  } finally {
    release.resolve();
    await recovering;
  }
  assert.deepEqual(described,refs);
  assert.deepEqual([...hub.manifests.keys()],[refs[2]]);
  // Queued discovery already observes the inventory. Do not force a second
  // request on first open for those hosts.
  assert.deepEqual(invalidated.mock.calls.map(call=>call.arguments[0]),[refs[0]]);
});

test('foreground creation can discover a recovering host and keeps its newer manifest',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const described=[];
  const hub=new SessionHub({async call(op,target,body,id,match){
    manager.requireWorkspace(target);
    const {host_ref}=manager.live.get('zcode');
    const manifest={host_ref,profile_epoch:'current',operations:{'session.create':{enabled:true},
      'message.submit':{enabled:false},'model.select':{enabled:false,scopes:[]}}};
    if (op==='host.describe') {
      described.push(body.host_refs);
      if (described.length===1) {
        entered.resolve();
        await release.promise;
        return {hosts:[{...manifest,profile_epoch:'old'}],failures:[]};
      }
      return {hosts:[manifest],failures:[]};
    }
    if (op==='session.create') {
      assert.deepEqual(target,{host_ref,workspace_id:workspaceId});
      assert.equal(match.profile_epoch,'current');
      return {manifest,mode:'continue',binding_id:'binding',session_id:'session',session:{workspace_id:workspaceId}};
    }
    if (op==='state.read') return {state:'idle',profile_epoch:'current',capabilities:manifest,
      controls:{},pending_interactions_summary:{count:0,kinds:[]}};
    assert.equal(op,'history.page');
    return {view_id:'view',cut:'0',records:[],has_more:false};
  }});
  const f=managedFixture(t,['zcode'],hub);
  const {manager,act}=f;
  await manager.scan();
  f.project=join(f.dir,'project');
  mkdirSync(f.project);
  const {workspaceId}=await act('workspace');
  manager.connections.zcode={installation_id:'zcode-1',enabled:true,adapter_id:'zcode',adapter_version:builtinVersion};
  manager.changed=refresh=>{
    if (refresh && manager.live.has('zcode')) hub.refs.zcode=manager.live.get('zcode').host_ref;
  };
  const recovering=manager.recover();
  try {
    await entered.promise;
    assert.equal(hub.refs.zcode,manager.live.get('zcode').host_ref);
    const session=await hub.createSession({host:'zcode',workspaceId});
    assert.equal(session.epoch,'current');
  } finally {
    release.resolve();
    await recovering;
  }
  assert.deepEqual(described,[[hub.refs.zcode],[hub.refs.zcode]]);
  assert.equal(hub.manifests.get(hub.refs.zcode).profile_epoch,'current');
});

test('foreground registrations share two slots and cancellation never launches a queued installation',async t=>{
  const f=managedFixture(t);
  await f.manager.scan();
  const held=Promise.withResolvers(),release=Promise.withResolvers();
  let active=0,peak=0;
  f.onCommand=async({op})=>{
    if (op!=='host.register') return;
    peak=Math.max(peak,++active);
    if (active===2) held.resolve();
    await release.promise;
    active--;
  };
  const pending=['zcode','kimi-code'].map(id=>f.act('connect',id+'-1'));
  await held.promise;
  const queued=f.act('connect','opencode-1');
  const cancelled=assert.rejects(queued,{code:'cancelled'});
  await f.act('cancel','opencode-1');
  await cancelled;
  const rest=additional.slice(3).map(id=>f.act('connect',id+'-1'));
  release.resolve();
  await Promise.all([...pending,...rest]);
  assert.equal(peak,2);
  assert.equal(f.manager.live.size,additional.length-1);
  assert.equal(f.manager.jobs.size,0);
  assert.equal(f.invocations.some(c=>c.params.agent_id==='opencode'),false);
  for (const {agent_id,node,adapter,launch} of f.launches) {
    assert.equal(node,process.execPath);
    assert.equal(adapter,join(f.dir,'adapters',agent_id,'launch.mjs'));
    assert.equal(launch.agent_id,agent_id);
    assert.equal(launch.runtime_env,'native');
    assert.equal(launch.installation.package_root,join(f.dir,'node_modules','@vendor',agent_id));
    assert.equal(launch.state_dir,join(f.dir,'hosts',agent_id+'-1'));
    assert.equal(launch.token_file,join(launch.state_dir,'access'));
    assert.deepEqual(launch.listen,{host:'127.0.0.1',port:0});
    assert.deepEqual(launch.workspaces,[]);
  }
});

// The monitor reschedules only after the asynchronous status and grant work
// has finished. Advance the timer, then wait for that boundary.
function monitorPass(t,manager){
  const finished=Promise.withResolvers(),schedule=manager.scheduleMonitor;
  manager.scheduleMonitor=function(){
    this.scheduleMonitor=schedule;
    schedule.call(this);
    finished.resolve();
  };
  t.mock.timers.tick(15000);
  return finished.promise;
}

test('restore waits for a late volume lookup and shares one fresh check and publication across agents',async t=>{
  const {pickedDirectory,directoryRetries}=await import('./workspaces.mjs');
  const f=managedFixture(t,['kilo','cline']);
  f.project=join(f.dir,'portable');
  mkdirSync(f.project);
  await f.manager.scan();
  await f.act('workspace');
  const saved=settings().directories;
  const manager=fixtureManager({dir:f.dir,identity:f.manager.identity,desktop:f.manager.desktop,
    command:f.manager.command,busy:f.manager.busy,changed(){}});
  assert.deepEqual(manager.directories,[{...saved[0],offline:true}]);
  assert.deepEqual(manager.grants(),[]);
  for(const row of f.rows)manager.connections[row.agent_id]={
    enabled:true,installation_id:row.installation_id,adapter_version:builtinVersion};
  t.mock.timers.enable({apis:['setTimeout']});
  manager.desktop.socket={destroyed:false};
  const blocked=Promise.withResolvers();
  const timedOut=assert.rejects(pickedDirectory(saved[0].path,{resolvePath:()=>blocked.promise}),
    {code:'workspace_unavailable'});
  const startup=manager.recover();
  t.mock.timers.tick(5000);
  await Promise.all([timedOut,startup]);
  assert.equal(f.launches.length,2);
  for(const launch of f.launches)assert.deepEqual(launch.launch.workspaces,[]);
  const refresh=t.mock.method(manager,'refreshDirectories');
  await monitorPass(t,manager);
  assert.equal(refresh.mock.callCount(),0);
  assert.deepEqual(directoryRetries(manager.directories),[]);
  blocked.resolve(saved[0].path);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(directoryRetries(manager.directories),manager.directories);
  assert.deepEqual(manager.grants(),[]);
  const publishing=Promise.withResolvers(),release=Promise.withResolvers();
  f.onCommand=async({op,agent_id})=>{
    if(op==='host.update_grants'&&agent_id==='kilo'){
      publishing.resolve();
      await release.promise;
    }
  };
  const retry=monitorPass(t,manager);
  await publishing.promise;
  const commands=f.commands.length;
  t.mock.timers.tick(60000);
  assert.equal(f.commands.length,commands);
  release.resolve();
  await retry;
  await monitorPass(t,manager);
  assert.equal(refresh.mock.callCount(),1);
  assert.deepEqual(manager.directories,saved);
  assert.deepEqual(settings().directories,saved);
  for(const {agent_id} of f.rows)assert.deepEqual(f.grants.get(agent_id),manager.grants());
  assert.equal(f.commands.filter(([,op])=>op==='host.update_grants').length,2);
});

test('the monitor does not keep probing absent or replaced grants and never adopts their replacements',async t=>{
  const f=managedFixture(t,['cursor']);
  const {manager,act}=f;
  await manager.scan();
  await act('connect','cursor-1');
  const missing=join(f.dir,'missing'),replaced=join(f.dir,'replaced'),local=join(f.dir,'local');
  for(f.project of [missing,replaced,local]){
    mkdirSync(f.project);
    await act('workspace');
  }
  const saved=settings().directories;
  renameSync(missing,missing+'-away');
  renameSync(replaced,replaced+'-away');
  mkdirSync(replaced);
  await manager.refreshDirectories();
  t.mock.timers.enable({apis:['setTimeout']});
  manager.desktop.socket={destroyed:false};
  const refresh=t.mock.method(manager,'refreshDirectories');
  manager.scheduleMonitor();
  for(let i=0;i<3;i++)await monitorPass(t,manager);
  assert.equal(refresh.mock.callCount(),1);
  assert.deepEqual(manager.grants().map(d=>d.path),[local]);
  assert.deepEqual(settings().directories,saved);
  renameSync(missing+'-away',missing);
  await act('enable','cursor');
  assert.deepEqual(manager.grants().map(d=>d.workspace_id),[saved[0].workspace_id,saved[2].workspace_id]);
  assert.deepEqual(f.grants.get('cursor'),manager.grants());
});

test('a removal during an automatic volume check wins over the returning directory',async t=>{
  const f=managedFixture(t,['hermes']);
  const {manager,act}=f;
  f.project=join(f.dir,'returning');
  mkdirSync(f.project);
  await manager.scan();
  await act('connect','hermes-1');
  const {workspaceId}=await act('workspace');
  renameSync(f.project,f.project+'-away');
  await manager.refreshDirectories();
  renameSync(f.project+'-away',f.project);
  const started=Promise.withResolvers(),refresh=manager.refreshDirectories.bind(manager);
  manager.refreshDirectories=(...args)=>{
    const result=refresh(...args);
    started.resolve();
    return result;
  };
  t.mock.timers.enable({apis:['setTimeout']});
  manager.desktop.socket={destroyed:false};
  manager.scheduleMonitor();
  const retry=monitorPass(t,manager);
  await started.promise;
  await act('remove',workspaceId);
  await retry;
  assert.deepEqual(manager.directories,[]);
  assert.deepEqual(settings().directories,[]);
  assert.deepEqual(f.grants.get('hermes'),[]);
});

function reloadManager({dir,manager:{identity,desktop,command,busy}}){
  return fixtureManager({dir,identity,desktop,command,busy,changed(){}});
}

test('legacy picker records are pinned asynchronously, deduplicated and kept separate from development roots',async t=>{
  const f=managedFixture(t,['kilo']);
  const project=join(f.dir,'legacy');
  mkdirSync(project);
  atomicJson(join(root,'config/settings.json'),{schema_version:1,roots:[f.dir],scopes:{},
    grants:{kilo:[{workspace_id:'saved',path:project}],cline:[{workspace_id:'duplicate',path:project}]}});
  const manager=reloadManager(f);
  assert.deepEqual(manager.grants(),[]);
  await manager.recover();
  assert.deepEqual(manager.grants().map(d=>[d.workspace_id,d.path]),[['saved',project]]);
  assert.ok(manager.directories[0].identity);
  assert.equal(settings().grants.kilo[0].identity,manager.directories[0].identity);
  renameSync(project,project+'-original');
  mkdirSync(project);
  const restarted=reloadManager(f);
  await restarted.recover();
  assert.deepEqual(restarted.grants(),[]);
  assert.deepEqual(restarted.directories,[{...manager.directories[0],offline:true}]);
});

test('an unavailable legacy project survives unrelated edits, adapter removal and restart under its original ID',async t=>{
  const f=managedFixture(t,['kilo']);
  const local={workspace_id:'local',path:join(f.dir,'local')};
  const away={workspace_id:'away',path:join(f.dir,'portable')};
  mkdirSync(local.path);
  atomicJson(join(root,'config/settings.json'),{schema_version:1,roots:[f.dir],scopes:{kilo:'all'},
    grants:{kilo:[local,away],cline:[{...away,workspace_id:'duplicate'}]}});
  const manager=reloadManager(f);
  await manager.scan();
  await manager.recover();
  await manager.action({action:'connect',id:'kilo-1'});
  assert.deepEqual(f.grants.get('kilo').map(d=>d.workspace_id),['local']);
  assert.deepEqual(manager.snapshot().directories.filter(d=>d.offline),[{id:'away',path:away.path,offline:true}]);
  await manager.action({action:'disable',id:'kilo'});
  f.project=join(f.dir,'another');
  mkdirSync(f.project);
  const {workspaceId}=await manager.action({action:'workspace'});
  const saved=settings();
  assert.deepEqual(saved.directories.filter(d=>!d.identity),[away]);
  assert.deepEqual(saved.roots,[f.dir]);
  assert.deepEqual(saved.scopes,{kilo:'all'});
  await manager.action({action:'enable',id:'kilo'});
  assert.deepEqual(f.grants.get('kilo').map(d=>d.workspace_id),['local',workspaceId]);
  await manager.action({action:'remove-adapter',id:'kilo'});
  assert.deepEqual(settings(),saved);

  mkdirSync(away.path);
  const restarted=reloadManager(f);
  await restarted.recover();
  await restarted.action({action:'connect',id:'kilo-1'});
  const recovered=settings().directories.find(d=>d.workspace_id==='away');
  assert.ok(recovered.identity);
  assert.equal(recovered.path,away.path);
  assert.deepEqual(f.grants.get('kilo'),restarted.grants());
  assert.deepEqual(restarted.grants().map(d=>d.workspace_id),['local','away',workspaceId]);
});

test('an unpinned WSL path remains offline until the picker confirms it, including during sync',async t=>{
  const {pickedDirectory}=await import('./workspaces.mjs');
  const f=managedFixture(t,['cline']);
  const remote={workspace_id:'saved',path:'\\\\wsl.localhost\\Ubuntu\\home\\owner\\Project'};
  atomicJson(join(root,'config/settings.json'),{schema_version:1,roots:[],scopes:{},
    grants:{cline:[remote],kilo:[{...remote,workspace_id:'duplicate'}]}});
  const manager=reloadManager(f);
  // A simultaneous explicit observation must not be shared with automatic
  // recovery. Supply the Windows result without contacting a real share.
  const pick=pickedDirectory(remote.path,{win:true,home:'C:\\Users\\owner',env:{},
    resolvePath:p=>p,statPath:()=>({isDirectory:()=>true,dev:12n,ino:34n,birthtimeNs:56n})});
  const [pin]=await Promise.all([pick,manager.recover()]);
  assert.deepEqual(manager.snapshot().directories,[{id:'saved',path:remote.path,offline:true}]);
  await manager.scan();
  await manager.action({action:'connect',id:'cline-1'});
  assert.deepEqual(f.launches[0].launch.workspaces,[]);
  const local=join(f.dir,'local');
  mkdirSync(local);
  f.roots=[{path:remote.path,count:1},{path:local,count:2}];
  const start=f.commands.length;
  await manager.action({action:'sync',id:'cline-1'});
  assert.deepEqual(f.commands.slice(start),[['cline','host.inventory'],['cline','host.update_grants']]);
  assert.deepEqual(f.grants.get('cline').map(d=>d.path),[local]);
  assert.deepEqual(settings().directories.filter(d=>!d.identity),[remote]);
  const changes=await manager.availability(undefined,false,pin);
  const confirmed=manager.observedDirectories(changes);
  assert.deepEqual(confirmed.find(d=>d.workspace_id==='saved'),{...pin,workspace_id:'saved'});
});

test('a stale legacy record cannot take a pinned ID, adopt a replacement or grant a redirected path',async t=>{
  const {pickedDirectory}=await import('./workspaces.mjs');
  const f=managedFixture(t,['cursor']);
  const original=join(f.dir,'original'),other=join(f.dir,'other'),alias=join(f.dir,'alias');
  const local=join(f.dir,'local'),duplicate=join(f.dir,'duplicate'),profile=join(f.dir,'.codex');
  for(const path of [original,other,local,profile])mkdirSync(path);
  const pinned={...await pickedDirectory(original),workspace_id:'pinned'};
  renameSync(original,original+'-away');
  mkdirSync(original);
  symlinkSync(other,alias,'junction');
  symlinkSync(local,duplicate,'junction');
  atomicJson(join(root,'config/settings.json'),{schema_version:1,roots:[],scopes:{},grants:{
    kilo:[{...pinned,path:'relative'},{workspace_id:'pinned',path:other},{workspace_id:'replacement',path:original},
      {workspace_id:'malformed',path:other,identity:''},{workspace_id:'bad id',path:other},
      {workspace_id:'redirect',path:alias},{workspace_id:'private',path:profile},
      {workspace_id:'alias',path:duplicate}],
    cursor:[pinned,{workspace_id:'healthy',path:local}],
  }});
  const manager=reloadManager(f);
  await manager.scan();
  await assert.rejects(manager.action({action:'remove',id:'unknown'}),{code:'invalid_request'});
  await manager.recover();
  await manager.action({action:'connect',id:'cursor-1'});
  assert.deepEqual(f.launches[0].launch.workspaces.map(d=>[d.workspace_id,d.path]),[['healthy',local]]);
  assert.deepEqual(manager.directories.find(d=>d.workspace_id==='pinned'),{...pinned,offline:true});
  assert.equal(manager.directories.some(d=>d.workspace_id==='alias'),false);
  assert.equal(manager.directories.some(d=>d.workspace_id==='replacement'),false);
  assert.equal(manager.directories.find(d=>d.workspace_id==='redirect').offline,true);
});

test('removing an unpinned legacy record wins over an in-flight first verification',async t=>{
  const f=managedFixture(t,['kilo']);
  const row={workspace_id:'returning',path:join(f.dir,'returning')};
  atomicJson(join(root,'config/settings.json'),{schema_version:1,roots:[],scopes:{},grants:{kilo:[row]}});
  const manager=reloadManager(f);
  await manager.recover();
  mkdirSync(row.path);
  const observed=Promise.withResolvers(),resume=Promise.withResolvers();
  const availability=manager.availability.bind(manager);
  t.mock.method(manager,'availability',async(...args)=>{
    const result=await availability(...args);
    if(!args[0]){observed.resolve();await resume.promise;}
    return result;
  });
  const refresh=manager.refreshDirectories();
  await observed.promise;
  await manager.action({action:'remove',id:row.workspace_id});
  resume.resolve();
  await refresh;
  assert.deepEqual(manager.directories,[]);
  assert.deepEqual(settings().directories,[]);
  assert.ok(existsSync(row.path));
});

test('a WSL write keeps the original workspace grant, while replacing its directory withdraws it',async t=>{
  const {pickedDirectory,restoredDirectory}=await import('./workspaces.mjs');
  const {manager}=managedFixture(t,['kilo']);
  const path='\\\\wsl.localhost\\Ubuntu\\home\\owner\\Project';
  const saved=restoredDirectory({workspace_id:'original',path,
    identity:JSON.stringify(['ubuntu','12','34','56'])},true);
  manager.directories=[saved];
  const observe=async(ino,birthtimeNs)=>{
    const pin=await pickedDirectory(path,{win:true,home:'C:\\Users\\owner',env:{},
      resolvePath:async p=>p,statPath:async()=>({isDirectory:()=>true,dev:12n,ino,birthtimeNs})});
    const [before]=manager.directories;
    // Supply the exact picker observation on every platform, without UNC I/O.
    assert.equal(pin.path,before.path);
    const changes=await manager.availability(undefined,false,pin);
    manager.directories=[changes.get(before)??before];
  };
  assert.deepEqual(manager.grants(),[]);
  await observe(34n,57n);
  const [active]=manager.directories;
  assert.deepEqual(manager.grants(),[{workspace_id:'original',path,
    read:[manager.identity],write:[manager.identity],create:[manager.identity]}]);
  await observe(34n,58n);
  assert.equal(manager.directories[0],active);
  await observe(35n,58n);
  assert.deepEqual(manager.grants(),[]);
  assert.deepEqual(manager.directories,[saved]);
});

test('disable, re-enable and removal settle only the selected installation and preserve project data',async t=>{
  const f=managedFixture(t,['kilo','cline']);
  const {manager,act,slots}=f;
  f.project=join(f.dir,'work');
  mkdirSync(f.project);
  await manager.scan();
  await act('connect','kilo-1');
  await act('connect','cline-1');
  const other=slots.get('cline');
  const initial=slots.get('kilo');
  const removals=[];
  manager.desktop.supports=op=>op==='adapter.remove';
  f.onInvoke=(method,params)=>{
    if (method==='adapter.remove') {
      removals.push({params,active:slots.has('kilo'),selected:!!manager.read('connections').kilo});
      return {removed:true};
    }
  };
  f.busy.add('kilo');
  await assert.rejects(act('disable','kilo'),{code:'session_busy'});
  assert.equal(slots.get('kilo'),initial);
  f.busy.clear();
  f.onCommand=({op})=>{
    if (op==='host.unregister') throw Object.assign(Error(),{code:'release_pending'});
  };
  await assert.rejects(act('remove-adapter','kilo-1'),{code:'release_pending'});
  assert.equal(manager.connections.kilo.enabled,true);
  assert.deepEqual(slots.get('kilo'),initial);
  assert.equal(slots.get('cline'),other);
  assert.equal(f.phases.has('wait_confirmation'),false);
  f.onCommand=undefined;
  await act('disable','kilo');
  assert.equal(slots.has('kilo'),false);
  assert.equal(manager.read('connections').kilo.enabled,false);
  assert.equal(manager.snapshot().installations[0].selected,true);
  assert.equal(manager.snapshot().installations[0].enabled,false);
  await manager.recover();
  assert.equal(slots.has('kilo'),false);
  const {workspaceId}=await act('workspace');
  const grants=[{workspace_id:workspaceId,path:f.project,
    read:[manager.identity],write:[manager.identity],create:[manager.identity]}];
  assert.deepEqual(f.grants.get('cline'),grants);
  await act('enable','kilo-1');
  assert.notEqual(slots.get('kilo').generation,initial.generation);
  assert.deepEqual(f.grants.get('kilo'),grants);
  const unchanged=slots.get('cline');
  assert.deepEqual(removals,[]);
  assert.deepEqual(await act('remove-adapter','kilo'),{cache:'clean',removed:1});
  assert.deepEqual(removals,[{params:{agent_id:'kilo'},active:false,selected:false}]);
  assert.equal(manager.read('connections').kilo,undefined);
  assert.equal(manager.snapshot().installations[0].selected,false);
  assert.equal(manager.updates.current('kilo'),undefined);
  assert.equal(slots.get('cline'),unchanged);
  assert.ok(existsSync(join(f.dir,'hosts','kilo-1')));
  assert.ok(existsSync(f.project));
  assert.deepEqual(manager.grants(),grants);
  await act('remove',workspaceId);
  assert.deepEqual(f.grants.get('cline'),[]);
  assert.equal(manager.live.has('kilo'),false);
  assert.ok(existsSync(f.project));
});

test('an unwatched busy snapshot defers to the fenced owner and a native stop veto keeps the same host',async t=>{
  const hub=new SessionHub({async call(op){
    assert.equal(op,'host.describe');
    return {hosts:[manifest],failures:[]};
  }});
  const f=managedFixture(t,['cline'],hub);
  const {manager,act,slots,commands}=f;
  await manager.scan();
  f.project=join(f.dir,'project');
  mkdirSync(f.project);
  const {workspaceId}=await act('workspace');
  await act('connect','cline-1');
  const original=slots.get('cline');
  const host_ref=hub.refs.cline=original.host_ref;
  const manifest={host_ref,profile_epoch:'epoch',operations:{}};
  await hub.describe();
  const entry=hub.register({host_ref,workspace_id:workspaceId},{manifest,mode:'continue',persisted:true,
    binding_id:'binding',session_id:'session',session:{workspace_id:workspaceId,native_handle:'native'}});
  entry.controller=new AbortController();
  entry.running=true;
  await assert.rejects(act('disable','cline'),{code:'session_busy'});
  hub.unwatch(entry.key);
  assert.equal(entry.running,true);
  entry.flight=Promise.resolve();
  await assert.rejects(act('disable','cline'),{code:'session_busy'});
  entry.flight=null;
  entry.reopening=1;
  await assert.rejects(act('disable','cline'),{code:'session_busy'});
  entry.reopening=0;
  assert.equal(commands.some(([,op])=>op==='host.drain'),false);
  const boundary=commands.length;
  f.onCommand=({op})=>{
    if(op==='host.unregister')throw Object.assign(Error(),{code:'wait_confirmation'});
  };
  await assert.rejects(act('disable','cline'),{code:'wait_confirmation'});
  assert.deepEqual(commands.slice(boundary).map(([,op])=>op),
    ['host.status','host.drain','host.unregister','host.status','host.resume']);
  assert.deepEqual(manager.live.get('cline'),original);
  assert.equal(manager.connections.cline.enabled,true);
  assert.equal(hub.requireSession(entry.key),entry);
  f.onCommand=undefined;
  await act('disable','cline');
  assert.equal(slots.size,0);
  assert.equal(manager.connections.cline.enabled,false);
  assert.equal(f.launches.length,1);
});

for (const code of ['wait_confirmation','release_pending']) {
  test('disable preserves a withdrawn generation until its read lease clears ('+code+')',async t=>{
    const {manager,act,slots,launches,commands,phases}=managedFixture(t,['cline']);
    await manager.scan();
    await act('connect','cline-1');
    const original=slots.get('cline');
    let busy=true;
    const owner=manager.command;
    manager.command=async request=>{
      if (request.op==='host.drain' && busy) {
        await owner(request);
        throw Object.assign(Error(),{code:'wait_confirmation'});
      }
      if (request.op==='host.resume' && busy) throw Object.assign(Error(),{code});
      return owner(request);
    };
    await assert.rejects(act('disable','cline'),{code:'session_busy'});
    const withdrawn=slots.get('cline');
    assert.deepEqual(withdrawn,{...original,state:'draining'});
    assert.deepEqual(manager.live.get('cline'),withdrawn);
    assert.equal(manager.snapshot().installations[0].connected,false);
    assert.equal(manager.read('connections').cline.enabled,true);
    await manager.recoverExits();
    assert.deepEqual(manager.live.get('cline'),withdrawn);
    busy=false;
    slots.set('cline',{...withdrawn,host_ref:'cline:another-generation'});
    await manager.recoverExits();
    assert.equal(commands.at(-1)[1],'host.status');
    assert.deepEqual(manager.live.get('cline'),withdrawn);
    slots.set('cline',withdrawn);
    if (code==='wait_confirmation') await act('enable','cline');
    else await manager.recoverExits();
    assert.deepEqual(manager.live.get('cline'),original);
    assert.equal(manager.errors.has('cline-1'),false);
    assert.equal(manager.snapshot().installations[0].connected,true);
    assert.equal(launches.length,1);
    assert.equal(phases.has('wait_confirmation'),false);
    assert.equal(commands.some(([,op])=>op==='host.unregister'),false);
    await act('disable','cline');
    assert.equal(manager.read('connections').cline.enabled,false);
    assert.equal(slots.size,0);
  });
}

test('revoking access during a pending resume never republishes the old grants',async t=>{
  const f=managedFixture(t,['hermes']);
  const {manager,act,slots,launches}=f;
  await manager.scan();
  f.project=join(f.dir,'project');
  mkdirSync(f.project);
  const {workspaceId}=await act('workspace');
  await act('connect','hermes-1');
  let held=true;
  f.onCommand=({op})=>{
    if (held && op==='host.drain') slots.set('hermes',{...slots.get('hermes'),state:'draining'});
    if (held && ['host.drain','host.resume','host.unregister'].includes(op))
      throw Object.assign(Error(),{code:'wait_confirmation'});
  };
  await assert.rejects(act('disable','hermes'),{code:'session_busy'});
  await act('remove',workspaceId);
  await manager.recoverExits();
  assert.equal(manager.live.has('hermes'),false);
  assert.deepEqual(manager.grants(),[]);
  held=false;
  await manager.recoverExits();
  assert.equal(f.commands.filter(([,op])=>op==='host.resume').length,1);
  assert.deepEqual(launches[1].launch.workspaces,[]);
  assert.equal(manager.live.get('hermes').state,'connected');
});

test('an aborted switch retains the replacement fence for explicit release and reconnect',async t=>{
  const f=managedFixture(t,['kilo','cursor']);
  const {manager,act,slots}=f;
  f.rows.push({...f.rows[0],installation_id:'kilo-2'});
  await manager.scan();
  await act('connect','kilo-1');
  await act('connect','cursor-1');
  const original=slots.get('kilo'),other=slots.get('cursor');
  const releases=[];
  let busy=true;
  f.onCommand=async request=>{
    if (request.launch?.installation_id==='kilo-2') await act('cancel','kilo-2');
    const slot=slots.get('kilo');
    if (request.op==='host.unregister' && slot?.installation_id==='kilo-2') {
      releases.push([request.host_ref,request.generation]);
      if (busy) {
        slots.set('kilo',{...slot,state:'releasing'});
        throw Object.assign(Error(),{code:'release_pending'});
      }
    }
  };
  await assert.rejects(act('connect','kilo-2'),{code:'release_pending'});
  const replacement=slots.get('kilo');
  assert.equal(replacement.installation_id,'kilo-2');
  assert.equal(manager.live.has('kilo'),false);
  assert.equal(manager.read('connections').kilo.installation_id,'kilo-1');
  assert.equal(manager.connections.kilo.generation,original.generation);
  await assert.rejects(act('connect','kilo-1'),{code:'release_pending'});
  const stale={...replacement,generation:replacement.generation+1};
  slots.set('kilo',stale);
  await assert.rejects(act('connect','kilo-1'),{code:'stale_generation'});
  assert.equal(slots.get('kilo'),stale);
  assert.equal(releases.length,2);
  slots.set('kilo',replacement);
  busy=false;
  await act('connect','kilo-1');
  assert.deepEqual(releases,Array(3).fill([replacement.host_ref,replacement.generation]));
  assert.equal(slots.get('kilo').installation_id,'kilo-1');
  assert.equal(manager.connections.kilo.generation,slots.get('kilo').generation);
  assert.equal(manager.errors.has('kilo-2'),false);
  assert.equal(slots.get('cursor'),other);
  assert.deepEqual(f.launches.map(r=>r.launch.installation_id),['kilo-1','cursor-1','kilo-2','kilo-1']);
});

test('startup, exit and failed replacement publish a usable discovery manifest before catalog access',async t=>{
  const described=[],published=[];
  const hub=new SessionHub({getTargets:()=>({dsh:workspaceId}),async call(op,target,body,id,match){
    manager.requireWorkspace(target);
    const {host_ref,generation}=f.slots.get('dsh');
    const manifest={host_ref,profile_epoch:'epoch-'+generation,native_version:'version-'+generation,
      operations:{'message.submit':{enabled:false},'model.select':{enabled:false,scopes:[]}}};
    if(op==='host.describe'){
      assert.deepEqual(body,{host_refs:[host_ref]});
      described.push(host_ref);
      return {hosts:[manifest],failures:[]};
    }
    if(op==='session.bind'){
      assert.deepEqual(target,{host_ref,workspace_id:workspaceId});
      assert.deepEqual(match,{profile_epoch:manifest.profile_epoch});
      return {manifest,mode:body.mode,session_id:'session-'+generation,binding_id:'binding-'+generation,
        session:{workspace_id:workspaceId,native_handle:body.native_handle},persisted:true};
    }
    assert.deepEqual(target,{binding_id:'binding-'+generation,session_id:'session-'+generation});
    if(op==='state.read')return {state:'idle',profile_epoch:manifest.profile_epoch,capabilities:manifest,
      controls:{},pending_interactions_summary:{count:0,kinds:[]}};
    assert.equal(op,'history.page');
    return {view_id:'view',cut:'0',records:[],has_more:false};
  }});
  const f=managedFixture(t,['dsh']);
  f.rows.push({...f.rows[0],installation_id:'dsh-2'});
  await f.manager.scan();
  f.project=join(f.dir,'revoked');
  mkdirSync(f.project);
  const {workspaceId:revoked}=await f.act('workspace');
  await f.act('remove',revoked);
  f.project=join(f.dir,'project');
  mkdirSync(f.project);
  const {workspaceId}=await f.act('workspace');
  await f.act('connect','dsh-1');
  f.slots.clear();
  const manager=fixtureManager({dir:f.dir,desktop:f.manager.desktop,identity:f.manager.identity,
    command:f.manager.command,hub,changed(refresh){
      const slot=manager.live.get('dsh');
      if(!refresh||slot?.state!=='connected')return;
      hub.refs.dsh=slot.host_ref;
      hub.state.dsh={status:slot.state};
      published.push(hub.statusPayload().hosts.dsh);
    }});
  const other={host_ref:'pi:unrelated',profile_epoch:'unchanged'};
  hub.manifests.set(other.host_ref,other);
  const bind=async()=>{
    const {host_ref,generation}=f.slots.get('dsh');
    assert.equal(described.at(-1),host_ref);
    assert.equal(published.at(-1).connected,true);
    assert.equal(published.at(-1).version,'version-'+generation);
    assert.equal(hub.manifests.get(other.host_ref),other);
    const request={host:'dsh',workspaceId,nativeHandle:'same-handle',mode:'read',
      requestId:'00000000-0000-4000-8000-'+String(generation).padStart(12,'0')};
    const session=await hub.bindSession(request);
    assert.equal(session.hostRef,host_ref);
    assert.equal(session.epoch,'epoch-'+generation);
    const original=hub.requireSession(session.key);
    // Even replaying the request ID must reach the workspace grant check.
    await assert.rejects(hub.bindSession({...request,workspaceId:revoked}),{code:'grant_denied'});
    assert.equal(hub.requireSession(session.key),original);
    assert.equal(original.workspaceId,workspaceId);
    assert.equal(original.reopening,undefined);
  };
  await manager.recover();
  await bind();
  f.slots.delete('dsh');
  await manager.recoverExits();
  await bind();
  f.onCommand=({launch})=>{
    if(launch?.installation_id==='dsh-2')throw Object.assign(Error(),{code:'bad_ready'});
  };
  await assert.rejects(manager.action({action:'connect',id:'dsh-2'}),{code:'bad_ready'});
  assert.equal(f.slots.get('dsh').installation_id,'dsh-1');
  await bind();
  assert.equal(new Set(described).size,3);
});

test('failed switch commit restores the last selection only after the replacement has exited',async t=>{
  const hub=new SessionHub({async call(op){
    assert.equal(op,'host.describe');
    return {hosts:[{host_ref:slots.get('opencode').host_ref}],failures:[]};
  }});
  const f=managedFixture(t,['opencode'],hub);
  const {manager,act,slots,launches}=f;
  f.rows.push({...f.rows[0],installation_id:'opencode-2'});
  await manager.scan();
  await act('connect','opencode-1');
  const save=manager.save.bind(manager);
  manager.save=(name,value)=>{
    if (name==='connections' && value.opencode.installation_id==='opencode-2')
      throw Object.assign(Error(),{code:'installation_io'});
    save(name,value);
  };
  let pending=true;
  f.onCommand=({op})=>{
    if (op==='host.unregister' && slots.get('opencode')?.installation_id==='opencode-2' && pending)
      return {state:'releasing'};
  };
  await assert.rejects(act('connect','opencode-2'),{code:'release_pending'});
  await manager.recoverExits();
  assert.equal(manager.live.size,0);
  assert.equal(launches.length,2);
  pending=false;
  await manager.recoverExits();
  await manager.recoverExits();
  assert.equal(manager.live.get('opencode').installation_id,'opencode-1');
  assert.ok(hub.manifests.has(slots.get('opencode').host_ref));
  assert.equal(manager.read('connections').opencode.generation,slots.get('opencode').generation);
  assert.deepEqual(launches.map(r=>r.launch.installation_id),['opencode-1','opencode-2','opencode-1']);
  assert.equal(manager.jobs.size,0);
});

test('confirmed exits allow one fenced restart per activation and never replay pending work',async t=>{
  const f=managedFixture(t,['opencode','copilot','hermes']);
  const {manager,slots,act}=f;
  await manager.scan();
  for (const r of f.rows) await act('connect',r.installation_id);
  const first=slots.get('opencode'),other=slots.get('copilot');
  slots.set('opencode',{...first,state:'recovery_required'});
  f.busy.add('hermes');
  slots.delete('hermes');
  await manager.recoverExits();
  const second=slots.get('opencode');
  assert.notEqual(second.generation,first.generation);
  assert.equal(manager.read('connections').opencode.generation,second.generation);
  assert.equal(manager.live.has('hermes'),false);
  assert.equal(manager.errors.get('hermes-1'),'recovery_required');
  slots.delete('opencode');
  await manager.recoverExits();
  await manager.recoverExits();
  assert.equal(manager.errors.get('opencode-1'),'recovery_required');
  assert.equal(manager.live.has('opencode'),false);
  assert.equal(f.launches.length,4);
  assert.equal(slots.get('copilot'),other);
  await act('connect','opencode-1');
  slots.delete('opencode');
  f.onCommand=({agent_id,op})=>{
    if (agent_id==='opencode' && op==='host.register')
      throw Object.assign(Error(),{code:'authentication_required'});
  };
  await manager.recoverExits();
  const attempts=f.commands.filter(([id,op])=>id==='opencode' && op==='host.register').length;
  await manager.recoverExits();
  assert.equal(manager.errors.get('opencode-1'),'authentication_required');
  assert.equal(attempts,4);
  assert.equal(f.commands.filter(([id,op])=>id==='opencode' && op==='host.register').length,attempts);
  assert.equal(f.phases.has('wait_confirmation'),false);
  assert.ok(f.commands.every(([,op])=>op.startsWith('host.')));
  assert.ok(f.invocations.every(({method})=>['discovery.scan','adapter.verify'].includes(method)));
});

test('a stale status reply cannot tear down a replacement or undo a failed grant revocation',async t=>{
  const f=managedFixture(t,['cursor','qoder']);
  const {manager,act,slots}=f;
  await manager.scan();
  await act('connect','cursor-1');
  await act('connect','qoder-1');
  const waiting=Promise.withResolvers(),reply=Promise.withResolvers();
  let first=true;
  f.onCommand=({agent_id,op})=>{
    if (first && agent_id==='cursor' && op==='host.status') {
      first=false;
      waiting.resolve();
      return reply.promise;
    }
  };
  const monitoring=manager.recoverExits();
  await waiting.promise;
  await act('connect','cursor-1');
  const replacement=slots.get('cursor');
  reply.resolve({state:'stopped'});
  await monitoring;
  assert.equal(manager.live.get('cursor'),replacement);
  f.project=join(f.dir,'project');
  mkdirSync(f.project);
  const {workspaceId}=await act('workspace');
  f.onCommand=({agent_id,op})=>{
    if (op==='host.update_grants' && agent_id==='cursor')
      throw Object.assign(Error(),{code:'wait_confirmation'});
  };
  await assert.rejects(act('remove',workspaceId),{code:'wait_confirmation'});
  assert.equal(manager.live.has('cursor'),false);
  assert.equal(manager.errors.get('cursor-1'),'recovery_required');
  assert.deepEqual(manager.grants(),[]);
  assert.deepEqual(f.grants.get('qoder'),[]);
  await manager.recoverExits();
  assert.equal(f.launches.length,3);
});

function activationFixture(t) {
  const f=managedFixture(t,['kilo']);
  const [first]=f.rows;
  first.file_identity={volume:'1'.repeat(16),file:'1'.repeat(32)};
  f.rows.push({...first,installation_id:'kilo-2',entry_path:join(f.dir,'second','cli.js'),
    file_identity:{...first.file_identity,file:'2'.repeat(32)}});
  // Keep the path and reported ID unchanged. A concurrent discovery can
  // publish a new row, but it cannot change the selection of a pending job.
  f.replace=index=>{
    f.rows[index].file_identity={...first.file_identity,file:'3'.repeat(32)};
    return f.manager.scan();
  };
  return f;
}

for (const stage of ['busy','withdrawn','confirmed drain']) {
  test('a replaced target cannot disrupt the original session during confirmation ('+stage+')',async t=>{
    const f=activationFixture(t);
    const {manager,act,slots,commands}=f;
    await manager.scan();
    await act('connect','kilo-1');
    const original=slots.get('kilo'),applied=manager.applied.get('kilo');
    const waiting=Promise.withResolvers(),changed=manager.changed;
    manager.changed=()=>{
      changed();
      if (manager.jobs.get('kilo')?.phase==='wait_confirmation') waiting.resolve();
    };
    if (stage==='withdrawn') {
      f.onCommand=({op})=>{
        if (op==='host.drain') {
          slots.set('kilo',{...original,state:'draining'});
          throw Object.assign(Error(),{code:'wait_confirmation'});
        }
      };
    } else f.busy.add('kilo');
    const switching=act('connect','kilo-2');
    await waiting.promise;
    const boundary=commands.length;
    f.busy.clear();
    if (stage==='confirmed drain') {
      f.onCommand=async({op})=>{
        if (op==='host.drain') await f.replace(1);
      };
    } else {
      f.onCommand=undefined;
      await f.replace(1);
    }
    await act('confirm','kilo-2');
    await assert.rejects(switching,{code:'invalid_host_binary'});
    const expected=stage==='busy'?[]:['host.status','host.resume'];
    if (stage==='confirmed drain') expected.unshift('host.drain');
    assert.deepEqual(commands.slice(boundary).map(([,op])=>op),expected);
    assert.deepEqual(slots.get('kilo'),original);
    assert.equal(manager.live.get('kilo'),slots.get('kilo'));
    assert.equal(manager.applied.get('kilo'),applied);
    assert.equal(manager.read('connections').kilo.generation,original.generation);
    assert.equal(manager.jobs.size,0);
  });
}

test('replacement during unregister restores the committed host without launching the new entry',async t=>{
  const f=activationFixture(t);
  const {manager,act,slots,launches}=f;
  await manager.scan();
  await act('connect','kilo-1');
  const original=slots.get('kilo');
  const releasing=Promise.withResolvers(),finish=Promise.withResolvers();
  f.onCommand=({op})=>{
    if (op==='host.unregister') {
      releasing.resolve();
      return finish.promise;
    }
  };
  const switching=act('connect','kilo-2');
  await releasing.promise;
  await f.replace(1);
  finish.resolve();
  await assert.rejects(switching,{code:'invalid_host_binary'});
  assert.deepEqual(launches.map(r=>r.launch.installation_id),['kilo-1','kilo-1']);
  assert.equal(existsSync(join(f.dir,'hosts','kilo-2')),false);
  assert.notEqual(slots.get('kilo').generation,original.generation);
  assert.equal(manager.read('connections').kilo.generation,slots.get('kilo').generation);
  assert.equal(manager.live.get('kilo'),slots.get('kilo'));
  assert.equal(manager.pendingReleases.size,0);
});

test('reactivation cannot roll back to a replacement discovered under the same ID during release',async t=>{
  const f=activationFixture(t);
  const {manager,act,slots}=f;
  await manager.scan();
  await act('connect','kilo-1');
  const committed=manager.read('connections');
  f.onCommand=async({op})=>{
    if (op==='host.unregister') await f.replace(0);
  };
  await assert.rejects(act('connect','kilo-1'),{code:'recovery_required'});
  await manager.recoverExits();
  assert.equal(f.commands.filter(([,op])=>op==='host.register').length,1);
  assert.equal(slots.size,0);
  assert.equal(manager.live.size,0);
  assert.deepEqual(manager.read('connections'),committed);
});

test('a switch uses the final package root and exit recovery retains the launched file identity',async t=>{
  const f=activationFixture(t);
  const {manager,act,slots,launches}=f;
  await manager.scan();
  await act('connect','kilo-1');
  const qualified=join(f.dir,'second');
  f.onCommand=({op})=>{
    if (op==='host.unregister') f.rows[1].package_root=qualified;
  };
  await act('connect','kilo-2');
  assert.equal(launches.at(-1).launch.installation.package_root,qualified);
  await f.replace(1);
  slots.delete('kilo');
  await manager.recoverExits();
  assert.equal(manager.errors.get('kilo-2'),'invalid_host_binary');
  assert.equal(launches.length,2);
  assert.equal(manager.live.size,0);
});

test('cancellation during the final discovery prevents launch and leaves rollback independent',async t=>{
  const f=activationFixture(t);
  const {manager,act,slots}=f;
  await manager.scan();
  await act('connect','kilo-1');
  f.onInvoke=async(method,params)=>{
    if (method==='discovery.scan' && params.only && params.entries[0]===f.rows[1].entry_path && !slots.has('kilo'))
      await act('cancel','kilo-2');
  };
  await assert.rejects(act('connect','kilo-2'),{code:'cancelled'});
  assert.deepEqual(f.launches.map(r=>r.launch.installation_id),['kilo-1','kilo-1']);
  assert.equal(existsSync(join(f.dir,'hosts','kilo-2')),false);
  assert.equal(manager.live.get('kilo'),slots.get('kilo'));
  assert.equal(manager.errors.has('kilo-2'),false);
});

for (const recovering of [false,true]) {
  test('a queued registration validates once inside its launch slot (recovery='+recovering+')',async t=>{
    const f=activationFixture(t);
    const {manager,act,invocations}=f;
    await manager.scan();
    if (recovering) manager.connections.kilo={installation_id:'kilo-1',enabled:true,adapter_version:builtinVersion};
    const queued=Promise.withResolvers(),release=Promise.withResolvers();
    const changed=manager.changed;
    let blockers;
    manager.changed=()=>{
      changed();
      // Occupy both real permits after adapter verification and just before
      // the service submits the registration to the limiter.
      if (!blockers && manager.jobs.get('kilo')?.phase==='start') {
        blockers=[0,1].map(()=>manager.updates.runLimited(()=>release.promise));
        queued.resolve();
      }
    };
    const pending=recovering ? manager.recover() : assert.rejects(act('connect','kilo-1'),{code:'invalid_host_binary'});
    await queued.promise;
    await assert.rejects(act('connect','kilo-2'),{code:'session_busy'});
    await f.replace(0);
    release.resolve();
    await Promise.all([...blockers,pending]);
    assert.equal(invocations.filter(i=>i.method==='discovery.scan' && i.params.only).length,1);
    assert.equal(manager.errors.get('kilo-1'),'invalid_host_binary');
    assert.equal(f.commands.some(([,op])=>op==='host.register'),false);
    assert.equal(existsSync(join(f.dir,'hosts','kilo-1')),false);
    assert.equal(manager.jobs.size,0);
  });
}

test('rollback revalidates the old installation after the workspace refresh',async t=>{
  const f=activationFixture(t);
  const {manager,act,slots}=f;
  await manager.scan();
  await act('connect','kilo-1');
  const committed=manager.read('connections');
  const refreshing=Promise.withResolvers(),finish=Promise.withResolvers();
  const availability=manager.availability.bind(manager);
  f.onCommand=({launch})=>{
    if (launch?.installation_id==='kilo-2') {
      manager.availability=async(...args)=>{
        refreshing.resolve();
        await finish.promise;
        return availability(...args);
      };
      throw Object.assign(Error(),{code:'bad_ready'});
    }
  };
  const switching=act('connect','kilo-2');
  await refreshing.promise;
  await f.replace(0);
  finish.resolve();
  await assert.rejects(switching,{code:'recovery_required'});
  await manager.recoverExits();
  assert.equal(f.commands.filter(([,op])=>op==='host.register').length,2);
  assert.equal(slots.size,0);
  assert.equal(manager.live.size,0);
  assert.equal(manager.pendingReleases.size,0);
  assert.deepEqual(manager.read('connections'),committed);
});

test('Windows npm revalidation accepts only separator changes under the original file identity',async t=>{
  const f=managedFixture(t,['dsh']);
  const {manager,act,rows}=f;
  const file_identity={volume:'1'.repeat(16),file:'2'.repeat(32)};
  const id='dsh-'+file_identity.volume+'-'+file_identity.file;
  const root='C:\\npm\\node_modules\\@deepseek-ai/dsh';
  const entry=root+'\\lib/bin.js';
  Object.assign(rows[0],{installation_id:id,platform:'windows',file_identity,entry_path:entry,package_root:root});
  await manager.scan();
  const fresh={...rows[0],entry_path:entry.replaceAll('/','\\'),package_root:root.replaceAll('/','\\')};
  rows[0]=fresh;
  await act('connect',id);
  assert.deepEqual(f.launches[0].launch.installation,
    {kind:'npm',entry_path:fresh.entry_path,package_root:fresh.package_root});
  const original=f.slots.get('dsh');
  for(const change of [
    {agent_id:'pi'}, {installation_id:id+'-other'}, {file_identity:undefined},
    {file_identity:{...file_identity,file:'3'.repeat(32)}},
    {file_identity:{...file_identity,volume:'4'.repeat(16)},entry_path:entry},
    {entry_path:fresh.entry_path.replace('lib','Lib')},
    {entry_path:fresh.entry_path.replace('lib','other\\..\\lib')},
    {platform:'linux'},
  ]){
    rows[0]={...fresh,...change};
    await assert.rejects(act('connect',id),{code:'invalid_host_binary'});
    assert.equal(f.slots.get('dsh'),original);
  }
  assert.equal(f.commands.some(([,op])=>op==='host.drain'),false);
  assert.equal(f.launches.length,1);
});

test('revalidation rejects a different agent and keeps the existing workspace boundary',async t=>{
  const f=managedFixture(t,['qoder']);
  const {manager,act}=f;
  await manager.scan();
  f.rows[0].agent_id='cursor';
  await assert.rejects(act('connect','qoder-1'),{code:'invalid_host_binary'});
  assert.equal(f.launches.length,0);
  f.rows[0].agent_id='qoder';
  for (const name of ['.codex','.claude','project']) {
    const path=join(f.dir,name);
    mkdirSync(path,{recursive:true});
    f.roots.push({path,count:2});
  }
  await act('connect','qoder-1');
  assert.deepEqual(manager.counts.get('qoder-1'),{workspaces:1,sessions:2});
  await act('sync','qoder-1');
  assert.deepEqual(manager.grants().map(g=>g.path),[join(f.dir,'project')]);
  f.project=join(f.dir,'alias');
  symlinkSync(join(f.dir,'.claude'),f.project,'junction');
  await assert.rejects(act('workspace'),{code:'workspace_unavailable'});
});

test('workspace control grants distinguish session modes, permissions and interaction approvals',()=>{
  const refs=Object.fromEntries(additional.map(id=>[id,id+':managed-instance']));
  const targets=Object.fromEntries(additional.map(id=>[id,'project-'+id]));
  delete targets.cursor;
  const grants=JSON.parse(controlGrants('local-peer',refs,targets));
  assert.equal(grants.length,additional.length-1);
  for (const {peer,host,workspace,operations} of grants) {
    const id=host.split(':')[0];
    assert.equal(peer,'local-peer');
    assert.equal(workspace,targets[id]);
    for (const op of ['permission.list','permission.select','mode.list','mode.select',
      'interaction.claim','interaction.read','interaction.respond','attempt.cancel'])
      assert.ok(operations.includes(op),op);
  }
});

test('startup waits for a staged release and an exit reuses the active version until explicit reactivation',async t=>{
  const f=managedFixture(t,['cline']);
  const {manager,act}=f;
  await manager.scan();
  manager.connections.cline={installation_id:'cline-1',enabled:true,adapter_version:builtinVersion};
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const asset={version:'2.0.0.26.1225.1',size_bytes:42,sha256:'a'.repeat(64),notes:'Upgrade'};
  const payload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters:{cline:asset}});
  manager.updates.keys=[publicKey.export({format:'pem',type:'spki'})];
  manager.updates.download=async()=>JSON.stringify({payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')});
  await act('check-updates');
  const release=Promise.withResolvers();
  f.onInvoke=async(method,params)=>{
    if (method==='adapter.install') {
      assert.deepEqual(params.asset,asset);
      await release.promise;
      return {adapter:join(f.dir,'adapters','cline','launch.mjs'),adapter_version:asset.version};
    }
  };
  const updating=act('update','cline');
  const recovering=manager.recover();
  await assert.rejects(act('connect','cline-1'),{code:'session_busy'});
  assert.equal(f.launches.length,0);
  release.resolve();
  await Promise.all([updating,recovering]);
  assert.equal(manager.connections.cline.adapter_version,asset.version);
  assert.equal(f.launches.length,1);
  await act('rollback','cline');
  assert.equal(manager.updates.current('cline'),builtinVersion);
  assert.equal(f.launches.length,1);
  f.slots.delete('cline');
  await manager.recoverExits();
  assert.equal(manager.connections.cline.adapter_version,asset.version);
  assert.equal(manager.updates.current('cline'),builtinVersion);
  assert.equal(f.launches.length,2);
  await act('connect','cline-1');
  assert.equal(manager.connections.cline.adapter_version,builtinVersion);
  assert.equal(f.invocations.filter(i=>i.method==='adapter.install').length,1);
});

test('recovery never substitutes a bundled package for an unverified newer selection',async t=>{
  const f=managedFixture(t,['zcode']);
  await f.manager.scan();
  f.manager.connections.zcode={installation_id:'zcode-1',enabled:true,adapter_version:'2.0.0.26.1225.1'};
  await f.manager.recover();
  assert.equal(f.manager.errors.get('zcode-1'),'invalid_package');
  assert.deepEqual(f.invocations.map(i=>i.method),['discovery.scan']);
  assert.deepEqual(f.commands,[]);
});

test('a redirected hosts directory cannot create state inside a native installation',async t=>{
  const f=managedFixture(t,['minimax-code']);
  await f.manager.scan();
  const native=join(f.dir,'native');
  mkdirSync(native);
  symlinkSync(native,join(f.dir,'hosts'),'junction');
  await assert.rejects(f.act('connect','minimax-code-1'),{code:'invalid_request'});
  assert.equal(existsSync(join(native,'minimax-code-1')),false);
  assert.equal(f.launches.length,0);
  assert.deepEqual(f.manager.connections,{});
});

function packagedFixture(t) {
  const f=managedFixture(t,['pi']);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const adapters=Object.fromEntries(Object.entries(frozen.adapters).map(([id,{artifacts:[pin]}])=>
    [id,{version:builtinVersion,size_bytes:pin.size_bytes,sha256:pin.sha256,notes:'Initial release'}]));
  const signed=(adapters,arch=process.arch)=>{
    const payload=JSON.stringify({format:'rovewire-windows-'+arch+'-r3-v1',adapters});
    return {payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')};
  };
  const receipt=signed(adapters);
  const index=JSON.stringify(receipt);
  const install={agent_id:'pi',bundled:true,asset:adapters.pi,
    index_sha256:createHash('sha256').update(index).digest('hex')};
  f.manager.updates.keys=[publicKey.export({format:'pem',type:'spki'})];
  f.manager.updates.download=()=>{ f.downloads++; throw Error('offline'); };
  f.probe=()=>({bundled:true,index});
  f.onInvoke=(method,params)=>{
    if (method==='adapter.install') {
      assert.deepEqual(params,install);
      return {adapter:process.execPath,adapter_version:builtinVersion};
    }
  };
  return Object.assign(f,{receipt,install,index,signed,downloads:0});
}

test('explicit reconnect replaces a signed foreign selection with the verified native bundle',async t=>{
  const f=packagedFixture(t);
  const {manager,act}=f;
  await manager.scan();
  const version='0.0.0.26.1224.1';
  const other=process.arch==='arm64'?'x64':'arm64';
  const legacy=f.signed({pi:{...f.install.asset,version,sha256:'e'.repeat(64)}},other);
  manager.connections.pi={installation_id:'pi-1',enabled:true,adapter_version:version};
  manager.save('update-pi',{current:legacy,previous:null});
  await manager.recover();
  assert.equal(f.launches.length,0);
  assert.equal(f.downloads,0);
  assert.deepEqual(manager.read('update-pi').current,legacy);
  await act('connect','pi-1');
  assert.equal(f.downloads,0);
  assert.equal(f.launches.length,1);
  assert.equal(manager.connections.pi.adapter_version,builtinVersion);
  assert.deepEqual(manager.read('update-pi'),{current:f.receipt,previous:null});
  assert.deepEqual(manager.updates.selectedAsset('pi'),f.install.asset);
});

test('migration rejects tampering, mismatched versions, downgrades and active owners',async t=>{
  const f=packagedFixture(t);
  const {manager}=f;
  const other=process.arch==='arm64'?'x64':'arm64';
  const version='0.0.0.26.1224.1';
  const legacy=f.signed({pi:{...f.install.asset,version}},other);
  manager.connections.pi={installation_id:'pi-1',enabled:true,adapter_version:version};
  const eligible=current=>{
    manager.save('update-pi',{current,previous:null});
    return manager.updates.canMigrateArchitecture('pi');
  };
  assert.equal(eligible(legacy),true);
  assert.equal(eligible({...legacy,payload:legacy.payload+' '}),false);
  assert.equal(eligible(f.signed({pi:{...f.install.asset,version}})),false);
  manager.live.set('pi',{});
  assert.equal(eligible(legacy),false);
  manager.live.clear();
  manager.connections.pi.adapter_version=newerVersion;
  assert.equal(eligible(legacy),false);
  assert.equal(eligible(f.signed({pi:{...f.install.asset,version:newerVersion}},other)),false);
});

test('first connect installs the paired ZIP while a background update check is still pending',async t=>{
  const f=packagedFixture(t);
  const {manager,act}=f;
  await manager.scan();
  const gate=Promise.withResolvers();
  manager.updates.download=()=>{ f.downloads++; return gate.promise; };
  const checking=manager.updates.refresh();
  try {
    await act('connect','pi-1');
    assert.equal(manager.updates.checking,true);
    assert.equal(f.downloads,1);
    assert.equal(f.launches.length,1);
    assert.deepEqual(f.invocations.filter(i=>i.method.startsWith('adapter.')),[
      {method:'adapter.verify',params:{agent_id:'pi',bundled:true}},
      {method:'adapter.install',params:f.install},
    ]);
    assert.equal(f.phases.has('download'),false);
    assert.deepEqual(manager.read('update-pi'),{current:f.receipt,previous:null});
    assert.equal(manager.connections.pi.adapter_version,builtinVersion);
    assert.deepEqual(fixtureUpdates(manager).selectedAsset('pi'),f.install.asset);
  } finally {
    gate.reject(Error('offline'));
    await checking;
  }
  f.probe=()=>assert.fail('a verified cache should restore without opening packaged files');
  f.slots.clear();
  const restored=reloadManager(f);
  restored.updates=new AdapterUpdates(restored,manager.updates.known,manager.updates.keys);
  await restored.recover();
  assert.equal(restored.live.has('pi'),true);
  assert.deepEqual(restored.updates.selectedAsset('pi'),f.install.asset);
});

test('a newer offer stays optional and explicit update and rollback retain both signed receipts',async t=>{
  const f=packagedFixture(t);
  const {manager,act}=f;
  const latest={...f.install.asset,version:newerVersion,sha256:'a'.repeat(64)};
  const offer=f.signed({pi:latest});
  manager.updates.download=async()=>{ f.downloads++; return JSON.stringify(offer); };
  await manager.scan();
  await act('check-updates');
  await act('connect','pi-1');
  assert.equal(manager.updates.current('pi'),builtinVersion);
  assert.equal(manager.updates.snapshot().rows.find(r=>r.id==='pi').available,true);
  f.probe=()=>assert.fail('an update or rollback used a packaged ZIP');
  f.onInvoke=(method,params)=>{
    if (method==='adapter.install') {
      assert.deepEqual(params,{agent_id:'pi',asset:latest});
      return {adapter:process.execPath,adapter_version:latest.version};
    }
    if (method==='adapter.verify') assert.deepEqual(params,{agent_id:'pi',asset:f.install.asset});
  };
  await act('update','pi');
  assert.deepEqual(manager.read('update-pi'),{current:offer,previous:f.receipt});
  await act('rollback','pi');
  assert.deepEqual(manager.updates.selectedAsset('pi'),f.install.asset);
  assert.equal(f.launches.length,1);
  assert.equal(f.downloads,1);
});

test('packaged failures never fetch another version or commit an unregistered receipt',async t=>{
  const f=packagedFixture(t);
  const {manager,act,probe,onInvoke}=f;
  await manager.scan();
  f.probe=()=>{throw Object.assign(Error(),{code:'invalid_package'});};
  await assert.rejects(act('connect','pi-1'),{code:'invalid_package'});
  f.probe=()=>({bundled:true,index:f.index.replace('Initial','Altered')});
  await assert.rejects(act('connect','pi-1'),{code:'invalid_index'});
  f.probe=probe;
  const keys=manager.updates.keys;
  manager.updates.keys=[];
  await assert.rejects(act('connect','pi-1'),{code:'invalid_index'});
  manager.updates.keys=keys;
  assert.equal(f.invocations.some(i=>i.method==='adapter.install'),false);
  f.onInvoke=method=>{
    if (method==='adapter.install') throw Object.assign(Error(),{code:'invalid_package'});
  };
  await assert.rejects(act('connect','pi-1'),{code:'invalid_package'});
  f.onInvoke=method=>method==='adapter.install' && {adapter:process.execPath,adapter_version:newerVersion};
  await assert.rejects(act('connect','pi-1'),{code:'invalid_package'});
  assert.equal(f.commands.length,0);
  f.onInvoke=onInvoke;
  f.onCommand=({op})=>{
    if (op==='host.register') throw Object.assign(Error(),{code:'bad_ready'});
  };
  await assert.rejects(act('connect','pi-1'),{code:'bad_ready'});
  assert.equal(f.downloads,0);
  assert.deepEqual(manager.connections,{});
  assert.equal(manager.read('update-pi',null),null);
  assert.equal(f.launches.length,0);
});

test('manual import still requires the picker and a later repair keeps the original selection',async t=>{
  const f=packagedFixture(t);
  const {manager,act,probe,onInvoke}=f;
  await manager.scan();
  f.probe=()=>assert.fail('manual import used a packaged ZIP');
  f.onInvoke=(method,params)=>{
    if (method==='picker.adapter') return {selected:true};
    if (method==='adapter.install') {
      assert.deepEqual(params,{agent_id:'pi',offline:true});
      return {adapter:process.execPath,adapter_version:builtinVersion};
    }
  };
  await act('offline','pi-1');
  assert.equal(f.invocations.filter(i=>i.method==='picker.adapter').length,1);
  const pair=manager.read('update-pi');
  f.probe=probe;
  f.onInvoke=(method,params)=>{
    if (method==='adapter.verify') throw Object.assign(Error(),{code:'not_installed'});
    return onInvoke(method,params);
  };
  await act('connect','pi-1');
  assert.equal(f.downloads,0);
  assert.equal(f.launches.length,2);
  assert.deepEqual(manager.read('update-pi'),pair);
  assert.deepEqual(pair.current,{builtin:builtinVersion});
});

test('the first offline install verifies a signed sibling index before selection', async t => {
  const f=managedFixture(t,['kimi-code']);
  const {manager}=f;
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const asset={version:newerVersion,notes:'Candidate',size_bytes:100,sha256:'d'.repeat(64)};
  const payload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters:{'kimi-code':asset}});
  const signature=sign(null,Buffer.from(payload),privateKey).toString('base64');
  const envelope={payload,signature};
  let index={payload:payload.replace('Candidate','Other'),signature}, installs=0;
  manager.updates.keys=[publicKey.export({format:'pem',type:'spki'})];
  manager.updates.download=async()=>assert.fail('an offline import cannot fetch the index');
  f.onInvoke=(method,params)=>{
    if (method==='picker.adapter') return {selected:true,index};
    if (method==='adapter.install') {
      assert.equal(params.offline,true);
      assert.deepEqual(params.asset,asset);
      installs++;
      return {adapter:join(f.dir,'adapters','kimi-code','launch.mjs'), adapter_version:asset.version};
    }
  };
  await manager.scan();
  await assert.rejects(f.act('offline','kimi-code-1'),{code:'invalid_index'});
  const stale=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',
    adapters:{'kimi-code':{...asset,version:'0.0.0.26.1225.1'}}});
  index={payload:stale,signature:sign(null,Buffer.from(stale),privateKey).toString('base64')};
  await assert.rejects(f.act('offline','kimi-code-1'),{code:'invalid_index'});
  assert.equal(installs,0);
  assert.equal(f.launches.length,0);
  assert.equal(manager.read('update-kimi-code',null),null);
  index=envelope;
  await f.act('offline','kimi-code-1');
  assert.equal(installs,1);
  assert.equal(f.launches.length,1);
  assert.deepEqual(manager.read('update-kimi-code',null),{current:envelope,previous:null});
  assert.equal(manager.connections['kimi-code'].adapter_version,asset.version);
});

function adapterRepairFixture(t,agent='pi') {
  const f=managedFixture(t,[agent]);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const asset={version:'2.0.0.26.1225.1',notes:'Selected',size_bytes:42,sha256:'b'.repeat(64)};
  const signed=entry=>{
    const payload=JSON.stringify({format:'rovewire-windows-'+process.arch+'-r3-v1',adapters:{[agent]:entry}});
    return {payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')};
  };
  const receipt=signed(asset),requests=[];
  f.manager.updates.keys=[publicKey.export({format:'pem',type:'spki'})];
  f.manager.updates.download=async version=>{ requests.push(version); return JSON.stringify(receipt); };
  return Object.assign(f,{asset,signed,receipt,requests});
}

test('a separately signed agent at the frozen version repairs from its own receipt',async t=>{
  const f=adapterRepairFixture(t,'zcode');
  const {manager,act}=f;
  const asset={...f.asset,version:builtinVersion};
  const receipt=f.signed(asset);
  await manager.scan();
  manager.connections.zcode={installation_id:'zcode-1',enabled:false,adapter_version:builtinVersion};
  manager.save('update-zcode',{current:receipt,previous:null});
  const {known,keys,download}=manager.updates;
  manager.updates=new AdapterUpdates(manager,known,keys,download,legacy);
  f.probe=()=>assert.fail('the adapter was never part of the frozen catalog');
  f.onInvoke=(method,params)=>{
    if (method==='adapter.verify') throw Object.assign(Error(),{code:'not_installed'});
    if (method==='adapter.install') {
      assert.deepEqual(params.asset,asset);
      assert.equal(params.bundled,undefined);
      return {adapter:process.execPath,adapter_version:builtinVersion};
    }
  };
  await act('enable','zcode');
  assert.deepEqual(manager.updates.selectedAsset('zcode'),asset);
  assert.deepEqual(f.requests,[]);
});

test('manual repair reinstalls the signed archive without replacing the receipt or fetching latest',async t=>{
  const f=adapterRepairFixture(t);
  const {manager,act,asset,receipt,requests}=f;
  await manager.scan();
  await act('connect','pi-1');
  const original=f.slots.get('pi');
  f.probe=()=>assert.fail('newer signed selections cannot use a bundled repair');
  let wrong=true;
  f.onInvoke=(method,params)=>{
    if (method==='adapter.verify') throw Object.assign(Error(),{code:wrong?'invalid_package':'not_installed'});
    if (method==='picker.adapter') {
      assert.deepEqual(params.asset,asset);
      return {selected:true};
    }
    if (method==='adapter.install') {
      assert.deepEqual(params.asset,asset);
      return {adapter:process.execPath,adapter_version:wrong?builtinVersion:asset.version};
    }
  };
  await assert.rejects(act('connect','pi-1'),{code:'invalid_package'});
  assert.equal(f.slots.get('pi'),original);
  wrong=false;
  await act('connect','pi-1');
  await act('offline','pi-1');
  assert.deepEqual(requests,[undefined]);
  assert.deepEqual(f.invocations.filter(c=>c.method==='adapter.install').map(c=>!!c.params.offline),[false,false,true]);
  assert.deepEqual(manager.read('update-pi'),{current:receipt,previous:null});
  assert.equal(manager.connections.pi.adapter_version,asset.version);
});

test('a missing bundled rollback never upgrades on reconnect and accepts its exact offline ZIP',async t=>{
  const f=adapterRepairFixture(t);
  const {manager,act,asset,requests}=f;
  await manager.scan();
  manager.connections.pi={installation_id:'pi-1',enabled:false,adapter_version:builtinVersion};
  f.onInvoke=method=>{
    if (method==='adapter.install') return {adapter:process.execPath,adapter_version:asset.version};
  };
  await act('check-updates');
  await act('update','pi');
  await act('enable','pi');
  await act('rollback','pi');
  const live=f.slots.get('pi');
  const pair=manager.read('update-pi');
  assert.deepEqual(pair.current,{builtin:builtinVersion});
  let version=asset.version;
  f.onInvoke=(method,params)=>{
    if (method==='adapter.verify') throw Object.assign(Error(),{code:'not_installed'});
    if (method==='picker.adapter') return {selected:true};
    if (method==='adapter.install') {
      assert.equal(params.offline,true);
      assert.equal(params.asset,undefined);
      return {adapter:process.execPath,adapter_version:version};
    }
  };
  await assert.rejects(act('connect','pi-1'),{code:'not_installed'});
  await assert.rejects(act('offline','pi-1'),{code:'invalid_package'});
  assert.equal(f.slots.get('pi'),live);
  assert.deepEqual(manager.read('update-pi'),pair);
  version=builtinVersion;
  await act('offline','pi-1');
  assert.equal(manager.connections.pi.adapter_version,builtinVersion);
  assert.deepEqual(requests,[undefined]);
});

test('offline receipt repair requires a trusted index for exactly the committed version',async t=>{
  const f=adapterRepairFixture(t,'zcode');
  const {manager,act,asset,receipt,signed,requests}=f;
  await manager.scan();
  manager.connections.zcode={installation_id:'zcode-1',enabled:true,adapter_version:asset.version};
  let index;
  f.onInvoke=(method,params)=>{
    if (method==='picker.adapter') {
      assert.equal(params.repair_receipt,true);
      return {selected:true,index};
    }
    if (method==='adapter.install') {
      assert.equal(params.repair_receipt,undefined);
      assert.equal(params.offline,true);
      assert.deepEqual(params.asset,asset);
      return {adapter:process.execPath,adapter_version:asset.version};
    }
  };
  await manager.recover();
  assert.equal(manager.errors.get('zcode-1'),'invalid_package');
  await assert.rejects(act('offline','zcode-1'),{code:'invalid_package'});
  for (index of [{...receipt,payload:receipt.payload+' '},signed({...asset,version:'3.0.0.26.1225.1'})])
    await assert.rejects(act('offline','zcode-1'),{code:'invalid_index'});
  assert.equal(f.invocations.some(c=>c.method==='adapter.install'),false);
  assert.equal(manager.read('update-zcode',null),null);
  index=receipt;
  await act('offline','zcode-1');
  assert.deepEqual(manager.read('update-zcode'),{current:receipt,previous:null});
  assert.equal(manager.connections.zcode.adapter_version,asset.version);
  assert.deepEqual(requests,[]);
});

test('failed receipt cleanup cannot resurrect an uninstalled release after a fresh bundled install',async t=>{
  const f=adapterRepairFixture(t);
  const {manager,act,receipt}=f;
  await manager.scan();
  await act('connect','pi-1');
  const save=manager.save.bind(manager);
  manager.save=(name,value)=>{
    if (name==='update-pi') throw Object.assign(Error(),{code:'EACCES'});
    save(name,value);
  };
  assert.deepEqual(await act('remove-adapter','pi'),{cache:'retained',removed:0});
  assert.equal(manager.read('connections').pi,undefined);
  assert.equal(manager.updates.current('pi'),undefined);
  assert.equal(f.slots.has('pi'),false);
  assert.deepEqual(manager.read('update-pi').current,receipt);
  manager.save=save;
  f.onInvoke=method=>{
    if (method==='picker.adapter') return {selected:true};
    if (method==='adapter.install') return {adapter:process.execPath,adapter_version:builtinVersion};
  };
  await act('offline','pi-1');
  const restarted=fixtureUpdates(manager);
  assert.equal(restarted.current('pi'),builtinVersion);
  assert.equal(restarted.selectedAsset('pi'),undefined);
  assert.equal(restarted.prior.has('pi'),false);
});

test('online receipt repair requests the exact tag and commits only after registration',async t=>{
  const f=adapterRepairFixture(t,'zcode');
  const {manager,act,asset,receipt,requests}=f;
  await manager.scan();
  manager.connections.zcode={installation_id:'zcode-1',enabled:false,adapter_version:asset.version};
  f.onInvoke=(method,params)=>{
    if (method==='adapter.verify') {
      assert.deepEqual(params.asset,asset);
      throw Object.assign(Error(),{code:'not_installed'});
    }
    if (method==='adapter.install') {
      assert.deepEqual(params.asset,asset);
      return {adapter:process.execPath,adapter_version:asset.version};
    }
  };
  f.onCommand=({op})=>{
    if (op==='host.register') throw Object.assign(Error(),{code:'bad_ready'});
  };
  await assert.rejects(act('enable','zcode'),{code:'bad_ready'});
  assert.equal(manager.read('update-zcode',null),null);
  assert.equal(manager.connections.zcode.enabled,false);
  assert.deepEqual(requests,[asset.version]);
  f.onCommand=undefined;
  await act('enable','zcode');
  assert.ok(requests.every(version=>version===asset.version));
  assert.deepEqual(manager.read('update-zcode'),{current:receipt,previous:null});
  assert.deepEqual(manager.updates.selectedAsset('zcode'),asset);
  assert.equal(manager.read('connections').zcode.adapter_version,asset.version);
});

test('a cold registration stays fenced until cancellation releases it and retry succeeds',async t=>{
  const f=managedFixture(t,['dsh','codex']);
  await f.manager.scan();
  const started=Promise.withResolvers(), cancelled=Promise.withResolvers(), released=Promise.withResolvers();
  f.onCommand=async({op,agent_id:id},signal)=>{
    if (op!=='host.register' || id!=='dsh') return;
    signal.addEventListener('abort',()=>cancelled.resolve(),{once:true});
    started.resolve();
    await released.promise;
    throw Object.assign(Error(),{code:'timeout'});
  };
  const act=action=>f.act(action,'dsh-1');
  const attempt=assert.rejects(act('connect'),{code:'cancelled'});
  const row=()=>f.manager.snapshot().installations.find(r=>r.id==='dsh-1');
  await started.promise;
  assert.equal(row().phase,'start');
  await act('cancel');
  await cancelled.promise;
  assert.equal(row().phase,'cancelling');
  await assert.rejects(act('connect'),{code:'session_busy'});
  await f.act('connect','codex-1');
  released.resolve();
  await attempt;
  assert.equal(row().phase,undefined);
  assert.equal(row().error,undefined);
  assert.equal(f.manager.jobs.size,0);
  assert.equal(f.manager.live.has('dsh'),false);
  assert.equal(f.manager.live.has('codex'),true);
  f.onCommand=undefined;
  await act('connect');
  assert.equal(row().connected,true);
  assert.equal(f.manager.read('connections').dsh.installation_id,'dsh-1');
});

test('cancelling as ready arrives releases the matching generation instead of publishing it',async t=>{
  const f=managedFixture(t,['dsh']);
  await f.manager.scan();
  f.onCommand=async({op})=>{
    if(op==='host.register') await f.act('cancel','dsh-1');
  };
  await assert.rejects(f.act('connect','dsh-1'),{code:'cancelled'});
  assert.equal(f.slots.size,0);
  assert.equal(f.manager.live.size,0);
  assert.equal(f.manager.errors.size,0);
  assert.equal(f.manager.read('connections').dsh,undefined);
  assert.equal(f.commands.filter(([,op])=>op==='host.unregister').length,1);
});
