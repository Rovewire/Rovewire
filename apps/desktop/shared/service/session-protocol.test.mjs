import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHub } from './session-hub.mjs';
import { sessionReply, sessionRevision } from './request-validation.mjs';

const old = 'host_session_v1_r3', current = 'host_session_v1_r4';
const api = {validR4Request() {}, validR4Reply() {}};

test('advertise the negotiated host session on both status and the event hello', () => {
  for (const capabilities of [[old], [old,current]]) {
    const revision = sessionRevision({capabilities},api);
    const hub = new SessionHub({refs:{},state:{gateway:{state:'ready',protocol_revision:revision}}});
    const status = hub.localStatus();
    assert.equal(status.revision, capabilities.length === 1 ? 3 : 4);
    assert.equal(status.capability, capabilities.at(-1));
    let hello;
    hub.addSseClient({on() {}, write(line) { hello=JSON.parse(line.split('data: ')[1]); return true; }});
    assert.equal(hello.revision, status.revision);
    assert.equal(hello.capability, status.capability);
  }
  for (const capabilities of [null,[],[current],['host_session_v1_r5'],[current,old]]) {
    assert.throws(() => sessionRevision({capabilities},{}), {code:'incompatible_gateway'});
  }
});

test('a local or forwarded projection must match the negotiated session before legacy conversion', () => {
  const target = {binding_id:'bound',session_id:'session'};
  for (const op of ['history.page','sync.pull','live.pull','live.baseline']) {
    const request = {op,request_id:'request',target};
    const source = op.startsWith('live.') ? 'connector' : 'gateway';
    const projection = {version:1, ...target,source};
    const {request_id} = request;
    const reply = {op,request_id,revision:4,result:{},projection};
    assert.equal(sessionReply(request,reply,4),reply);
    const v3 = {op,request_id,revision:3,result:reply.result};
    assert.deepEqual(sessionReply(request,reply,4,3),v3);
    assert.equal(sessionReply(request,v3,3),v3);
    assert.throws(() => sessionReply(request,v3,3,4),{code:'incompatible_gateway'});
    for (const change of [{version:2},{source:source==='connector'?'gateway':'connector'},
      {session_id:'different'},{binding_id:'different'},{extra:true}]) {
      assert.throws(() => sessionReply(request,{...reply,projection:{...projection,...change}},4,3),
        {code:'protocol_error'});
    }
    for (const change of [{request_id:'other'},{op:'catalog.list'},{revision:3},{projection:null},
      {error:{}},{result:null}]) {
      assert.throws(() => sessionReply(request,{...reply,...change},4),{code:'protocol_error'});
    }
  }
});

test('a success cannot inject a projection for an unrelated operation or legacy request', () => {
  for (const revision of [3,4]) {
    const request = {op:'model.list',request_id:'id',target:{}};
    const reply = {...request,revision,result:{items:[]}};
    assert.equal(sessionReply(request,reply,revision), reply);
    assert.throws(() => sessionReply(request,{...reply,projection:{}},revision),{code:'protocol_error'});
  }
});
