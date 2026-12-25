import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const trusted = []; // Replaced only during portable assembly.
const indexUrl = 'https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/index.json';
export const validVersion = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
let builtinCache;
function builtinBaseline() {
  if (builtinCache !== undefined) return builtinCache;
  for (const relative of ['../resources/catalog.json', '../launcher/rules/catalog.json']) {
    try {
      const version = JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')).catalog_version;
      if (typeof version === 'string' && validVersion.test(version)) return (builtinCache = version);
    } catch { /* Try the next known catalog location. */ }
  }
  return (builtinCache = '0.0.1');
}
// Compare numeric segments with missing trailing segments treated as zero, so
// 0.0.2 ranks above 0.0.1.26.1224.1 and 0.0.1 ranks below any six-part extension.
export const rank = version => {
  const parts = version.split('.');
  let n = 0n;
  for (let i = 0; i < 6; i++) n = n * 1000000n + BigInt(parts[i] ?? 0);
  return n;
};
const invalid = () => { throw Error('invalid_index'); };

export function decodeIndex(envelope, keys, known) {
  if (!envelope || typeof envelope!=='object') invalid();
  const {payload,signature}=envelope;
  if (typeof payload!=='string' || typeof signature!=='string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !keys.some(pem=>verify(null,Buffer.from(payload),createPublicKey(pem),Buffer.from(signature,'base64')))) invalid();
  const {format,adapters}=JSON.parse(payload);
  if (format!=='rovewire-windows-x64-r3-v1'||!adapters||typeof adapters!=='object'||Array.isArray(adapters)) invalid();
  const result=new Map();
  for (const id of known) {
    if (!Object.hasOwn(adapters,id)) continue;
    if (!adapters[id]) invalid();
    const {version,notes,size_bytes,sha256}=adapters[id];
    if (typeof version!=='string'||!validVersion.test(version)||typeof notes!=='string'||!notes.trim()||
        notes.length>1000||!Number.isInteger(size_bytes)||size_bytes<1||size_bytes>64*1024*1024||
        typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256)) invalid();
    result.set(id,{version,notes,size_bytes,sha256});
  }
  return result;
}

async function downloadIndex() {
  const response=await fetch(indexUrl,{signal:AbortSignal.timeout(8000),cache:'no-store'});
  if (!response.ok) throw Error('offline');
  const chunks=[];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>65536) invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class AdapterUpdates {
  installed=new Map();
  jobs=new Map();
  failures=new Map();
  constructor(manager, known, keys=trusted, download=downloadIndex) {
    Object.assign(this,{manager,known,keys,download});
    for (const id of known) {
      try {
        const receipt=manager.read('update-'+id,null);
        if (receipt) {
          const asset=decodeIndex(receipt,keys,known).get(id);
          if (asset) this.installed.set(id,asset);
        }
      } catch { /* Untrusted local receipts never select executable code. */ }
    }
  }
  previous(id,version) {
    if (version===builtinBaseline()) return;
    if (this.installed.get(id)?.version===version) return this.installed.get(id);
    const receipt=this.manager.read('running-'+id,null);
    const old=decodeIndex(receipt,this.keys,this.known).get(id);
    if (old?.version!==version) invalid();
    return old;
  }
  current(id) {
    return this.installed.get(id)?.version ?? this.manager.connections[id]?.adapter_version ?? (this.manager.connections[id] ? builtinBaseline() : undefined);
  }
  snapshot() {
    const rows=Array.from(this.known,id=>{
      const current=this.current(id);
      const active=this.manager.live.has(id)?this.manager.connections[id]?.adapter_version:undefined;
      const candidate=this.catalog?.get(id);
      const available=current&&candidate&&rank(candidate.version)>rank(current);
      return {id,current,active,latest:candidate?.version,notes:candidate?.notes,
        available:!!available,percent:this.jobs.get(id),error:this.failures.get(id)};
    });
    return {rows,configured:this.keys.length>0,builtin:!this.catalog,checking:!!this.checking,invalid:this.invalid,offline:this.offline};
  }
  async firstInstall(id) {
    if (!this.keys.length) invalid();
    const offer=await this.refresh();
    if (!offer) throw Error(this.offline?'download_failed':'invalid_index');
    const asset=offer.catalog.get(id);
    if (!asset || rank(asset.version)<rank(builtinBaseline())) invalid();
    return {asset,receipt:offer.receipt};
  }
  async refresh() {
    if (!this.keys.length) return;
    if (this.pending) return this.pending;
    if (this.jobs.size) return {catalog:this.catalog,receipt:this.receipt};
    this.pending=this.loadIndex();
    try { return await this.pending; }
    finally { this.pending=undefined; }
  }
  async loadIndex() {
    this.checking=true;
    let received=false;
    this.manager.changed();
    try {
      const raw=await this.download();
      received=true;
      const receipt=JSON.parse(raw);
      const catalog=decodeIndex(receipt,this.keys,this.known);
      // Historical receipts can have shorter versions. New downloads require a release tag.
      if (!catalog.size) invalid();
      for (const asset of catalog.values()) {
        if (asset.version.split('.').length!==6) invalid();
      }
      this.catalog=catalog;
      this.offline=false;
      this.receipt={payload:receipt.payload,signature:receipt.signature};
      this.invalid=false;
      return {catalog,receipt:this.receipt};
    } catch(e) {
      this.catalog=undefined;
      this.receipt=undefined;
      this.invalid=received||e.message==='invalid_index';
      this.offline=!this.invalid;
    } finally {
      this.checking=false;
      this.manager.changed();
    }
  }
  async install(id) {
    if (this.checking) return;
    const rows=this.snapshot().rows.filter(row=>row.available && (id===row.id||id==='all'));
    await Promise.all(rows.map(async ({id})=>{
      const m=this.manager;
      if (this.jobs.has(id)) return;
      if (m.jobs.has(id)) {
        this.failures.set(id,'session_busy');
        m.changed();
        return;
      }
      const asset=this.catalog.get(id);
      this.failures.delete(id);
      this.jobs.set(id,0);
      m.changed();
      try {
        await m.desktop.invoke('adapter.install',{agent_id:id,asset},{progress:({received,total})=>{
          const percent=Math.floor(received*100/total);
          if (percent!==this.jobs.get(id)) {
            this.jobs.set(id,percent);
            m.changed();
          }
        }});
        if (this.installed.has(id) && m.connections[id]?.adapter_version===this.current(id))
          m.save('running-'+id,m.read('update-'+id,null));
        m.save('update-'+id,this.receipt);
        this.installed.set(id,asset);
      } catch(e) {
        this.failures.set(id,e.code||'installation_io');
      } finally {
        this.jobs.delete(id);
        m.changed();
      }
    }));
  }
}
