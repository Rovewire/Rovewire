import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { openOwner } from './desktop-ipc.mjs';

const unavailable = {code:'gateway_unavailable'};
const status = {op:'host.status',agent_id:'pi'};

function fixture(t, overrides = {}, startupSignal, attach) {
  t.mock.timers.enable({apis:['setTimeout']});
  const lost = t.mock.fn(), signals = [];
  const pipe = () => Object.assign(new EventEmitter(), {destroy:t.mock.fn()});
  const child = Object.assign(new EventEmitter(), {
    pid:1234, stdout:pipe(), unref:t.mock.fn(),
    stdin:Object.assign(pipe(), {end:t.mock.fn(), write:t.mock.fn()}),
    kill(signal) { signals.push(signal); return true; },
  }, overrides);
  const opening = openOwner('gateway','config','.',{},lost,{spawnChild:() => child,startupSignal,attach});
  function reply(value) {
    const bytes = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    child.stdout.emit('data',Buffer.concat([header,bytes]));
  }
  function ready() { reply({id:'endpoint',addrs:[]}); return opening; }
  return {child, signals, lost, opening, ready, reply};
}

test('close shares a bounded wait even when neither signal produces an exit',async t => {
  const {ready,child,signals,lost} = fixture(t);
  const owner = await ready();
  const pending = assert.rejects(owner.command(status),unavailable);
  const closing = owner.close();
  assert.equal(owner.close(),closing);
  await pending;
  assert.equal(child.stdin.end.mock.callCount(),1);
  child.stdin.emit('error',Error('broken pipe'));
  t.mock.timers.tick(14999);
  assert.deepEqual(signals,[]);
  t.mock.timers.tick(1);
  assert.deepEqual(signals,['SIGTERM']);
  child.emit('error',Error('signal failed'));
  t.mock.timers.tick(2000);
  assert.deepEqual(signals,['SIGTERM','SIGKILL']);
  t.mock.timers.tick(2000);
  await closing;
  assert.equal(child.unref.mock.callCount(),1);
  assert.equal(child.stdin.destroy.mock.callCount(),1);
  assert.equal(child.stdout.destroy.mock.callCount(),1);
  child.emit('exit');
  child.emit('close');
  assert.equal(lost.mock.callCount(),0);
});

test('pipe loss rejects all commands once and exit cancels escalation without waiting for close',async t => {
  const {ready,child,signals,lost} = fixture(t);
  const owner = await ready();
  const pending = [status,{...status,agent_id:'codex'}].map(input => assert.rejects(owner.command(input),unavailable));
  child.stdout.emit('end');
  await Promise.all(pending);
  await assert.rejects(owner.command(status),unavailable);
  t.mock.timers.tick(15000);
  assert.deepEqual(signals,['SIGTERM']);
  child.emit('exit',0);
  await owner.close();
  child.stdout.emit('error',Error('late pipe error'));
  child.emit('close');
  t.mock.timers.tick(5000);
  assert.deepEqual(signals,['SIGTERM']);
  assert.equal(child.unref.mock.callCount(),0);
  assert.equal(lost.mock.callCount(),1);
});

test('a failed write loses the channel and a close without exit completes cleanup',async t => {
  const {ready,child,lost,signals} = fixture(t);
  const owner = await ready();
  const pending = assert.rejects(owner.command(status),unavailable);
  const [frame,written] = child.stdin.write.mock.calls[0].arguments;
  assert.equal(frame.readUInt32BE(),frame.length - 4);
  assert.deepEqual(JSON.parse(frame.subarray(4)),{...status,control_id:1});
  written(Error('broken pipe'));
  await pending;
  child.stdin.emit('close');
  child.emit('close');
  await owner.close();
  t.mock.timers.tick(20000);
  assert.equal(lost.mock.callCount(),1);
  assert.deepEqual(signals,[]);
});

test('spawn failure can lack both pipes and has no process to signal',async t => {
  const {child,opening,signals,lost} = fixture(t,{pid:undefined,stdin:null,stdout:null});
  child.emit('error',Error('spawn failed'));
  child.emit('close');
  await assert.rejects(opening,unavailable);
  t.mock.timers.tick(100000);
  assert.deepEqual(signals,[]);
  assert.equal(lost.mock.callCount(),1);
});

test('startup timeout reaps the child even though no owner was returned',async t => {
  const {child,opening,signals,lost} = fixture(t);
  t.mock.timers.tick(90000);
  await assert.rejects(opening,unavailable);
  assert.deepEqual(signals,['SIGTERM']);
  t.mock.timers.tick(2000);
  assert.deepEqual(signals,['SIGTERM','SIGKILL']);
  child.emit('close');
  assert.equal(child.stdout.destroy.mock.callCount(),1);
  assert.equal(lost.mock.callCount(),1);
});

test('a rejected startup frame keeps its error and starts cleanup immediately',async t => {
  const {child,reply,opening,signals} = fixture(t);
  reply({error:'startup_failed'});
  await assert.rejects(opening,{code:'startup_failed'});
  assert.deepEqual(signals,['SIGTERM']);
  child.emit('exit');
  t.mock.timers.tick(5000);
  assert.deepEqual(signals,['SIGTERM']);
});

test('exit in the same turn as readiness never publishes a dead owner',async t => {
  const {ready,child,lost,signals} = fixture(t);
  const opening = ready();
  child.emit('exit',1);
  await assert.rejects(opening,unavailable);
  assert.equal(lost.mock.callCount(),1);
  assert.deepEqual(signals,[]);
});

test('command errors, independent deadlines and late replies leave rollback available',async t => {
  const {ready,child,reply,lost,signals} = fixture(t);
  const owner = await ready();
  const register = {op:'host.register',agent_id:'pi'};
  const registration = assert.rejects(owner.command(register),{code:'timeout'});
  const query = assert.rejects(owner.command(status),{code:'timeout'});
  const failed = owner.command({...register,agent_id:'codex'});
  const active = owner.command({...status,agent_id:'dsh'});
  t.mock.timers.tick(89999);
  reply({control_id:4,state:'connected'});
  assert.deepEqual(await active,{state:'connected'});
  t.mock.timers.tick(1);
  await query;
  reply({control_id:2,state:'stopped'});
  t.mock.timers.tick(64999);
  reply({control_id:3,error:'host_busy'});
  await assert.rejects(failed,{code:'host_busy'});
  t.mock.timers.tick(1);
  await registration;
  const rollback = owner.command(status);
  reply({control_id:1,state:'connected'});
  reply({control_id:5,state:'stopped'});
  assert.deepEqual(await rollback,{state:'stopped'});
  const closing = owner.close();
  child.emit('exit',0);
  await closing;
  assert.deepEqual(signals,[]);
  assert.equal(lost.mock.callCount(),0);
});

test('only the in-flight registration is cancelled and a late success still supplies its fence',async t=>{
  const {ready,child,reply}=fixture(t);
  const owner=await ready();
  const calls=()=>child.stdin.write.mock.calls.map(c=>JSON.parse(c.arguments[0].subarray(4)));
  const start={op:'host.register',agent_id:'dsh'};
  const first=new AbortController();
  const result=assert.rejects(owner.command(start,first.signal),{code:'cancelled'});
  first.abort();
  first.abort();
  assert.deepEqual(calls(),[
    {...start,control_id:1},
    {op:'host.cancel_start',agent_id:'dsh',registration_id:1,control_id:2},
  ]);
  reply({control_id:2,cancelling:true});
  reply({control_id:1,error:'cancelled'});
  await result;
  await assert.rejects(owner.command(start,first.signal),{code:'cancelled'});
  const next=new AbortController();
  const pending=owner.command(start,next.signal);
  next.abort();
  const status={state:'connected',host_ref:'dsh:managed-2',generation:2};
  reply({control_id:3,...status});
  assert.deepEqual(await pending,status);
  reply({control_id:4,cancelling:false});
  const last=new AbortController();
  const ok=owner.command(start,last.signal);
  reply({control_id:5,...status});
  await ok;
  last.abort();
  assert.equal(calls().length,5);
  const closed=owner.close();
  child.emit('exit',0);
  await closed;
});

test('shutdown cancels an unready owner and waits for its exit without reporting a lost gateway',async t => {
  const startup = new AbortController();
  const {child,opening,signals,lost} = fixture(t,{},startup.signal);
  const rejected = assert.rejects(opening,unavailable);
  startup.abort();
  assert.deepEqual(signals,['SIGTERM']);
  child.emit('exit',1);
  await rejected;
  assert.equal(lost.mock.callCount(),0);
  t.mock.timers.tick(100000);
  assert.deepEqual(signals,['SIGTERM']);
});

test('after readiness only owner.close drains the managed channel',async t => {
  const startup = new AbortController();
  const {ready,signals,child,lost} = fixture(t,{},startup.signal);
  const owner = await ready();
  startup.abort();
  assert.equal(child.stdin.end.mock.callCount(),0);
  const stopped = owner.close();
  assert.equal(child.stdin.end.mock.callCount(),1);
  child.emit('exit',0);
  await stopped;
  assert.deepEqual(signals,[]);
  assert.equal(lost.mock.callCount(),0);
});

test('the data link starts with the exact child pid before readiness and gates exposure',async t => {
  const data = Promise.withResolvers();
  const attach = t.mock.fn(() => data.promise);
  const {ready,child,opening} = fixture(t,{},undefined,attach);
  assert.deepEqual(attach.mock.calls[0].arguments,[child.pid]);
  let published = false;
  void opening.then(() => { published = true; });
  ready();
  await Promise.resolve();
  assert.equal(published,false);
  data.resolve();
  const owner = await opening;
  const drain = owner.close();
  child.emit('exit',0);
  await drain;
});

test('failed desktop attachment reaps only its starting owner',async t => {
  const link = Promise.withResolvers();
  const {child,opening,lost,signals} = fixture(t,{},undefined,() => link.promise);
  const rejection = assert.rejects(opening,/attachment failed/);
  const signalled = new Promise(resolve => {
    const original = child.kill.bind(child);
    child.kill = signal => { resolve(); return original(signal); };
  });
  link.reject(new Error('attachment failed'));
  await signalled;
  child.emit('exit',1);
  await rejection;
  assert.equal(lost.mock.callCount(),0);
  assert.deepEqual(signals,['SIGTERM']);
});

test('synchronous bridge setup failure drains the pending handshake and the owner',async t => {
  const {child,opening,lost,signals} = fixture(t,{},undefined,() => { throw Error('setup failed'); });
  const failure = assert.rejects(opening,/setup failed/);
  await new Promise(resolve => {
    const original=child.kill.bind(child);
    child.kill = signal => { resolve(); return original(signal); };
  });
  child.emit('exit',1);
  await failure;
  assert.deepEqual(signals,['SIGTERM']);
  assert.equal(lost.mock.callCount(),0);
});
