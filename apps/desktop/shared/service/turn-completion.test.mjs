import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createGatewayScheduler } from './gateway-scheduler.mjs';
import { sessionAction } from './session-api.mjs';
import { SessionHub } from './session-hub.mjs';
import { createTurnCompletion } from './turn-completion.mjs';

const active = (turn_id, active_attempt_id = turn_id) => ({source:'panel',turn_id,active_attempt_id});
const turn = (turn_id,status = 'completed',fields) =>
  ({kind:'turn.changed',entity_id:turn_id,payload:{turn_id,status},...fields});
const accepted = (receipt_id,fields) => ({receipt_id,state:'accepted',effect:'admitted',...fields});
const applied = receipt_id => ({receipt_id,state:'completed',effect:'applied'});
const message = (requestId,turn_id,fields) =>
  accepted(requestId,{client_message_id:requestId,turn_id,...fields});
const queued = requestId => message(requestId,undefined,{state:'queued'});
const tick = async (t,ms) => {
  t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
};

function fixture(t, host = 'kimi', desktop = false) {
  const calls = [], notes = [];
  const io = {};
  const gateway = createGatewayScheduler(async (op,target,body,requestId) => {
    calls.push({op,target,body,requestId});
    return io[op](body,requestId);
  });
  const hub = new SessionHub({call:gateway.call, runShared:gateway.runShared, refs:{[host]:'ref'}});
  const operations = Object.fromEntries(['sync.pull','state.wait','message.submit','command.invoke',
    'interaction.respond','queue.update','request.lookup','attempt.cancel'].map(op => [op,{enabled:true}]));
  Object.assign(operations['message.submit'],{modes:['start','queue','steer'],placements:[]});
  operations['model.select'] = {enabled:false,scopes:[]};
  const manifest = {profile_epoch:'p1',operations,content:['text']};
  const e = hub.register({host_ref:'ref',workspace_id:'workspace'}, {
    binding_id:'key',session_id:'session',manifest,mode:'continue',persisted:true,
    session:{native_handle:'handle',title:'private title'},
  });
  e.controller = new AbortController();
  e.state = {profile_epoch:'p1',capabilities:manifest,revision:'rev1',state:'idle',head:'head',
    occupancy:'detached_idle',controls:{source:'unknown'},pending_interactions_summary:{count:0,kinds:[]}};
  e.historyWindow = {view_id:'view',cut:'0',records:[]};
  if (desktop) hub.enableCompletionNotifications();
  const tracker = hub.completions ?? createTurnCompletion({hub,notify:(...args) => notes.push(args)});
  t.after(() => {tracker.close();gateway.close();});
  hub.completions = tracker;
  const record = (row,cursor) => ({version:1,view_id:'view',session_id:'session',event_id:'event-'+cursor,
    cursor,entity_revision:'1',occurred_at:'1750000000000',time_source:'host',...row});
  function publish(...rows) {
    const page = e.historyWindow;
    let n = BigInt(page.cut);
    const records = page.records.concat(rows.map(row => record(row,String(++n)))).slice(-50);
    e.historyWindow = {...page,records,cut:String(n)};
    tracker.observe(e);
  }
  function write(op,body,receipt,extra) {
    return tracker.local(e.key,op,body,async () =>
      ({status:'ok',requestId:body.requestId,result:{receipt,...extra}}));
  }
  const submit = (requestId,turnId) => write('submit',{requestId,mode:'start'},message(requestId,turnId));
  const action = (op, body) => tracker.local(e.key,op,body,() => sessionAction(hub,e.key,op,body));
  return {e,hub,tracker,io,calls,notes,record,publish,write,submit,action};
}

test('a fast local commit can publish the terminal delta before sessionAction returns', async t => {
  const {e,io,action,record,calls,notes,tracker} = fixture(t);
  io['message.submit'] = (body,id) => ({receipt:message(id,'t',{attempt_id:'a'})});
  io['state.read'] = () => e.state;
  io['sync.pull'] = () => ({view_id:'view',has_more:false,latest_cursor:'2',
    events:[record(turn('t','running'),'1'),record(turn('t'),'2')]});
  const reply = await action('submit',{mode:'start',requestId:'local',text:'private body'});
  assert.equal(reply.status,'ok');
  assert.equal(reply.snapshot.cut,'2');
  assert.deepEqual(calls.map(c => c.op),['message.submit','state.read','sync.pull']);
  tracker.observe(e);
  assert.deepEqual(notes,[[]]);
});

test('opening, reconnecting, idle, tools, and unrelated or inconsistent terminal rows stay silent', async t => {
  const {e,publish,submit,notes,tracker} = fixture(t);
  e.historyWindow.cut = '9007199254740992';
  publish(turn('old'));
  tracker.observe(e);
  await submit('old-id','old');
  await submit('local','t');
  publish({kind:'tool.result',entity_id:'tool',payload:{tool:{status:'completed',phase:'end'}}},
    turn('other'),turn('t','completed',{view_id:'other'}),turn('t','completed',{session_id:'other'}),
    turn('t','completed',{turn_id:'wrong'}),turn('t','running'));
  assert.deepEqual(notes,[]);
  publish(turn('t'));
  await submit('local','t');
  publish(turn('t'));
  assert.deepEqual(notes,[[]]);
});

test('only local, writable, currently authorized actions with matching admitted receipts count', async t => {
  const {e,hub,publish,submit,write,notes} = fixture(t);
  e.mode = 'read';
  await submit('read','read');
  e.mode = 'continue';
  hub.refs[e.host] = 'other';
  await submit('denied','denied');
  hub.refs[e.host] = e.hostRef;
  await write('submit',{requestId:'wrong'},message('other','wrong'));
  await write('submit',{requestId:'bad'},message('bad','bad',{client_message_id:'other'}));
  await write('submit',{requestId:'rejected'},message('rejected','failed',{state:'failed',effect:'none'}));
  await write('cancel',{requestId:'cancel'},accepted('cancel',{turn_id:'cancel'}));
  publish(...['read','denied','wrong','bad','failed','cancel','external'].map(id => turn(id)));
  assert.deepEqual(notes,[]);
});

test('failed, interrupted and unknown terminals retire a turn, including late duplicate completion', async t => {
  const {publish,submit,notes} = fixture(t);
  for (const status of ['failed','interrupted','unknown']) {
    await submit(status,status);
    publish(turn(status,status),turn(status));
  }
  assert.deepEqual(notes,[]);
});

test('natural completion wins a pending cancellation, confirmed interruption stays silent', async t => {
  const {tracker,e,submit,notes,publish} = fixture(t);
  for (const confirmed of [true,false]) {
    const turn_id = confirmed ? 'interrupted' : 'natural';
    await submit(turn_id,turn_id);
    e.state.controls = active(turn_id,'a');
    const ids = {turn_id,attempt_id:'a'};
    await tracker.local(e.key,'cancel',{requestId:'cancel',attemptId:'a'},async () => {
      publish(turn(turn_id));
      assert.deepEqual(notes,[]);
      return {result:{receipt:confirmed
        ? {...applied('cancel'),...ids,evidence:{kind:'interrupted',entity_id:'a',revision:'1',...ids}}
        : accepted('cancel',ids)}};
    });
  }
  assert.deepEqual(notes,[[]]);
});

test('command.invoke needs a matching turn-starting command, never an immediate command receipt', async t => {
  const {write,publish,notes} = fixture(t);
  const command = (id,r,name='review') => write('command',{requestId:id,commandId:'review'},r,{command_id:name});
  await command('settings',applied('settings'));
  await command('other',accepted('other',{turn_id:'other'}),'wrong');
  await command('no-turn',accepted('no-turn'));
  publish(turn('other','running'),turn('other'));
  assert.deepEqual(notes,[]);
  await command('review',accepted('review',{turn_id:'t',attempt_id:'a'}));
  publish(turn('t','completed',{attempt_id:'wrong'}));
  assert.deepEqual(notes,[]);
  publish(turn('t'));
  assert.deepEqual(notes,[[]]);
});

test('a completed Pi slash command needs a matching new terminal, not just an applied setting',async t=>{
  const {write,publish,notes} = fixture(t,'pi');
  const command = (requestId,extra) => write('command',{requestId,commandId:'review'},
    {...applied(requestId),...extra},{command_id:'review'});
  await command('settings',{});
  await command('unrelated',{turn_id:'external',attempt_id:'external'});
  await command('partial',{turn_id:'partial'});
  publish(turn('settings'),turn('external'),turn('partial'));
  assert.deepEqual(notes,[]);
  await command('review',{turn_id:'review',attempt_id:'review'});
  assert.deepEqual(notes,[]);
  publish(turn('review','completed',{attempt_id:'other'}));
  assert.deepEqual(notes,[]);
  publish(turn('review','completed',{attempt_id:'review'}));
  await command('review',{turn_id:'review',attempt_id:'review'});
  publish(turn('review','completed',{attempt_id:'review'}));
  assert.deepEqual(notes,[[]]);
});

test('steering and interaction replies join their turn, including replies without receipt turn IDs', async t => {
  const {e,write,publish,notes,submit} = fixture(t);
  await submit('start','one');
  e.state.controls = active('one','attempt');
  await write('submit',{requestId:'steer',mode:'steer',attemptId:'attempt'},
    message('steer','one',{attempt_id:'attempt'}),{placement:'next_step'});
  await write('respond',{requestId:'answer',interactionId:'q'},
    accepted('answer',{entity_id:'q',turn_id:'one',attempt_id:'attempt'}));
  publish(turn('one'));
  e.state.controls = active('two');
  await write('respond',{requestId:'reply',interactionId:'q2'},accepted('reply'));
  publish(turn('two'));
  assert.deepEqual(notes,[[],[]]);
});

test('lookup only recovers a locally attempted unresolved request and checks the original receipt', async t => {
  const {e,tracker,publish,notes,action,io} = fixture(t);
  let result = {receipt:message('local','t')};
  io['request.lookup'] = () => ({found:true,receipt:result.receipt,result});
  io['state.read'] = () => e.state;
  io['sync.pull'] = () => ({view_id:'view',has_more:false,latest_cursor:e.historyWindow.cut,events:[]});
  const lookup = () => action('lookup',{requestId:'local'});
  await lookup();
  publish(turn('t'));
  assert.deepEqual(notes,[]);
  const unknown = Object.assign(Error('unresolved'),{code:'outcome_unknown',effect:'unknown'});
  await assert.rejects(tracker.local(e.key,'submit',{requestId:'local',mode:'start'},async () => {throw unknown;}),unknown);
  result = {receipt:message('wrong','t')};
  await lookup();
  publish(turn('t'));
  io['request.lookup'] = () => ({found:true,receipt:message('local','other'),
    result:{receipt:message('local','t')}});
  await lookup();
  assert.deepEqual(notes,[]);
  result = {receipt:message('local','t')};
  io['request.lookup'] = () => ({found:true,receipt:result.receipt,result});
  await lookup();
  await lookup();
  assert.deepEqual(notes,[[]]);
});

test('lookup races the initial write without a resend or a second notification', async t => {
  const {tracker,e,notes,publish} = fixture(t);
  const pending = Promise.withResolvers();
  const body = {requestId:'local',mode:'start'};
  const result = {receipt:message('local','turn')};
  const first = tracker.local(e.key,'submit',body,() => pending.promise);
  publish(turn('turn'));
  assert.deepEqual(notes,[]);
  await tracker.local(e.key,'lookup',{requestId:'local'},async () =>
    ({lookup:{found:true,receipt:result.receipt,result}}));
  assert.deepEqual(notes,[[]]);
  pending.resolve({status:'ok',requestId:'local',result});
  await first;
  publish(turn('turn'));
  assert.deepEqual(notes,[[]]);
});

test('a failed post-command refresh can be recovered by a compact original receipt', async t => {
  const {action,e,io,notes,record,calls} = fixture(t);
  const receipt = accepted('r',{turn_id:'work',attempt_id:'a'});
  io['command.invoke'] = () => ({command_id:'review',receipt});
  io['state.read'] = () => {throw Object.assign(Error('offline'),{code:'timeout'});};
  await assert.rejects(action('command',{commandId:'review',arguments:'',requestId:'r'}),
    {code:'outcome_unknown',stage:'refresh',requestId:'r'});
  assert.deepEqual(notes,[]);
  io['request.lookup'] = () => ({found:true,receipt});
  io['state.read'] = () => e.state;
  io['sync.pull'] = () => ({view_id:'view',events:[record(turn('work'),'1')],latest_cursor:'1',has_more:false});
  await action('lookup',{requestId:'r'});
  assert.equal(calls.filter(c => c.op === 'command.invoke').length,1);
  assert.deepEqual(notes,[[]]);
});

test('a queued admission excludes the prior turn and items still waiting, removed or expired', async t => {
  const {e,write,publish,notes} = fixture(t,'codex');
  const queue = e.state.queue = {status:'current',queue_revision:'r',items:[],expired_queue:[]};
  e.state.controls = active('old');
  const add = async id => {
    queue.items.push({queue_id:id,placement:'next_turn'});
    await write('submit',{requestId:id,mode:'queue'},queued(id),{placement:'next_turn',queue_id:id});
  };
  await add('removed');
  await add('expired');
  await add('next');
  publish(turn('old'),turn('not-yet','running'),turn('not-yet'));
  assert.deepEqual(notes,[]);
  await write('queue',{requestId:'delete',action:'remove',itemId:'removed'},applied('delete'));
  queue.items = [];
  queue.expired_queue.push({queue_id:'expired',request_id:'expired',state:'expired',auto_execute:false});
  e.state.controls = active('new');
  publish(turn('new','running'));
  publish(turn('new'),turn('unrelated','running'),turn('unrelated'));
  assert.deepEqual(notes,[[]]);
});

test('DSH queued start needs a new running edge, never a lone or native terminal', async t => {
  const {e,write,publish,notes} = fixture(t,'dsh');
  await write('submit',{requestId:'start',mode:'start'},queued('start'));
  publish(turn('old'));
  e.state.controls = {source:'native',turn_id:'native'};
  publish(turn('native','running'),turn('native'));
  assert.deepEqual(notes,[]);
  e.state.controls = {source:'unknown'};
  publish(turn('work','running'),turn('work'));
  assert.deepEqual(notes,[[]]);
});

test('queue removal during a refresh and expiry cannot capture later panel work', async t => {
  const {tracker,e,write,publish,notes} = fixture(t,'codex');
  const queue = e.state.queue = {status:'current',queue_revision:'1',items:[],expired_queue:[]};
  for (const id of ['remove','expire']) {
    queue.items.push({queue_id:id,placement:'next_turn'});
    await write('submit',{requestId:id,mode:'queue'},queued(id),{placement:'next_turn',queue_id:id});
  }
  await tracker.local(e.key,'queue',{requestId:'edit',itemId:'remove',action:'remove'},async () => {
    queue.items = [];
    queue.expired_queue = [{queue_id:'expire',request_id:'expire',epoch:'p1',state:'expired',auto_execute:false}];
    e.state.controls = active('other');
    publish(turn('other'));
    return {result:{receipt:applied('edit')}};
  });
  publish(turn('later','running'),turn('later'));
  assert.deepEqual(notes,[]);
});

test('a Pi follow-up carrying the previous attempt cannot complete with that turn', async t => {
  const {e,write,publish,notes} = fixture(t,'pi');
  e.state.controls = active('prior');
  e.state.queue = {status:'current',queue_revision:'1',items:[{queue_id:'q',placement:'follow_up'}]};
  await write('submit',{requestId:'id',mode:'follow_up'},message('id','prior',{attempt_id:'prior',state:'queued'}),
    {queue_id:'q',placement:'follow_up'});
  e.state.queue.items = [];
  publish(turn('prior'),turn('uncorrelated'));
  assert.deepEqual(notes,[]);
});

test('Codex correlates its native turn with the derived terminal key', async t => {
  const {submit,publish,notes} = fixture(t,'codex');
  const alias = (id,suffix) => createHash('sha256').update(JSON.stringify([id,suffix])).digest('hex');
  await submit('sent','native');
  await submit('stopped','aborted');
  await submit('error','fault');
  publish(turn(alias('aborted','end'),'interrupted'),turn(alias('fault','failed'),'failed'),
    turn(alias('foreign','end')),turn(alias('native','end')));
  assert.deepEqual(notes,[[]]);
});

test('replacement, grant, view and cursor boundaries discard work even when identifiers recur', async t => {
  for (const invalidate of [
    ({hub,e}) => hub.sessions.set(e.key,{...e}),
    ({hub,e}) => {hub.refs[e.host] = 'rotated';},
    ({e}) => {e.state.profile_epoch = e.state.capabilities.profile_epoch = 'p2';},
    ({e}) => {e.historyWindow.view_id = 'other';},
    ({e}) => {e.historyWindow.cut = '0';},
    ({e}) => {e.directoryEpoch = 1;},
    ({e}) => {e.mode = 'read';},
    ({e}) => e.features.delete('message.submit'),
    ({tracker,e}) => tracker.forget(e), ({tracker}) => tracker.reset(), ({tracker}) => tracker.close(),
  ]) {
    const f = fixture(t);
    f.publish(turn('previous'));
    await f.submit('id','t');
    invalidate(f);
    f.tracker.observe(f.e);
    f.publish(turn('t'));
    assert.deepEqual(f.notes,[]);
  }
});

test('reset fences late replies, allows new work and close is permanent', async t => {
  const {tracker,e,submit,publish,notes} = fixture(t);
  const pending = Promise.withResolvers();
  const first = tracker.local(e.key,'submit',{requestId:'r',mode:'start'},() => pending.promise);
  tracker.reset();
  await submit('r','fresh');
  const old = {result:{receipt:message('r','old')}};
  pending.resolve(old);
  assert.equal(await first,old);
  publish(turn('old'));
  assert.deepEqual(notes,[]);
  publish(turn('fresh'));
  tracker.close();
  await submit('again','again');
  publish(turn('again'));
  assert.deepEqual(notes,[[]]);
});

test('disabled or failing desktop delivery never changes the write result or retries the notification', async t => {
  const {hub,e,publish,calls} = fixture(t);
  hub.unwatch(e.key);
  let invoked = 0;
  for (const notify of [undefined, () => {invoked++; throw Error('offline');},
    async () => {invoked++; throw Error('closed');}]) {
    const tracker = createTurnCompletion({hub,notify});
    const value = {status:'ok',requestId:'request',result:{receipt:message('request','t')}};
    const result = await tracker.local(e.key,'submit',{requestId:'request',mode:'start'},async () => value);
    assert.equal(result,value);
    publish(turn('t'));
    tracker.observe(e);
    tracker.observe(e);
    tracker.close();
  }
  assert.equal(invoked,2);
  assert.deepEqual(calls,[]);
});

test('detached sessions share two probe slots and never displace an in-flight refresh', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {e,tracker,hub,calls,io} = fixture(t);
  const waits = [Promise.withResolvers(),Promise.withResolvers()];
  const refresh = Promise.withResolvers();
  let index = 0;
  io['state.wait'] = () => waits[index++]?.promise ?? e.state;
  e.running = true;
  e.state.state = 'busy';
  for (const key of ['first','second','third','reading']) {
    const target = {binding_id:key,session_id:'session-'+key};
    const entry = {...e,key,target,controller:null,flight:key === 'reading' ? refresh.promise : null};
    hub.sessions.set(key,entry);
    await tracker.local(key,'submit',{requestId:key,mode:'start'},async () => ({result:{receipt:message(key,key)}}));
  }
  await tick(t,1500);
  assert.deepEqual(calls.map(c => c.target.binding_id),['first','second']);
  for (const wait of waits) wait.resolve(e.state);
  await tick(t,0);
  await tick(t,1500);
  assert.deepEqual(calls.map(c => c.target.binding_id),['first','second','third']);
  tracker.close();
  refresh.resolve();
  await tick(t,60000);
  assert.equal(calls.length,3);
});

test('unwatch starts bounded state waits and shares the existing incremental read, then stops', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {hub,e,submit,calls,io,record,notes} = fixture(t);
  e.running = true;
  Object.assign(e.state,{state:'busy',controls:active('t'),occupancy:'managed_active'});
  await submit('id','t');
  await tick(t,60000);
  assert.deepEqual(calls,[]);
  hub.unwatch(e.key);
  assert.deepEqual(notes,[]);
  io['state.wait'] = () => e.state;
  await tick(t,1500);
  assert.deepEqual(calls.map(c => c.op),['state.wait']);
  assert.deepEqual(calls[0].body,{after:'rev1',timeout_ms:10000});
  io['state.wait'] = io['state.read'] = () => ({...e.state,state:'idle',revision:'rev2',
    controls:{source:'unknown'},occupancy:'detached_idle'});
  io['sync.pull'] = () => ({view_id:'view',events:[record(turn('t'),'1')],latest_cursor:'1',has_more:false});
  await tick(t,3000);
  await tick(t,60000);
  assert.deepEqual(calls.map(c => c.op),['state.wait','state.wait','state.read','sync.pull']);
  assert.deepEqual(calls.at(-1).body,{view_id:'view',after:'0',limit:50});
  assert.deepEqual(notes,[[]]);
});

test('reattaching the watcher cancels a background wait and a late answer cannot start another read', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {e,hub,io,submit,tracker,notes,calls,publish} = fixture(t);
  const pending = Promise.withResolvers();
  e.running = true;
  e.state.state = 'busy';
  io['state.wait'] = () => pending.promise;
  await submit('id','t');
  hub.unwatch(e.key);
  await tick(t,1500);
  e.controller = new AbortController();
  tracker.observe(e);
  pending.resolve({...e.state,revision:'new',state:'idle'});
  await tick(t,60000);
  assert.deepEqual(calls.map(c => c.op),['state.wait']);
  publish(turn('t'));
  assert.deepEqual(notes,[[]]);
});

test('an unchanged host without sync or wait gets only a state probe, never repeated history pages', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {e,hub,submit,calls,io,notes} = fixture(t);
  for (const op of ['sync.pull','state.wait']) {
    e.features.delete(op);
    e.state.capabilities.operations[op].enabled = false;
  }
  io['state.read'] = () => e.state;
  await submit('id','t');
  hub.unwatch(e.key);
  await tick(t,1500);
  await tick(t,3000);
  assert.deepEqual(calls.map(c => c.op),['state.read','state.read']);
  assert.deepEqual(notes,[]);
});

test('background idle without a terminal stops after a bounded grace period and never notifies', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {hub,e,io,submit,calls,notes,publish} = fixture(t);
  io['state.read'] = () => e.state;
  io['sync.pull'] = () => ({view_id:'view',latest_cursor:'0',events:[],has_more:false});
  e.features.delete('state.wait');
  await submit('id','t');
  hub.unwatch(e.key);
  for (let n=0; n<10; n++) await tick(t,20000);
  publish(turn('t'));
  assert.equal(calls.filter(c => c.op === 'sync.pull').length,5);
  assert.deepEqual(notes,[]);
});

test('expired, revoked and closed work cannot wake the session or notify on a stale reply', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const reason of ['expired','grant_denied','closed']) {
    const {e,hub,tracker,submit,io,notes,calls,publish} = fixture(t);
    const pending = Promise.withResolvers();
    e.running = true;
    e.state.state = 'busy';
    io['state.wait'] = () => pending.promise;
    await submit('id','t');
    if (reason === 'expired') await tick(t,4*60*60*1000);
    hub.unwatch(e.key);
    await tick(t,1500);
    if (reason === 'grant_denied') pending.reject(Object.assign(Error(),{code:reason}));
    else {
      if (reason === 'closed') tracker.close();
      pending.resolve({...e.state,state:'idle',revision:'late'});
    }
    await tick(t,60000);
    publish(turn('t'));
    assert.deepEqual(calls.map(c => c.op),reason === 'expired' ? [] : ['state.wait']);
    assert.deepEqual(notes,[]);
  }
});

test('confirmed work reaches the local desktop once per turn across a blocked event pipe', async t => {
  const {e,hub,io,record} = fixture(t,'kimi',true);
  t.after(() => hub.close());
  const sent = [], remote = [];
  const res = Object.assign(new EventEmitter(), {
    write(line) { sent.push(line); return sent.length > 1; },
    end() { this.emit('close'); },
  });
  hub.addObserver(data => remote.push(data));
  hub.addSseClient(res);
  let cut = 0;
  io['state.read'] = () => e.state;
  io['message.submit'] = (body,id) => ({receipt:message(id,'turn-'+id)});
  for (const id of ['one','two']) {
    const body = {mode:'start',requestId:id,text:'private message'};
    io['sync.pull'] = () => {
      const events = [record(turn('turn-'+id,'running'),String(++cut)), record(turn('turn-'+id),String(++cut))];
      return {view_id:'view',has_more:false,latest_cursor:String(cut),events};
    };
    const reply = await hub.completions.local(e.key,'submit',body,() => sessionAction(hub,e.key,'submit',body));
    assert.equal(reply.snapshot.cut,String(cut));
    hub.completions.observe(e);
  }
  assert.equal(sent.length,1);
  res.emit('drain');
  const notes = sent.filter(s => s.startsWith('event: turn.completed\n'));
  assert.equal(notes.length,2);
  assert.notEqual(notes[0],notes[1]);
  for (const notice of notes) assert.match(notice,/^event: turn\.completed\ndata: \{"id":"[0-9a-f-]{36}"\}\n\n$/);
  assert.deepEqual(remote,[]);
});
