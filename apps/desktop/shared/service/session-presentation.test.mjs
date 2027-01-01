import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogTurnOutcome, renderHistoryRecords, SessionHub} from './session-hub.mjs';
import {mergeLive} from './stream-state.mjs';
import {sessionRead} from './session-api.mjs';
import {historyProgress,readHistoryWindow} from './history-window.mjs';

test('a complete tail-anchored window stays complete until an append evicts its oldest row',async()=>{
  const base=2n**48n;
  const event=n=>({view_id:'view',session_id:'session',cursor:String(base+BigInt(n))});
  for (const size of [1,50]) {
    const records=Array.from({length:size},(_,i)=>event(i));
    const page=await readHistoryWindow({
      target:{session_id:'session'},features:new Set(['sync.pull']),
      historyWindow:{view_id:'view',records,cut:records.at(-1).cursor,has_more:false},
    },async op=>{
      assert.equal(op,'sync.pull');
      return {view_id:'view',events:[event(size)],latest_cursor:event(size).cursor,has_more:false};
    });
    assert.equal(page.has_more,size===50);
    assert.equal(page.next,size===50 ? event(1).cursor : null);
  }
});

test('only confirmed history import progress can extend an opening read', () => {
  const hint = {code:'backpressure', stage:'observation', effect:'none', retryable:true,
    native_code:'history_import:2005480'};
  assert.equal(historyProgress(hint), '2005480');
  assert.equal(historyProgress({code:'outcome_unknown',stage:'refresh',cause:hint}), '2005480');
  assert.equal(historyProgress({code:'backpressure',historyProgress:'2005480'}),'2005480');
  for (const invalid of [{stage:'admission'}, {code:'grant_denied'}, {effect:'unknown'}, {retryable:false},
    {native_code:'history_import:0'}, {native_code:'history_import:12 abc'}, {native_code:'history_import:01'},
    {native_code:'history_import:12345678901234567890'}, {native_code:null}]) {
    assert.equal(historyProgress({...hint,...invalid}),undefined);
  }
});

const tool = {call_id:'r',name:'read',phase:'start',status:'running',
  arguments_state:'available',arguments:'demo.txt'};
const call = {kind:'tool.changed',cursor:'1',payload:{availability:'available',tool}};
const result = {kind:'tool.result',cursor:'3',payload:{availability:'available',
  tool:{...tool,phase:'end',status:'completed',arguments_state:'not_recorded',arguments:undefined,
    exit_code:0,output:'demo output'}}};

test('nested dispatches retain start order and their own outcomes under a successful program', () => {
  const event = (id, phase, status, name='read') => ({
    kind:phase === 'end' ? 'tool.result' : 'tool.changed',
    payload:{availability:'available',tool:{
      call_id:id, name, status, phase, arguments_state:'available', arguments:id+'.txt',
      ...(id !== 'root' && {parent_call_id:'root',root_call_id:'root'}),
      ...(phase === 'end' && {output:'result-'+id}),
    }},
  });
  const records = [event('root','start','running','run_code'),event('a','start','running'),
    event('b','start','running'),event('b','end','failed'),event('a','end','completed'),
    event('root','end','completed','run_code')];
  for (const allowed of [true,false]) {
    const [program,a,b,...rest] = renderHistoryRecords(records,allowed);
    assert.equal(rest.length,0);
    assert.deepEqual([program,a,b].map(r=>[r.callId,r.status]),
      [['root','completed'],['a','completed'],['b','failed']]);
    assert.equal(b.parentCallId,program.callId);
    assert.equal(a.rootCallId,program.callId);
    assert.equal(b.output,allowed ? 'result-b' : undefined);
    assert.equal(a.arguments,allowed ? 'a.txt' : undefined);
  }
  const missing = {kind:'tool.result',payload:{availability:'not_recorded',tool:{
    call_id:'a',name:'tool',arguments_state:'not_recorded',phase:'end',status:'unknown',
  }}};
  for (const pair of [[missing,records[1]],[records[1],missing]]) {
    const [a] = renderHistoryRecords(pair);
    assert.equal(a.status,'unknown');
    assert.equal(a.parentCallId,'root');
    assert.equal(a.phase,'end');
  }
});

test('a Pi tool position is independent of the first observation of its arguments', () => {
  const message = {kind:'message.committed',cursor:'2',payload:{role:'assistant',blocks:[
    {kind:'text',text:'before'},
    {kind:'tool_call',availability:'restricted',tool:{name:'tool',call_id:'r',phase:'start',
      status:'proposed',arguments_state:'restricted'}},
    {kind:'text',text:'after'},
  ]}};
  for (const records of [[call,message,result],[message,call,result],[call,result,message]]) {
    const rows = renderHistoryRecords(records);
    assert.equal(rows.length,2);
    const assistant = rows.find(r => r.kind === 'assistant');
    assert.deepEqual(assistant.blocks.map(b => b.text ?? b.callId),['before','r','after']);
    const detail = rows.find(r=>r.kind==='tool');
    assert.equal(detail.arguments,'demo.txt');
    assert.equal(detail.exitCode,0);
    assert.equal(detail.output,'demo output');
  }
});

test('a late restriction takes precedence over a final result and a stale duplicate', () => {
  const revoke = {kind:'tool.changed',payload:{availability:'restricted',
    tool:{...tool,arguments_state:'restricted'}}};
  const [detail] = renderHistoryRecords([call,result,revoke,call,result]);
  assert.equal(detail.status,'completed');
  assert.equal(detail.argumentsState,'restricted');
  assert.equal(detail.restricted,true);
  assert.ok(!JSON.stringify(detail).includes('demo'));
});

function activeEntry() {
  const operations = {'message.submit':{},'model.select':{scopes:[]},'sync.pull':{enabled:true},
    'live.baseline':{enabled:true},'live.pull':{enabled:true}};
  return {key:'s',host:'pi',mode:'continue',target:{session_id:'thread'},features:new Set(),
    historyWindow:{records:[call,result],cut:'3',view_id:'old'},pending:[{interaction_id:'old'}],
    claim:'old',live:{active:true,blocks:[{text:'old draft'},call.payload],epoch:'old'},
    state:{state:'busy',controls:{turn_id:'t',active_attempt_id:'a'},profile_epoch:'1',
      capabilities:{operations,profile_epoch:'1',content:[]},pending_interactions_summary:{kinds:[],count:1}}};
}

test('active streaming projects one bounded window once and never caches live state or gaps',()=>{
  const entry = activeEntry(), hub = new SessionHub({});
  entry.controller = new AbortController();
  hub.sessions.set(entry.key,entry);
  const first = hub.snapshot(entry);
  for (let i=0;i<24;i++) {
    entry.live.blocks = [{text:'part '+i}];
    const update = hub.snapshot(entry);
    assert.equal(update.rows,first.rows);
    assert.equal(update.drafts[0].text,'part '+i);
  }
  entry.live.truncated = true;
  assert.equal(hub.snapshot(entry).rows.at(-1).kind,'gap');
  assert.equal(hub.snapshot(entry).rows.length,first.rows.length+1);
  entry.live.truncated = false;
  assert.equal(hub.snapshot(entry).rows,first.rows);
  entry.historyWindow = {...entry.historyWindow,records:[call]};
  const replay = hub.snapshot(entry);
  assert.notEqual(replay.rows,first.rows);
  assert.ok(!JSON.stringify(replay.rows).includes('demo output'));
  entry.state.profile_epoch = '2';
  assert.notEqual(hub.snapshot(entry).rows,replay.rows);
  entry.mode = 'read';
  assert.ok(!JSON.stringify(hub.snapshot(entry).rows).includes('demo.txt'));
  const prior = hub.snapshot(entry);
  hub.unwatch(entry.key);
  entry.controller = new AbortController();
  assert.notEqual(hub.snapshot(entry).rows,prior.rows);
  entry.historyWindow = {...entry.historyWindow, records:[{
    kind:'message.committed',cursor:'3',payload:{role:'user',blocks:[{kind:'text',text:'文'.repeat(90000)}]},
  }]};
  assert.notEqual(hub.snapshot(entry).rows,hub.snapshot(entry).rows);
  hub.close();
});

test('local snapshots reuse only their own subscribed, unchanged, authorized projection', async t=>{
  const e=activeEntry(), hub=new SessionHub({});
  e.controller=new AbortController();
  hub.sessions.set(e.key,e);
  t.after(()=>hub.close());
  const response=()=>({write:()=>true,end(){}});
  const a={res:response(),key:e.key}, b={res:response(),key:e.key};
  hub.clients.set('a',a);
  hub.clients.set('b',b);
  const read=async (id,rowsTag)=>{
    hub.clients.get(id).frame=true;
    return (await sessionRead(hub,e.key,'snapshot',{rowsTag},id)).session;
  };
  e.running=true;
  const one=await read('a');
  assert.ok(one.rowsTag && one.rows.length);
  assert.equal(one.rowsScope,'local');
  e.live.blocks=[{text:'next'}];
  const next=await read('a',one.rowsTag);
  assert.ok(next.rowsUnchanged && !('rows' in next));
  assert.equal(next.drafts[0].text,'next');
  const other=await read('b',one.rowsTag);
  assert.ok(other.rows && other.rowsTag!==one.rowsTag);
  const observer=hub.addObserver(()=>{});
  hub.clients.get(observer.id).key=e.key;
  const remote=await read(observer.id,one.rowsTag);
  assert.ok(remote.rows && !remote.rowsTag && !remote.rowsScope);
  e.historyWindow={...e.historyWindow,records:[call]};
  const edited=await read('a',one.rowsTag);
  assert.ok(edited.rows && edited.rowsTag!==one.rowsTag);
  assert.ok(!JSON.stringify(edited).includes('demo output'));
  e.mode='read';
  const scoped=await read('a',edited.rowsTag);
  assert.ok(scoped.rows && scoped.rowsTag!==edited.rowsTag);
  assert.ok(!JSON.stringify(scoped).includes('demo.txt'));
  e.live.truncated=true;
  const partial=await read('a',scoped.rowsTag);
  assert.equal(partial.rows.at(-1).kind,'gap');
  assert.ok(!partial.rowsTag);
  e.live.truncated=false;
  hub.subscribe('a',{visible:false,binding_id:e.key});
  hub.subscribe('a',{visible:true,binding_id:e.key});
  assert.ok((await read('a',scoped.rowsTag)).rows);
  hub.syncSession=async()=>{e.live=null};
  const done=await read('a');
  a.frame=false;
  const idle=(await sessionRead(hub,e.key,'snapshot',{rowsTag:done.rowsTag},'a')).session;
  assert.ok(idle.rows && !idle.rowsTag);
});

test('text is published on arrival and durable reads follow boundaries and elapsed time',async t=>{
  let now=0, i=0;
  t.mock.method(performance,'now',()=>now);
  const stop=new AbortController(), seen=[], reads=[];
  const e=activeEntry();
  Object.assign(e,{features:new Set(['live.pull']),running:true,controller:stop,generation:0,
    live:{epoch:'live',after:'0',active:true,blocks:[],turn_id:'t',attempt_id:'a'}});
  const hub=new SessionHub({call:async(op,target,range)=>{
    assert.equal(op,'live.pull');
    assert.equal(range.after,String(i));
    now=i*10;
    if(++i===125)return {rebaseline_required:true,reason:'turn_ended'};
    const id=String(i), kind=i===1?'content.started':i===77?'content.completed':'content.delta';
    return {epoch:'live',next:id,has_more:false,frames:[{epoch:'live',turn_id:'t',attempt_id:'a',
      index:id,through_index:id,kind,entity_id:'b',through_revision:id,
      payload:{block_id:'b',kind:'text',text:i===77?'correction':'字',revision:id}}]};
  }});
  hub.hint=entry=>{
    if(entry.live) seen.push(entry.live.blocks[0].text);
    else stop.abort();
  };
  hub.syncSession=async()=>{reads.push(i);if(!e.live)e.running=false};
  await hub.watch(e,stop.signal);
  assert.equal(seen.length,124);
  assert.equal(e.generation,124);
  assert.equal(seen[0],'字');
  assert.equal(seen[75],'字'.repeat(76));
  assert.equal(seen[76],'correction');
  assert.equal(seen.at(-1),'correction'+'字'.repeat(47));
  assert.deepEqual(reads,[1,51,77,125]);
});

test('read mode removes details from live, current and older history without mutating the writer view', async () => {
  const entry = activeEntry();
  const hub = new SessionHub({call:async () => entry.historyWindow});
  hub.sessions.set(entry.key, entry);
  const reader = {...entry,mode:'read'};
  assert.ok(JSON.stringify(hub.snapshot(entry)).includes('demo.txt'));
  assert.ok(!JSON.stringify(hub.snapshot(reader)).includes('demo'));
  hub.sessions.set(entry.key,reader);
  assert.ok(!JSON.stringify(await hub.historyOlder('s',{before:'1',through:'3'})).includes('demo'));
  assert.ok(JSON.stringify(hub.snapshot(entry)).includes('demo.txt'));
});

test('failed verification withdraws a provisional page and keeps it out of the writable view',async()=>{
  const e=activeEntry();
  e.state={...e.state,state:'idle',truncated:true,head:'history-preview-abc',controls:{can_submit:false}};
  const hub=new SessionHub({call:async op=>{
    if(op==='state.read')return {...e.state,truncated:false,head:'next'};
    throw Object.assign(Error('history_unavailable'),{code:'history_unavailable'});
  }});
  hub.sessions.set(e.key,e);
  assert.equal(hub.snapshot(e).historyPreview,'checking');
  for(let i=0;i<2;i++) {
    const snapshot=await hub.readSnapshot(e.key);
    assert.equal(snapshot.historyPreview,'failed');
    assert.deepEqual(snapshot.rows,[]);
    assert.deepEqual(snapshot.drafts,[]);
    assert.equal(snapshot.controls.can_submit,false);
  }
});

test('an unpinned preview supersedes a saved gateway checkpoint exactly once',async()=>{
  const e=activeEntry();
  delete e.historyWindow;
  e.state={...e.state,state:'idle',truncated:true,head:'history-preview-abc',controls:{can_submit:false}};
  let reads=0;
  const hub=new SessionHub({call:async op=>{
    if(op==='state.read')return e.state;
    assert.equal(op,'history.page');
    return ++reads===1?{resync_required:true}:{records:[call],cut:'1',view_id:'preview',has_more:true,next:'1'};
  }});
  hub.sessions.set(e.key,e);
  const first=await hub.readSnapshot(e.key);
  assert.equal(reads,2);
  assert.equal(first.historyPreview,'checking');
  assert.equal(first.hasMore,false);
  assert.equal(first.next,null);
  assert.equal(first.rows.length,1);
});

test('view reset invalidates live baseline, in-flight reads and pending controls even within one attempt', async () => {
  const entry=activeEntry(), oldRead={}, ready=Promise.withResolvers(), operations=[];
  entry.liveRead=oldRead;
  const hub=new SessionHub({call:async op=>{
    operations.push(op);
    if(op==='state.read')return entry.state;
    if(op==='sync.pull')return {resync_required:true};
    if(op==='history.page')return {records:[],cut:'0',view_id:'fresh'};
    if(op==='live.baseline')return ready.promise;
    assert.fail(op);
  }});
  hub.sessions.set(entry.key,entry);
  await hub.read(entry);
  const snap=hub.snapshot(entry);
  assert.equal(snap.viewId,'fresh');
  assert.deepEqual(snap.drafts,[]);
  assert.deepEqual(snap.liveTools,[]);
  assert.deepEqual(snap.pending,[]);
  assert.equal(entry.claim,null);
  assert.notEqual(entry.liveRead,oldRead);
  assert.deepEqual(operations,['state.read','sync.pull','history.page','live.baseline']);
  ready.resolve({active:false});
});

test('grant rotation discards the previous page even when view, cut and session match', async () => {
  const e = activeEntry(), pending = Promise.withResolvers(), held = Promise.withResolvers();
  const replacing = Promise.withResolvers();
  const calls = [];
  const hub = new SessionHub({call:async (op,target,body) => {
    calls.push(op);
    if (op === 'state.read') return {...e.state, state:'idle', profile_epoch:'2', controls:{},
      capabilities:{...e.state.capabilities, profile_epoch:'2'}};
    if (op === 'history.page' && body.before) return held.promise;
    if (op === 'history.page') { replacing.resolve(); return pending.promise; }
    assert.fail(op);
  }});
  hub.sessions.set(e.key,e);
  const older = hub.historyOlder(e.key, {before:'2',through:'3'});
  const reading = hub.read(e);
  await replacing.promise;
  assert.ok(!JSON.stringify(hub.snapshot(e)).includes('demo'));
  pending.resolve({records:[],view_id:'old',cut:'3'});
  await reading;
  held.resolve({records:[call],view_id:'old',cut:'3'});
  await assert.rejects(older, {code:'stale_cursor'});
  assert.deepEqual(calls,['history.page','state.read','history.page']);
  assert.ok(!JSON.stringify(hub.snapshot(e)).includes('demo'));
});

test('reset fences old live state and late pages before replacement, even if its view id is reused', async () => {
  for (const signal of ['reset_required','resync_required','history_reverted','stale_cursor','changed_view']) {
    const e = activeEntry();
    e.generation = 4;
    e.liveRead = {};
    const early = Promise.withResolvers(), next = Promise.withResolvers(), pending = Promise.withResolvers();
    const hub = new SessionHub({call:async (op, _, body) => {
      if (op === 'state.read') return e.state;
      if (op === 'sync.pull') {
        if (signal === 'changed_view') return {view_id:'incoming',events:[],has_more:false,latest_cursor:'3'};
        if (signal.endsWith('_required')) return {[signal]:true};
        throw Object.assign(Error(signal),{code:signal});
      }
      if (op === 'history.page' && body.before) return early.promise;
      if (op === 'history.page') {
        pending.resolve();
        return next.promise;
      }
      if (op === 'live.baseline') return {active:false};
      assert.fail(op);
    }});
    hub.sessions.set(e.key,e);
    const older = hub.historyOlder(e.key,{before:'2',through:'3'});
    const refresh = hub.read(e);
    await pending.promise;
    const during = hub.snapshot(e);
    next.resolve({records:[],cut:'3',view_id:'old'});
    await refresh;
    early.resolve({records:[call],cut:'3',view_id:'old'});
    const delayed = await older.catch(error=>error.code);
    assert.deepEqual(during.rows,[],signal);
    assert.deepEqual(during.drafts,[],signal);
    assert.deepEqual(during.pending,[],signal);
    assert.deepEqual(during.liveTools,[],signal);
    assert.equal(delayed,'stale_cursor',signal);
    assert.ok(during.generation > 4);
  }
});

test('revoked subscriptions discard previous values, while transient transport loss retains committed history', async () => {
  for (const code of ['grant_denied','stale_binding','gateway_unavailable']) {
    const e = activeEntry();
    e.generation=3;
    const hub = new SessionHub({call:async () => {throw Object.assign(Error(code),{code})}});
    hub.sessions.set(e.key,e);
    await assert.rejects(hub.syncSession(e), {code});
    if (code === 'gateway_unavailable') {
      assert.match(JSON.stringify(hub.snapshot(e).rows),/demo/);
      continue;
    }
    assert.throws(() => hub.requireSession(e.key),{code:'stale_binding'});
    assert.throws(() => hub.snapshot(e));
    assert.doesNotMatch(JSON.stringify(e),/demo|old draft/);
    assert.equal(e.claim,null);
    assert.deepEqual(e.pending,[]);
    assert.ok(e.generation > 3);
  }
});

test('a delayed writer page must not be accepted under a new access mode', async () => {
  const e = activeEntry(), fresh = Promise.withResolvers();
  const hub = new SessionHub({call:async () => fresh.promise});
  hub.sessions.set(e.key,e);
  const old=hub.historyOlder(e.key,{before:'2',through:'3'});
  e.mode='read';
  fresh.resolve({records:[call],cut:'3',view_id:'old'});
  await assert.rejects(old,{code:'stale_cursor'});
});

test('a view reset discards cached changes and rejects late summaries and diffs', async () => {
  const e = activeEntry();
  e.changes = new Map([['a',{change_id:'v1',files:[{file_id:'one'}]}]]);
  const diff = Promise.withResolvers(), summary = Promise.withResolvers();
  const hub = new SessionHub({call:async op => {
    if (op === 'changes.summary') return summary.promise;
    if (op === 'changes.diff') return diff.promise;
    if (op === 'state.read') return {...e.state, state:'idle', controls:{}};
    if (op === 'sync.pull') return {resync_required:true};
    if (op === 'history.page') return {records:[], cut:'0', view_id:'new'};
    assert.fail(op);
  }});
  hub.sessions.set(e.key,e);
  const oldDiff = hub.directory(e.key,'changes',{seq:'a',index:0});
  const oldSummary = hub.directory(e.key,'changes',{seq:'b',action:'summary'});
  await hub.read(e);
  diff.resolve({patch:'old'});
  summary.resolve({change_id:'old',files:[{file_id:'two'}]});
  await Promise.all([oldSummary,oldDiff].map(result => assert.rejects(result,{code:'stale_revision'})));
  assert.equal(e.changes.size,0);
});

test('a rotated grant clears pending settings and changes before the replacement history can fail', async () => {
  const e = activeEntry();
  e.intent = {head:e.state.head,epoch:e.state.profile_epoch,settings:{effort:'old'}};
  e.changes = new Map([['a',{change_id:'old'}]]);
  const hub = new SessionHub({call:async op => {
    if (op === 'state.read') return {...e.state,profile_epoch:'new',
      capabilities:{...e.state.capabilities,profile_epoch:'new'}};
    if (op === 'history.page') throw Error('offline');
    assert.fail(op);
  }});
  hub.sessions.set(e.key,e);
  await assert.rejects(hub.read(e), /offline/);
  assert.equal(hub.snapshot(e).pendingSettings,undefined);
  assert.equal(e.changes.size,0);
});

test('delayed reasoning pages cannot supply levels for a different provider or pending model', async () => {
  for (const pending of [false,true]) {
    const e = activeEntry();
    e.features.add('model.list');
    const initial = {provider_id:'a',model_id:'same',revision:'v1'};
    e.state.model = initial;
    const held = Promise.withResolvers();
    let calls = 0;
    const hub = new SessionHub({call:async op => {
      assert.equal(op,'model.list');
      if (++calls === 1) return held.promise;
      return {models:[{...initial,efforts:['obsolete']}],has_more:false};
    }});
    hub.sessions.set(e.key,e);
    const before = hub.directory(e.key,'reasoning');
    const replacement = {...initial,provider_id:'b'};
    if (pending) e.intent = {settings:{model:replacement}};
    else e.state = {...e.state,model:replacement};
    held.resolve({models:[],has_more:true,next:'old'});
    await assert.rejects(before,{code:'stale_revision'});
    assert.equal(calls,1);
  }
});

test('an external provider change retires only the deferred model and effort', async () => {
  const e = activeEntry();
  e.state.model = {provider_id:'old',model_id:'m',revision:'1'};
  e.intent = {head:e.state.head,epoch:e.state.profile_epoch,settings:{
    model:{provider_id:'old',model_id:'m'},effort:'custom-native',presetId:'read',modeId:'review',
  }};
  const hub = new SessionHub({call:async op => {
    if (op === 'state.read') return {...e.state,state:'idle',controls:{},
      model:{provider_id:'new',model_id:'m',revision:'2'}};
    if (op === 'sync.pull') return {resync_required:true};
    if (op === 'history.page') return {records:[],view_id:'old',cut:'3'};
    assert.fail(op);
  }});
  hub.sessions.set(e.key,e);
  await hub.read(e);
  assert.deepEqual(hub.snapshot(e).pendingSettings,{presetId:'read',modeId:'review'});
});

test('an obsolete effort cannot be applied to a different active model', async () => {
  const e = activeEntry();
  e.state.model = {provider_id:'new',model_id:'m',revision:'v2'};
  e.state.capabilities.operations['reasoning.select'] = {enabled:true,scopes:['session']};
  const hub = new SessionHub({});
  hub.sessions.set(e.key,e);
  let writes = 0;
  hub.write = () => { writes++; };
  await assert.rejects(hub.directory(e.key,'reasoning',{action:'select',requestId:'r',confirm:true,
    model:{provider_id:'previous',model_id:'m'},effort:'high'}),{code:'stale_revision'});
  assert.equal(writes,0);
});

test('a reset invalidates in-flight candidates, modes, models and a delayed selection precondition', async () => {
  const e = activeEntry();
  Object.assign(e.state,{state:'idle',controls:{},model:{provider_id:'native',model_id:'m',revision:'01'}});
  Object.assign(e.state.capabilities.operations,{
    'input.candidates':{enabled:true,kinds:['command']},'mode.list':{enabled:true},
    'model.list':{enabled:true},'model.select':{enabled:true,scopes:['session']},
  });
  for (const op of ['mode.list','model.list','model.select']) e.features.add(op);
  const gate = Promise.withResolvers();
  const hub = new SessionHub({call:async op => {
    if (op === 'state.read') return e.state;
    if (op === 'sync.pull') return {resync_required:true};
    if (op === 'history.page') return {records:[],cut:'0',view_id:'next'};
    if (['input.candidates','mode.list','model.list'].includes(op)) return gate.promise;
    assert.fail(op);
  }});
  hub.sessions.set(e.key,e);
  e.modelCheck = {state:e.state,revision:gate.promise.then(() => '01')};
  const reads = [
    hub.inputCandidates(e.key,{kind:'command',query:'',page:'old'}),
    hub.directory(e.key,'modes'),
    hub.directory(e.key,'models'),
    hub.directory(e.key,'models',{action:'select',requestId:'id',confirm:true,model:e.state.model}),
  ];
  await hub.read(e);
  gate.resolve({models:[],items:[],has_more:false});
  await Promise.all(reads.map(p => assert.rejects(p,{code:'stale_revision'})));
});

test('an oversized tool message can be opened directly and reached across a history cut', async () => {
  const e = activeEntry();
  e.state = {...e.state, state:'idle', controls:{}};
  delete e.historyWindow;
  const blocks = Array.from({length:6},(_,i)=>({kind:'text',block_id:'b'+i,
    text:'测'.repeat(20000),availability:'available'}));
  for (let i=0;i<9;i++) blocks.push({kind:'tool_execution',availability:'available',tool:{
    ...tool, call_id:'r'+i, arguments:'x'.repeat(30000), status:'completed',phase:'end'}});
  const message = {cursor:'2',kind:'message.committed',
    payload:{role:'assistant',message_id:'answer',blocks}};
  const size = Buffer.byteLength(JSON.stringify(message));
  assert.ok(size > 524288 && size < 1048576);
  const reads = [];
  const hub = new SessionHub({call:async (op,target,body) => {
    if (op === 'state.read') return e.state;
    assert.equal(op,'history.page');
    assert.equal(target,e.target);
    reads.push(body);
    if ((body.max_bytes ?? 524288) < size)
      throw Object.assign(Error(),{code:'payload_too_large'});
    assert.equal(body.limit,1);
    return {view_id:'old',cut:body.through ?? '2',has_more:true,next:'2',records:[message]};
  }});
  hub.sessions.set(e.key,e);
  await hub.read(e);
  const rows = hub.snapshot(e).rows;
  assert.equal(rows[0].text.length,120000);
  assert.equal(rows.filter(row => row.kind==='tool').length,9);
  const older = await hub.historyOlder(e.key,{before:'3',through:'3'});
  assert.deepEqual(older.rows,rows);
  assert.equal(older.next,'2');
  assert.equal(older.cut,'3');
  assert.equal(reads.length,4);
  assert.deepEqual(reads[3],{...reads[2],limit:1,max_bytes:2097152});
});

test('usage notifications consume their index but cannot replace content',()=>{
  const base={active:true,epoch:'e',turn_id:'t',attempt_id:'a',after:'0',blocks:[{block_id:'b',text:'ok'}]};
  const frame={epoch:'e',turn_id:'t',attempt_id:'a',kind:'usage.updated',index:'1',through_index:'1',payload:{}};
  assert.deepEqual(mergeLive(base,{epoch:'e',next:'1',frames:[frame]}),{...base,after:'1'});
  assert.equal(mergeLive(base,{epoch:'e',next:'1',frames:[{...frame,index:'2'}]}),null);
});

test('Pi uses thinking_level on first selection with a null current level', async ()=>{
  const entry=activeEntry();
  entry.state.model={provider_id:'p',model_id:'m',thinking_level:null,revision:'1'};
  entry.state.capabilities.operations['reasoning.select']={enabled:true,scopes:['session']};
  const hub=new SessionHub({});
  hub.sessions.set(entry.key,entry);
  hub.write=(_e,_op,body)=>body;
  const selection=await hub.directory('s','reasoning',{action:'select',confirm:true,requestId:'r',effort:'high',model:entry.state.model});
  assert.equal(selection.thinking_level,'high');
  assert.equal(selection.reasoning_effort,undefined);
});

test('only a confirmed terminal turn may color the bound session in an idle catalog', () => {
  const item = {state:'idle',updated_at:10};
  const turn = {kind:'turn.changed',occurred_at:10,turn_id:'a',payload:{turn_id:'a',status:'completed'}};
  const entry = {historyWindow:{records:[turn]}};
  assert.equal(catalogTurnOutcome(entry,item),'completed');
  for (const changed of [{state:'busy'},{pending_interactions_summary:{count:1}},{updated_at:11}])
    assert.equal(catalogTurnOutcome(entry,{...item,...changed}),undefined);
  for (const changed of [{running:true},{writes:1},{state:{controls:{active_attempt_id:'b'}}},
    {state:{queue:{items:[{}]}}},{historyWindow:{records:[turn,{...turn,kind:'tool.result'}]}},
    {historyWindow:{records:[{...turn,turn_id:'b'}]}}])
    assert.equal(catalogTurnOutcome({...entry,...changed},item),undefined);
  for (const status of ['interrupted','failed','unknown']) {
    turn.payload.status = status;
    assert.equal(catalogTurnOutcome(entry,item),status);
  }
});

test('a restricted block cannot conceal adjacent public summaries or leak its own text', () => {
  const rows = renderHistoryRecords([{kind:'message.committed',payload:{
    role:'assistant',message_id:'a',blocks:[
      {kind:'reasoning',block_id:'before',availability:'available',text:'inspect'},
      {kind:'reasoning',block_id:'hidden',availability:'restricted',text:'private'},
      {kind:'reasoning',block_id:'after',availability:'available',text:'verify'},
    ],
  }}]);
  assert.equal(rows[0].reasoning,'inspect\nverify');
  assert.equal(rows[0].reasoningState,'available');
  assert.deepEqual(rows[0].blocks.map(b=>b.blockId),['before','hidden','after']);
  assert.ok(!JSON.stringify(rows).includes('private'));
});

test('tool calls retain allowed input when results only supply status and error output', () => {
  const call = {call_id:'edit',name:'edit',phase:'start',status:'running',arguments_state:'available',arguments:'{"filePath":"index.html"}'};
  const done = {call_id:'edit',name:'tool',phase:'end',status:'failed',arguments_state:'not_recorded',output:'FS_IO_ERROR'};
  const rows = renderHistoryRecords([
    {kind:'message.committed',payload:{role:'assistant',message_id:'m',blocks:[
      {kind:'tool_call',availability:'restricted',tool:{...call,name:'tool',status:'proposed',arguments_state:'restricted',arguments:'private'}}
    ]}},
    {kind:'tool.changed',payload:{availability:'available',tool:call}},
    {kind:'tool.result',payload:{availability:'available',tool:done}},
    {kind:'tool.result',payload:{availability:'restricted',tool:{...done,call_id:'blocked',output:'private'}}},
  ]);
  assert.equal(rows[1].name,'edit');
  assert.equal(rows[1].status,'failed');
  assert.equal(rows[1].arguments,call.arguments);
  assert.equal(rows[1].output,'FS_IO_ERROR');
  assert.equal(rows[2].restricted,true);
  assert.ok(!JSON.stringify(rows).includes('private'));
});

test('denial of a live pull retires the binding and any private queue instead of repeating the poll', async () => {
  const e = activeEntry();
  e.state.queue = {items:[{content:[{text:'previous private item'}]}]};
  const controller = e.controller = new AbortController();
  e.features.add('live.pull');
  let attempts = 0, hints = 0;
  const hub = new SessionHub({call:async op => {
    if (++attempts > 1) controller.abort();
    throw Object.assign(Error(op),{code:'grant_denied'});
  }});
  hub.hint = () => hints++;
  hub.sessions.set(e.key,e);
  await hub.watch(e, controller.signal);
  assert.equal(attempts,1);
  assert.equal(hints,1);
  assert.throws(() => hub.requireSession(e.key),{code:'stale_binding'});
  assert.throws(() => hub.snapshot(e));
  assert.doesNotMatch(JSON.stringify(e),/previous private item|old draft|demo.txt/);
});

test('a withdrawn earlier page prevents an in-flight head from republishing the old view', async () => {
  for (const signal of ['resync_required','grant_denied','stale_binding']) {
    const e = activeEntry(), waiting = Promise.withResolvers(), ready = Promise.withResolvers();
    const hub = new SessionHub({call:async (op,_,body) => {
      if (op === 'state.read') return e.state;
      if (op === 'sync.pull') { ready.resolve(); return waiting.promise; }
      if (op === 'history.page' && body.before) {
        if (signal === 'resync_required') return {resync_required:true, view_id:'next'};
        throw Object.assign(Error(signal),{code:signal});
      }
      throw Error(op);
    }});
    hub.sessions.set(e.key,e);
    const flight = hub.syncSession(e);
    await ready.promise;
    await assert.rejects(hub.historyOlder(e.key,{before:'2',through:'3'}),
      {code:signal === 'resync_required' ? 'stale_cursor' : signal});
    waiting.resolve({events:[],has_more:false,latest_cursor:'3',view_id:'old'});
    await assert.rejects(flight,/stale/);
    assert.deepEqual(e.historyWindow.records,[]);
  }
});

test('a delayed live baseline cannot survive an authorization failure', async () => {
  const e = activeEntry(), denied = Promise.withResolvers();
  e.live = null;
  const hub = new SessionHub({call:async op => {
    if (op === 'state.read') return e.state;
    if (op === 'sync.pull') return {events:[],has_more:false,latest_cursor:'3',view_id:'old'};
    if (op === 'live.baseline') return denied.promise;
    throw Error(op);
  }});
  const hint = Promise.withResolvers();
  hub.hint = hint.resolve;
  hub.sessions.set(e.key,e);
  await hub.syncSession(e);
  assert.ok(e.liveRead);
  denied.reject(Object.assign(Error(),{code:'grant_denied'}));
  await new Promise(setImmediate);
  assert.equal(hub.sessions.has(e.key),false);
  assert.equal(await hint.promise,e);
});
