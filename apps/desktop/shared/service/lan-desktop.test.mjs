import { randomInt, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import {newGroup,policy} from './lan-networks.mjs';
import { LanChannel } from './lan-channel.mjs';
import { LanDesktop } from './lan-desktop.mjs';
import { LanHost } from './lan-host.mjs';
import { SessionHub } from './session-hub.mjs';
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

test('two controllers enter owner admission in receive order and answer a pending revision only once',async()=>{
  const {hub,options}=fixture();
  const connect=()=>{
    const pairing={connected:true,peer:{role:'host',association:randomUUID(),workspaces:[]}};
    const host=new LanHost({...options,pairing});
    pairing.peer.workspaces=host.choices().filter(w=>w.name==='work');
    return (op,body)=>host.handle(op,{key,body:{...body,requestId:randomUUID()}},new AbortController().signal);
  };
  const a=connect(),b=connect(),entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const received=[];
  hub.submitMessage=async (id,input)=>{
    received.push([input.text,input.mode]);
    if (input.text==='A') {
      entered.resolve();
      await resume.promise;
    }
    return {status:'ok'};
  };
  const first=a('submit',{mode:'queue',text:'A',cursor:100});
  await entered.promise;
  const second=b('submit',{mode:'steer',text:'B',cursor:1});
  const third=a('submit',{mode:'queue',text:'C',cursor:2});
  assert.deepEqual(received,[['A','queue']]);
  resume.resolve();
  await Promise.all([first,second,third]);
  assert.deepEqual(received,[['A','queue'],['B','steer'],['C','queue']]);
  hub.requireSession=id=>hub.sessions.get(id);
  hub.respondInteraction=SessionHub.prototype.respondInteraction;
  const writes=[];
  hub.write=async (e,op,input)=>{
    writes.push(input.revision);
    if (input.answer.invalid) throw lanError('invalid_request');
    if (input.answer.lost) throw lanError('outcome_unknown');
    return {status:'ok'};
  };
  const answer={interactionId:'approval',revision:1};
  const replies=await Promise.allSettled([a('respond',answer),b('respond',answer)]);
  assert.equal(replies[0].status,'fulfilled');
  assert.equal(replies[1].reason.code,'stale_revision');
  await assert.rejects(a('respond',{...answer,revision:2,invalid:true}),{code:'invalid_request'});
  await b('respond',{...answer,revision:2});
  await assert.rejects(b('respond',{...answer,revision:3,lost:true}),{code:'outcome_unknown'});
  await assert.rejects(a('respond',{...answer,revision:3}),{code:'stale_revision'});
  assert.deepEqual(writes,[1,2,2,3]);
});

test('a catalog patch reuses only exact rows from the same authenticated window',async()=>{
  const f = fixture();
  const pairing = {connected:true,peer:{role:'host',association:randomUUID(),workspaces:[]}};
  const host = new LanHost({...f.options,pairing});
  pairing.peer.workspaces = host.choices().filter(w=>w.name==='work');
  const request = base=>host.handle('catalog',{body:{
    hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50,delta:true,base,
  }},new AbortController().signal);
  const first = await request();
  assert.equal(first.sessions.length,1);
  const second = await request(first.tag);
  assert.deepEqual(second.patch,[0]);
  assert.equal(second.sessions,undefined);
  const read = f.hub.catalog;
  f.hub.catalog = async q=>{
    const data = await read(q);
    data.sessions.unshift({...data.sessions[0],title:'Changed',running:true});
    return data;
  };
  const third = await request(second.tag);
  assert.equal(third.patch[0].running,true);
  assert.equal(third.patch[1],0);
  assert.equal((await request(first.tag)).sessions.length,2);
  host.reset();
  assert.equal((await request(third.tag)).sessions.length,2);
});

test('remote workspace registration needs separate consent through the final directory check',async()=>{
  const f = fixture(), changes = [];
  const pairing = {connected:true,peer:{role:'host',association:randomUUID(),workspaces:[]}};
  const found = Promise.withResolvers();
  const host = new LanHost({...f.options,pairing,registerWorkspace:async(path,verify)=>{
    await found.promise;
    verify();
    changes.push(path);
    return {workspaceId:'new'};
  }});
  const register = async path=>host.handle('registerWorkspace',{body:{path}},new AbortController().signal);
  await assert.rejects(register('/server/work'),{code:'grant_denied'});
  pairing.peer.register = true;
  await assert.rejects(register('//other/dir'),{code:'grant_denied'});
  const pending = register('/server/work');
  pairing.peer = {...pairing.peer,register:false};
  found.resolve();
  await assert.rejects(pending,{code:'grant_denied'});
  assert.deepEqual(changes,[]);
  pairing.peer.register = true;
  assert.deepEqual(await register('/server/work'),{workspaceId:'new'});
  assert.deepEqual(changes,['/server/work']);
});

test('history checks the advertised view before reading and accepts legacy requests without a view',async()=>{
  const f = fixture();
  const pairing = {connected:true,peer:{role:'host',association:randomUUID(),workspaces:[]}};
  const host = new LanHost({...f.options,pairing});
  pairing.peer.workspaces = host.choices().filter(w=>w.name === 'work');
  const entry = f.hub.sessions.get(key);
  entry.historyWindow = {view_id:'current'};
  let reads = 0;
  f.hub.historyOlder = async()=>{ reads++; return {rows:[],hasMore:false}; };
  const page = body=>host.handle('history',{key,body},new AbortController().signal);
  const range = {before:'5',through:'10'};
  for (const viewId of [null,'old',42]) {
    await assert.rejects(page({...range,viewId}),{code:'stale_cursor'});
  }
  assert.equal(reads,0);
  assert.deepEqual(await page({...range,viewId:'current'}),await page(range));
  assert.equal(reads,2);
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

// Count serialized application frames on both sides of real loopback QUIC.
// Synthetic history, a streaming reply and a late update at the same cut.
async function measureSnapshots(t,h,c,call) {
  const saved = {...h.session};
  const rows = Array.from({length:50},(_,i)=>({cursor:String(i+1),kind:'assistant',text:'阅读记录'.repeat(64)}));
  rows[8] = {cursor:'9',kind:'tool',output:'log line\n'.repeat(2048)};
  Object.assign(h.session,{rows,cut:'50',hasMore:false,mode:'continue',epoch:'profile-a',viewId:'view-a'});
  let bytes = 0, patches=[];
  const restore = [h,c].map(({app})=>{
    const peer = app.pairing, send = peer.send;
    peer.send = function(frame) {
      if (frame.t === 'request' || frame.t === 'reply') bytes += Buffer.byteLength(JSON.stringify(frame));
      if (frame.result?.session?.rowsDelta) patches.push(frame.result.session.rowsDelta.items);
      return send.call(this,frame);
    };
    return ()=>{ peer.send = send; };
  });
  const sample = async conditional=>{
    bytes = 0;
    let prior, reused = 0;
    for (let i = 0; i < 24; i++) {
      h.session.generation = i+1;
      h.session.drafts = [{text:'正在检查'.repeat(i+1)}];
      h.session.pending = i === 10 ? [{interaction_id:'approval'}] : [];
      h.session.rows[8].output = 'log line\n'.repeat(2048) + (i < 12 ? 'pending' : 'done');
      const query = conditional && prior?.rowsTag ? {rowsTag:prior.rowsTag} : {};
      const {session} = await call('snapshot',query);
      if (session.rowsUnchanged) {
        assert.equal(session.rowsTag,query.rowsTag);
        assert.ok(!Object.hasOwn(session,'rows'));
        session.rows = prior.rows;
        reused++;
      }
      assert.deepEqual(session.rows,rows);
      assert.deepEqual(session.drafts,h.session.drafts);
      assert.deepEqual(session.pending,h.session.pending);
      prior = session;
    }
    return {bytes,reused};
  };
  try {
    const full = await sample(false);
    const conditional = await sample(true);
    t.diagnostic(JSON.stringify({frames:24,full,conditional}));
    assert.equal(full.reused,0);
    assert.equal(conditional.reused,22);
    assert.ok(conditional.bytes < full.bytes / 4);
    const {rowsTag} = (await call('snapshot')).session;
    assert.ok(rowsTag);
    assert.equal(patches.length,1);
    assert.equal(patches[0].filter(Number.isInteger).length,49);
    const incoming={cursor:'51',kind:'assistant',text:'new tail'};
    h.session.rows=[...rows.slice(1),incoming];
    h.session.cut='51';
    const shifted=(await call('snapshot',{rowsTag})).session;
    assert.deepEqual(shifted.rows,h.session.rows);
    assert.deepEqual(patches.at(-1),[...Array.from({length:49},(_,i)=>i+1),incoming]);
    h.session.rows=rows;
    h.session.cut='50';
    h.session.epoch = 'profile-b';
    const rotated = (await call('snapshot',{rowsTag})).session;
    assert.notEqual(rotated.rowsTag,rowsTag);
    assert.deepEqual(rotated.rows,rows);
    h.session.mode = 'read';
    const readOnly = (await call('snapshot',{rowsTag:rotated.rowsTag})).session;
    assert.notEqual(readOnly.rowsTag,rotated.rowsTag);
    assert.deepEqual(readOnly.rows,rows);
  } finally {
    for (const reset of restore) reset();
    for (const field of Object.keys(h.session)) delete h.session[field];
    Object.assign(h.session,saved);
  }
}

test('two desktop services share only approved sessions, events, attachments and scoped receipts over QUIC',
  {skip:!gateway && 'Set ROVEWIRE_GATEWAY_BIN to test the real transport',timeout:45_000},async t=>{
    const root = mkdtempSync(join(tmpdir(),'rw-lan-desktop-'));
    const discoveryPort = randomInt(49000,52000);
    const services = [];
    t.after(async()=>{
      await Promise.all(services.map(app => app.stop()));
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
    assert.ok(await waitFor(()=>c.app.index?.online,7500));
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
    await measureSnapshots(t,h,c,call);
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
    const previous = Promise.withResolvers();
    const delayed = c.app.catalog(query,()=>previous.promise);
    Object.assign(h.session,{mode:'continue',epoch:'profile-a',viewId:'view-a',cut:'1'});
    const {rowsTag} = (await call('snapshot')).session;
    assert.ok(rowsTag);
    // A local attachment read may finish on another connection to the
    // same trusted peer. It must not initiate an upload or submit there.
    const fileReady = Promise.withResolvers();
    const readFile = c.app.readFile;
    const receipts = h.receipts.size;
    let uploads = 0;
    const deliver = h.app.host.deliver;
    h.app.host.deliver = (...args)=>{ uploads++; return deliver(...args); };
    c.app.readFile = async id => {
      await fileReady.promise;
      return readFile(id);
    };
    const send = call('submit',{requestId:randomUUID(),text:'before disconnect',files:[randomUUID()]});
    await c.action('disconnect',{revision:c.app.pairing.status().peer.revision});
    const offline = await catalog();
    assert.equal(offline.sessions[0].offline,true);
    assert.equal(offline.sessions[0].boundKey,binding);
    const cache = readFileSync(c.app.index.file,'utf8');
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
    assert.ok(await waitFor(()=>c.app.index?.online,7500));
    assert.equal(c.app.index.agents()[remote.host].deviceInstance,remote.deviceInstance);
    fileReady.resolve();
    await assert.rejects(send,{code:'grant_denied'});
    assert.equal(h.receipts.size,receipts);
    assert.equal(uploads,0);
    h.app.host.deliver = deliver;
    c.app.readFile = readFile;
    previous.resolve({hosts:{},sessions:[],workspaces:[]});
    assert.deepEqual((await delayed).sessions,[]);
    const reopened = (await call('snapshot',{rowsTag})).session;
    assert.notEqual(reopened.rowsTag,rowsTag);
    assert.equal(reopened.rows[0].clientMessageId,requestId);
    const scan = Promise.withResolvers();
    const pending = c.app.catalog(query,()=>scan.promise);
    // This second round trip completes after the remote catalog read.
    assert.equal((await call('snapshot')).session.key,binding);
    await h.action('grants',{revision:h.app.pairing.status().peer.revision,workspaces:[]});
    assert.ok(await waitFor(()=>!Object.keys(c.app.index.agents()).length,7500));
    scan.resolve({hosts:{},sessions:[],workspaces:[]});
    assert.deepEqual((await pending).sessions,[]);
    assert.deepEqual((await catalog()).sessions,[]);
    assert.ok(!readFileSync(c.app.index.file,'utf8').includes('Check repository'));
    assert.ok(![...h.hub.clients.values()].some(row=>row.notify));
    await assert.rejects(call('snapshot'),{code:'grant_denied'});
    await c.action('unpair',{revision:c.app.pairing.status().peer.revision});
    await c.app.subscribe(c.client,{binding_id:binding,visible:false});
    await assert.rejects(c.app.subscribe(c.client,{binding_id:binding,visible:true}),{code:'grant_denied'});
  });

test('non-neighbours see only signed summaries until opening an exact remote conversation',
  {skip:!gateway,timeout:45000},async t=>{
    const base=mkdtempSync(join(tmpdir(),'rw-summary-')),discoveryPort=randomInt(55510,56400);
    const profiles=Array.from({length:5},(_,i)=>deviceProfile(join(base,String(i)),'PC'));
    const group=newGroup(profiles[0].local);
    for (const p of profiles.slice(1)) group.members.push({...p.local,ticket:randomUUID()});
    const nodes=[],reads=[];
    t.after(async()=>{
      await Promise.all(nodes.map(d=>d.app.stop()));
      rmSync(base,{recursive:true,force:true});
    });
    for (const [i,profile] of profiles.entries()) {
      const root=join(base,String(i)),f=fixture(),client=randomUUID();
      profile.init();
      f.session.title='shared-'+i;
      f.session.rows=[{kind:'assistant',text:'body-'+i}];
      const choices=new LanHost(f.options).choices();
      const settings=policy({workspaces:[choices.find(w=>w.name==='work').id]},choices);
      profile.saveNetworks([{...structuredClone(group),settings}],null);
      const read=f.hub.readSnapshot;
      f.hub.readSnapshot=(...args)=>{ reads.push(i);return read(...args); };
      const app=new LanDesktop({...f.options,root,profile,host:'127.0.0.1',gateway,discoveryPort});
      f.hub.clients.set(client,{res:{}});
      const action=(action,data)=>app.pairing.action({action,revision:app.pairing.revision,...data},client);
      nodes.push({...f,app,client,action,id:profile.local.id});
    }
    // Join after the other devices have exchanged their initial directories.
    // No further conversation activity should be needed to fill the catalog.
    const first=nodes[0], p=first.app.pairing;
    for (const d of nodes.slice(1)) d.app.pairing.start();
    assert.ok(await waitFor(()=>nodes.slice(1).every(d=>
      [...d.app.pairing.slots.values()].filter(s=>s.lastFrame).length===3),12000),'initial directories');
    p.start();
    const catalog=async()=>(await first.app.catalog({hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50},
      ()=>({hosts:{},sessions:[],workspaces:[]}))).sessions;
    assert.ok(await waitFor(async()=>(await catalog()).filter(s=>s.dial).length===2,12000),'relayed catalogs');
    const [target,other]=(await catalog()).filter(s=>s.dial);
    const owner=nodes.find(d=>d.id===target.deviceId);
    assert.equal(target.title,owner.session.title);
    assert.doesNotMatch(JSON.stringify(target),/native-id|body-|boundKey|Other project/);
    assert.deepEqual(reads,[]);
    assert.equal(p.slots.get(owner.id).active,undefined);
    await assert.rejects(first.action('direct',{id:owner.id,mark:'wrong'}),{code:'grant_denied'});
    owner.session.title='updated over relay';
    owner.hub.onActivity(owner.hub.sessions.get(key));
    assert.ok(await waitFor(async()=>(await catalog()).some(s=>s.mark===target.mark&&s.deviceId===owner.id &&
      s.title===owner.session.title),5500),'updated summary');
    await first.action('direct',{id:owner.id,mark:target.mark});
    const row=(await catalog()).find(s=>s.deviceId===owner.id && s.mark===target.mark);
    assert.ok(row.boundKey && !row.dial);
    assert.deepEqual(reads,[]);
    const snapshot=await first.app.request('snapshot',row.boundKey,{},first.client);
    assert.equal(snapshot.session.rows[0].text,owner.session.rows[0].text);
    assert.deepEqual(reads,[nodes.indexOf(owner)]);
    const hidden=nodes.find(d=>d.id===other.deviceId);
    await hidden.action('permissions',{mode:'none'});
    assert.ok(await waitFor(async()=>!(await catalog()).some(s=>s.deviceId===hidden.id),5000),'hidden on withdrawal');
    await assert.rejects(first.action('direct',{id:hidden.id,mark:other.mark}),{code:'grant_denied'});
  });

// Keep the host, binding, native session, workspace and display names identical.
// Only the authenticated profile and its scoped projection distinguish them.
test('three independent gateways route both ways, reconnect and revoke one member',
  {skip:!gateway,timeout:60000},async t=>{
    const root = mkdtempSync(join(tmpdir(),'rw-network-'));
    const discoveryPort = randomInt(52001,54000);
    const devices = [];
    t.after(async()=>{
      await Promise.all(devices.map(d=>d.app.stop()));
      rmSync(root,{recursive:true,force:true});
    });
    const start = (folder,connect=true)=>{
      const dir = join(root,folder), profile = deviceProfile(dir,'Workstation');
      const f = fixture(), client = randomUUID();
      f.session.rows = [{cursor:'1',kind:'assistant',text:folder}];
      const app = new LanDesktop({...f.options,root:dir,profile,host:'127.0.0.1',gateway,discoveryPort});
      f.hub.clients.set(client,{res:{}});
      const status = ()=>app.pairing.status();
      const action = (action,input)=>app.pairing.action({action,revision:status().revision,...input},client);
      const catalog = ()=>app.catalog({hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50},
        ()=>({hosts:{},sessions:[],workspaces:[]}));
      const read = key=>app.request('snapshot',key,{},client);
      const d = {...f,app,client,action,status,catalog,read,id:profile.local.id};
      devices.push(d);
      if (connect) app.pairing.start();
      return d;
    };
    const until = async (predicate,label)=>assert.ok(await waitFor(predicate,8000),label);
    const joinNetwork = async (a,b,flow)=>{
      const {invite,workspaces} = await a.action('invite',{flow});
      const permissions = {mode:'partial',workspaces:[workspaces.find(w=>w.name==='work').id]};
      await b.action('discover',{flow});
      await until(async()=>(await b.action('inspect')).discovered.some(d=>d.id===a.id),'discovery');
      await b.action('join',{flow,id:a.id,code:invite.code,review:true});
      await until(async()=>(await b.action('inspect')).joining?.networkId,'review');
      assert.equal((await a.action('inspect')).pending,undefined);
      const {networkId} = (await b.action('inspect')).joining;
      await b.action('confirm',{id:a.id,networkId,permissions});
      await until(async()=>(await a.action('inspect')).pending,'approval');
      const {id,approvalId} = (await a.action('inspect')).pending;
      await a.action('accept',{id,approvalId,permissions});
      await until(()=>b.status().peers.some(p=>p.id===a.id && p.state==='connected'),'approved');
    };
    const a = start('A'), b = start('B'), c = start('C');
    await joinNetwork(a,b,1);
    await until(async()=>(await b.catalog()).sessions.length===1,'B can see A');
    await joinNetwork(a,c,2);
    for (const d of [a,b,c]) {
      await until(async()=>(await d.catalog()).sessions.length===2,'two authenticated catalogs');
      assert.equal(new Set((await d.catalog()).sessions.map(s=>s.boundKey)).size,2);
    }
    const rows = (await b.catalog()).sessions;
    const onA = (await a.catalog()).sessions.find(s=>s.deviceId===c.id).boundKey;
    const onB = rows.find(s=>s.deviceId===c.id).boundKey;
    await a.app.subscribe(a.client,{binding_id:onA,visible:true});
    await b.app.subscribe(b.client,{binding_id:onB,visible:true});
    const observers = [...c.hub.clients.values()].filter(row=>row.notify);
    assert.equal(observers.length,2);
    for (const observer of observers) observer.notify(key);
    await until(()=>a.changes.some(e=>e.data.binding_id===onA) &&
      b.changes.some(e=>e.data.binding_id===onB),'both observers receive the same origin update');
    await a.app.subscribe(a.client,{binding_id:onA,visible:false});
    await until(()=>[...c.hub.clients.values()].filter(row=>row.notify).length===1,'only B still subscribed');
    const [ka,kc] = [a,c].map(d=>rows.find(row=>row.deviceId===d.id).boundKey);
    for (const [key,label] of [[ka,'A'],[kc,'C']]) {
      assert.equal((await b.read(key)).session.rows[0].text,label);
    }
    const entries = (await b.action('storage')).entries;
    assert.equal(entries.length,2);
    const [cacheA,cacheC] = [a,c].map(d=>entries.find(e=>e.owner===d.id).id);
    assert.equal((await b.action('recent',{id:cacheA})).rows[0].text,'A');
    await b.action('clear',{ids:[cacheC]});
    await assert.rejects(b.action('recent',{id:cacheC}),{code:'grant_denied'});
    assert.equal((await b.action('storage')).entries.length,1);
    await a.action('permissions',{mode:'partial',workspaces:a.status().permissions.workspaces.map(w=>w.id),serve:false});
    await until(async()=>(await b.catalog()).sessions.length===1,'disabled by owner');
    await assert.rejects(b.read(ka),{code:'grant_denied'});
    await assert.rejects(b.action('recent',{id:cacheA}),{code:'grant_denied'});
    assert.equal((await b.action('storage')).entries[0].title,'已隐藏的会话');
    assert.deepEqual(b.status().peers.find(p=>p.id===a.id).remoteWorkspaces,[]);
    assert.equal((await b.read(kc)).session.rows[0].text,'C');
    assert.equal((await a.catalog()).sessions.length,2);
    await b.action('disconnect',{id:a.id});
    await b.app.stop();
    const back = start('B',false);
    const offline = (await back.catalog()).sessions;
    assert.equal(offline.length,1);
    assert.equal(offline[0].deviceId,c.id);
    assert.equal(offline[0].offline,true);
    assert.equal(offline[0].boundKey,undefined);
    assert.equal(offline[0].recent,cacheC);
    assert.equal((await back.action('recent',{id:offline[0].recent})).rows[0].text,'C');
    await assert.rejects(back.action('recent',{id:cacheA}),{code:'grant_denied'});
    back.app.pairing.start();
    await until(async()=>(await back.catalog()).sessions.some(s=>s.deviceId===c.id && !s.offline),'direct recovery');
    assert.equal(back.status().peers.find(p=>p.id===a.id).state,'paused');
    await back.action('retry',{id:a.id});
    await until(()=>back.status().peers.every(p=>p.state==='connected'),'manual resume');
    await a.action('permissions',{mode:'partial',workspaces:a.status().permissions.workspaces.map(w=>w.id),serve:true});
    await until(()=>back.status().peers.find(p=>p.id===a.id).canControl,'permission restored');
    assert.equal((await back.action('recent',{id:cacheA})).rows[0].text,'A');
    await c.action('unpair',{id:a.id});
    await until(()=>!back.status().peers.some(p=>p.id===a.id),'revocation propagated');
    assert.equal(back.app.history.files.has(cacheA),false);
    assert.equal((await back.read(kc)).session.rows[0].text,'C');
  });
