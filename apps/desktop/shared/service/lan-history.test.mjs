import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lstatSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecentHistory,historyKey,recentBytes,recentText} from './lan-history.mjs';
import {compactSummary,expandSummary,decodeSummary,summaryFor} from './lan-summary.mjs';
import {deviceProfile,verifyPresence} from './lan-trust.mjs';
import {combinePolicy,combineRoster,neighbours,newGroup,policy,roster} from './lan-networks.mjs';
import {randomUUID} from 'node:crypto';

function temporary(t) {
  const dir=mkdtempSync(join(tmpdir(),'network-cache-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const owner='a'.repeat(64);
const row={host:'codex',hostRef:'profile',shareId:'grant',workspaceId:'ws',nativeHandle:'handle',
  title:'title',rows:[{kind:'user',text:'question'},{kind:'assistant',text:'answer',reasoning:'private'}]};

test('bounded text survives restart, clearing fences late reads, revocation removes only one scope',t=>{
  const root=temporary(t);
  let cache=new RecentHistory(root);
  const large={...row,rows:[...Array.from({length:12},(_,i)=>({kind:'assistant',text:'答'.repeat(165000)+i})),...row.rows]};
  cache.remember('home',owner,{...large,historyPreview:'checking'},0);
  assert.equal(cache.files.size,0);
  cache.remember('home',owner,large,0);
  cache.remember('home',owner,{...row,historyPreview:'failed',rows:[]},0);
  assert.equal(cache.files.size,1);
  cache.remember('work',owner,row,0);
  const home=historyKey('home',row),work=historyKey('work',row);
  const file=join(cache.dir,home+'.json');
  assert.ok(lstatSync(file).size<=recentBytes);
  assert.doesNotMatch(readFileSync(file,'utf8'),/private|handle|profile/);
  cache=new RecentHistory(root);
  const saved=cache.read(home).rows;
  assert.ok(saved.length<large.rows.length);
  assert.deepEqual(saved.slice(-2).map(x=>x.text),['question','answer']);
  cache.clear([home]);
  cache.remember('home',owner,large,0);
  assert.throws(()=>cache.read(home),/grant_denied/);
  assert.equal(cache.read(work).rows.length,2);
  cache.retain('work',new Set());
  assert.equal(new RecentHistory(root).files.size,0);
});

test('merging retires only the reauthorized conversation and keeps the new tail within budget',t=>{
  const cache=new RecentHistory(temporary(t));
  cache.remember('home',owner,row,0);
  cache.remember('work',owner,row,0);
  cache.remember('other','b'.repeat(64),row,0);
  const unread={...row,nativeHandle:'another-conversation'};
  cache.remember('home',owner,unread,0);
  const latest={...row,rows:[{kind:'assistant',text:'updated'}]};
  cache.remember('merged',owner,latest,0,['home','work','other']);
  assert.equal(cache.files.size,3);
  assert.deepEqual(cache.read(historyKey('merged',row)).rows,latest.rows);
  for (const scope of ['home','work']) assert.throws(()=>cache.read(historyKey(scope,row)),/grant_denied/);
  assert.equal(cache.read(historyKey('other',row)).rows.length,2);
  assert.equal(cache.read(historyKey('home',unread)).rows.length,2);
  const huge=[{kind:'assistant',text:'🚀'.repeat(1200)+'END'}];
  for (const budget of [400,406]) {
    const tail=recentText(huge,budget);
    assert.equal(tail[0].truncated,true);
    assert.match(tail[0].text,/^…(?:🚀)+END$/u);
    assert.ok(Buffer.byteLength(JSON.stringify(tail))<=budget);
  }
});

test('disk pressure evicts the least recently read conversation across networks',t=>{
  let checks=0;
  const history=new RecentHistory(temporary(t),()=>++checks===3?0:1e10);
  history.remember('work',owner,row,0);
  history.remember('home',owner,row,0);
  history.files.get(historyKey('home',row)).read=1;
  history.remember('work',owner,{...row,nativeHandle:'two'},0);
  assert.equal(history.files.size,2);
  assert.equal(history.files.has(historyKey('home',row)),false);
  assert.ok(history.files.has(historyKey('work',row)));
});

test('only the original device can attest freshness and scope',t=>{
  const p=deviceProfile(temporary(t),'Host');
  const event={network:randomUUID(),ticket:randomUUID(),device:p.local.id,time:10000,online:true};
  const signed={...event,signature:p.signPresence(event)};
  assert.ok(verifyPresence(signed,10001));
  for (const patch of [{network:randomUUID()},{ticket:randomUUID()},{online:false},{time:10001},{device:owner}]) {
    assert.equal(verifyPresence({...signed,...patch},10001),false);
  }
  assert.equal(verifyPresence(signed,30000),false);
});

test('relayed directory patches preserve the original signature and cannot reuse withdrawn shares',t=>{
  const p=deviceProfile(temporary(t),'Work');
  const header={t:'directory',network:randomUUID(),ticket:randomUUID(),device:p.local.id,online:true};
  const offer={serve:true,workspaces:[{id:'grant',name:'Project'}]};
  const next={...row,nativeHandle:'second',title:'second'};
  const frame=(sessions,time,grants=offer)=>{
    const data={...header,payload:JSON.stringify(summaryFor(grants,{sessions})),time};
    return {...data,signature:p.signPresence(data)};
  };
  const first=frame([row,next],5000),second=frame([{...next,running:true},row],5001);
  const patch=compactSummary(second,first);
  assert.equal(patch.patch[1],0);
  assert.equal(patch.payload,undefined);
  assert.equal(expandSummary(patch,undefined),undefined);
  assert.equal(expandSummary(patch,first),second.payload);
  const payload=expandSummary(patch,first);
  assert.ok(verifyPresence({...patch,payload},5002));
  assert.equal(decodeSummary(payload).sessions[0].running,true);
  patch.patch[0].title='forged';
  assert.equal(verifyPresence({...patch,payload:expandSummary(patch,first)},5002),false);
  const withdrawn=frame([],5002,{serve:true,workspaces:[]});
  assert.equal(compactSummary(withdrawn,second),withdrawn);
});

test('membership removal dominates stale updates, merges preserve only other active tickets',t=>{
  const {local}=deviceProfile(temporary(t),'Me');
  const a=newGroup(local),b=newGroup(local);
  const peer={id:owner,name:'Other',platform:'linux',ticket:randomUUID()};
  a.members.push(peer);
  b.members.push({...peer,ticket:randomUUID()});
  const retired=roster({...a,removed:[peer.ticket]});
  assert.equal(combineRoster(retired,a).members.length,1);
  const merged=combineRoster(retired,b);
  assert.equal(merged.members.filter(m=>m.id===peer.id).length,1);
  const both=combineRoster(retired,{...b,removed:[b.members[1].ticket]});
  assert.equal(both.members.some(m=>m.id===peer.id),false);
  const choices=[{id:'one',name:'Work'},{id:'two',name:'Home'}];
  const joined=combinePolicy(policy({control:false,workspaces:['one']},choices),policy({serve:false,workspaces:['two']},choices));
  assert.deepEqual(joined,{mode:'partial',workspaces:choices,control:true,serve:true,register:false});
  assert.equal(policy().mode,'none');
  for (const mode of ['partial','none']) {
    const dropped=policy({mode},choices,{...policy({mode:'all'}),register:true});
    assert.equal(policy({mode:'all'},choices,dropped).register,false);
  }
});

test('ten thousand members do not require ten thousand background connections',()=>{
  const members=Array.from({length:10000},(_,i)=>({id:String(i).padStart(64,'0')}));
  assert.deepEqual([...neighbours({members},members[0])],[members.at(-1).id,members[1].id]);
});
