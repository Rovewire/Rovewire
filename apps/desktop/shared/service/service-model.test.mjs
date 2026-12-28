import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {SessionHub} from './session-hub.mjs';
import {attachmentKind, attachmentPolicy, validateAttachments} from './transfer-policy.mjs';
import {mergeLive} from './stream-state.mjs';

test('service status and event stream expose only workbench facts', () => {
  const hidden = 'test-only-private-value';
  const state = {
    pid: 400, instance:'service-a', workbench:{url:hidden}, ready:true, token:hidden,
    gateway:{state:'ready',protocol_revision:3,owner:hidden}, config:hidden,
    demo:{status:'connected',credentials:true,proof:{verified:true,raw:hidden},pid:401},
  };
  const hub = new SessionHub({state,refs:{demo:'demo:local'},getTargets:()=>({demo:'w'})});
  const status = hub.statusPayload();
  assert.equal(status.hosts.demo.credentials,true);
  assert.deepEqual(status.hosts.demo.proof,{verified:true});
  assert.equal(status.instance,'service-a');
  assert.equal(status.gateway.state,'ready');
  assert.equal(status.demo,undefined);
  assert.equal(status.pid,undefined);
  const events=[];
  const stream=Object.assign(new EventEmitter(),{write:s=>{events.push(s);return true;}});
  hub.addSseClient(stream);
  hub.broadcast('status');
  assert.equal(events.length,2);
  assert(!JSON.stringify([status,...events]).includes(hidden));
  stream.emit('close');
  assert.equal(hub.clients.size,0);
});

test('slow readers keep one current invalidation per kind after a large hello', () => {
  const hub = new SessionHub({state:{ready:true},refs:{}});
  const events=[];
  const stream=Object.assign(new EventEmitter(),{write:s=>{events.push(s);return events.length > 1;}});
  const id = hub.addSseClient(stream);
  for (let i=0; i<1000; i++) {
    hub.event(hub.clients.get(id),'changed',{binding_id:'one'});
    hub.event(hub.clients.get(id),'connections.changed',{generation:i});
  }
  assert.equal(events.length,1);
  stream.emit('drain');
  assert.equal(events.length,3);
  assert.match(events[2],/"generation":999/);
  stream.emit('close');
});

test('attachments enforce manifest, MIME, running and byte ceilings before issuing grants', () => {
  const plan = {operations:{'message.submit':{enabled:true,modes:['start']}},
    content:['file','image'],limits:{transfer_bytes:64*1024*1024}};
  const policy=attachmentPolicy(plan);
  assert.deepEqual(policy,{images:true,files:true,fileBytes:8388608});
  assert.equal(attachmentPolicy({...plan,operations:{}}),null);
  const entry={attachmentPolicy:policy};
  const file={...attachmentKind(Buffer.from('text')),bytes:8388608};
  const png={...attachmentKind(Buffer.from([137,80,78,71,13,10,26,10])),bytes:'8388608'};
  assert.equal(png.media_type,'image/png');
  assert.doesNotThrow(()=>validateAttachments(entry,[png,file]));
  const reject=(items,code,extra={})=>assert.throws(()=>validateAttachments({...entry,...extra},items),{code});
  reject([file,png,file],'payload_too_large');
  reject([{...file,bytes:8388609}],'payload_too_large');
  reject([{...file,bytes:'1.0'}],'invalid_request');
  reject([{...png,media_type:'image/svg+xml'}],'invalid_request');
  reject([png],'unsupported_semantics',{imageInputDisabled:true});
  reject([file],'unsupported_semantics',{mode:'read'});
  reject([file],'unsupported_semantics',{running:true});
  reject(Array(9).fill({...file,bytes:1}),'invalid_request');
});

test('live byte limit stays exact across UTF-8, JSON escaping, replacements and split pairs',()=>{
  let cut={active:true,epoch:'stream',after:'8',turn_id:'t',attempt_id:'a',
    blocks:[{kind:'text',block_id:'b',text:'A',revision:'8'}]};
  const append=(base,text,kind='content.delta')=>{
    const next=String(Number(base.after)+1);
    return mergeLive(base,{epoch:base.epoch,next,frames:[{
      epoch:base.epoch,turn_id:'t',attempt_id:'a',through_revision:next,
      kind,entity_id:'b',index:next,through_index:next,
      payload:{block_id:'b',kind:'text',text,revision:next},
    }]});
  };
  for (const chunk of ['中文','\n"\\','👩🏽‍💻','\ud83d','\udc33','\u0000']) cut=append(cut,chunk);
  assert.ok(cut.blocks[0].text.includes('🐳'));
  for(const kind of ['content.delta','content.completed']) {
    const base=append(cut,'begin',kind);
    const size=Buffer.byteLength(JSON.stringify(append(base,'')));
    const exact=append(base,'z'.repeat(524288-size));
    assert.equal(Buffer.byteLength(JSON.stringify(exact)),524288);
    assert.equal(append(exact,'z'),null);
    assert.equal(append(base,'z'.repeat(524289-size)),null);
  }
});

test('a live cut is applied atomically across very large indices or requests rebaseline', () => {
  const after='9007199254740992',next=String(BigInt(after)+1n);
  const base={active:true,epoch:'one',turn_id:'t',attempt_id:'a',after,blocks:[
    {block_id:'b',kind:'text',text:'开始'}]};
  const delta={kind:'content.delta',epoch:'one',turn_id:'t',attempt_id:'a',entity_id:'b',
    through_revision:'2',index:next,through_index:next,payload:{block_id:'b',kind:'text',text:'结束'}};
  const page={epoch:'one',next,frames:[delta]};
  assert.equal(mergeLive(base,{...page,frames:[],next:after}),base);
  const cut=mergeLive(base,page);
  assert.equal(cut.blocks[0].text,'开始结束');
  assert.equal(base.blocks[0].text,'开始');
  for (const change of [{epoch:'other'},{attempt_id:'other'},{truncated:true},
    {payload:{}},{index:'invalid'},{index:after},{entity_id:'other'},{through_index:after}])
    assert.equal(mergeLive(base,{...page,frames:[{...delta,...change}]}),null);
  assert.equal(mergeLive(base,{...page,next:after}),null);
  assert.equal(mergeLive(base,{...page,frames:[{...delta,
    payload:{...delta.payload,text:'中'.repeat(180000)}}]}),null);
});