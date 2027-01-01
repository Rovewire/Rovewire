import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { newGroup } from './lan-networks.mjs';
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

test('an existing pair can reconnect during a staggered upgrade without changing direction or grants',async t=>{
  for (const role of ['host','controller']) {
    const association = randomUUID();
    const peer = {...remote,role,association,ip,port:41001,workspaces:[workspaces[0]]};
    const profile = {peer,local,saveNetworks(groups){this.networks=groups;}};
    const {endpoint,wires} = harness(t,{profile});
    await act(endpoint,'invite',{flow:1});
    const {events,sent} = wires[0];
    events.opened({link:1,id:remote.id,ip});
    events.message(1,{t:'resume',association,device:remote,port:41001});
    assert.equal(endpoint.connected,true);
    assert.equal(endpoint.peer.association,association);
    assert.deepEqual(sent.map(row=>row.data.t),role==='host'?['resumed','shares']:['resumed']);
    if (role==='controller') {
      events.message(1,{t:'shares',workspaces:[workspaces[1]]});
      assert.deepEqual(endpoint.status().peer.remoteWorkspaces,[workspaces[1]]);
    } else {
      assert.deepEqual(sent[1].data.workspaces,[workspaces[0]]);
      assert.equal(endpoint.status().peer.canControl,false);
    }
  }
});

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

test('hiding a pending invitation closes consent but never drops an approved peer',async t=>{
  const {endpoint,apply} = harness(t);
  await act(endpoint,'invite',{flow:1});
  const pending = await apply(1);
  await act(endpoint,'cancel',{flow:1});
  assert.equal((await inspect(endpoint)).pending,undefined);
  assert.equal((await inspect(endpoint)).invite,undefined);
  await assert.rejects(act(endpoint,'accept',{...pending,workspaces:['a']}),{code:'code_expired'});
  await assert.rejects(act(endpoint,'invite',{flow:1}),{code:'invite_closed'});
  assert.equal(endpoint.peer,null);
  await act(endpoint,'invite',{flow:2});
  const next = await apply(2);
  await act(endpoint,'accept',{...next,workspaces:['a']});
  await act(endpoint,'cancel',{flow:2});
  assert.ok(endpoint.connected);
  assert.deepEqual(endpoint.peer.workspaces,workspaces.slice(0,1));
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

async function paired(t,options) {
  const {endpoint,wires,apply} = harness(t,options);
  await act(endpoint,'invite',{flow:1});
  const {peer} = await act(endpoint,'accept',{...await apply(1),workspaces:['a']});
  return {endpoint,wires,revision:peer.revision};
}

test('a failed goodbye cannot leave an already disconnected device marked connected',async t=>{
  for (const forget of [false,true]) {
    const {endpoint,wires,revision} = await paired(t);
    wires[0].send = () => { throw Error('backpressure'); };
    const status = await act(endpoint,forget?'unpair':'disconnect',{revision});
    assert.equal(endpoint.connected,false);
    assert.deepEqual(wires[0].closed,[1]);
    assert.equal(status.peer?.state,forget ? undefined : 'paused');
    assert.equal(Boolean(endpoint.peer),!forget);
  }
});

test('startup and repeated retry clicks share a single attempt, invalidated by a pause',async t=>{
  const {endpoint,wires,revision} = await paired(t);
  const wire = wires[0];
  await act(endpoint,'disconnect',{revision});
  wire.close(1);
  const opened = Promise.withResolvers(), started = Promise.withResolvers();
  let attempts = 0;
  wire.dial = () => { attempts++; started.resolve(); return opened.promise; };
  endpoint.start();
  assert.equal(endpoint.status().peer.state,'paused');
  assert.equal(attempts,0);
  await act(endpoint,'retry',{revision});
  await started.promise;
  assert.equal(endpoint.status().peer.state,'connecting');
  await Promise.all(Array.from({length:3},()=>act(endpoint,'retry',{revision})));
  await act(endpoint,'disconnect',{revision});
  opened.resolve({link:2,id:remote.id,ip});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(attempts,1);
  assert.equal(endpoint.status().peer.state,'paused');
  assert.ok(wire.closed.includes(2));
  assert.ok(!wire.sent.some(row=>row.data.t==='resume'));
});

test('unavailable multicast never hides workspaces or blocks grants on a persisted connection',async t=>{
  const {endpoint,wires,revision} = await paired(t);
  const wire = wires[0];
  await act(endpoint,'disconnect',{revision});
  wire.close(1);
  endpoint.discovery = async () => { throw Error('multicast unavailable'); };
  wire.shutdown();
  const connected = Promise.withResolvers();
  const factory = endpoint.wireFactory;
  endpoint.wireFactory = async events => {
    const current = await factory(events);
    current.dial = async target => {
      assert.equal(target.ip,ip);
      return {link:1,id:remote.id,ip};
    };
    const send = current.send.bind(current);
    current.send = (link,data) => {
      send(link,data);
      if (data.t === 'resume') {
        events.message(link,{t:'resumed',device:remote,association:endpoint.peer.association,port:42000});
        connected.resolve();
      }
    };
    return current;
  };
  await act(endpoint,'retry',{revision});
  await connected.promise;
  const settings = await inspect(endpoint);
  assert.ok(endpoint.connected);
  assert.equal(settings.error,undefined);
  assert.deepEqual(settings.workspaces,workspaces);
  await act(endpoint,'grants',{revision,workspaces:[]});
  assert.deepEqual(endpoint.peer.workspaces,[]);
});

test('exhaustion still restores a lost incoming listener without starting any new outgoing dials',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {endpoint,wires} = await paired(t);
  const flush = () => new Promise(resolve=>setImmediate(resolve));
  let dials = 0;
  const dial = async () => { dials++; throw Error('not reachable'); };
  wires[0].dial = dial;
  wires[0].close(1);
  for (const delay of [1000,2000,4000,8000,16000]) {
    t.mock.timers.tick(delay);
    await flush();
  }
  assert.equal(endpoint.status().peer.state,'exhausted');
  assert.equal(dials,5);
  const factory = endpoint.wireFactory;
  let failures = 1;
  endpoint.wireFactory = async events => {
    if (failures-- > 0) throw Error('gateway unavailable');
    return Object.assign(await factory(events),{dial});
  };
  wires[0].shutdown();
  assert.equal(endpoint.status().peer.listening,false);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(endpoint.status().peer.listening,false);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(endpoint.status().peer.listening,true);
  assert.equal(endpoint.status().peer.state,'exhausted');
  const {events} = wires[1];
  events.opened({link:2,id:remote.id,ip});
  events.message(2,{t:'resume',device:remote,association:endpoint.peer.association,port:42000});
  assert.equal(endpoint.status().peer.state,'connected');
  assert.equal(dials,5);
});

test('stop waits for every LAN worker even after its wire was retired',async t=>{
  const closed=Promise.withResolvers();
  const {endpoint}=harness(t,{async wireFactory(events) {
    const shutdown=()=>events.lost();
    events.track(shutdown,closed.promise);
    return {shutdown,port:41000,qr:async()=>['1']};
  }});
  await act(endpoint,'invite',{flow:1});
  await act(endpoint,'cancel',{flow:1});
  const stopped=endpoint.stop();
  try {
    const nextTurn = new Promise(resolve=>setImmediate(()=>resolve('waiting')));
    assert.equal(await Promise.race([stopped,nextTurn]),'waiting');
  } finally { closed.resolve(); }
  await stopped;
});

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'rw-lan-pair-'));
  const endpoints = new Set(), discoveryPort = randomInt(44000, 49000);
  let time = Date.now();
  t.after(async () => {
    await Promise.all([...endpoints].map(endpoint => endpoint.stop()));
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
  await Promise.all([other.stop(),host.stop(),client.stop()]);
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

test('abandoning a confirmation creates no membership and offline mutual removal survives restart',real,async t=>{
  const {launch}=setup(t);
  const a=launch('a','A'),b=launch('b','B');
  const request=async flow=>{
    const {invite}=await act(a,'invite',{flow});
    await act(b,'discover',{flow});
    await until(async()=>(await inspect(b)).discovered.some(d=>d.id===a.local.id),'discovery');
    await act(b,'join',{id:a.local.id,code:invite.code,flow,review:true});
    await until(async()=>(await inspect(b)).joining?.networkId,'initial confirmation');
    const {networkId}=(await inspect(b)).joining;
    await act(b,'confirm',{id:a.local.id,networkId,permissions:{mode:'none'}});
    await until(async()=>(await inspect(a)).pending,'pending confirmation');
    return (await inspect(a)).pending;
  };
  const abandoned=await request(1);
  await act(b,'cancel',{flow:1});
  await until(async()=>!(await inspect(a)).pending,'owner discards abandoned approval');
  assert.equal(a.groups.length+b.groups.length,0);
  const accepted=await request(2);
  await assert.rejects(act(a,'accept',abandoned),{code:'stale_revision'});
  await act(a,'accept',accepted);
  await until(()=>a.connected && b.connected,'paired');
  await act(a,'disconnect',{revision:a.revision});
  await until(()=>!b.connected,'manually disconnected');
  for (const peer of [a,b]) await act(peer,'unpair',{revision:peer.revision});
  for (const peer of [a,b]) await peer.stop();
  const left=launch('a','A'),right=launch('b','B');
  for (const peer of [left,right]) {
    assert.equal(peer.peers().length,0);
    assert.equal(peer.group.removed.length,1);
    assert.throws(()=>peer.send({t:'request'}),{code:'disconnected'});
  }
});

test('five profiles relay signed presence and open a direct link on request',real,async t=>{
  const base = mkdtempSync(join(tmpdir(),'rw-presence-'));
  const discoveryPort = randomInt(54500,55300);
  const roots = Array.from({length:5},(_,i)=>join(base,String(i)));
  const profiles = roots.map((root,i)=>deviceProfile(root,'Station '+i));
  const network = newGroup(profiles[0].local);
  for (const profile of profiles.slice(1)) {
    network.members.push({...profile.local,ticket:randomUUID()});
  }
  const inbox = [];
  const devices = profiles.map((profile,i)=>{
    profile.init();
    profile.saveNetworks([structuredClone(network)],null);
    return new LanPairing({gateway,root:roots[i],profile,host:ip,discoveryPort,
      workspaces:()=>[],changed(){},detached(){},receive:data=>inbox.push([i,data])});
  });
  t.after(async()=>{
    await Promise.all(devices.map(d=>d.stop()));
    rmSync(base,{force:true,recursive:true});
  });
  for (const d of devices) d.start();
  const status = ()=>devices[0].status().peers;
  await until(()=>devices.every(d=>d.status().peers.filter(p=>p.state==='connected').length===2),
    'only two adjacent connections per device');
  await until(()=>status().filter(p=>p.available && p.state==='disconnected').length===2,
    'non-neighbours are visible through signed updates');
  assert.deepEqual(inbox,[]);
  const target = status().find(p=>p.state==='disconnected');
  assert.throws(()=>devices[0].send({t:'direct'},target.id),{code:'disconnected'});
  await act(devices[0],'retry',{id:target.id,revision:devices[0].revision});
  await until(()=>status().find(p=>p.id===target.id).state==='connected','foreground connection');
  devices[0].send({t:'direct'},target.id);
  await until(()=>inbox.length,'direct frame delivered');
  assert.deepEqual(inbox,[[profiles.findIndex(p=>p.local.id===target.id),{t:'direct'}]]);
});

test('two representatives confirm a merge and both previous networks converge',real,async t=>{
  const {launch}=setup(t);
  const a=launch('a','A'),b=launch('b','B'),c=launch('c','C'),d=launch('d','D');
  async function connect(host,client,flow,merge=false) {
    const {invite}=await act(host,'invite',{flow});
    await act(client,'discover',{flow});
    await until(async()=>(await inspect(client)).discovered.some(p=>p.id===host.local.id),'find inviter');
    await act(client,'join',{flow,id:host.local.id,code:invite.code,review:true});
    await until(async()=>(await inspect(client)).joining?.networkId,'first confirmation');
    assert.equal((await inspect(host)).pending,undefined);
    const {networkId}=(await inspect(client)).joining;
    const permissions={mode:'partial',workspaces:['a']};
    await act(client,'confirm',{id:host.local.id,networkId,permissions,merge});
    await until(async()=>(await inspect(host)).pending,'second confirmation');
    const pending=(await inspect(host)).pending;
    const approval={id:pending.id,approvalId:pending.approvalId,permissions};
    if (merge) {
      assert.equal(pending.merge,client.group.id);
      await assert.rejects(act(host,'accept',approval),{code:'stale_revision'});
      assert.equal(host.group.members.length,2);
    }
    await act(host,'accept',{...approval,merge:pending.merge});
    await until(()=>host.group?.id===client.group?.id && client.connected,'approved network');
  }
  await connect(a,b,1);
  await connect(c,d,1);
  const original=[a.group.id,c.group.id];
  await connect(a,c,2,true);
  await until(()=>[a,b,c,d].every(device=>device.group.id===a.group.id &&
    device.group.members.length===4 && device.groups.length===1),'four members see one merged network');
  assert.deepEqual(a.group.origins.sort(),original.sort());
});

test('independent membership, local switching and merge reconcile an offline workstation',real,async t=>{
  const {launch}=setup(t);
  let home=launch('house','Home'), work=launch('office','Office');
  const laptop=launch('portable','Laptop');
  const configure=(d,args)=>act(d,'permissions',{...args,revision:d.revision});
  const join=async (host,flow)=>{
    const {invite}=await act(host,'invite',{flow});
    await act(laptop,'discover',{flow});
    await until(async()=>(await inspect(laptop)).discovered.some(d=>d.id===host.local.id),'new invitation');
    await act(laptop,'join',{id:host.local.id,flow,code:invite.code});
    await until(async()=>(await inspect(host)).pending,'check owner');
    const {id,approvalId}=(await inspect(host)).pending;
    await act(host,'accept',{id,approvalId,workspaces:['a']});
    await until(()=>laptop.peer?.id===host.local.id && laptop.connected,'joined correct network');
  };
  await join(home,1);
  const family=home.group.id;
  await configure(laptop,{mode:'all'});
  await act(laptop,'danger',{revision:laptop.revision,register:true});
  await join(work,2);
  const office=work.group.id;
  assert.equal(laptop.groups.length,2);
  assert.equal(laptop.settings.register,false);
  assert.equal(laptop.settings.mode,'none');
  await configure(laptop,{mode:'partial',workspaces:['b'],serve:false});
  await until(()=>!home.connected,'old network offline');
  const localTasks = [{key:'here',attemptId:'current',canStop:true},{key:'else',attemptId:'keep',canStop:true}];
  const requested = [], stop = Promise.withResolvers();
  laptop.localTasks = ()=>localTasks;
  laptop.stopTask = task=>{ requested.push(task.attemptId);return stop.promise; };
  for (const item of [{key:'here',attemptId:'previous'},{key:'remote',attemptId:'current'}]) {
    await assert.rejects(act(laptop,'switch',{networkId:family,revision:laptop.revision,stop:[item]}),
      {code:'stale_revision'});
    assert.equal(laptop.group.id,office);
  }
  await act(laptop,'switch',{networkId:family,revision:laptop.revision,stop:[localTasks[0]]});
  assert.equal(laptop.group.id,family);
  assert.deepEqual(requested,['current']);
  assert.deepEqual(laptop.status().stoppingTasks,[localTasks[0]]);
  localTasks.shift();
  stop.resolve();
  assert.deepEqual(laptop.status().stoppingTasks,[]);
  await until(()=>home.connected && !work.connected,'only home connected');
  assert.equal(laptop.settings.register,true);
  await work.stop();
  await act(laptop,'merge',{networkId:office,revision:laptop.revision});
  assert.equal(laptop.settings.register,true);
  assert.equal(laptop.groups.length,1);
  assert.equal(laptop.peers().length,2);
  work=launch('office','Office');
  await until(()=>work.group.id===laptop.group.id && home.group.id===laptop.group.id,'both sides migrated');
  await until(()=>[home,work,laptop].every(d=>d.status().peers.filter(p=>p.state==='connected').length===2),'direct peers after merge');
  await configure(laptop,{mode:'partial',workspaces:['a']});
  await configure(laptop,{mode:'all'});
  assert.equal(laptop.settings.register,false);
  await work.stop();
  await until(()=>!laptop.slots.get(work.local.id).active,'work disconnected');
  await act(laptop,'unpair',{id:work.local.id,revision:laptop.revision});
  await until(()=>!home.slots.has(work.local.id),'retired membership');
  work=launch('office','Office');
  await until(()=>!work.peer,'learned revocation on reconnect');
  assert.equal(home.peer.id,laptop.local.id);
});
