import test from 'node:test';
import assert from 'node:assert/strict';
import { layout } from './layout.mjs';
import { resolve } from 'node:path';
layout.uiPackageDir = resolve(import.meta.dirname, '../../../../packages/ui');
const { SessionHub } = await import('./session-hub.mjs');

for (const [host, id] of Object.entries({
  codex:'workspace-write', dsh:'default', 'claude-code':'acceptEdits', antigravity:'request-review',
})) {
  test(host + ' shield reflects the native directory and submits the session revision', async () => {
    const current = { live:true, revision:'r1', ...(host === 'dsh' ? {current:id} : {preset_id:id}) };
    const items = [{ id, selectable:true }, { id:'restricted', selectable:false }];
    const hub = new SessionHub({call:async op => {
      assert.equal(op, 'permission.list');
      return {current, items};
    }});
    const operations = { 'message.submit':{}, 'model.select':{scopes:[]}, 'permission.select':{scopes:['session']} };
    const entry = { host, target:{}, features:new Set(), historyWindow:{records:[]},
      state:{ controls:{}, capabilities:{operations}, permissions:current, pending_interactions_summary:{kinds:[]} } };
    hub.sessions.set('session', entry);
    const expected = {current:id, live:true, items};
    assert.deepEqual((await hub.directory('session','permissions',{})).result.value, expected);
    assert.deepEqual(hub.snapshot(entry).permissions, expected);
    hub.write = (...args) => args;
    assert.deepEqual(await hub.directory('session','permissions',{action:'select',confirm:true,id,requestId:'req'}),
      [entry,'permission.select',{scope:'session',selection:{preset_id:id}},'req',{entity_revision:'r1'}]);
  });
}

test('native execution modes have their own directory and revision, separate from permissions', async () => {
  const current = { mode_id:'build', revision:'mode-1', source:'effective' };
  const items = [{ id:'plan', label:'Plan', description:'Read and plan', selectable:true }];
  const hub = new SessionHub({call:async (op, target, body) => {
    assert.equal(op, 'mode.list');
    assert.deepEqual(body, {});
    return {current, items, has_more:false};
  }});
  const entry = { target:{}, features:new Set(['mode.list', 'mode.select']),
    state:{ mode:current, permissions:{revision:'permission-1'} } };
  hub.sessions.set('session', entry);
  const choose = {action:'select', confirm:true, id:'plan', requestId:'request'};
  assert.deepEqual((await hub.directory('session','modes',{})).result.items, items);
  hub.write = (...args) => args;
  assert.deepEqual(await hub.directory('session','modes',choose),
    [entry,'mode.select',{scope:'session',mode_id:'plan'},'request',{entity_revision:'mode-1'}]);
  await assert.rejects(hub.directory('session','modes',{...choose, confirm:false}), /invalid_request/);
  await assert.rejects(hub.directory('session','modes',{...choose, scope:'host_default'}), /invalid_request/);
  entry.running = true;
  await assert.rejects(hub.directory('session','modes',choose), /session_busy/);
  entry.running = false;
  entry.features.clear();
  await assert.rejects(hub.directory('session','modes',choose), /unsupported_capability/);
});

test('late model options supply the matching revision without holding the directory or mutating state', async () => {
  const model = {provider_id:'p', model_id:'a', revision:'initial', reasoning_effort:'low'};
  const other = {provider_id:'p', model_id:'b', available:true};
  const operations = {'model.select':{enabled:true,scopes:['session']},'reasoning.select':{enabled:true,scopes:['session']}};
  const state = {state:'idle',head:'0',profile_epoch:'p1',model,capabilities:{operations,profile_epoch:'p1'}};
  const e = {key:'key',target:{},features:new Set([...Object.keys(operations),'model.list']), state};
  const reads = [];
  const hub = new SessionHub({call:async op => {
    if (op === 'model.list') return {models:[{...model,efforts:['low','high']},other],has_more:false};
    assert.equal(op,'state.read');
    const read = Promise.withResolvers();
    reads.push(read);
    return read.promise;
  }});
  hub.sessions.set(e.key,e);
  hub.write = (_,op,body,id,match) => match.entity_revision;
  const action = {action:'select',requestId:'id',scope:'session',confirm:true};
  const list = hub.directory(e.key,'models');
  const tick = () => new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await Promise.race([list,tick()]))?.result.models.at(-1).model_id,'b');
  assert.equal(reads.length,1);
  const change = hub.directory(e.key,'models',{...action,model:other});
  e.state = structuredClone(state); // A subscription published the same state again.
  reads[0].resolve({...state,model:{...model,revision:'ready',image_input:true}});
  assert.equal(await change,'ready');
  assert.equal(e.state.model.revision,'initial');
  await hub.directory(e.key,'reasoning');
  reads[1].resolve({...state,model:{...model,revision:'different',reasoning_effort:'high'}});
  assert.equal(await hub.directory(e.key,'reasoning',{...action,effort:'high'}),'initial');
  await hub.directory(e.key,'models');
  e.state = {...state,model:{...model,revision:'newer'}};
  reads[2].resolve({...state,model:{...model,revision:'late'}});
  assert.equal(await hub.directory(e.key,'models',{...action,model:other}),'newer');
  await hub.directory(e.key,'models');
  reads[3].reject(Error('offline'));
  assert.equal(await hub.directory(e.key,'models',{...action,model:other}),'newer');
});

test('a slow optional model check cannot hold a choice or update a different session', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const pending = Promise.withResolvers();
  const model = {provider_id:'p',model_id:'m',revision:'old'};
  const operations = {'model.select':{enabled:true,scopes:['session']}};
  const state = {state:'idle',head:'0',profile_epoch:'p',model,capabilities:{operations,profile_epoch:'p'}};
  const entry = {key:'key',features:new Set(['model.select']),state};
  const hub = new SessionHub({call:async op => op === 'model.list' ? {models:[model]} : pending.promise});
  hub.sessions.set(entry.key,entry);
  const select = () => hub.directory(entry.key,'models',{action:'select',confirm:true,requestId:'id',model});
  hub.write = (_,op,body,id,match) => match.entity_revision;
  await hub.directory(entry.key,'models');
  const choice = select();
  t.mock.timers.tick(1000);
  assert.equal(await choice,'old');
  pending.resolve({...state,model:{...model,revision:'late'}});
  assert.equal(await select(),'old');
  await hub.directory(entry.key,'models');
  const superseded = select();
  entry.state = {...state,model:{...model,model_id:'changed',revision:'newer'}};
  await assert.rejects(superseded,/stale_revision/);
});

test('the current model supplies effort choices even on a later provider page', async () => {
  const model = {revision:'a', provider_id:'first', model_id:'m', reasoning_effort:'low'};
  const item = {provider_id:'first', model_id:'m', efforts:['low','high']};
  const operations = {'reasoning.select':{scopes:['session']},'model.select':{scopes:['session']}};
  const hub = new SessionHub({call:async (op, target, body) => {
    assert.equal(op, 'model.list');
    assert.equal(body.provider_id, model.provider_id);
    if (body.page === 'next') return {models:[item], has_more:false};
    return {models:[{...item, provider_id:'second', efforts:['wrong']}], has_more:true, next:'next'};
  }});
  const e = {target:{}, features:new Set(['model.list']), state:{model, capabilities:{operations}}};
  hub.sessions.set('key',e);
  assert.deepEqual((await hub.directory('key','reasoning',{})).result,
    {current:'low', efforts:item.efforts, model:item});
  hub.write = (...args) => args;
  const action = {action:'select', requestId:'req', confirm:true};
  assert.deepEqual(await hub.directory('key','reasoning',{...action,effort:'high'}),
    [e,'reasoning.select',{scope:'session',provider_id:'first',model_id:'m',reasoning_effort:'high'},
      'req',{entity_revision:'a'}]);
  assert.deepEqual(await hub.directory('key','models',{...action,model:item}),
    [e,'model.select',{scope:'session',provider_id:'first',model_id:'m'},'req',{entity_revision:'a'}]);
  await assert.rejects(hub.directory('key','models',action), /invalid_request/);
  await assert.rejects(hub.directory('key','reasoning',action), /invalid_request/);
  await assert.rejects(hub.directory('key','reasoning',{action:'arbitrary'}), /invalid_request/);
  hub.call = async () => ({models:[], has_more:true, next:'cycle'});
  await assert.rejects(hub.directory('key','reasoning'), /stale_cursor/);
});

test('a stalled permission list cannot block history, share a stale epoch or overwrite the latest options', async () => {
  let current = {revision:'one', preset_id:'first', live:true};
  let epoch = 'A';
  const approvals = [];
  const operations = {'permission.list':{enabled:true}, 'message.submit':{}, 'model.select':{scopes:[]}};
  const hub = new SessionHub({call:async op => {
    if (op === 'state.read') return {profile_epoch:epoch, state:'idle', controls:{}, permissions:current,
      capabilities:{profile_epoch:epoch, operations}, pending_interactions_summary:{count:0, kinds:[]}};
    if (op === 'history.page') return {view_id:'view',records:[],cut:'0'};
    assert.equal(op, 'permission.list');
    const gate = Promise.withResolvers();
    approvals.push(gate);
    return gate.promise;
  }});
  const e = {key:'session', target:{},generation:0};
  hub.sessions.set(e.key,e);
  const pending = hub.syncSession(e);
  try {
    const yielded = new Promise(resolve => setImmediate(() => resolve('blocked')));
    assert.notEqual(await Promise.race([pending, yielded]), 'blocked');
    assert.equal(hub.snapshot(e).viewId, 'view');
    assert.deepEqual(hub.snapshot(e).permissions,{current:'first',live:true,items:[]});
    await hub.syncSession(e);
    assert.equal(approvals.length,1);
    const original = current;
    epoch = 'B';
    current = {...current,preset_id:'second'};
    await hub.syncSession(e);
    const explicit = hub.directory(e.key,'permissions',{});
    assert.equal(approvals.length,2);
    approvals[1].resolve({current,items:[{id:'second'}]});
    assert.equal((await explicit).result.value.current, 'second');
    approvals[0].resolve({current:original, items:[{id:'first'}]});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(hub.snapshot(e).permissions,{current:'second', live:true, items:[{id:'second'}]});
  } finally {
    for (const gate of approvals) gate.resolve({current,items:[]});
    await pending;
  }
});

test('a transient failure and a new native revision invalidate the preset directory', async t => {
  t.mock.timers.enable({apis:['Date'],now:5000});
  const operations = {'permission.list':{enabled:true}};
  let current = {revision:'one', preset_id:'native-1', live:true};
  let attempts = 0;
  const hub = new SessionHub({call:async (op, target, body) => {
    if (op === 'state.read') return {profile_epoch:'v', state:'idle', controls:{},
      permissions:current, capabilities:{profile_epoch:'v', operations}, pending_interactions_summary:{count:0}};
    if (op === 'history.page') return {records:[]};
    assert.equal(op, 'permission.list');
    if (++attempts === 1) throw Error('unavailable');
    if (body.page === 'p') return {current,items:[{id:current.preset_id,selectable:true}],has_more:false};
    return {current,items:[{id:'managed',selectable:false}],has_more:true,next:'p'};
  }});
  const e = {target:{},generation:0};
  hub.sessions.set('key', e);
  await hub.read(e);
  await e.presetRead?.catch(() => {});
  assert.equal(e.presets, undefined);
  await hub.read(e);
  assert.equal(attempts,1);
  t.mock.timers.tick(5000);
  await hub.read(e);
  await e.presetRead;
  assert.deepEqual(e.presets,[{id:'managed',selectable:false},{id:'native-1',selectable:true}]);
  await hub.read(e);
  assert.equal(attempts,3);
  current = {revision:'two',preset_id:'native-2', live:true};
  await hub.read(e);
  await e.presetRead;
  assert.equal(e.presets[1].id,'native-2');
  assert.equal(attempts,5);
  operations['permission.list'].enabled = false;
  await hub.read(e);
  assert.equal(e.presets,undefined);
  assert.equal(attempts,5);
});

test('a binding that learns new capabilities refreshes discovery before creating the next session', async () => {
  const host_ref = 'kimi-code:managed-test';
  const hub = new SessionHub({refs:{'kimi-code':host_ref},call:async (op, target, body, requestId, match) => {
    if (op === 'host.describe') {
      assert.deepEqual(body, {host_refs:[host_ref]});
      return {hosts:[{host_ref,profile_epoch:'learned'}],failures:[]};
    }
    assert.equal(op,'session.create');
    assert.equal(match.profile_epoch,'learned');
    return {binding_id:'new', session:{}, manifest:{operations:{},profile_epoch:'writer'}};
  }});
  hub.manifests.set(host_ref,{host_ref,profile_epoch:'initial'});
  hub.register({host_ref}, {binding_id:'read', session:{}, manifest:{operations:{}, profile_epoch:'reader'}});
  hub.syncSession = async () => {};
  hub.snapshot = e => e.key;
  assert.equal(await hub.createSession({host:'kimi-code',workspaceId:'a',requestId:'req'}),'new');
  assert.equal(hub.manifests.get(host_ref).profile_epoch,'learned');
});

test('session management forwards only the advertised operation with the native title and head', async () => {
  const received = [];
  const hub = new SessionHub({call:async (op,target,body,id,match) => {
    received.push({op,body,id,match});
    return {receipt:{state:'completed'}, ...(op === 'session.rename' && {title:'Stored title'})};
  }});
  const e = {key:'w',hostRef:'a',workspaceId:'p',nativeHandle:'n',target:{}, mode:'continue',
    state:{head:'first',profile_epoch:'v1'},title:'original',
    features:new Set(['session.rename','session.resume','session.archive','context.compact'])};
  const reader = {...e,mode:'read',key:'r'};
  hub.sessions.set(e.key,e);
  hub.sessions.set(reader.key,reader);
  hub.syncSession = async () => {};
  hub.snapshot = entry => ({title:entry.title});
  hub.hint = () => {};
  const opts = {requestId:'1',confirm:true};
  const rename = await hub.directory('w','rename',{...opts,title:'Stored title '});
  assert.equal(rename.snapshot.title,'Stored title');
  assert.equal(reader.title,'Stored title');
  await hub.directory('w','compact',{...opts,requestId:'2',instructions:'Keep TODOs.'});
  await hub.directory('w','archive',{...opts,requestId:'3',archived:false});
  await hub.directory('w','resume',{requestId:'4'});
  const match={profile_epoch:'v1'};
  assert.deepEqual(received,[
    {op:'session.rename',body:{title:'Stored title '},id:'1',match},
    {op:'context.compact',body:{instructions:'Keep TODOs.'},id:'2',match:{...match,head:'first'}},
    {op:'session.archive',body:{archived:false},id:'3',match},
    {op:'session.resume',body:{},id:'4',match},
  ]);
  await assert.rejects(hub.directory('r','rename',{...opts,title:'Title'}),/unsupported_capability/);
  await assert.rejects(hub.directory('w','archive',{...opts,archived:'yes'}),/invalid_request/);
  await assert.rejects(hub.directory('w','compact',{...opts,confirm:false}),/invalid_request/);
  e.features.delete('session.archive');
  await assert.rejects(hub.directory('w','archive',{...opts,archived:true}),/unsupported_capability/);
  assert.equal(received.length,4);
});

test('an old catalog cannot undo a rename and resume refreshes only the same native title', async () => {
  const request = Promise.withResolvers(), reply = Promise.withResolvers();
  let resumed = {workspace_id:'p',native_handle:'n',title:'Native title'};
  const hub = new SessionHub({refs:{agent:'a'},call:async op => {
    if (op === 'host.describe') return {hosts:[{host_ref:'a',operations:{'session.create':{enabled:true}}}]};
    if (op === 'catalog.list') { request.resolve(); return reply.promise; }
    if (op === 'session.rename') return {receipt:{state:'completed'},title:'Renamed'};
    assert.equal(op,'session.resume');
    return {receipt:{state:'completed'},session:resumed};
  }});
  const writer = {key:'w',hostRef:'a',workspaceId:'p',nativeHandle:'n',target:{},mode:'continue',
    state:{head:'first',profile_epoch:'v1'},title:'Old',features:new Set(['session.rename','session.resume'])};
  const reader = {...writer,key:'r',mode:'read'};
  hub.sessions.set('w',writer);
  hub.sessions.set('r',reader);
  hub.syncSession = async () => {};
  hub.snapshot = e => ({title:e.title});
  hub.hint = () => {};
  const reading = hub.catalog();
  await request.promise;
  await hub.directory('w','rename',{confirm:true,requestId:'1',title:'Renamed'});
  reply.resolve({workspaces:[],sessions:[{native_handle:'n',workspace_id:'p',title:'Old',
    pending_interactions_summary:{count:0}}]});
  assert.equal((await reading).sessions[0].title,'Renamed');
  assert.equal(reader.title,'Renamed');
  const updated = await hub.directory('w','resume',{requestId:'2'});
  assert.equal(updated.snapshot.title,'Native title');
  assert.equal(reader.title,'Native title');
  resumed = {...resumed,workspace_id:'other',title:'Unrelated'};
  await hub.directory('w','resume',{requestId:'3'});
  assert.equal(writer.title,'Native title');
});

function pendingFixture({explicit = false} = {}) {
  const operations = {'message.submit':{},'model.select':{scopes:[]},'interaction.claim':{enabled:explicit},
    'interaction.respond':{enabled:true},'interaction.read':{enabled:true}};
  const fixture = {cards:[], claims:0, answers:0, reads:0, attempt:'one'};
  const entry = {key:'session',host:'kimi-code',target:{binding_id:'session'},generation:0};
  const hub = new SessionHub({call:async (op,target,body,requestId,match) => {
    if (op === 'state.read') return {profile_epoch:'p',revision:'constant',state:'busy',
      controls:{active_attempt_id:fixture.attempt,turn_id:'turn',can_respond:!!fixture.cards.length},
      capabilities:{profile_epoch:'p',operations,claim_mode:explicit?'explicit':'none'},
      pending_interactions_summary:{count:fixture.cards.length,kinds:['approval'],claimable:explicit}};
    if (op === 'history.page') return {records:[]};
    if (op === 'interaction.claim') {
      fixture.claims++;
      return {claim_id:'c',receipt:{state:'completed'}};
    }
    assert.equal(body.claim_id,explicit?'c':undefined);
    if (op === 'interaction.read') {
      fixture.reads++;
      if (fixture.read) return fixture.read();
      return {pending:fixture.cards.slice()};
    }
    assert.equal(op,'interaction.respond');
    assert.equal(match.interaction_revision,body.revision);
    assert.deepEqual(body.answer,{decision:'allow_once'});
    fixture.answers++;
    fixture.cards = fixture.cards.filter(card => card.interaction_id !== body.interaction_id);
    return {receipt:{state:'accepted'}};
  }});
  hub.sessions.set(entry.key,entry);
  return Object.assign(fixture,{hub,entry});
}

const card = id => ({interaction_id:id,revision:'r-'+id,kind:'approval'});
const answer = {interactionId:'a',revision:'r-a',requestId:'resp',decision:'allow_once'};

test('answered and replaced native questions disappear without repeating a claim or response', async () => {
  const f = pendingFixture({explicit:true});
  f.cards = [card('a'),card('b')];
  await f.hub.read(f.entry);
  assert.equal(f.reads,0);
  assert.deepEqual((await f.hub.directory('session','pending')).snapshot.pending,f.cards);
  const reply = await f.hub.respondInteraction('session',answer);
  assert.deepEqual(reply.snapshot.pending,[card('b')]);
  f.cards = [card('c')];
  await f.hub.read(f.entry);
  assert.deepEqual(f.entry.pending,f.cards);
  f.attempt = 'two';
  await f.hub.read(f.entry);
  assert.deepEqual(f.entry.pending,[]);
  assert.equal(f.entry.claim,null);
  assert.equal(f.claims,1);
  assert.equal(f.answers,1);
});

test('a background question refresh cannot hold or undo an accepted answer', async () => {
  const f = pendingFixture();
  f.cards = [card('a'),card('b')];
  await f.hub.syncSession(f.entry);
  await f.hub.directory('session','pending');
  const previous = Promise.withResolvers(), next = Promise.withResolvers();
  const observed = [];
  f.hub.hint = e => observed.push(e.pending.map(card => card.interaction_id));
  f.read = () => previous.promise;
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const refresh = f.hub.syncSession(f.entry);
  await tick();
  assert.equal(f.reads,2);
  f.read = () => next.promise;
  const delivered = f.hub.respondInteraction('session',answer);
  try {
    const reply = await Promise.race([delivered,tick()]);
    assert.equal(reply?.result.receipt.state,'accepted');
    assert.deepEqual(reply.snapshot.pending,[]);
    await f.hub.syncSession(f.entry);
    assert.equal(f.reads,3);
    next.resolve({pending:[card('b')]});
    await tick();
    assert.deepEqual(f.entry.pending,[card('b')]);
    assert.deepEqual(observed.at(-1),['b']);
    previous.resolve({pending:[card('a'),card('b')]});
    await tick();
    assert.deepEqual(f.entry.pending,[card('b')]);
    assert.equal(f.answers,1);
  } finally {
    previous.resolve({pending:[]});
    next.resolve({pending:[]});
    await Promise.all([refresh,delivered]);
  }
});

test('a late interaction read cannot reopen a hidden or superseded request', async () => {
  const f = pendingFixture();
  f.cards = [card('a')];
  await f.hub.read(f.entry);
  for (const hide of [false,true]) {
    const late = Promise.withResolvers();
    f.read = () => late.promise;
    const opening = f.hub.directory('session','pending');
    if (hide) f.hub.unwatch('session');
    else {
      f.cards = [card('b')];
      f.read = undefined;
      await f.hub.directory('session','pending');
    }
    late.resolve({pending:[card('a')]});
    await assert.rejects(opening,/stale_revision/);
    assert.deepEqual(f.entry.pending,hide?[]:[card('b')]);
  }
});

test('an unavailable card refresh does not retry a delivered answer or keep the old question', async () => {
  const f = pendingFixture();
  f.cards = [card('a'),card('b')];
  await f.hub.read(f.entry);
  await f.hub.directory('session','pending');
  f.read = () => { throw Error('unavailable'); };
  const reply = await f.hub.respondInteraction('session',answer);
  assert.equal(reply.result.receipt.state,'accepted');
  assert.deepEqual(reply.snapshot.pending,[]);
  f.read = undefined;
  await f.hub.read(f.entry);
  assert.deepEqual(f.entry.pending,[card('b')]);
  assert.equal(f.answers,1);
});

test('current model input capabilities take effect independently on selection and resume',async () => {
  let model = {image_input:false};
  const hub = new SessionHub({call:async op => {
    if (op === 'state.read') return {profile_epoch:'p',state:'idle',controls:{},model,
      capabilities:{profile_epoch:'p',content:['text','image'],operations:{}},pending_interactions_summary:{count:0}};
    assert.equal(op,'history.page');
    return {records:[]};
  }});
  const e = {target:{},generation:0};
  await hub.read(e);
  assert.deepEqual(e.content,['text']);
  assert.equal(e.imageInputDisabled,true);
  model = {image_input:true};
  await hub.read(e);
  assert.deepEqual(e.content,['text','image']);
  model = {};
  await hub.read(e);
  assert.deepEqual(e.content,['text','image']);
});

test('deferred selections use the next model for effort choices without changing the active model', async () => {
  const active = {provider_id:'local', model_id:'old', reasoning_effort:'low', revision:'model-1'};
  const next = {provider_id:'local', model_id:'next/version'};
  const selectable = {enabled:true, scopes:['session']};
  const operations = {'message.submit':{}, 'model.list':{enabled:true}, 'model.select':selectable,
    'reasoning.select':selectable, 'permission.select':selectable, 'session.release':{enabled:true}};
  const writes = [];
  let head = 'before';
  const hub = new SessionHub({call:async (op, target, body, id, match) => {
    if (op === 'state.read') return {head, profile_epoch:'epoch', state:'idle', controls:{}, model:active,
      permissions:{preset_id:'profile', revision:'policy-1'}, pending_interactions_summary:{count:0, kinds:[]},
      capabilities:{profile_epoch:'epoch', operations}};
    if (op === 'history.page') return {records:[]};
    if (op === 'model.list') return {has_more:false, models:[
      {...active, efforts:['low']}, {...next, efforts:['high']},
    ]};
    writes.push({op,body,match});
    return {receipt:{state:op === 'session.release' ? 'completed' : 'accepted'}};
  }});
  const entry = {host:'codex', key:'key', target:{}, mode:'continue', generation:0};
  hub.sessions.set('key',entry);
  await hub.read(entry);
  const choose = (op, data) => hub.directory('key',op,{action:'select', requestId:'id-'+writes.length, confirm:true, ...data});
  const view = (await choose('models',{model:next})).snapshot;
  assert.deepEqual(view.model,{...active, provider:'local'});
  assert.equal(view.thinkingLevel,'low');
  const choices = (await hub.directory('key','reasoning')).result;
  assert.deepEqual(choices.efforts,['high']);
  assert.equal(choices.current,null);
  await choose('permissions',{id:':read-only'});
  const settings = (await choose('reasoning',{effort:'high'})).snapshot.pendingSettings;
  assert.deepEqual(settings,{model:next, effort:'high', presetId:':read-only'});
  assert.deepEqual(writes.at(-1),{op:'reasoning.select', body:{...next, scope:'session', reasoning_effort:'high'},
    match:{profile_epoch:'epoch', entity_revision:'model-1'}});
  assert.equal((await hub.directory('key','reasoning')).result.pending,'high');
  const reset = await choose('models',{model:active});
  assert.equal(reset.snapshot.pendingSettings.effort,undefined);
  assert.equal(reset.snapshot.pendingSettings.presetId,':read-only');
  assert.deepEqual((await hub.directory('key','reasoning')).result.efforts,['low']);
  await hub.directory('key','release',{requestId:'release'});
  assert.equal(hub.snapshot(entry).pendingSettings,undefined);
  await choose('models',{model:next});
  head = 'after';
  await hub.read(entry);
  assert.equal(hub.snapshot(entry).pendingSettings,undefined);
  assert.deepEqual((await hub.directory('key','reasoning')).result.efforts,['low']);
  const call = hub.call;
  hub.call = async (...args) => {
    if (args[0] === 'model.select') {
      head = 'advanced-before-reply';
      await hub.syncSession(entry);
    }
    return call(...args);
  };
  assert.equal((await choose('models',{model:next})).snapshot.pendingSettings,undefined);
});
