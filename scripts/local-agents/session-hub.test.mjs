import './test-ui.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createGatewayScheduler} from '../../apps/desktop/shared/service/gateway-scheduler.mjs';
import {SessionHub, renderHistoryRecords} from '../../apps/desktop/shared/service/session-hub.mjs';
import {grantAttachments} from '../../apps/desktop/shared/service/files.mjs';
import {mergeLive, sendMode, sendModes} from '../../packages/ui/session-stream.js';
import {preflightFiles} from '../../packages/ui/attachments.js';
import {hasUserEcho} from '../../packages/ui/state.js';
import {buildTimelineSegments} from '../../packages/ui/timeline-model.js';
import {createHttpTransport} from '../../packages/ui/transport.js';

test('catalog paging preserves the original host, workspace, opaque cursor and read-only status', async t => {
  const operations = {'session.create':{enabled:true},'message.submit':{enabled:true}};
  const catalogCalls = [];
  const hub = new SessionHub({refs:{agent:'agent:local',other:'other:local'},state:{gateway:'connected'},
    call:async (op,target,body) => {
      if (op === 'host.describe') return {hosts:[{host_ref:'agent:local',operations}],failures:[]};
      catalogCalls.push([op,target,body]);
      return {has_more:false,workspaces:[{workspace_id:'local+docs'}],sessions:[
        {workspace_id:'local+docs',native_handle:'saved',read_only:true,pending_interactions_summary:{count:0}},
      ]};
    }});
  const signal = AbortSignal.timeout(5000);
  t.mock.method(globalThis,'fetch',async (path,options) => {
    assert.equal(options.method,'GET');
    assert.equal(options.signal,signal);
    const url = new URL(path,'http://localhost');
    assert.equal(url.pathname,'/api/catalog');
    const {host,workspace,page,limit} = Object.fromEntries(url.searchParams);
    return Response.json(await hub.catalog({hostFilter:host,workspaceFilter:workspace,page,limit:Number(limit)}));
  });
  const data = await createHttpTransport().getCatalog({
    host:'agent',workspace:'local+docs',page:'a/b?c&d=e',limit:50,signal,
  });
  assert.deepEqual(catalogCalls,[['catalog.list',{host_ref:'agent:local'},
    {workspace_ids:['local+docs'],page:'a/b?c&d=e',limit:50}]]);
  assert.deepEqual(Object.keys(data.hosts),['agent']);
  assert.equal(data.sessions[0].mode,'read');
});

test('a targeted refresh preserves the other hosts and never asks them for capabilities', async () => {
  const refs = {one:'host-1', two:'host-2'};
  const operations = {'session.create':{enabled:true}, 'message.submit':{enabled:true}};
  const initial = {host_ref:refs.two, operations};
  const failures = [{host_ref:'host-3',error:{code:'timeout'}}];
  const hub = new SessionHub({refs, call:async (op,target,body) => {
    if (op === 'host.describe') {
      assert.deepEqual(body,{host_refs:['host-1']});
      return {hosts:[{host_ref:'host-1',operations}], failures:[]};
    }
    assert.equal(op, 'catalog.list');
    assert.equal(target.host_ref, 'host-1');
    return {sessions:[], workspaces:[]};
  }});
  hub.manifests.set(refs.two,initial);
  hub.failures = [...failures,{host_ref:refs.one,error:{code:'timeout'}}];
  const page = await hub.catalog({hostFilter:'one'});
  assert.equal(page.hosts.one.state, 'ready');
  assert.equal(hub.manifests.get(refs.two), initial);
  assert.deepEqual(hub.failures, failures);
});

test('a stalled catalog does not serialize other hosts or reorder the visible list', async () => {
  const refs = {a:'one', b:'two', c:'three', d:'four', e:'five'};
  const operations = {'session.create':{enabled:true}, 'message.submit':{enabled:true}};
  const holds = Object.values(refs).map(() => Promise.withResolvers());
  const calls = [];
  const hub = new SessionHub({refs, call:async (op,{host_ref}) => {
    if (op === 'host.describe') return {hosts:Object.values(refs).map(host_ref => ({host_ref,operations}))};
    assert.equal(op, 'catalog.list');
    calls.push(host_ref);
    await holds[Object.values(refs).indexOf(host_ref)].promise;
    return {sessions:[],workspaces:[{workspace_id:host_ref, label:host_ref}]};
  }});
  const page = hub.catalog();
  const turn = () => new Promise(resolve => setImmediate(resolve));
  try {
    await turn();
    assert.deepEqual(calls, ['one','two','three']);
    holds[1].reject(Object.assign(new Error(), {code:'timeout'}));
    holds[2].resolve();
    await turn();
    assert.deepEqual(calls,Object.values(refs));
  } finally {
    for (const hold of holds) hold.resolve();
  }
  const {hosts, workspaces} = await page;
  assert.deepEqual(hosts.b,{state:'error', code:'timeout'});
  assert.deepEqual(workspaces.map(w => w.host),['a','c','d','e']);
});

test('restricted image projections retire only the matching optimistic send and keep repeated turns', () => {
  const prompt = 'read the screenshot';
  const send = {requestId:'new',text:prompt,cut:'10',files:['capture'],fileKinds:['image']};
  const text = {kind:'text',text:prompt,availability:'available',truncated:false};
  const hidden = {kind:'text',availability:'restricted',truncated:false};
  const committed = (cursor,role,blocks) => ({cursor,kind:'message.committed',payload:{message_id:cursor,role,blocks}});
  const user = committed('11','user',[text,hidden]);
  const reply = committed('12','assistant',[{...text,text:'received'}]);
  const rows = renderHistoryRecords([user,reply]);
  assert.equal(hasUserEcho(rows,send),true);
  assert.equal(rows[0].text,prompt+'[内容受限]');
  assert.equal(hasUserEcho(rows,{...send,cut:'11'}),false);
  assert.equal(hasUserEcho(rows,{...send,text:prompt+'!'}),false);
  assert.equal(hasUserEcho(rows,{...send,fileKinds:['file']}),false);
  assert.equal(hasUserEcho(rows,{...send,files:[],fileKinds:[]}),false);
  assert.equal(hasUserEcho([{...rows[0],clientMessageId:'unrelated'}],send),false);
  const pair = {...send,files:['capture','next'],fileKinds:['image','image']};
  assert.equal(hasUserEcho(rows,pair),false);
  assert.equal(hasUserEcho(rows,{...pair,fileKinds:['file','image']}),true);
  const two = renderHistoryRecords([committed('11','user',[text,hidden,hidden])]);
  assert.equal(hasUserEcho(two,pair),true);
  const native = renderHistoryRecords([committed('11','user',[text,{kind:'image',availability:'restricted'}])]);
  assert.equal(hasUserEcho(native,send),true);
  for (const blocks of [
    [text],
    [{...text,text:prompt+'[内容受限]'}],
    [{...text,truncated:true},hidden],
    [text,{...hidden,availability:'unknown'}],
    [text,hidden,{...text,text:'later'}],
  ]) assert.equal(hasUserEcho(renderHistoryRecords([committed('11','user',blocks)]),send),false);
  const repeated = renderHistoryRecords([user,reply,committed('13','user',user.payload.blocks),
    committed('14','assistant',reply.payload.blocks)]);
  assert.deepEqual(buildTimelineSegments(repeated).segments.map(s => s.type),['user','assistant','user','assistant']);
});

test('generated model restrictions block images before upload and grant without disabling files', async () => {
  const manifest = {profile_epoch:'1', content:['text','image'], limits:{transfer_bytes:8388608},
    operations:{'message.submit':{enabled:true, modes:['start'], placements:[]},
      'model.select':{enabled:false, scopes:[]}}};
  const localModel = {provider:'p',model:'m',imageInput:false};
  const model = {provider_id:'p',model_id:'m'};
  const calls = [];
  const transfer = async (op, body) => {
    calls.push(op);
    return {resource_id:body.upload_id, kind:'image', media_type:'image/png', bytes:'16', sha256:'digest'};
  };
  const hub = new SessionHub({refs:{custom:'h'},labels:{custom:{localModel}},
    attachments:(e,ids) => grantAttachments({transfer},e,ids),call:async op => {
      if (op === 'history.page') return {records:[], cut:'0', view_id:'v'};
      assert.equal(op,'state.read');
      return {head:'h1',profile_epoch:'1',model,capabilities:manifest,controls:{can_submit:true},
        pending_interactions_summary:{count:0}};
    }});
  const entry = hub.register({host_ref:'h',workspace_id:'w'},
    {binding_id:'b',session_id:'s',manifest,mode:'continue',session:{}});
  const refresh = async () => { await hub.syncSession(entry); return hub.snapshot(entry); };
  const png = new File([Uint8Array.of(137,80,78,71,13,10,26,10)],'capture.png');
  const text = new File(['plain'],'notes.txt');
  const off = await refresh();
  assert.equal(off.attachmentPolicy,null);
  assert.deepEqual(off.capabilities.content,['text']);
  await assert.rejects(preflightFiles([png],off),/模型未启用图片输入/);
  await assert.rejects(hub.submitMessage('b',{requestId:'req',mode:'start',text:'hi',files:['capture']}),
    {code:'unsupported_semantics'});
  assert.deepEqual(calls,['finish']);
  manifest.content.push('file');
  const filesOnly = await refresh();
  await preflightFiles([text],filesOnly);
  await assert.rejects(preflightFiles([text,png],filesOnly),/模型未启用图片输入/);
  localModel.imageInput = true;
  await preflightFiles([png,text],await refresh());
  for (const other of [{provider_id:'p',model_id:null},{provider_id:'q',model_id:'m'},{provider_id:'p',model_id:'n'}]) {
    Object.assign(model,other);
    await assert.rejects(preflightFiles([png],await refresh()),/模型未启用图片输入/);
  }
  delete hub.labels.custom.localModel;
  await preflightFiles([png],await refresh());
  assert.deepEqual(manifest.content,['text','image','file']);
});

test('R3 submits a verified screenshot only to its binding and refreshes limits with state', async () => {
  const target = {binding_id:'b', session_id:'s'};
  const manifest = {profile_epoch:'1', content:['text','image'], limits:{transfer_bytes:8388608},
    operations:{'message.submit':{enabled:true, modes:['start','queue'], placements:[{mode:'queue'}]},
      'model.select':{enabled:false, scopes:[]}}};
  const grants = [], messages = [];
  const transfer = async (op, body) => {
    const meta = {kind:'image', media_type:'image/png', bytes:'32769', sha256:'digest'};
    if (op === 'finish') return {...meta, resource_id:body.upload_id};
    assert.equal(op,'grant');
    grants.push(body);
    return meta;
  };
  const hub = new SessionHub({refs:{local:'h'}, attachments:(e,ids) => grantAttachments({transfer},e,ids),
    call:async (op, t, body, id, match) => {
      assert.deepEqual(t,target);
      if (op === 'history.page') return {records:[], cut:'0', view_id:'v'};
      if (op === 'state.read') return {head:'h1', profile_epoch:manifest.profile_epoch,
        capabilities:manifest, controls:{can_submit:true}, pending_interactions_summary:{count:0}};
      assert.equal(op,'message.submit');
      messages.push({body,id,match});
      return {receipt:{state:'accepted'}};
    }});
  const entry = hub.register({host_ref:'h',workspace_id:'w'},{...target, manifest, mode:'continue', session:{}});
  await hub.syncSession(entry);
  assert.deepEqual(hub.snapshot(entry).attachmentPolicy,{images:true,files:false,fileBytes:8388608});
  const input = {requestId:'request', text:'read this', mode:'start', files:['screenshot']};
  await assert.rejects(hub.submitMessage('b',{...input,mode:'queue'}),{code:'unsupported_semantics'});
  await assert.rejects(hub.submitMessage('b',{...input,text:' '}),{code:'invalid_request'});
  assert.equal(grants.length,0);
  await hub.submitMessage('b',input);
  assert.deepEqual(grants,[{...target,resource_id:'screenshot'}]);
  assert.deepEqual(messages[0].body.content.map(part => part.type),['text','image']);
  assert.equal(messages[0].body.content[1].resource_id,'screenshot');
  assert.deepEqual(messages[0].match,{profile_epoch:'1', head:'h1'});
  manifest.profile_epoch = '2';
  manifest.limits.transfer_bytes = 32768;
  await hub.syncSession(entry);
  await assert.rejects(hub.submitMessage('b',{...input,requestId:'second'}),{code:'payload_too_large'});
  assert.equal(grants.length,1);
  assert.equal(messages.length,1);
});

test('attachment grants cannot submit across a local or external model, head or epoch change', async () => {
  const capabilities = {...manifest(),content:['text','file'],limits:{transfer_bytes:8388608}};
  const initial = sessionState('s',{capabilities,model:{provider_id:'p',model_id:'m',revision:'1'}});
  const input = {requestId:'send',text:'read',mode:'start',files:['file']};
  const file = {resource_id:'file',kind:'file',media_type:'application/octet-stream',bytes:'16',sha256:'digest'};
  for (const change of [
    {model:{...initial.model,revision:'2'}}, {head:'1'},
    {profile_epoch:'next',capabilities:{...capabilities,profile_epoch:'next'}},
  ]) {
    let state = initial;
    const transfer = async op => {
      if (op === 'finish') return file;
      assert.equal(op,'grant');
      state = {...initial,...change};
      // Only one change has already reached the hub through a concurrent refresh.
      if (change.head) await hub.syncSession(entry);
      return file;
    };
    const hub = new SessionHub({refs:{codex:'codex:host'},
      attachments:(e,ids) => grantAttachments({transfer},e,ids),call:async op => {
      if (op === 'state.read') return state;
      if (op === 'history.page') return {records:[],cut:'0',view_id:'v'};
      assert.fail('unexpected '+op);
    }});
    const entry = hub.register({host_ref:'codex:host',workspace_id:'w'},
      {binding_id:'b',session_id:'s',manifest:capabilities,mode:'continue',session:{}});
    await hub.syncSession(entry);
    await assert.rejects(hub.submitMessage('b',input),{code:'stale_revision'});
  }
});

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

function capacityFixture() {
  const target = {host_ref:'host',workspace_id:'workspace'};
  const manifest = {profile_epoch:'1',content:['text'],operations:{
    'message.submit':{enabled:true,modes:['start'],placements:[]},'model.select':{enabled:false,scopes:[]},
  }};
  const opened = key => ({binding_id:key,session_id:key,session:{native_handle:key},manifest,
    mode:'continue',persisted:false});
  const writes = [];
  const hub = new SessionHub({refs:{agent:'host'},call:async (op,target,body,id) => {
    if (op === 'state.read') return {profile_epoch:'1',state:'idle',capabilities:manifest,controls:{},
      pending_interactions_summary:{count:0}};
    if (op === 'history.page') return {view_id:'view',records:[],cut:'0'};
    writes.push([op,id]);
    return opened(body.native_handle ?? id);
  }});
  hub.manifests.set('host',manifest);
  const create = requestId => hub.createSession({host:'agent',workspaceId:'workspace',requestId});
  return {hub,target,create,opened,writes};
}

test('a failed description is retried on demand without waiting for a global refresh', async () => {
  const {hub,create,writes} = capacityFixture();
  const manifest = hub.manifests.get('host');
  const call = hub.call;
  let count = 0;
  hub.call = async (...args) => {
    if (args[0] !== 'host.describe') return call(...args);
    assert.deepEqual(args[2],{host_refs:['host']});
    if (++count === 1) return {hosts:[],failures:[{host_ref:'host',code:'timeout'}]};
    return {hosts:[{...manifest,host_ref:'host'}]};
  };
  await hub.describe('host');
  assert.equal(hub.manifests.has('host'),false);
  assert.equal((await create('after-timeout')).key,'after-timeout');
  assert.equal(count,2);
  assert.deepEqual(writes,[['session.create','after-timeout']]);
  assert.deepEqual(hub.failures,[]);
});

test('a full non-evictable workbench rejects creation before the host writes but can reopen a binding', async () => {
  const {hub,create,writes} = capacityFixture();
  for (let i=0;i<16;i++) await create(String(i));
  await assert.rejects(create('extra'),{code:'backpressure'});
  assert.equal(writes.length,16);
  const bound = await hub.bindSession({host:'agent',workspaceId:'workspace',nativeHandle:'0',mode:'continue',requestId:'again'});
  assert.equal(bound.key,'0');
  assert.equal(hub.sessions.size,16);
});

test('raw exchange and workbench opens contend for the same final slot without blocking reads', async () => {
  const {hub,target,create,opened,writes} = capacityFixture();
  for (let i=0;i<15;i++) hub.register(target,opened(String(i)));
  const pending = Promise.withResolvers();
  const request = {op:'session.create',target,body:{profile:{}}};
  const opening = hub.openExchange(request,() => pending.promise);
  await assert.rejects(create('extra'),{code:'backpressure'});
  await assert.rejects(hub.bindSession({host:'agent',workspaceId:'workspace',nativeHandle:'0',mode:'read'}),
    {code:'backpressure'});
  assert.throws(() => hub.register(target,opened('racing')), {code:'backpressure'});
  await hub.syncSession(hub.requireSession('0'));
  assert.deepEqual(writes,[]);
  const data = {result:opened('last'),request_id:'one'};
  pending.resolve(data);
  const accepted = await opening;
  assert.equal(accepted.data,data);
  assert.equal(accepted.entry,hub.requireSession('last'));
  assert.equal(hub.sessions.size,16);
});

test('an accepted create retries only the receipt and sync even with all slots occupied', async () => {
  const {hub,target,opened,create,writes} = capacityFixture();
  for (let i=0;i<15;i++) hub.register(target,opened(String(i)));
  await assert.rejects(hub.openExchange({op:'session.create',target},async () => { throw Error('denied'); }),/denied/);
  hub.manifests.set('host',{...hub.manifests.get('host'),profile_epoch:'discovery'});
  const receipt = {receipt_id:'accepted',state:'completed',effect:'applied'};
  const unknown = {code:'outcome_unknown',effect:'unknown',requestId:'accepted'};
  const call = hub.call;
  let saved, lookup;
  hub.call = async (...args) => {
    if (args[0] === 'session.create') {
      assert.deepEqual(args[4],{profile_epoch:'discovery'});
      saved = {...await call(...args),receipt};
      return saved;
    }
    if (args[0] === 'request.lookup') {
      assert.deepEqual(args.slice(1),[{}, {original_request_id:'accepted'}]);
      return lookup;
    }
    if (args[0] === 'state.read' && !lookup) throw Error('offline');
    return call(...args);
  };
  await assert.rejects(create('accepted'),{...unknown,stage:'refresh',
    confirmed:{bindingId:'accepted', sessionId:'accepted', receipt}});
  const entry = hub.requireSession('accepted');
  assert.equal(hub.sessions.size,16);
  await assert.rejects(create('overflow'),{code:'backpressure'});
  for (const response of [
    {found:false}, {found:true,receipt:{...receipt,effect:'unknown'}},
    {found:true,result:{...saved,receipt:{...receipt,receipt_id:'wrong'}}},
    {found:true,result:{...saved,binding_id:'wrong'}},
  ]) {
    lookup = response;
    await assert.rejects(create('accepted'),error => {
      assert.equal(error.code,'outcome_unknown');
      assert.equal(error.requestId,'accepted');
      assert.equal(error.confirmed,undefined);
      return true;
    });
  }
  lookup = {found:true,result:saved};
  assert.equal((await create('accepted')).key,'accepted');
  assert.equal(hub.requireSession('accepted'),entry);
  assert.deepEqual(writes,[['session.create','accepted']]);
});

test('only an idle persisted window can be retired and a rejected open puts it back without retrying', async () => {
  const {hub,target,opened,create,writes} = capacityFixture();
  for (let i=0;i<16;i++) hub.register(target,{...opened(String(i)),persisted:i<4});
  hub.sessions.get('0').controller = new AbortController();
  hub.sessions.get('1').flight = Promise.resolve();
  hub.sessions.get('2').running = true;
  const idle = hub.sessions.get('3');
  const pending = Promise.withResolvers();
  const call = hub.call;
  hub.call = (...args) => {
    if (args[0] !== 'session.create') return call(...args);
    writes.push([args[0],args[3]]);
    return pending.promise;
  };
  const opening = create('request');
  assert.equal(hub.sessions.has('3'),false);
  await assert.rejects(hub.openExchange({op:'session.create',target},() => assert.fail('Unexpected write')),
    {code:'backpressure'});
  pending.reject(Error('lost reply'));
  await assert.rejects(opening,/lost reply/);
  assert.equal(hub.sessions.size,16);
  assert.equal(hub.requireSession('3'),idle);
  assert.deepEqual(writes,[['session.create','request']]);
  hub.call = call;
  await create('next');
  assert.equal(hub.sessions.has('3'),false);
  assert.equal(hub.sessions.size,16);
});

test('reopening a binding protects its slot until the host settles access', async () => {
  const {hub,target,opened,create,writes} = capacityFixture();
  for (let i=0;i<16;i++) hub.register(target,{...opened(String(i)),persisted:i===0});
  const pending = Promise.withResolvers();
  const request = {op:'session.bind',target,body:{native_handle:'0',mode:'continue'}};
  const first = hub.openExchange(request,() => pending.promise);
  const second = await hub.openExchange(request,async () => ({result:opened('0')}));
  assert.equal(second.entry,hub.requireSession('0'));
  await assert.rejects(create('extra'),{code:'backpressure'});
  assert.deepEqual(writes,[]);
  pending.reject(Error('access denied'));
  await assert.rejects(first,/access denied/);
  await create('next');
  assert.equal(hub.sessions.size,16);
});

test('a failed registration or an idempotent response does not discard another window', async () => {
  const {hub,target,opened} = capacityFixture();
  for (let i=0;i<16;i++) hub.register(target,{...opened(String(i)),persisted:i===0});
  const request = {op:'session.create',target,body:{profile:{}}};
  const idle = hub.sessions.get('0');
  await assert.rejects(hub.openExchange(request,async () => ({result:{...opened('bad'),manifest:null}})));
  for (const key of ['1','0']) {
    const entry = hub.sessions.get(key);
    const replay = await hub.openExchange(request,async () => ({result:opened(key)}));
    assert.equal(replay.entry,entry);
    assert.equal(hub.sessions.get('0'),idle);
    assert.equal(hub.sessions.size,16);
  }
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

test('a native active turn allows steering and queueing without granting cancellation', async () => {
  const controls={source:'native',turn_id:'turn-a',active_attempt_id:'attempt-a',can_steer:true,can_cancel:false};
  const operations={'message.submit':{enabled:true,modes:['start','queue','steer'],
    placements:[{mode:'queue',requires_queue_revision:true,requires_turn:true},{mode:'steer',requires_turn:true}]},
    'model.select':{enabled:false,scopes:[]}};
  const manifest={profile_epoch:'1',content:['text'],operations};
  const accepted=[];
  const hub=new SessionHub({refs:{local:'h'},labels:{local:{runningEnterMode:'steer'}},call:async(op,target,body,id,match)=>{
    if(op==='state.read')return {capabilities:manifest,state:'busy',occupancy:'managed_active',
      controls,head:'head-a',profile_epoch:'1',pending_interactions_summary:{count:0},
      queue:{status:'current',items:[],queue_revision:'q1'}};
    if(op==='history.page')return {records:[],cut:'0',view_id:'v'};
    assert.equal(op,'message.submit');
    accepted.push([body.mode,match]);
    return {receipt:{state:body.mode==='queue'?'queued':'accepted'}};
  }});
  const entry=hub.register({host_ref:'h',workspace_id:'w'},
    {binding_id:'b',session_id:'s',manifest,mode:'continue',session:{}});
  await hub.syncSession(entry);
  const view=hub.snapshot(entry);
  assert.deepEqual(sendModes(view),['queue','steer']);
  assert.equal(view.source,'native');
  assert.equal(sendMode(view),'steer');
  assert.equal(sendMode(view,true),'queue');
  assert.equal(view.controls.can_cancel,false);
  const input={text:'note',requestId:'r',mode:'steer',attemptId:view.activeAttemptId};
  await hub.submitMessage('b',input);
  await hub.submitMessage('b',{...input,requestId:'q',mode:'queue',acknowledgedQueueRevision:'q1'});
  await assert.rejects(hub.submitMessage('b',{...input,attemptId:'old'}),{code:'stale_revision'});
  await assert.rejects(hub.submitMessage('b',{...input,mode:'queue',attemptId:'old'}),{code:'stale_revision'});
  await assert.rejects(hub.submitMessage('b',{...input,mode:'queue',acknowledgedQueueRevision:'old'}),{code:'stale_revision'});
  assert.deepEqual(accepted,[
    ['steer',{head:'head-a',profile_epoch:'1',turn_id:'turn-a',attempt_id:'attempt-a'}],
    ['queue',{head:'head-a',profile_epoch:'1',queue_revision:'q1',turn_id:'turn-a',attempt_id:'attempt-a'}]
  ]);
});

const summary = {count:0,kinds:[],blocking:false,claimable:false,unclaimed:false};

function manifest(fork = true) {
  return {
    host_ref: 'codex:host', profile_epoch: 'epoch-1', content: ['text'],
    operations: {
      'session.create': {enabled:false},
      'message.submit': {enabled:true, modes:['start'], placements:[]},
      'model.select': {enabled:false, scopes:[]},
      'session.fork_latest': {enabled:fork},
    },
  };
}

function sessionState(sessionId, extra = {}) {
  return {
    revision: '1', head: '0', profile_epoch: 'epoch-1', occupancy: 'detached_idle', state: 'idle',
    pending_interactions_summary: summary,
    controls: {source:'native', can_submit:true, can_cancel:false, can_steer:false, can_respond:false, can_release:false},
    capabilities: manifest(), truncated: false, ...extra,
  };
}

async function rawBinding(dispatch) {
  const scheduler = createGatewayScheduler(dispatch);
  const hub = new SessionHub({refs:{codex:'codex:host'},call:scheduler.call,runShared:scheduler.runShared});
  const request = {op:'session.bind',request_id:'bind',target:{host_ref:'codex:host',workspace_id:'w'},
    body:{native_handle:'native',mode:'continue'}};
  const data = {result:{binding_id:'b',session_id:'s',manifest:manifest(),session:{native_handle:'native'},
    mode:'continue',persisted:true}};
  const opened = await hub.openExchange(request, () => scheduler.run(request.op, () => data));
  assert.equal(opened.data,data);
  assert.equal(hub.requireSession('b'),opened.entry);
  return {hub,scheduler,entry:opened.entry};
}

test('closing the first snapshot request during state.read preserves history for another tab', async () => {
  const state = Promise.withResolvers();
  const calls = [];
  const {hub,scheduler,entry} = await rawBinding(async (op,target) => {
    calls.push(op);
    assert.deepEqual(target,{binding_id:'b',session_id:'s'});
    if (op === 'state.read') return state.promise;
    assert.equal(op,'history.page');
    return {view_id:'view',records:[],cut:'0'};
  });
  const snapshot = async () => {
    const binding = hub.restore('b');
    await hub.syncSession(binding);
    return hub.snapshot(binding);
  };
  const first = new EventEmitter();
  const opening = scheduler.forClient(first,snapshot);
  const joined = scheduler.forClient(new EventEmitter(),snapshot);
  assert.deepEqual(calls,['state.read']);
  first.emit('close');
  state.resolve(sessionState('s'));
  const [original,other] = await Promise.all([opening,joined]);
  assert.equal(other.viewId,'view');
  assert.equal(other.generation,1);
  assert.deepEqual(original,other);
  assert.deepEqual(calls,['state.read','history.page']);
  assert.equal(entry.flight,null);
  assert.equal(scheduler.busy,false);
});

test('a slow live baseline never holds the receipt or publishes a previous attempt over a retry', async () => {
  const first = Promise.withResolvers(), next = Promise.withResolvers();
  const reads = [], events = [];
  let attempt;
  const capabilities = manifest();
  capabilities.operations['live.baseline'] = {enabled:true};
  const {hub,entry} = await rawBinding(async op => {
    if (op === 'message.submit') {
      attempt = 'one';
      return {receipt:{receipt_id:'send',state:'accepted',effect:'admitted',attempt_id:attempt}};
    }
    if (op === 'state.read') return sessionState('s',{capabilities,...(attempt && {
      state:'busy', controls:{turn_id:'turn',active_attempt_id:attempt}})});
    if (op === 'history.page') return {view_id:'view',records:[],cut:'0'};
    assert.equal(op,'live.baseline');
    reads.push(attempt);
    return attempt === 'one' ? first.promise : next.promise;
  });
  const live = id => ({active:true,epoch:id,turn_id:'turn',attempt_id:id,
    after:'0',blocks:[{block_id:'text',kind:'text',text:id}]});
  hub.hint = e => events.push(e.live?.epoch);
  await hub.syncSession(entry);
  const sending = hub.submitMessage('b',{requestId:'send',text:'hello',mode:'start'});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    const ack = await Promise.race([sending,tick()]);
    assert.equal(ack?.activeAttemptId,'one');
    assert.equal(ack.snapshot.running,true);
    assert.deepEqual(ack.snapshot.drafts,[]);
    await hub.syncSession(entry);
    assert.deepEqual(reads,['one']);
    attempt = 'two';
    await hub.syncSession(entry);
    assert.deepEqual(reads,['one','two']);
    next.resolve(live('two'));
    await tick();
    first.resolve(live('one'));
    await tick();
    assert.deepEqual(hub.snapshot(entry).drafts,live('two').blocks);
    assert.deepEqual(events,[undefined,'two']);
    attempt = undefined;
    await hub.syncSession(entry);
    assert.deepEqual(hub.snapshot(entry).drafts,[]);
  } finally {
    first.resolve(live('one'));
    next.resolve(live('two'));
    await sending;
  }
});

function liveBinding(dispatch) {
  const capabilities = manifest();
  for (const name of ['live.baseline','live.pull','state.wait']) capabilities.operations[name] = {enabled:true};
  return rawBinding(async (op, target, body) => {
    if (op === 'state.read') return sessionState('s',{capabilities,state:'busy',
      controls:{turn_id:'turn',active_attempt_id:'attempt'}});
    return dispatch(op,body);
  });
}

const baseline = {active:true,epoch:'epoch',turn_id:'turn',attempt_id:'attempt',after:'0',blocks:[]};

test('a subscriber can read successive live frames while the history refresh is stalled', async () => {
  const blocked = Promise.withResolvers(), idle = Promise.withResolvers();
  const history = {view_id:'view',records:[],cut:'0'};
  let reads = 0;
  const {hub,entry} = await liveBinding((op,body) => {
    if (op === 'history.page') return ++reads === 1 ? history : blocked.promise;
    if (op === 'live.baseline') return baseline;
    assert.equal(op,'live.pull');
    if (body.after === '2') return idle.promise;
    const index = String(Number(body.after)+1);
    return {epoch:'epoch',next:index,has_more:false,frames:[{index,through_index:index,epoch:'epoch',
      turn_id:'turn',attempt_id:'attempt',entity_id:'a',kind:index==='1'?'content.started':'content.delta',
      payload:{block_id:'a',kind:'text',text:index}}]};
  });
  const frames = [];
  const res = Object.assign(new EventEmitter(),{write(line) {
    if (line.startsWith('event: changed')) frames.push(hub.readSnapshot('b',id));
    return true;
  }});
  await hub.syncSession(entry);
  await new Promise(resolve => setImmediate(resolve));
  hub.state.codex = {status:'connected'};
  hub.getTargets = () => ({});
  hub.addSseClient(res);
  const id = [...hub.clients.keys()][0];
  try {
    hub.subscribe(id,{binding_id:'b',visible:true});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(frames.length,2);
    const drafts = await Promise.race([Promise.all(frames),new Promise(resolve => setImmediate(resolve))]);
    assert.deepEqual(drafts?.map(s=>s.drafts[0].text),['1','12']);
    assert.equal(reads,2);
    let unrelated = false;
    const refreshing = hub.readSnapshot('b','other').then(() => { unrelated=true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unrelated,false);
    blocked.resolve(history);
    await refreshing;
  } finally {
    res.emit('close');
    blocked.resolve(history);
    idle.resolve({rebaseline_required:true});
  }
});

test('a newly admitted turn wakes an idle watcher before the previous wait expires', async () => {
  const idle = Promise.withResolvers(), active = Promise.withResolvers();
  const capabilities = manifest();
  capabilities.operations['state.wait'] = {enabled:true};
  let waiting = 0, submitted = false;
  const {hub,entry} = await rawBinding(async op => {
    if (op === 'history.page') return {view_id:'view',records:[],cut:'0'};
    if (op === 'state.read') return sessionState('s',{capabilities});
    if (op === 'state.wait') return ++waiting === 1 ? idle.promise : active.promise;
    assert.equal(op,'message.submit');
    assert.equal(submitted,false);
    submitted = true;
    return {receipt:{receipt_id:'submit',state:'accepted',effect:'admitted'}};
  });
  await hub.syncSession(entry);
  const controller = new AbortController();
  const watching = hub.watch(entry,controller.signal);
  try {
    assert.equal(waiting,1);
    const before = entry.wake.signal;
    await hub.submitMessage(entry.key,{requestId:'submit',mode:'start',text:'continue'});
    assert.equal(before.aborted,true);
    assert.equal(submitted,true);
  } finally {
    controller.abort();
    idle.resolve({});
    active.resolve({});
    await watching;
  }
});

test('a late live baseline wakes a watcher before its state poll completes', async () => {
  const poll = Promise.withResolvers(), live = Promise.withResolvers(), pull = Promise.withResolvers();
  const calls = [];
  const {hub,entry} = await liveBinding(op => {
    if (op === 'history.page') return {view_id:'view',records:[],cut:'0'};
    if (op === 'live.baseline') return live.promise;
    calls.push(op);
    return op === 'live.pull' ? pull.promise : poll.promise;
  });
  await hub.syncSession(entry);
  const controller = new AbortController();
  const watching = hub.watch(entry,controller.signal);
  try {
    assert.deepEqual(calls,['state.wait']);
    live.resolve(baseline);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls,['state.wait','live.pull']);
  } finally {
    controller.abort();
    poll.resolve({});
    pull.resolve({rebaseline_required:true});
    await watching;
  }
});

test('an unavailable baseline or a mismatched attempt cannot discard the committed snapshot', async () => {
  const capabilities = manifest();
  capabilities.operations['live.baseline'] = {enabled:true};
  let calls = 0;
  const {hub,entry} = await rawBinding(async op => {
    if (op === 'state.read') return sessionState('s',{capabilities,state:'busy',head:'2',
      controls:{turn_id:'turn',active_attempt_id:'one'}});
    if (op === 'history.page') return {view_id:'view',records:[],cut:'2'};
    assert.equal(op,'live.baseline');
    if (++calls === 1) throw Error('not available');
    return {active:true,turn_id:'turn',attempt_id:'previous',blocks:[{kind:'text',text:'stale'}]};
  });
  for (let i=1;i<=2;i++) {
    await hub.syncSession(entry);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls,i);
    assert.equal(hub.snapshot(entry).head,'2');
    assert.deepEqual(hub.snapshot(entry).drafts,[]);
  }
});

test('disconnect after dispatch preserves the refresh failure and recovery never resends the message', async () => {
  const reply = Promise.withResolvers();
  const failure = Error('history unavailable');
  const calls = [];
  let head = '0', offline = false;
  const {hub,scheduler,entry} = await rawBinding(async op => {
    calls.push(op);
    if (op === 'message.submit') return reply.promise;
    if (op === 'state.read') return sessionState('s',{head});
    assert.equal(op,'history.page');
    if (offline) throw failure;
    return {view_id:'view',records:[],cut:'0'};
  });
  await hub.syncSession(entry);
  const client = new EventEmitter();
  const sending = scheduler.forClient(client, () =>
    hub.submitMessage('b',{requestId:'send',text:'hello',mode:'start'}));
  assert.equal(calls.at(-1),'message.submit');
  client.emit('close');
  head = '1';
  offline = true;
  const receipt = {state:'accepted',effect:'admitted',receipt_id:'send'};
  reply.resolve({receipt:{...receipt,internal:'private detail'}});
  await assert.rejects(sending,{code:'outcome_unknown',effect:'unknown',requestId:'send',cause:failure,
    stage:'refresh',confirmed:{bindingId:'b',sessionId:'s',receipt}});
  assert.equal(entry.flight,null);
  assert.equal(hub.snapshot(entry).head,'0');
  offline = false;
  await scheduler.forClient(new EventEmitter(), () => hub.syncSession(entry));
  assert.equal(hub.snapshot(entry).head,'1');
  assert.deepEqual(calls,['state.read','history.page','message.submit','state.read','history.page',
    'state.read','history.page']);
});

test('a raw binding stays available for refresh but actions wait for the first complete history', async () => {
  const started = Promise.withResolvers(), history = Promise.withResolvers();
  const calls = [];
  let first = true;
  const {hub,entry} = await rawBinding(async (op,target,body,id,match) => {
    calls.push(op);
    if (op === 'state.read') return sessionState('s');
    if (op === 'history.page') {
      if (first) {
        first = false;
        started.resolve();
        return history.promise;
      }
      return {view_id:'view',records:[],cut:'0'};
    }
    assert.equal(op,'message.submit');
    assert.equal(id,'send');
    assert.deepEqual(match,{head:'0',profile_epoch:'epoch-1'});
    return {receipt:{state:'accepted'}};
  });
  assert.deepEqual(calls,[]);
  const opening = hub.syncSession(entry);
  await started.promise;
  const busy = {code:'session_busy'};
  const submit = () => hub.submitMessage('b',{requestId:'send',text:'hello',mode:'start'});
  await assert.rejects(submit(),busy);
  await assert.rejects(hub.historyOlder('b',{before:'1',through:'1'}),busy);
  await assert.rejects(hub.inputCandidates('b',{kind:'command',query:''}),busy);
  await assert.rejects(hub.directory('b','pending'),busy);
  await assert.rejects(hub.directory('b','resume',{requestId:'resume'}),busy);
  await assert.rejects(hub.respondInteraction('b',{interactionId:'q',revision:'1',requestId:'reply'}),busy);
  assert.throws(() => hub.cancelTurn('b',{attemptId:'a',requestId:'stop'}),busy);
  assert.throws(() => hub.updateQueue('b',{action:'steer',itemId:'i',queueRevision:'1'}),busy);
  assert.throws(() => hub.invokeCommand('b',{commandId:'cmd',requestId:'run'}),busy);
  assert.throws(() => hub.snapshot(entry),busy);
  history.reject(Error('history unavailable'));
  await assert.rejects(opening,/history unavailable/);
  await assert.rejects(submit(),busy);
  assert.deepEqual(calls,['state.read','history.page']);
  await hub.syncSession(hub.restore('b'));
  const sent = await submit();
  assert.equal(sent.snapshot.generation,2);
  assert.deepEqual(calls.slice(2),['state.read','history.page','message.submit','state.read','history.page']);
});

const lineage = {title:'Parent session', native_id:'parent-native'};

test('catalog and rebind titles follow the same native session across access modes only', async () => {
  const capabilities = manifest();
  const target = {host_ref:'codex:host',workspace_id:'workspace'};
  const opened = (key,mode = 'continue',title = 'old') => ({binding_id:key,session_id:key,mode,
    manifest:capabilities,session:{native_handle:'same',title},persisted:false});
  const hub = new SessionHub({refs:{codex:'codex:host',other:'other:host'},call:async op => {
    if (op === 'host.describe') return {hosts:[capabilities]};
    if (op === 'catalog.list') return {workspaces:[],sessions:[{native_handle:'same',workspace_id:'workspace',
      title:'catalog title',pending_interactions_summary:summary}]};
    if (op === 'session.bind') return opened('writer','continue','rebound title');
    if (op === 'state.read') return sessionState('writer');
    assert.equal(op,'history.page');
    return {records:[],cut:'0',view_id:'v'};
  }});
  const writer = hub.register(target,opened('writer'));
  const reader = hub.register(target,opened('reader','read'));
  const other = hub.register({...target,host_ref:'other:host'},opened('other'));
  const elsewhere = hub.register({...target,workspace_id:'elsewhere'},opened('elsewhere'));
  const {sessions} = await hub.catalog({hostFilter:'codex',workspaceFilter:'workspace'});
  assert.equal(sessions.length,1);
  assert.deepEqual([writer.title,reader.title],['catalog title','catalog title']);
  const view = await hub.bindSession({host:'codex',workspaceId:'workspace',nativeHandle:'same',
    mode:'continue',requestId:'rebind'});
  assert.equal(view.title,'rebound title');
  assert.equal(hub.requireSession('writer'),writer);
  assert.equal(reader.title,'rebound title');
  assert.equal(reader.mode,'read');
  assert.deepEqual([other.title,elsewhere.title],['old','old']);
});

for (const op of ['session.bind','session.fork_latest']) {
  test(`${op} recovers a failed history read by request ID and rechecks the original grant`, async () => {
    const target = {host_ref:'codex:host',workspace_id:'workspace'};
    const capabilities = manifest();
    const opened = key => ({binding_id:key,session_id:key+'-session',mode:'continue',manifest:capabilities,
      session:{workspace_id:'workspace',native_handle:key,title:key},persisted:true});
    const result = {...opened('child'),receipt:{receipt_id:'request',state:'completed',effect:'applied'}};
    const calls = [];
    let offline = true, revoked = false;
    const hub = new SessionHub({refs:{codex:target.host_ref},call:async (name, where, body, id) => {
      if (name === 'state.read') return sessionState(where.session_id);
      if (name === 'history.page') {
        if (offline && where.binding_id === 'child') throw Error('offline');
        return {records:[],view_id:'view',cut:'0'};
      }
      calls.push(name);
      if (name === 'request.lookup') {
        assert.deepEqual(body,{original_request_id:'request'});
        if (revoked) throw Object.assign(Error('revoked'),{code:'grant_denied'});
        return {found:true,result};
      }
      assert.equal(name,op);
      assert.equal(id,'request');
      return result;
    }});
    hub.manifests.set(target.host_ref,capabilities);
    const parent = hub.register(target,opened('parent'));
    await hub.syncSession(parent);
    const open = () => op === 'session.bind'
      ? hub.bindSession({host:'codex',workspaceId:'workspace',nativeHandle:'child',mode:'continue',requestId:'request'})
      : hub.forkSession('parent',{requestId:'request'});
    await assert.rejects(open(),{code:'outcome_unknown',effect:'unknown',requestId:'request'});
    const child = hub.requireSession('child');
    hub.register(target,{...result,session:{...result.session,title:'later title'}});
    offline = false;
    revoked = true;
    await assert.rejects(open(),{code:'grant_denied'});
    revoked = false;
    const view = await open();
    assert.equal(view.key,'child');
    assert.equal(view.title,'later title');
    assert.equal(hub.requireSession('child'),child);
    assert.deepEqual(calls,[op,'request.lookup','request.lookup']);
  });
}

test('forkSession registers a new binding, syncs it, and returns a snapshot with lineage', async () => {
  const capabilities = manifest();
  const exchanges = [];
  const states = {
    'parent-session': sessionState('parent-session', {occupancy:'managed_active'}),
    'child-session': sessionState('child-session', {forked_from:lineage}),
  };
  const hub = new SessionHub({
    refs: {codex:'codex:host'}, state: {gateway:'connected'},
    call: async (op, target, body, requestId, ifMatch) => {
      if (op === 'state.read') return states[target.session_id];
      if (op === 'history.page') {
        assert.equal(body.limit, 50);
        return {view_id:target.session_id === 'child-session' ? 'child-view' : 'parent-view',
          records: [], cut: '0', has_more: false};
      }
      assert.equal(op, 'session.fork_latest');
      exchanges.push({op, target, body, requestId, ifMatch});
      assert.deepEqual(target, {session_id:'parent-session', binding_id:'parent-key'});
      assert.deepEqual(body, {});
      assert.equal(requestId, 'fork-1');
      assert.deepEqual(ifMatch, {profile_epoch:'epoch-1'});
      return {
        receipt: {receipt_id:requestId, state:'completed', effect:'applied'},
        session_id: 'child-session', binding_id: 'child-binding', mode: 'continue',
        session: {native_handle:'child-native', workspace_id:'workspace', title:'Forked session',
          read_only:false, occupancy:'detached_idle', state:'idle', pending_interactions_summary:summary,
          forked_from:lineage},
        manifest: capabilities, view_id:'child-view', head:'0', persisted:true,
        parent_session_id: 'parent-session',
      };
    },
  });
  hub.manifests.set('codex:host', capabilities);
  const parent = hub.register({host_ref:'codex:host', workspace_id:'workspace'},
    {binding_id:'parent-key', session_id:'parent-session', mode:'continue', persisted:true, manifest:capabilities,
     session:{title:'Parent session', native_handle:'parent-native'}});
  await hub.syncSession(parent);
  assert.equal(hub.snapshot(parent).forkedFrom, null);

  const view = await hub.forkSession('parent-key', {requestId:'fork-1'});

  assert.equal(exchanges.length, 1);
  assert.equal(view.key, 'child-binding');
  assert.equal(view.bindingId, 'child-binding');
  assert.equal(view.sessionId, 'child-session');
  assert.equal(view.mode, 'continue');
  assert.equal(view.title, 'Forked session');
  assert.equal(view.nativeHandle, 'child-native');
  assert.equal(view.persisted, true);
  assert.equal(view.workspaceId, 'workspace');
  assert.equal(view.head, '0');
  assert.equal(view.viewId, 'child-view');
  assert.deepEqual(view.rows, []);
  assert.deepEqual(view.forkedFrom, lineage);
  assert.equal(view.features.includes('session.fork_latest'), true);
  assert.equal(hub.sessions.has('child-binding'), true);
  assert.equal(hub.sessions.has('parent-key'), true);
  assert.equal(hub.sessions.get('child-binding').target.session_id, 'child-session');
  assert.equal(hub.snapshot(parent).forkedFrom, null);
});

test('forkSession can fall back to the open result Entry for lineage before state reports it', async () => {
  const capabilities = manifest();
  const hub = new SessionHub({
    refs: {codex:'codex:host'},
    call: async (op, target) => {
      if (op === 'state.read') return sessionState(target.session_id);
      if (op === 'history.page') return {view_id:'v', records:[], cut:'0', has_more:false};
      return {
        receipt: {receipt_id:'fork-2', state:'completed', effect:'applied'},
        session_id:'entry-only-session', binding_id:'entry-only-binding', mode:'continue',
        session: {native_handle:'entry-only-native', workspace_id:'workspace', title:'Entry lineage',
          read_only:false, occupancy:'detached_idle', state:'idle', pending_interactions_summary:summary,
          forked_from:lineage},
        manifest:capabilities, view_id:'v', head:'0', persisted:true, parent_session_id:'parent-session',
      };
    },
  });
  hub.manifests.set('codex:host', capabilities);
  const parent = hub.register({host_ref:'codex:host', workspace_id:'workspace'},
    {binding_id:'parent-key', session_id:'parent-session', mode:'continue', manifest:capabilities,
     session:{title:'Parent session', native_handle:'parent-native'}});
  await hub.syncSession(parent);
  const view = await hub.forkSession('parent-key');
  assert.equal(view.key, 'entry-only-binding');
  assert.deepEqual(view.forkedFrom, lineage);
});

test('catalog reports forkedFrom on host entries and local ephemeral windows', async () => {
  const capabilities = manifest();
  const hub = new SessionHub({
    refs: {codex:'codex:host'}, state: {gateway:'connected'},
    call: async (op) => {
      if (op === 'host.describe') {
        return {hosts:[{host_ref:'codex:host', operations:capabilities.operations}], failures:[]};
      }
      assert.equal(op, 'catalog.list');
      return {has_more:false, workspaces:[{workspace_id:'workspace', label:'Workspace'}], sessions:[
        {workspace_id:'workspace', native_handle:'child-native', title:'Forked', read_only:false,
          occupancy:'detached_idle', state:'idle', pending_interactions_summary:{count:0},
          forked_from:lineage},
        {workspace_id:'workspace', native_handle:'plain-native', title:'Plain', read_only:false,
          occupancy:'detached_idle', state:'idle', pending_interactions_summary:{count:0}},
      ]};
    },
  });
  hub.register({host_ref:'codex:host', workspace_id:'workspace'},
    {binding_id:'local-key', session_id:'local-session', mode:'continue', manifest:capabilities,
     session:{title:'Fresh fork', native_handle:'fresh-native', forked_from:{title:'Fresh parent'}}});
  const data = await hub.catalog();
  const byHandle = Object.fromEntries(data.sessions.filter(s => s.nativeHandle).map(s => [s.nativeHandle, s]));
  const ephemeral = data.sessions.find(s => s.ephemeral);
  assert.deepEqual(byHandle['child-native'].forkedFrom, lineage);
  assert.equal(byHandle['plain-native'].forkedFrom, null);
  assert.equal(ephemeral.boundKey, 'local-key');
  assert.equal(ephemeral.title, 'Fresh fork');
  assert.deepEqual(ephemeral.forkedFrom, {title:'Fresh parent'});
});

test('forkSession refuses read-only, incapable, missing and malformed requests without a host write', async () => {
  const exchanges = [];
  const hub = new SessionHub({
    refs: {codex:'codex:host'},
    call: async (op, target) => {
      if (op === 'history.page') return {view_id:'v', records:[], cut:'0', has_more:false};
      if (op === 'state.read') {
        const fork = target.session_id !== 'plain-session';
        const state = sessionState(target.session_id);
        state.capabilities = manifest(fork);
        return state;
      }
      exchanges.push(op);
      throw Error('unexpected host write');
    },
  });
  hub.manifests.set('codex:host', manifest());
  const register = (key, sessionId, mode) => hub.register({host_ref:'codex:host', workspace_id:'workspace'},
    {binding_id:key, session_id:sessionId, mode, manifest:manifest(), session:{title:'T', native_handle:sessionId}});
  const readonly = register('read-key', 'read-session', 'read');
  const plain = register('plain-key', 'plain-session', 'continue');
  const good = register('good-key', 'good-session', 'continue');
  const unsynced = register('unsynced-key', 'unsynced-session', 'continue');
  for (const entry of [readonly, plain, good]) await hub.syncSession(entry);

  await assert.rejects(hub.forkSession('read-key', {requestId:'r1'}), {code:'unsupported_capability'});
  await assert.rejects(hub.forkSession('plain-key', {requestId:'r2'}), {code:'unsupported_capability'});
  await assert.rejects(hub.forkSession('unsynced-key', {requestId:'r3'}), {code:'stale_binding'});
  await assert.rejects(hub.forkSession('missing-key', {requestId:'r4'}), {code:'stale_binding'});
  await assert.rejects(hub.forkSession('good-key', {requestId:7}), {code:'invalid_request'});
  await assert.rejects(hub.forkSession('good-key', {requestId:''}), {code:'invalid_request'});
  assert.deepEqual(exchanges, []);
  assert.equal(hub.sessions.has('good-key'), true);
});

test('late proposal after tool result cannot reopen execution or erase output', () => {
  const row = (kind,tool)=>({kind,payload:{tool:{call_id:'a',...tool}}});
  const result=row('tool.result',{name:'tool',status:'completed',output:'ok'});
  const proposal=row('tool.changed',{name:'write',status:'proposed',arguments:'file'});
  const rows=renderHistoryRecords([result,proposal,proposal]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,'completed');
  assert.equal(rows[0].output,'ok');
  assert.equal(rows[0].name,'write');
  assert.equal(rows[0].arguments,'file');
});

test('model and permission writes respect busy and read-only bindings before dispatch',async()=>{
  const hub=new SessionHub({call:()=>assert.fail('must not dispatch')});
  const entry={state:{capabilities:{operations:{'model.select':{scopes:['session']},'permission.select':{scopes:['session']}}}},
    features:new Set(['model.select','permission.select']),running:true,mode:'continue'};
  hub.sessions.set('binding',entry);
  for (const op of ['models','permissions']) {
    const request={action:'select',requestId:'id',confirm:true,model:{provider:'local',model_id:'b'},id:'preset'};
    entry.running=true;entry.mode='continue';
    await assert.rejects(hub.directory('binding',op,request),{code:'session_busy'});
    entry.running=false;entry.mode='read';
    await assert.rejects(hub.directory('binding',op,request),{code:'unsupported_capability'});
  }
});

test('replayed committed reasoning is emitted once while separate messages retain their own steps',()=>{
  const message=id=>({kind:'message.committed',payload:{role:'assistant',message_id:id,
    blocks:[{kind:'reasoning',text:'checking'}]}});
  assert.equal(renderHistoryRecords([message('1'),message('1'),message('2')]).length,2);
});
