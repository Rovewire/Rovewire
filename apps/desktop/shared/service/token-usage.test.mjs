import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tokenUsage, usageRoots } from './token-usage.mjs';

const query = (cursor, start = '2024-02-29', end = '2024-03-01') =>
  new URLSearchParams({start,end,...cursor && {cursor}});
const timestamp = '2024-02-29T13:50:00';
const codex = (cumulative,last,at = timestamp) => ({
  type:'event_msg',timestamp:at,payload:{type:'token_count',info:{
    total_token_usage:{total_tokens:cumulative},
    last_token_usage:{total_tokens:last,cached_input_tokens:2},
  }},
});
async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(),'rw-usage-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}
async function write(dir, rows) {
  await mkdir(dir,{recursive:true});
  const file = join(dir,'session.jsonl');
  await writeFile(file,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
  return file;
}

test('only connected local applications contribute, dates are local and end-exclusive',async t=>{
  const nativeHome = await profile(t);
  const roots = usageRoots({nativeHome},new Set(['codex','claude-code','pi','unknown']),null,{});
  assert.equal(roots.length,4);
  const file = await write(join(roots[0].dir,'2024','02','29'),[
    codex(15,15,'2024-02-28T23:59:59'),codex(24,9),codex(24,9),
    codex(27,undefined),codex(32,5,'2024-03-01T00:00:00'),
  ]);
  const claude = n=>({type:'assistant',timestamp,message:{id:'response',usage:{
    input_tokens:1,cache_read_input_tokens:3,cache_creation_input_tokens:4,output_tokens:n,
  }}});
  await write(roots[2].dir,[claude(3),claude(4)]);
  await write(roots[3].dir,[{type:'message',timestamp,id:'a',
    message:{role:'assistant',usage:{totalTokens:31,input:8,output:3,cacheRead:20}}}]);
  const load = tokenUsage();
  const client = {};
  let result = await load(client,roots,query());
  while(result.cursor) result = await load(client,roots,query(result.cursor));
  assert.deepEqual(result.days.sort((a,b)=>a.agent.localeCompare(b.agent)),[
    {agent:'claude-code',day:'2024-02-29',tokens:12},
    {agent:'codex',day:'2024-02-29',tokens:12},
    {agent:'pi',day:'2024-02-29',tokens:31},
  ]);
  await appendFile(file,JSON.stringify(codex(35,3))+'\n');
  const connected = usageRoots({nativeHome},new Set(['codex']),null,{});
  assert.deepEqual((await load(client,connected,query())).days,
    [{agent:'codex',day:'2024-02-29',tokens:15}]);
  assert.deepEqual(await readdir(nativeHome),['.claude','.codex','.pi']);
});

test('bounded pages resume large files, reject stale continuations and never save transcripts',async t=>{
  const dir = await profile(t), roots = [{agent:'codex',dir}];
  const file = await write(dir,[codex(10,10),{text:'x'.repeat(5*1024*1024)},codex(30,20)]);
  const client = {}, read=tokenUsage();
  const first = await read(client,roots,query());
  assert.ok(first.cursor);
  assert.equal(first.days[0].tokens,10);
  await assert.rejects(read({},roots,query(first.cursor)),{code:'changed'});
  await assert.rejects(read(client,[],query(first.cursor)),{code:'changed'});
  const last = await read(client,roots,query(first.cursor));
  assert.deepEqual(last,{days:[{day:'2024-02-29',agent:'codex',tokens:30}]});
  await assert.rejects(read(client,roots,query(first.cursor)),{code:'changed'});
  assert.deepEqual(await readdir(dir),['session.jsonl']);
  await appendFile(file,'{"unfinished":');
  const again = await read(client,roots,query());
  await read(client,roots,query(null,'2024-03-01','2024-03-02'));
  await assert.rejects(read(client,roots,query(again.cursor)),{code:'changed'});
});

test('reject invalid dates and extra query fields before scanning',async ()=>{
  const read = tokenUsage();
  for (const args of [query(null,'2024-02-30'),query(null,'2024-03-01'),
    query(null,'2024-04-01'),new URLSearchParams('start=2024-03-01&end=2024-03-02&dir=other')]) {
    await assert.rejects(read({},[],args),{code:'invalid_request'});
  }
});
