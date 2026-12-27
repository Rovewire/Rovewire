import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { layout } from './layout.mjs';
import { sessionRead, sessionAction } from './session-api.mjs';
layout.uiPackageDir = resolve(import.meta.dirname, '../../../../packages/ui');
const { SessionHub } = await import('./session-hub.mjs');

function connected(call) {
  const hub = new SessionHub({call});
  const source = {enabled:true, kinds:['command']};
  const entry = {target:{binding_id:'north',session_id:'chart'}, state:{
    head:'17', capabilities:{operations:{'input.candidates':source}},
  }};
  hub.sessions.set('key',entry);
  return {hub,entry,source};
}

test('the native command catalog preserves continuation and the original ID on invoke', async () => {
  const calls = [];
  const {hub,entry} = connected(async (op, target, body) => {
    assert.equal(op, 'input.candidates');
    assert.equal(target, entry.target);
    calls.push(body);
    return body.page
      ? {items:[{id:'/检查',label:'检查'}],has_more:false}
      : {items:[{id:'skill:index',label:'索引'}],has_more:true,next:'page:two'};
  });
  const query = {kind:'command', query:''};
  const first = await sessionRead(hub,'key','candidates',query);
  assert.deepEqual(first, {supported:true,candidates:[{id:'skill:index',label:'索引'}],hasMore:true,next:'page:two'});
  const second = await sessionRead(hub,'key','candidates',{...query,page:first.next});
  assert.deepEqual(second,{supported:true,candidates:[{id:'/检查',label:'检查'}]});
  assert.deepEqual(calls,[query,{...query,page:first.next}]);
  hub.write = (...args) => args;
  assert.deepEqual(await sessionAction(hub,'key','command',{commandId:second.candidates[0].id,arguments:'航线',requestId:'id'}),
    [entry,'command.invoke',{command_id:'/检查',arguments:'航线'},'id',{head:'17'}]);
});

test('a provider without a command directory is never given a synthetic command', async () => {
  const {hub,source} = connected(() => assert.fail('no lookup without native capability'));
  source.kinds = ['file'];
  assert.deepEqual(await hub.inputCandidates('key',{kind:'command',query:''}),{supported:false,candidates:[]});
});

test('reject a stuck command cursor, an evicted session or a grant withdrawn during lookup', async () => {
  const {hub,entry,source} = connected(async () => ({items:[],has_more:true,next:'same'}));
  const list = () => hub.inputCandidates('key',{kind:'command',query:'',page:'same'});
  await assert.rejects(list(), {code:'stale_cursor'});
  for (const retire of [() => hub.sessions.set('key',{...entry}), () => {source.enabled=false;}]) {
    hub.sessions.set('key',entry);
    source.enabled = true;
    const pending = list();
    retire();
    await assert.rejects(pending,{code:'stale_binding'});
  }
});
