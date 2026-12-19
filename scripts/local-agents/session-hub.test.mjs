import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {SessionHub, renderHistoryRecords} from './session-hub.mjs';
import {mergeLive, sendModes} from '../../packages/ui/session-stream.js';

test('arbitrary host names have the same read-only handshake and no inferred modes', async () => {
  const operations = {'session.create':{enabled:false},'message.submit':{enabled:true}};
  const calls = [];
  const hub = new SessionHub({refs:{renamed:'h'},state:{},call:async op => {
    calls.push(op);
    return op === 'host.describe' ? {hosts:[{host_ref:'h', operations}]} :
      {workspaces:[{workspace_id:'w'}],sessions:[{workspace_id:'w', read_only:true,
        pending_interactions_summary:{count:2}}]};
  }});
  const data = await hub.catalog();
  assert.deepEqual(calls,['host.describe','catalog.list']);
  assert.equal(data.sessions[0].pendingCount,2);
  assert.equal(data.workspaces[0].canCreate,false);
  assert.deepEqual(sendModes({running:true,submitModes:['start','follow_up','steer']}),['follow_up']);
});

test('ordered live frames fail atomically on gaps and obsolete epochs', () => {
  const base = {active:true,epoch:'e',after:'0',blocks:[{block_id:'b',kind:'text',text:'a'}]};
  const page = {epoch:'e',next:'1',frames:[{epoch:'e',index:'1',through_index:'1',kind:'content.delta',
    payload:{block_id:'b',kind:'text',text:'b'}}]};
  const next = mergeLive(base,page);
  assert.equal(next.blocks[0].text,'ab');
  assert.equal(mergeLive(next,page),null);
  assert.equal(mergeLive(base,{...page,epoch:'old'}),null);
  assert.equal(mergeLive(base,{...page,next:'3'}),null);
  assert.equal(base.blocks[0].text,'a');
});

test('visible connections only receive their binding hint and release watches on close', async () => {
  const hub = new SessionHub({});
  const data = [];
  const res = Object.assign(new EventEmitter(),{write:s => {data.push(s);return true;}});
  hub.addSseClient(res);
  const id = [...hub.clients.keys()][0];
  const e = {key:'one',pending:[{claim:'sensitive'}]};
  hub.sessions.set(e.key,e);
  let checks = 0;
  hub.syncSession = async () => {checks++;};
  const payload = {binding_id:e.key,visible:true};
  assert.throws(() => hub.subscribe('other',payload));
  hub.subscribe(id,{...payload,visible:false});
  assert.equal(checks,0);
  hub.subscribe(id,payload);
  hub.subscribe(id,payload);
  hub.hint({key:'other'});
  hub.hint(e);
  assert.equal(data.length,2);
  assert.doesNotMatch(data.join(''),/sensitive|other/);
  res.emit('close');
  assert.equal(e.controller,null);
  assert.equal(hub.clients.size,0);
  assert.equal(checks,1);
});

test('lost command response never causes a second invocation', async () => {
  const ids = [];
  const hub = new SessionHub({call:async (op,t,b,id) => {ids.push(id); throw Error('disconnect');}});
  hub.sessions.set('k',{features:new Set(['command.invoke']),state:{head:'h',profile_epoch:'p'}});
  await assert.rejects(hub.invokeCommand('k',{requestId:'i',commandId:'run'}));
  assert.deepEqual(ids,['i']);
});

test('tool completion updates the original call before trailing prose', () => {
  const rows = renderHistoryRecords(['start','end'].map((phase,i) => ({
    kind:'message.committed',cursor:String(i),payload:{role:'assistant',blocks:[
      {kind:'tool_execution',tool:{call_id:'a',name:'test',phase,status:i?'completed':'running'}},
      {kind:'text',text:'ok'}]},
  })));
  assert.equal(rows.filter(r => r.kind === 'tool').length,1);
  assert.equal(rows[1].status,'completed');
  assert.equal(rows[0].blocks[0].kind,'tool');
});

test('seventeenth binding retires the least recently used inactive window', () => {
  const hub = new SessionHub({refs:{alternate:'host'}});
  const open = i => hub.register({host_ref:'host'}, {binding_id:String(i),manifest:{operations:{}},session:{},persisted:true});
  for (let i=0; i<16; i++) open(i);
  hub.requireSession('0');
  open(16);
  assert.equal(hub.sessions.size,16);
  assert.throws(() => hub.requireSession('1'), {code:'stale_binding'});
  assert.ok(hub.requireSession('0'));
});

test('independent tool records update an existing block without losing authorized arguments', () => {
  const block = {kind:'tool_call',tool:{call_id:'t',name:'echo',arguments:'ok',arguments_state:'available'}};
  const rows = renderHistoryRecords([{kind:'message.committed',payload:{role:'assistant',blocks:[block]}},
    {kind:'tool.result',payload:{tool:{call_id:'t',name:'echo',output:'done',status:'completed'}}}]);
  assert.equal(rows.length,2);
  assert.equal(rows[1].arguments,'ok');
  assert.equal(rows[1].output,'done');
});
