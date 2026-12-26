import { randomInt, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import { LanChannel } from './lan-channel.mjs';
import { LanDesktop } from './lan-desktop.mjs';
import { LanHost } from './lan-host.mjs';
import { LanIndex } from './lan-index.mjs';
import { deviceProfile, lanError } from './lan-trust.mjs';
import { waitFor } from './wait-for.mjs';

const gateway = process.env.ROVEWIRE_GATEWAY_BIN;
const local = {host:'pi',hostRef:'pi-instance',workspaceId:'shared'};
const key = 'binding';
const file = Buffer.from('Selected note');
const sha256 = createHash('sha256').update(file).digest('hex');

function fixture() {
  const roots = new Map([['shared',{path:'/projects/work',identity:'file-a'}],
    ['private',{path:'/projects/other',identity:'file-b'}]]);
  const session = {...local,key,bindingId:key,sessionId:'session',title:'Check repository',nativeHandle:'native-id'};
  const entries = [session,{...session,key:'other-key',workspaceId:'private',title:'Other project'}];
  const changes = [], receipts = new Map();
  const hub = {
    clients:new Map(),sessions:new Map(entries.map(e=>[e.key,{...e,mode:'continue',state:{},
      features:new Set(['message.submit']),target:{session_id:e.sessionId}}])),
    refs:{pi:local.hostRef},broadcast(){},
    localStatus:()=>({agents:{pi:{...local,connected:true,label:'Pi',credentials:true,proof:'local-proof'}}}),
    async catalog(options) {
      assert.deepEqual(options.allowed.get('pi'),['shared']);
      return {hosts:{pi:{...local,state:'ready',count:2}},
        workspaces:entries.map(({host,hostRef,workspaceId})=>({host,hostRef,workspaceId,canRead:true})),
        sessions:entries.map(({key,host,hostRef,workspaceId,title,nativeHandle})=>
          ({host,hostRef,workspaceId,title,nativeHandle,boundKey:key}))};
    },
    readSnapshot:async()=>({...session}),
    event(client,name,data) { changes.push({client,name,data}); },
    addObserver(notify) {
      const id = randomUUID();
      this.clients.set(id,{notify});
      return {id,close:()=>this.clients.delete(id)};
    },
    subscribe(id,input) { this.clients.get(id).key = input.binding_id; },
    unwatch(){},
    async submitMessage(binding,{requestId,files}) {
      assert.deepEqual(files,['host-file']);
      const outcome = {requestId,result:{receipt:{receipt_id:requestId,client_message_id:requestId,
        state:'accepted',effect:'admitted'}}};
      receipts.set(requestId,structuredClone(outcome));
      session.rows = [{kind:'user',clientMessageId:requestId,text:'see note'}];
      return {...outcome,snapshot:{...session}};
    },
    async lookupRequest(binding,{requestId}) {
      const result = structuredClone(receipts.get(requestId)?.result);
      return {lookup:{found:!!result,original_request_id:requestId,result,outcome:result?.receipt},
        snapshot:{...session}};
    },
  };
  const workspaceAccess = {
    grant:({host,workspaceId})=>host==='pi' && roots.get(workspaceId),
    canBrowse:()=>true,
    async request({key,clientId}) {
      if (!clientId || hub.clients.get(clientId)?.key !== key) throw lanError('grant_denied');
      return {entries:[{name:'README.md'}]};
    },
  };
  const scheduler = {withSignal:(signal,fn)=>fn()};
  const options = {hub,workspaceAccess,scheduler,mounts:{pi:[{id:'shared'},{id:'private'}]},
    readFile:async()=>({name:'note.txt',data:file.toString('base64'),sha256}),
    deliver:async(meta,bytes)=>{
      assert.equal(meta.sha256,sha256);
      assert.deepEqual(bytes,file);
      return {resource_id:'host-file',bytes:file.length,sha256};
    },
    async exchange(input,verify) {
      verify();
      return {revision:3,request_id:input.request_id,op:input.op,result:{items:[]}};
    }};
  return {options,hub,roots,session,receipts,changes};
}

test('host constrains every request, denies unshared bindings, and rechecks the applied directory after reads',async()=>{
  const f = fixture();
  const pairing = {connected:true,peer:{role:'host',association:randomUUID(),workspaces:[]}};
  const host = new LanHost({...f.options,pairing});
  pairing.peer.workspaces = host.choices().filter(w=>w.name === 'work');
  const call = (op,body={},binding=key)=>host.handle(op,{key:binding,body},new AbortController().signal);
  const denied = {code:'grant_denied'};
  await assert.rejects(call('snapshot',{},'other-key'),denied);
  await assert.rejects(call('create',{host:'pi',workspaceId:'private'}),denied);
  await assert.rejects(call('bind',{host:'pi',workspaceId:'private'}),denied);
  for (const op of ['host.describe','session.bind','request.lookup','model.select']) {
    await assert.rejects(call('exchange',{op,target:{binding_id:key,session_id:'session'}}),denied);
  }
  await assert.rejects(call('exchange',{op:'resource.read',target:{binding_id:key,session_id:'other'}}),denied);
  await assert.rejects(call('submit',{files:['known-local-id'],text:'message'}),denied);
  await assert.rejects(call('shutdown'),{code:'not_found'});
  assert.ok(!JSON.stringify(host.inventory()).includes('local-proof'));
  const gate = Promise.withResolvers();
  f.hub.readSnapshot = ()=>gate.promise;
  const opening = call('snapshot');
  f.roots.get('shared').identity = 'replaced';
  gate.resolve({...f.session});
  await assert.rejects(opening,denied);
  assert.deepEqual(host.inventory(),[]);
  assert.equal(f.receipts.size,0);
});

test('disconnect turns an unanswered write into an unknown outcome, never replayed on the new link',async()=>{
  const sent = [];
  const channel = new LanChannel({pairing:{connected:true,peer:{role:'controller'},send:x=>sent.push(x)}});
  const requestId = randomUUID();
  const write = channel.request('submit',{body:{requestId}});
  const read = channel.request('snapshot',{body:{}});
  channel.reset();
  await assert.rejects(write,{code:'outcome_unknown',effect:'unknown',requestId});
  await assert.rejects(read,{code:'disconnected'});
  channel.receive({t:'reply',id:sent[0].id,result:{status:'ok'}});
  const next = channel.request('snapshot',{body:{}});
  channel.receive({t:'reply',id:sent[2].id,result:{value:3}});
  assert.deepEqual(await next,{value:3});
  assert.deepEqual(sent.map(row=>row.op),['submit','snapshot','snapshot']);
});

test('two desktop services share only approved sessions, events, attachments and scoped receipts over QUIC',
  {skip:!gateway && 'Set ROVEWIRE_GATEWAY_BIN to test the real transport',timeout:45_000},async t=>{
    const root = mkdtempSync(join(tmpdir(),'rw-lan-desktop-'));
    const discoveryPort = randomInt(49000,52000);
    const services = [];
    t.after(()=>{
      for (const app of services) app.stop();
      rmSync(root,{recursive:true,force:true});
    });
    const start = name=>{
      const dir = join(root,name), profile = deviceProfile(dir,name);
      const f = fixture();
      const app = new LanDesktop({...f.options,root:dir,profile,host:'127.0.0.1',gateway,discoveryPort});
      services.push(app);
      const client = randomUUID();
      f.hub.clients.set(client,{res:{}});
      const action = (action,input)=>app.pairing.action({action,...input},client);
      return {...f,app,client,action,dir};
    };
    const h = start('host'), c = start('controller');
    const {invite,workspaces} = await h.action('invite',{flow:1});
    const shared = workspaces.find(w=>w.name === 'work');
    await c.action('discover',{flow:1});
    assert.ok(await waitFor(async()=>(await c.action('inspect')).discovered.length,7500));
    await c.action('join',{flow:1,id:h.app.pairing.local.id,code:invite.code});
    assert.ok(await waitFor(async()=>(await h.action('inspect')).pending,7500));
    const {id,approvalId} = (await h.action('inspect')).pending;
    await h.action('accept',{id,approvalId,workspaces:[shared.id]});
    assert.ok(await waitFor(()=>c.app.index.online,7500));
    const combined = c.hub.combineStatus(c.hub.localStatus());
    const remote = Object.values(combined.agents).find(row=>row.deviceId);
    assert.equal(combined.agents.pi.host,local.host);
    assert.notEqual(remote.host,local.host);
    assert.equal(remote.agentId,local.host);
    assert.ok(remote.deviceInstance);
    assert.equal(remote.proof,undefined);
    const query = {hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50};
    const catalog = ()=>c.app.catalog(query,()=>({hosts:{pi:{state:'ready'}},sessions:[],workspaces:[]}));
    const data = await catalog();
    assert.equal(data.sessions.length,1);
    assert.equal(data.sessions[0].host,remote.host);
    assert.equal(data.workspaces[0].shareId,shared.id);
    assert.ok(!JSON.stringify(data).includes('/projects/'));
    const binding = data.sessions[0].boundKey;
    assert.equal(data.sessions[0].deviceInstance,remote.deviceInstance);
    const call = (op,body={})=>c.app.request(op,binding,body,c.client);
    assert.equal((await call('snapshot')).session.key,binding);
    await assert.rejects(call('workspace',{hostRef:remote.hostRef}),{code:'grant_denied'});
    await c.app.subscribe(c.client,{binding_id:binding,visible:true});
    const watch = [...h.hub.clients.values()].find(row=>row.notify);
    watch.notify(key);
    assert.ok(await waitFor(()=>c.changes.some(row=>row.data.binding_id === binding),4000));
    assert.equal((await call('workspace',{hostRef:remote.hostRef})).entries[0].name,'README.md');
    const requestId = randomUUID();
    const reply = await call('submit',{requestId,text:'see note',files:[randomUUID()]});
    assert.equal(reply.result.receipt.receipt_id,requestId);
    assert.equal(reply.result.receipt.client_message_id,requestId);
    assert.equal(reply.snapshot.rows[0].clientMessageId,requestId);
    assert.equal(reply.snapshot.key,binding);
    assert.ok(!h.receipts.has(requestId));
    assert.equal((await call('snapshot')).session.rows[0].clientMessageId,requestId);
    const {lookup} = await call('lookup',{requestId});
    assert.equal(lookup.found,true);
    assert.equal(lookup.original_request_id,requestId);
    assert.deepEqual(lookup.result.receipt,reply.result.receipt);
    assert.deepEqual(lookup.outcome,reply.result.receipt);
    assert.notEqual(h.session.rows[0].clientMessageId,requestId);
    assert.ok(h.receipts.has(h.session.rows[0].clientMessageId));
    assert.equal((await call('lookup',{requestId:[...h.receipts.keys()][0]})).lookup.found,false);
    const read = {op:'job.list',request_id:randomUUID(),target:{binding_id:binding,session_id:'session'}};
    assert.equal((await call('exchange',read)).request_id,read.request_id);
    await c.action('disconnect',{revision:c.app.pairing.status().peer.revision});
    const offline = await catalog();
    assert.equal(offline.sessions[0].offline,true);
    assert.equal(offline.sessions[0].boundKey,binding);
    const cache = readFileSync(join(c.dir,'config','lan-index.json'),'utf8');
    assert.ok(!cache.includes('native-id') && !cache.includes('Other project') && !cache.includes('boundKey'));
    const restored = new LanIndex(c.app.pairing,c.dir);
    assert.equal(restored.catalog(query).sessions[0].boundKey,undefined);
    let ready = false;
    h.app.inventoryReady = ()=>ready;
    await c.action('retry',{revision:c.app.pairing.status().peer.revision});
    assert.ok(await waitFor(()=>h.app.pairing.connected && c.app.pairing.connected,7500));
    assert.equal(c.app.index.online,false);
    assert.equal((await catalog()).sessions[0].boundKey,binding);
    ready = true;
    h.app.publish();
    assert.ok(await waitFor(()=>c.app.index.online,7500));
    assert.equal(c.app.index.agents()[remote.host].deviceInstance,remote.deviceInstance);
    const scan = Promise.withResolvers();
    const pending = c.app.catalog(query,()=>scan.promise);
    // This second round trip completes after the remote catalog read.
    assert.equal((await call('snapshot')).session.key,binding);
    await h.action('grants',{revision:h.app.pairing.status().peer.revision,workspaces:[]});
    assert.ok(await waitFor(()=>!Object.keys(c.app.index.agents()).length,7500));
    scan.resolve({hosts:{},sessions:[],workspaces:[]});
    assert.deepEqual((await pending).sessions,[]);
    assert.deepEqual((await catalog()).sessions,[]);
    assert.ok(!readFileSync(join(c.dir,'config','lan-index.json'),'utf8').includes('Check repository'));
    assert.ok(![...h.hub.clients.values()].some(row=>row.notify));
    await assert.rejects(call('snapshot'),{code:'grant_denied'});
    await c.action('unpair',{revision:c.app.pairing.status().peer.revision});
    await c.app.subscribe(c.client,{binding_id:binding,visible:false});
    await assert.rejects(c.app.subscribe(c.client,{binding_id:binding,visible:true}),{code:'grant_denied'});
  });
