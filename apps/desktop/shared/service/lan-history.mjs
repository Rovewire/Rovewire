import {createHash,randomUUID} from 'node:crypto';
import {closeSync,openSync,readSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,statfsSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {lanError} from './lan-trust.mjs';

export const recentBytes = 4 * 1024 * 1024;
const reserve = 256 * 1024 * 1024;
const digest = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid = /^[0-9a-f]{64}$/;

export function historyKey(scope,row) {
  const native = row.nativeHandle || row.sessionId;
  if (!native || !scope || !row.shareId) return;
  return digest([scope,row.host,row.hostRef,row.workspaceId,row.shareId,row.nativeHandle?'native':'session',native]);
}

// Only settled, visible conversation text. No live cards, approval payloads,
// attachments, tool calls, paths or writable session handles are persisted.
export function recentText(rows,budget=recentBytes-8192) {
  const result = [];
  for (let i=rows.length-1;i>=0;i--) {
    const row = rows[i];
    if (!['user','assistant'].includes(row?.kind)) continue;
    const text = row.kind==='assistant' && row.blocks?.length ?
      row.blocks.filter(b=>b.kind==='text' && typeof b.text==='string').map(b=>b.text).join('') : row.text;
    if (!text || typeof text!=='string') continue;
    const item = {kind:row.kind,text};
    const size = Buffer.byteLength(JSON.stringify(item))+1;
    if (size > budget) {
      // Preserve a readable suffix even for a single oversized message.
      // Count escaped JSON bytes, and never split a UTF-16 surrogate pair.
      if (!result.length && budget>128) {
        let start=Math.max(0,text.length-Math.floor((budget-96)/6));
        if (/[\uDC00-\uDFFF]/.test(text[start]??'')) start++;
        result.push({...item,text:'…'+text.slice(start),truncated:true});
      }
      break;
    }
    result.push(item);
    budget -= size;
  }
  return result.reverse();
}

function freeSpace(path) {
  const stat = statfsSync(path);
  return stat.bavail * stat.bsize;
}

export class RecentHistory {
  constructor(root,space=freeSpace) {
    this.dir = join(root,'config','lan-recent');
    this.space = space;
    this.generation = 0;
    this.files = new Map();
    this.fingerprints = new Map();
    mkdirSync(this.dir,{mode:0o700,recursive:true});
    if (!lstatSync(this.dir).isDirectory()) throw lanError('invalid_identity');
    for (const file of readdirSync(this.dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const id = file.slice(0,64);
      try {
        const stat = this.#stat(id);
        // Listing devices never loads the bodies of every previously
        // opened conversation. The first line contains only bounded metadata.
        const fd = openSync(join(this.dir,file),'r');
        const prefix = Buffer.alloc(8192);
        let meta;
        try {
          const bytes=readSync(fd,prefix);
          const line=prefix.subarray(0,bytes).indexOf(10);
          if (line<=0) continue;
          meta=JSON.parse(prefix.subarray(0,line).toString());
        } finally { closeSync(fd); }
        if (meta?.id===id && valid.test(meta.owner)) this.files.set(id,{...meta,bytes:stat.size,read:stat.mtimeMs});
      } catch { /* Never display unreadable cache entries. */ }
    }
  }

  #stat(id) {
    if (!valid.test(id)) throw lanError('grant_denied');
    const stat = lstatSync(join(this.dir,id+'.json'));
    if (!stat.isFile() || stat.nlink!==1 || stat.size>recentBytes ||
        process.platform!=='win32' && stat.mode&0o077) throw lanError('grant_denied');
    return stat;
  }

  clear(ids) {
    this.generation++;
    for (const id of ids) {
      if (!valid.test(id) || !this.files.has(id)) continue;
      try { unlinkSync(join(this.dir,id+'.json')); }
      catch (error) { if (error.code!=='ENOENT') throw lanError('storage'); }
      this.files.delete(id);
      this.fingerprints.delete(id);
    }
  }

  retain(scope,grants) {
    const stale = [...this.files.values()].filter(m=>m.scope===scope && !grants.has(m.shareId));
    if (stale.length) this.clear(stale.map(m=>m.id));
  }

  read(id) {
    const entry = this.files.get(id);
    if (!entry) throw lanError('grant_denied');
    this.#stat(id);
    const path = join(this.dir,id+'.json');
    const [header,body]=readFileSync(path,'utf8').split('\n');
    const meta=JSON.parse(header),rows=JSON.parse(body);
    if (meta.id!==id || meta.scope!==entry.scope || meta.shareId!==entry.shareId) throw lanError('grant_denied');
    const now = Date.now();
    utimesSync(path,now/1000,now/1000);
    entry.read = now;
    return {rows,title:entry.title};
  }

  remember(scope,owner,row,generation,prior=[]) {
    if (generation!==this.generation || row.historyPreview || !Array.isArray(row.rows)) return;
    const id = historyKey(scope,row);
    if (!id) return;
    // The new owner snapshot decides every visible byte. Do not append
    // stale text from an older view or another authorization generation.
    const stale=prior.map(source=>historyKey(source,row)).filter(key=>key!==id&&this.files.get(key)?.owner===owner);
    const rows = recentText(row.rows);
    if (!rows.length) {
      if (this.files.has(id)) stale.push(id);
      if (stale.length) this.clear(stale);
      return;
    }
    const meta = {id,scope,owner,shareId:row.shareId,title:String(row.title??'').slice(0,256)};
    const data = JSON.stringify(meta)+'\n'+JSON.stringify(rows);
    const bytes = Buffer.byteLength(data);
    if (bytes>recentBytes) return;
    const stamp = digest(data);
    if (this.fingerprints.get(id)===stamp) {
      if (stale.length) this.clear(stale);
      return;
    }
    let free = this.space(this.dir);
    if (free < reserve+bytes) {
      for (const m of [...this.files.values()].sort((a,b)=>a.read-b.read)) {
        if (m.id===id) continue;
        this.clear([m.id]);
        free = this.space(this.dir);
        if (free >= reserve+bytes) break;
      }
      if (free < reserve+bytes) return;
    }
    const temp = join(this.dir,randomUUID()+'.tmp');
    try {
      writeFileSync(temp,data,{mode:0o600,flag:'wx'});
      renameSync(temp,join(this.dir,id+'.json'));
    } catch (e) {
      try { unlinkSync(temp); } catch { /* incomplete cache */ }
      throw e;
    }
    this.files.set(id,{...meta,bytes,read:Date.now()});
    this.fingerprints.set(id,stamp);
    if (stale.length) this.clear(stale);
  }
}
