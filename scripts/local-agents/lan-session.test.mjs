import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,closeSync,mkdirSync,openSync,readFileSync,writeSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import test from 'node:test';
import {LanDesktop} from '../../apps/desktop/shared/service/lan-desktop.mjs';
import {deviceProfile} from '../../apps/desktop/shared/service/lan-trust.mjs';
import {SessionHub} from '../../apps/desktop/shared/service/session-hub.mjs';
import {waitFor} from '../../apps/desktop/shared/service/wait-for.mjs';
import {gateway,integration,startHost} from './fixtures/lan-gateway.mjs';

async function until(check,label) {
  assert.ok(await waitFor(check,10000),label);
}

// Give two temporary profiles an existing association. Resolve only the
// endpoints created by this test. Both links still authenticate over QUIC.
async function devices(t,count) {
  let host,client;
  t.after(async()=>{ await Promise.all([client?.stop(),host?.stop()]); });
  const server = await startHost(t,count);
  const {hub,dir,scheduler} = server;
  const address = new Map();
  const options = {gateway,host:'127.0.0.1',discovery:async ({self,received})=>{
    address.set(self.id,self.port);
    return {close(){address.delete(self.id);},find(id){
      if (address.has(id)) received({id,ip:'127.0.0.1',port:address.get(id)});
    }};
  }};
  const owner = join(dir,'host'), laptop = join(dir,'controller');
  const a = deviceProfile(owner,'Host'), b = deviceProfile(laptop,'Controller');
  host = new LanDesktop({...options,root:owner,profile:a,hub,scheduler,
    mounts:{fixture:[{id:'w'}]},workspaceAccess:{
      grant:()=>({path:owner,identity:'fixture'}), canBrowse:()=>false,
    }});
  const workspaces = host.host.choices();
  assert.equal(workspaces.length,1);
  const peer = {association:randomUUID(),ip:'127.0.0.1',port:1,workspaces};
  a.save({...peer,...b.local,role:'host'});
  b.init();
  b.save({...peer,...a.local,role:'controller'});
  const id = randomUUID();
  async function attach() {
    const controller = new SessionHub({});
    controller.clients.set(id,{notify(){},res:{}});
    client = new LanDesktop({...options,hub:controller,root:laptop,profile:deviceProfile(laptop,'Controller')});
    client.pairing.start();
    await until(()=>client.index.online && host.pairing.connected,'authorized reconnect');
    assert.equal(client.pairing.peer.association,peer.association);
  }
  host.pairing.start();
  await attach();
  const action = (app,action,fields) => app.pairing.action({
    action,revision:app.pairing.status().peer.revision,...fields,
  },id);
  const call = (op,key,body={})=>client.request(op,key,body,id);
  return {...server,host,laptop,attach,get client(){return client;},call,
    bind:async mode=>(await call('bind',null,{host:client.index.prefix+'fixture',
      workspaceId:'w',nativeHandle:server.handle,mode,requestId:randomUUID()})).session,
    watch:(key,visible)=>client.subscribe(id,{binding_id:key,visible}),
    pause:()=>action(client,'disconnect'),
    resume:async()=>{
      await action(client,'retry');
      await until(()=>client.index.online,'manual resume');
    },
    grants:async enabled=>{
      await action(host,'grants',{workspaces:enabled?[workspaces[0].id]:[]});
      if (!client.pairing.connected) return;
      await until(()=>client.index.online && Object.keys(client.index.agents()).length===Number(enabled),
        'grant propagation');
    },
  };
}

test('an admitted LAN write loses its reply, survives controller exit and is looked up exactly once',
  integration,async t=>{
    const d = await devices(t,101);
    const {key} = await d.bind('continue');
    const requestId = randomUUID();
    const admitted = Promise.withResolvers();
    const pairing = d.host.pairing, send = pairing.send.bind(pairing);
    pairing.send = frame=>{
      if (frame.t==='reply' && frame.result?.result?.receipt?.receipt_id===requestId) {
        admitted.resolve(frame.result.result.receipt);
        return;
      }
      return send(frame);
    };
    const pending = d.call('submit',key,{mode:'start',text:'synthetic turn',requestId});
    const unknown = assert.rejects(pending,{code:'outcome_unknown',effect:'unknown',requestId});
    const receipt = await Promise.race([admitted.promise,pending]);
    assert.equal(receipt.state,'accepted');
    await d.client.stop();
    await unknown;
    await until(()=>!pairing.connected,'host noticed controller exit');
    assert.equal(d.native.writes,1);
    const {live} = d.native;
    d.native.pending = true;
    live.tool('call','read','start','running',{arguments:'preview'});
    live.text('reply','text','while offline');
    assert.equal(d.hub.exitImpact().activeTasks,1);
    await d.link.disconnect();
    await d.connect();
    await d.attach();
    const {lookup,snapshot} = await d.call('lookup',key,{requestId});
    assert.deepEqual(lookup.outcome,receipt);
    assert.equal(snapshot.activeAttemptId,live.attempt);
    assert.deepEqual(snapshot.pendingKinds,['approval']);
    assert.equal(d.native.approvals,0);
    await assert.rejects(d.call('shutdown',key),{code:'not_found'});
    await d.watch(key,true);
    await until(async()=> (await d.call('snapshot',key)).session.drafts.some(b=>b.text==='while offline'),
      'the same turn resumes on the new link');
    assert.equal(d.stats.get('interaction.respond'),undefined);
    assert.equal(d.stats.get('request.lookup'),1);
    assert.equal(d.stats.get('message.submit'),1);
    assert.equal(d.native.writes,1);
    t.diagnostic(JSON.stringify(Object.fromEntries(d.stats)));
  });

test('a background turn overflows the live ring and resumes with one copy of the tool',
  integration,async t=>{
    const d = await devices(t,65);
    const {key} = await d.bind('continue');
    const entry = d.hub.sessions.get(d.client.index.unwrap(key));
    await d.call('submit',key,{mode:'start',text:'start',requestId:randomUUID()});
    await until(()=>entry.live?.active,'initial baseline');
    const {live} = d.native;
    await d.pause();
    await until(()=>!d.host.pairing.connected,'controller offline');
    await assert.rejects(d.call('snapshot',key),{code:'disconnected'});
    live.tool('call','read','start','running',{arguments:'arg'});
    for (let i=0;i<1050;i++) live.text('reply','text','x');
    live.tool('call','read','end','completed',{output:'done'});
    assert.equal(live.counts.frames,1024);
    await d.resume();
    await d.watch(key,true);
    await until(()=>d.native.overflows===1 && entry.live?.after===live.baseline().after,'replacement baseline');
    const {session} = await d.call('snapshot',key);
    assert.equal(session.activeAttemptId,live.attempt);
    assert.equal(session.drafts[0].text,'x'.repeat(1050));
    assert.deepEqual(session.liveTools.map(item=>item.callId),['call']);
    assert.equal(session.liveTools[0].output,'done');
    assert.equal(d.stats.get('live.baseline'),2);
    assert.equal(d.native.writes,1);
    t.diagnostic(JSON.stringify({overflows:d.native.overflows,...Object.fromEntries(d.stats)}));
  });

const claudeHost = process.env.ROVEWIRE_CLAUDE_HOST;
test('a large on-disk Claude transcript reaches the controller in bounded pages through the real gateway',
  {timeout:180000,skip:integration.skip || (!claudeHost && 'Set ROVEWIRE_CLAUDE_HOST to the compiled host.js')},async t=>{
    const {Host} = await import(pathToFileURL(claudeHost));
    const mib = Number(process.env.ROVEWIRE_HISTORY_STRESS_MIB ?? 18);
    assert.ok(Number.isInteger(mib) && mib>=18 && mib<=2048);
    const sessionId = randomUUID();
    const fill = '远程历史'.repeat(680);
    const text = n => 'message '+n+' '+fill+' End '+n;
    let bytes=0, count=0, writes=0, file, cwd, middle, middleOffset;
    const line = n => JSON.stringify({sessionId,cwd,type:n%2?'assistant':'user',message:{content:text(n)}})+'\n';
    const d = await devices(t,async ({api,dir,host,identity})=>{
      cwd = join(dir,'workspace');
      const home = join(dir,'profile');
      const folder = join(home,'.claude','projects','fixture');
      mkdirSync(cwd);
      mkdirSync(folder,{recursive:true});
      file = join(folder,sessionId+'.jsonl');
      const fd = openSync(file,'wx');
      try {
        while (bytes<mib*1024*1024) {
          const chunk = Buffer.from(line(++count));
          assert.equal(writeSync(fd,chunk),chunk.length);
          bytes+=chunk.length;
        }
      } finally { closeSync(fd); }
      // Only loaded history has proofs. Edit a known row in the previous
      // page while the user is reading the newest page.
      middle=count-74;
      middleOffset=bytes;
      for(let i=middle;i<=count;i++)middleOffset-=Buffer.byteLength(line(i));
      const installation = {host,name:'claude-code',home,state:dir,exe:'unused',version:'1',env:{},
        workspaces:{w:{root:cwd,read:[identity],write:[],create:[]}}};
      const adapter = new Host(installation,()=>{ writes++; throw Error('Unexpected model request'); });
      await adapter.discoverHistory();
      return {adapter,handle:api.alias(host,'w',sessionId)};
    });
    const start = performance.now();
    const opening = await d.bind('read');
    const bindMs = Math.round(performance.now()-start);
    const first=opening;
    assert.ok(!first.historyPreview);
    assert.equal(first.rows.length,50);
    assert.equal(first.controls.can_submit,false);
    const cursor=n=>String(BigInt(first.cut)-BigInt(count)+BigInt(n));
    assert.ok(BigInt(first.cut)>=2n**47n);
    const readyMs=Math.round(performance.now()-start);
    const verify = (result,last)=>{
      assert.equal(result.rows.length,50);
      for (const [i,row] of result.rows.entries()) {
        const n = last-49+i;
        assert.equal(row.cursor,cursor(n));
        assert.ok(row.text===text(n));
      }
      const size = Buffer.byteLength(JSON.stringify(result.rows));
      assert.ok(size < 1024*1024);
      return size;
    };
    const tail = verify(first,count);
    const older = verify(await d.call('history',first.key,{before:first.next,through:first.cut}),count-50);
    await d.pause();
    await until(()=>!d.host.pairing.connected,'offline read');
    const [saved] = d.client.history.files.values();
    assert.ok(saved.bytes<=4*1024*1024);
    assert.ok(d.client.history.read(saved.id).rows.at(-1).text===text(count));
    appendFileSync(file,line(count+1)+line(count+2));
    await d.resume();
    const changedAt=performance.now();
    const next = (await d.call('snapshot',first.key)).session;
    const appendMs=Math.round(performance.now()-changedAt);
    assert.equal(next.viewId,first.viewId);
    assert.equal(next.cut,cursor(count+2));
    assert.ok(next.rows.at(-1).text===text(count+2));
    assert.equal(next.rows.filter(row=>row.cursor===cursor(count)).length,1);
    // An older edit concealed by a simultaneous append leaves both old
    // edges intact. Stay on the same view until the affected page is read.
    const changed = openSync(file,'r+');
    try {
      const replacement = Buffer.from(line(middle).replace('message ','MESSAGE '));
      assert.equal(writeSync(changed,replacement,0,replacement.length,middleOffset),replacement.length);
    } finally { closeSync(changed); }
    appendFileSync(file,line(count+3)+line(count+4));
    const withEdit=(await d.call('snapshot',first.key)).session;
    assert.equal(withEdit.viewId,next.viewId);
    assert.equal(withEdit.cut,cursor(count+4));
    assert.ok(withEdit.rows.at(-1).text===text(count+4));
    const editedAt=performance.now();
    await assert.rejects(d.call('history',first.key,{before:cursor(middle+1),through:withEdit.cut}),
      {code:'stale_cursor'});
    let reset;
    assert.ok(await waitFor(async()=>{
      reset=(await d.call('snapshot',first.key)).session;
      return reset.viewId!==next.viewId && !reset.historyPreview;
    },120000),'refresh after requesting an edited older page');
    const resetMs=Math.round(performance.now()-editedAt);
    assert.notEqual(reset.viewId,withEdit.viewId);
    assert.ok(reset.rows.at(-1).text===text(count+4));
    const revised=await d.call('history',first.key,{before:String(BigInt(reset.cut)-BigInt(count+4-middle-1)),through:reset.cut});
    assert.ok(revised.rows.at(-1).text===text(middle).replace('message ','MESSAGE '));
    if (mib===18) {
      let page=reset, expected=count+4;
      for (;;) {
        assert.equal(page.cut,reset.cut);
        for (const row of page.rows.toReversed()) {
          assert.ok(row.text===(expected===middle ? text(expected).replace('message ','MESSAGE ') : text(expected)));
          expected--;
        }
        assert.equal(page.hasMore,expected>0);
        if (!page.hasMore) break;
        assert.ok(page.rows.length>0);
        page=await d.call('history',first.key,{before:page.next,through:reset.cut});
      }
      assert.equal(expected,0);
    }
    assert.ok([...d.client.history.files.values()].every(item=>item.bytes<=4*1024*1024));
    assert.equal(writes,0);
    t.diagnostic(JSON.stringify({bytes,count,bindMs,readyMs,appendMs,resetMs,preview:!!opening.historyPreview,tail,older,cached:saved.bytes,...Object.fromEntries(d.stats)}));
  });

test('a remote client walks a pinned history through disconnect, append, rewrite and truncation',
  integration,async t=>{
    const size = 12001;
    const d = await devices(t,size);
    const first = await d.bind('continue');
    const {key,cut,viewId} = first;
    assert.equal(cut,String(size));
    let expected = size, page = first, pages = 0, bytes = 0;
    for (;;) {
      bytes += Buffer.byteLength(JSON.stringify(page.rows));
      assert.equal(page.cut,cut);
      assert.equal(page.rows.length,Math.min(50,expected));
      for (const row of page.rows.toReversed()) {
        assert.equal(row.cursor,String(expected));
        assert.equal(row.text,'line '+expected--);
      }
      pages++;
      if (!page.hasMore) break;
      if (pages===43) {
        await d.pause();
        await until(()=>!d.host.pairing.connected,'disconnect after 43 pages');
        d.native.rows.push('appended offline');
        await d.resume();
      }
      assert.equal(page.next,String(expected+1));
      page = await d.call('history',key,{before:page.next,through:cut});
    }
    assert.equal(expected,0);
    assert.equal(pages,Math.ceil(size/50));
    const snapshot = async()=> (await d.call('snapshot',key)).session;
    const appended = await snapshot();
    assert.equal(appended.viewId,viewId);
    assert.equal(appended.rows.at(-1).text,'appended offline');
    const target = d.hub.sessions.get(d.client.index.unwrap(key)).target;
    d.native.rows[size-2] = 'rewritten';
    const replaced = await snapshot();
    assert.notEqual(replaced.viewId,viewId);
    assert.equal(replaced.rows.at(-3).text,'rewritten');
    const stale = await d.scheduler.call('history.page',target,{view_id:viewId,before:first.next,through:cut});
    assert.equal(stale.resync_required,true);
    assert.equal(stale.view_id,replaced.viewId);
    assert.equal(stale.records,undefined);
    d.native.rows.length = 5;
    const trimmed = await snapshot();
    assert.notEqual(trimmed.viewId,replaced.viewId);
    assert.equal(trimmed.cut,'5');
    assert.deepEqual(trimmed.rows.map(row=>row.text),d.native.rows);
    assert.equal(d.native.writes,0);
    t.diagnostic(JSON.stringify({size,pages,projectedRowBytes:bytes,...Object.fromEntries(d.stats)}));
  });

test('read-only, write and revoked grants constrain remote history, pending pages and the saved index',
  integration,async t=>{
    const d = await devices(t,100);
    d.native.tool();
    const read = await d.bind('read');
    assert.doesNotMatch(JSON.stringify(read),/private-(arguments|output)/);
    await assert.rejects(d.call('submit',read.key,{mode:'start',text:'never',requestId:randomUUID()}),
      {code:'unsupported_capability'});
    const writer = await d.bind('continue');
    assert.match(JSON.stringify(writer.rows),/private-output/);
    const catalog = () => d.client.catalog({hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50},
      ()=>({hosts:{},workspaces:[],sessions:[]}));
    assert.equal((await catalog()).sessions.length,1);
    const cache = () => readFileSync(d.client.index.file,'utf8');
    assert.doesNotMatch(cache(),/private-output|private-arguments|line 100/);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    d.native.before = async x=>{
      if (x.op==='history.page' && x.body.before) {
        started.resolve();
        await release.promise;
      }
    };
    const page = d.call('history',writer.key,{before:writer.next,through:writer.cut});
    const blocked = assert.rejects(page,{code:'grant_denied'});
    try {
      await Promise.race([started.promise,page]);
      await d.grants(false);
      await blocked;
      assert.equal((await catalog()).sessions.length,0);
      assert.deepEqual(JSON.parse(cache()).catalog.sessions,[]);
      const calls = d.native.calls;
      await assert.rejects(d.call('snapshot',writer.key),{code:'grant_denied'});
      await assert.rejects(d.call('lookup',writer.key,{requestId:randomUUID()}),{code:'grant_denied'});
      assert.equal(d.native.calls,calls);
    } finally { release.resolve(); }
    await until(()=>!d.scheduler.busy,'the late page left the Gateway');
    await d.grants(true);
    const again = await d.bind('read');
    assert.doesNotMatch(JSON.stringify(again),/private-(arguments|output)/);
    assert.equal(d.native.writes,0);
    t.diagnostic(JSON.stringify(Object.fromEntries(d.stats)));
  });

test('a replacement view invalidates late pages and hides earlier drafts until the next baseline',
  integration,async t=>{
    const d = await devices(t,105);
    d.native.startTurn();
    d.native.live.text('draft','text','old draft');
    const {key,viewId,next,cut} = await d.bind('continue');
    const entry = d.hub.sessions.get(d.client.index.unwrap(key));
    await until(()=>entry.live?.blocks[0]?.text==='old draft','old live view');
    const read = d.hub.call;
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    // Delay delivery after the Gateway has finished reading, leaving its
    // view lock free for a concurrent native history rewrite.
    d.hub.call = async (...args)=>{
      const result = await read(...args);
      if (args[0]==='history.page' && args[2]?.before) {
        ready.resolve();
        await release.promise;
      }
      return result;
    };
    const page = d.call('history',key,{before:next,through:cut});
    const old = assert.rejects(page,{code:'stale_cursor'});
    const baseline = Promise.withResolvers();
    try {
      await Promise.race([ready.promise,page]);
      d.native.rows[87] = 'new body';
      d.native.startTurn();
      d.native.live.text('draft','text','new draft');
      d.native.before = x=>x.op==='live.baseline' ? baseline.promise : undefined;
      const {session} = await d.call('snapshot',key);
      assert.equal(session.cut,cut);
      assert.notEqual(session.viewId,viewId);
      assert.ok(session.rows.some(r=>r.text==='new body'));
      assert.deepEqual(session.drafts,[]);
      assert.deepEqual(session.liveTools,[]);
      assert.equal(session.live.epoch,undefined);
      release.resolve();
      await old;
    } finally {
      baseline.resolve();
      release.resolve();
    }
    await until(()=>entry.live?.blocks[0]?.text==='new draft','new live view');
    const fresh = await d.call('snapshot',key);
    assert.doesNotMatch(JSON.stringify(fresh),/old draft/);
    assert.equal(fresh.session.activeAttemptId,'attempt-1');
    assert.equal(d.stats.get('live.baseline'),2);
    t.diagnostic(JSON.stringify(Object.fromEntries(d.stats)));
  });

test('revocation while offline is enforced before reads and a deleted source retires the binding',
  integration,async t=>{
    const d = await devices(t,55);
    const first = await d.bind('continue');
    await d.pause();
    await until(()=>!d.host.pairing.connected,'offline before revocation');
    await d.grants(false);
    d.native.rows[44] = 'new content';
    await d.resume();
    assert.deepEqual(d.client.index.agents(),{});
    const calls = d.native.calls;
    await assert.rejects(d.call('snapshot',first.key),{code:'grant_denied'});
    await assert.rejects(d.call('history',first.key,{before:first.next,through:first.cut}),{code:'grant_denied'});
    await assert.rejects(d.call('submit',first.key,{mode:'start',text:'denied',requestId:randomUUID()}),
      {code:'grant_denied'});
    assert.equal(d.native.calls,calls);
    await d.grants(true);
    const restored = await d.bind('continue');
    assert.notEqual(restored.viewId,first.viewId);
    assert.ok(restored.rows.some(r=>r.text==='new content'));
    const local = d.client.index.unwrap(restored.key);
    const prior = d.hub.sessions.get(local);
    d.native.deleted = true;
    await assert.rejects(d.call('snapshot',restored.key),{code:'stale_binding'});
    assert.equal(d.hub.sessions.has(local),false);
    assert.equal(prior.state,null);
    assert.equal(prior.live,null);
    assert.deepEqual(prior.historyWindow.records,[]);
    await assert.rejects(d.call('history',restored.key,{before:first.next,through:first.cut}),{code:'stale_binding'});
    assert.equal(d.native.writes,0);
    t.diagnostic(JSON.stringify(Object.fromEntries(d.stats)));
  });

test('a controller with an older view cannot page into an unseen rewrite at the same cut',
  integration,async t=>{
    const d = await devices(t,100);
    const old = await d.bind('continue');
    d.native.rows[12] = 'new earlier record';
    // The host advances first. The controller still has the original page.
    const current = await d.hub.readSnapshot(d.client.index.unwrap(old.key));
    assert.notEqual(current.viewId,old.viewId);
    assert.equal(current.cut,old.cut);
    assert.equal(current.next,old.next);
    const range = {before:old.next,through:old.cut};
    const history = () => d.call('history',old.key,range);
    const second = randomUUID();
    d.client.hub.clients.set(second,{notify(){},res:{}});
    const ask = (op,body={})=>d.client.request(op,old.key,body,second);
    await assert.rejects(ask('history',range),{code:'stale_cursor'});
    assert.equal((await ask('snapshot')).session.viewId,current.viewId);
    assert.equal((await ask('history',range)).rows[12].text,'new earlier record');
    // The other reader cannot advance this reader's cursor.
    const calls = d.native.calls;
    await assert.rejects(history(),{code:'stale_cursor'});
    assert.equal(d.native.calls,calls);
    const {session} = await d.call('snapshot',old.key);
    assert.equal(session.viewId,current.viewId);
    assert.equal((await history()).rows[12].text,'new earlier record');
  });

test('a disconnected observer cannot recover withdrawn live details from its old cursor',
  integration,async t=>{
    const d = await devices(t,65);
    d.native.startTurn();
    const {live} = d.native;
    live.text('summary','reasoning','summary-before-withdrawal');
    live.tool('tool','read','start','running',{arguments:'prior-args',output:'prior-output'});
    const {key} = await d.bind('continue');
    const entry = d.hub.sessions.get(d.client.index.unwrap(key));
    await until(()=>entry.live?.after===live.baseline().after,'initial tool and summary');
    const first = (await d.call('snapshot',key)).session;
    assert.equal(first.drafts[0].text,'summary-before-withdrawal');
    assert.equal(first.liveTools[0].arguments,'prior-args');
    assert.equal(first.liveTools[0].output,'prior-output');
    await d.pause();
    await until(()=>!d.host.pairing.connected,'controller offline');
    live.text('summary','reasoning','',false,true);
    live.tool('tool','read','update','running',{arguments_state:'restricted',output_state:'restricted'});
    live.tool('tool','read','end','completed',{arguments:'late-args',output:'late-output'});
    const forbidden = /summary-before-withdrawal|prior-args|prior-output|late-args|late-output/;
    assert.doesNotMatch(JSON.stringify(live.baseline()),forbidden);
    await d.resume();
    await d.watch(key,true);
    await until(()=>entry.live?.after===live.baseline().after,'withdrawn baseline');
    const check = session=>{
      assert.doesNotMatch(JSON.stringify(session),forbidden);
      assert.equal(session.liveTools.length,1);
      assert.equal(session.liveTools[0].argumentsState,'restricted');
      assert.equal(session.liveTools[0].availability,'restricted');
      assert.equal(session.liveTools[0].status,'completed');
    };
    check((await d.call('snapshot',key)).session);
    await d.client.stop();
    await d.attach();
    await d.watch(key,true);
    check((await d.call('snapshot',key)).session);
    const catalog = await d.client.catalog({hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50},
      ()=>({hosts:{},workspaces:[],sessions:[]}));
    assert.equal(catalog.sessions.length,1);
    assert.doesNotMatch(readFileSync(d.client.index.file,'utf8'),forbidden);
    assert.equal(d.native.writes,0);
  });

test('withdrawing an older tool at the same cut invalidates a remote reader across restart',
  integration,async t=>{
    const d = await devices(t,45);
    d.native.tool();
    for (let i=0;i<54;i++) d.native.rows.push('after '+i);
    const old = await d.bind('continue');
    const {key,cut,next} = old;
    const range = {before:next,through:cut};
    const earlier = () => d.call('history',key,range);
    const seen = (await earlier()).rows.find(row=>row.kind==='tool');
    assert.equal(seen.arguments,'private-arguments');
    assert.equal(seen.output,'private-output');
    await d.pause();
    await until(()=>!d.host.pairing.connected,'controller offline');
    d.native.tool({withdrawn:true});
    d.native.rows[45] = d.native.rows.pop();
    const current = await d.hub.readSnapshot(d.client.index.unwrap(key));
    assert.equal(current.cut,cut);
    assert.notEqual(current.viewId,old.viewId);
    await d.resume();
    await assert.rejects(earlier(),{code:'stale_cursor'});
    async function check(){
      const {session} = await d.call('snapshot',key);
      assert.equal(session.viewId,current.viewId);
      assert.equal(session.cut,cut);
      const page = await earlier();
      assert.doesNotMatch(JSON.stringify([session,page]),/private-(arguments|output)/);
      const tool = page.rows.find(row=>row.kind==='tool');
      assert.equal(tool.callId,seen.callId);
      assert.equal(tool.argumentsState,'restricted');
      assert.equal(tool.availability,'restricted');
      assert.equal(tool.status,'completed');
    }
    await check();
    await d.client.stop();
    await d.attach();
    await check();
    assert.equal(d.native.writes,0);
  });
