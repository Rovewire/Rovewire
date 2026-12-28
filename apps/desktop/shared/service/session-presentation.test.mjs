import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogTurnOutcome, renderHistoryRecords, SessionHub} from './session-hub.mjs';
import {mergeLive} from './stream-state.mjs';

const tool = {call_id:'r',name:'read',phase:'start',status:'running',
  arguments_state:'available',arguments:'demo.txt'};
const call = {kind:'tool.changed',cursor:'1',payload:{availability:'available',tool}};
const result = {kind:'tool.result',cursor:'3',payload:{availability:'available',
  tool:{...tool,phase:'end',status:'completed',arguments_state:'not_recorded',arguments:undefined,
    exit_code:0,output:'demo output'}}};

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
  turn.payload.status = 'failed';
  assert.equal(catalogTurnOutcome(entry,item),'failed');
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
