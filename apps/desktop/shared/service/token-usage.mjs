import { open, lstat, opendir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const total = usage => count(usage?.total_tokens) ||
  count(usage?.input_tokens) + count(usage?.output_tokens);

function dateKey(date) {
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'),
    String(date.getDate()).padStart(2,'0')].join('-');
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00');
  return Number.isFinite(date.getTime()) && dateKey(date) === value;
}

// Profiles come from the service's local installations, never from a request.
// The web development service uses its isolated profiles exclusively.
export function usageRoots({nativeHome, root, development}, agents, configFor, env = process.env) {
  const roots = [];
  const add = (agent, base, ...parts) => {
    if (base && isAbsolute(base)) roots.push({agent, dir: join(base, ...parts)});
  };
  if (!development && !nativeHome) return roots;
  if (agents.has('codex')) {
    const home = development ? configFor('codex').home : env.CODEX_HOME || join(nativeHome,'.codex');
    add('codex',home,'sessions');
    add('codex',home,'archived_sessions');
  }
  if (agents.has('claude-code')) {
    const home = development ? join(configFor('claude-code').home,'.claude') :
      env.CLAUDE_CONFIG_DIR || join(nativeHome,'.claude');
    add('claude-code',home,'projects');
  }
  if (agents.has('pi') || agents.has('pi2')) {
    const home = development ? root : env.PI_CODING_AGENT_DIR || join(nativeHome,'.pi','agent');
    add('pi',home,'sessions');
  }
  return roots;
}

async function* logs(dir, depth = 0) {
  let directory;
  try {
    if (!(await lstat(dir)).isDirectory()) return;
    directory = await opendir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for await (const entry of directory) {
    const path = join(dir,entry.name);
    if (depth < 4 && entry.isDirectory()) yield* logs(path,depth+1);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}

const blockSize = 2 * 1024 * 1024;
const failed = code => Object.assign(Error(code), {code});

function add(days, day, amount) {
  days.set(day, (days.get(day) ?? 0) + amount);
}

// Use the last call when available. Codex can repeat a cumulative counter
// for quota notifications. Cached and reasoning tokens are already included.
function sample(file, row) {
  if (typeof row?.timestamp !== 'string') return;
  const date = new Date(row.timestamp);
  if (!Number.isFinite(date.getTime())) return;
  const day = dateKey(date);
  if (file.agent === 'codex') {
    if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') return;
    const info = row.payload.info;
    const cumulative = total(info?.total_token_usage);
    if (cumulative && cumulative === file.previous) return;
    const delta = total(info?.last_token_usage) || Math.max(0,cumulative-file.previous);
    file.previous = cumulative || file.previous + delta;
    if (delta) add(file.days,day,delta);
    return;
  }
  const msg = row.message, usage = msg?.usage;
  if (!usage) return;
  const pi = file.agent === 'pi';
  if (pi ? row.type !== 'message' || msg.role !== 'assistant' : row.type !== 'assistant') return;
  const value = pi
    ? count(usage.totalTokens) || count(usage.input) + count(usage.output) +
      count(usage.cacheRead) + count(usage.cacheWrite)
    : count(usage.input_tokens) + count(usage.output_tokens) +
      count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens);
  if (!value) return;
  const id = pi ? row.id : msg.id;
  if (id) {
    // An assistant response can be logged once per block with revised counts.
    const prior = file.seen.get(id);
    if (prior) add(file.days,prior.day,-prior.value);
    file.seen.set(id,{day,value});
  }
  add(file.days,day,value);
}

// Stop at a record boundary. Skip oversized lines (e.g. embedded media)
// without buffering their contents or retaining an open file between pages.
function consume(file, bytes, last) {
  const needle = file.agent === 'codex' ? '"token_count"' : '"usage"';
  const cut = last ? bytes.length : bytes.lastIndexOf(10)+1;
  if (!cut) {
    file.skip = true;
    return bytes.length;
  }
  let pos = file.skip ? bytes.indexOf(10)+1 : 0;
  if (file.skip && !pos) return cut;
  file.skip = false;
  const data = bytes.subarray(0,cut);
  while ((pos = data.indexOf(needle,pos)) !== -1) {
    const begin = data.lastIndexOf(10,pos)+1;
    const lf = data.indexOf(10,pos);
    pos = lf < 0 ? cut : lf+1;
    let row;
    try { row = JSON.parse(data.toString('utf8',begin,pos)); } catch { continue; }
    sample(file,row);
  }
  return cut;
}

async function readBlock(file, buffer) {
  const handle = await open(file.path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    const {stat,offset} = file;
    if (!st.isFile() || st.nlink !== 1 || st.dev !== stat.dev || st.ino !== stat.ino ||
        st.size < stat.size) throw failed('changed');
    const size = Math.min(buffer.length,stat.size-offset);
    const {bytesRead} = await handle.read(buffer,0,size,offset);
    if (bytesRead !== size) throw failed('changed');
    file.offset += consume(file,buffer.subarray(0,size),offset+size===stat.size);
  } finally { await handle.close(); }
}

async function inventory(roots,start) {
  const entries = [];
  const from = new Date(start+'T00:00:00').getTime();
  for (const {dir,agent} of roots) {
    for await (const path of logs(dir)) {
      const stat = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (stat?.isFile() && stat.nlink === 1 && stat.size && stat.mtimeMs >= from)
        entries.push({path,agent,stat});
    }
  }
  return entries.sort((a,b)=>a.stat.mtimeMs-b.stat.mtimeMs);
}

function snapshot(scan, partial) {
  const rows = new Map();
  for (const {day,agent,tokens} of scan.totals.values())
    rows.set(agent+day,{day,agent,tokens});
  if (partial) merge(scan,partial,rows);
  return [...rows.values()];
}

function merge(scan,file,totals = scan.totals) {
  const {agent} = file;
  for (const [day,tokens] of file.days) {
    if (day < scan.start || day >= scan.end || !tokens) continue;
    const key = agent+day;
    const row = totals.get(key) ?? {agent,day,tokens:0};
    row.tokens += tokens;
    totals.set(key,row);
  }
}

// One resumable scan per live window. Neither file offsets nor paths are
// supplied by the renderer. Only small per-file day totals survive a scan.
export function tokenUsage() {
  const scans = new WeakMap(), cache = new Map();
  return async (client,roots,query) => {
    const start = query.get('start'), end = query.get('end'), cursor = query.get('cursor');
    if (query.size !== (cursor ? 3 : 2) || !validDate(start) || !validDate(end) || start >= end)
      throw failed('invalid_request');
    const source = JSON.stringify(roots);
    let scan = scans.get(client);
    if (!cursor) {
      scan = {source,start,end,totals:new Map()};
      scans.set(client,scan);
      scan.files = await inventory(roots,start);
    } else if (scan?.cursor !== cursor || scan.start !== start || scan.end !== end || scan.source !== source) {
      throw failed('changed');
    }
    scan.cursor = null;
    const buffer = Buffer.allocUnsafe(blockSize);
    let blocks = cursor ? 8 : 2;
    while (scan.files.length && blocks > 0) {
      if (scans.get(client) !== scan) throw failed('changed');
      const file = scan.files.at(-1);
      const {path,agent,stat} = file;
      const version = [agent,stat.dev,stat.ino,stat.size,stat.mtimeMs].join(':');
      const cached = cache.get(path);
      if (cached?.version === version) {
        file.days = cached.days;
      } else {
        if (!file.days) Object.assign(file,{days:new Map(),seen:new Map(),offset:0,previous:0});
        try { await readBlock(file,buffer); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          scan.files.pop();
          continue;
        }
        blocks--;
        if (file.offset < stat.size) continue;
        if (cache.size >= 512) cache.delete(cache.keys().next().value);
        cache.set(path,{version,days:file.days});
      }
      merge(scan,scan.files.pop());
    }
    if (scans.get(client) !== scan) throw failed('changed');
    if (!scan.files.length) {
      scans.delete(client);
      return {days:[...scan.totals.values()]};
    }
    scan.cursor = randomUUID();
    const current = scan.files.at(-1);
    return {days:snapshot(scan,current.days && current),cursor:scan.cursor};
  };
}
