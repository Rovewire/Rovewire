import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

const trusted = []; // Replaced only during portable assembly.
const indexName = process.arch === 'arm64' ? 'index-arm64.json' : 'index.json';
const indexUrl = 'https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/' + indexName;
export const validVersion = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
let builtinCache;
function builtinCatalog() {
  if (builtinCache) return builtinCache;
  // Portable assembly copies the launcher's frozen catalog into resources.
  // A signed index can contain more agents at that very same version.
  for (const directory of ['../resources', process.arch === 'arm64' ? '../launcher/rules/arm64' : '../launcher/rules']) {
    try {
      if (!lstatSync(new URL(directory,import.meta.url)).isDirectory()) continue;
      const file=new URL(directory+'/catalog.json',import.meta.url);
      const stat=lstatSync(file);
      if (!stat.isFile() || stat.size>65536) continue;
      const {catalog_version:version,adapters}=JSON.parse(readFileSync(file,'utf8'));
      if (typeof version !== 'string' || !validVersion.test(version)) continue;
      const ids=Object.keys(adapters??{}).filter(id=>adapters[id]?.artifacts?.[0]);
      return (builtinCache={version,ids,adapters});
    } catch { /* Try the next known catalog location. */ }
  }
  return (builtinCache={version:'0.0.1',ids:[]});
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
const failure = code => Object.assign(Error(code),{code});

function verifiedIndex(envelope, keys, arch = process.arch) {
  if (!envelope || typeof envelope!=='object') invalid();
  const {payload,signature}=envelope;
  if (typeof payload!=='string' || typeof signature!=='string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !keys.some(pem=>verify(null,Buffer.from(payload),createPublicKey(pem),Buffer.from(signature,'base64')))) invalid();
  const index=JSON.parse(payload);
  const {format,adapters}=index;
  if (!['x64', 'arm64'].includes(arch)||format!=='rovewire-windows-'+arch+'-r3-v1'||!adapters||typeof adapters!=='object'||Array.isArray(adapters)) invalid();
  return index;
}

function assetsFor(adapters,known) {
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

export function decodeIndex(envelope, keys, known, arch = process.arch) {
  return assetsFor(verifiedIndex(envelope,keys,arch).adapters,known);
}

async function downloadIndex(version) {
  const url=version ? `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${version}/${indexName}` : indexUrl;
  const response=await fetch(url,{signal:AbortSignal.timeout(8000),cache:'no-store'});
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
  prior=new Map();
  jobs=new Map();
  failures=new Map();
  #active=0;
  #waiting=new Set();
  #bundled;
  constructor(manager, known, keys=trusted, download=downloadIndex, bundledIds=builtinCatalog().ids) {
    Object.assign(this,{manager,known,keys,download});
    this.#bundled=new Set(bundledIds);
    for (const id of known) {
      if (!manager.connections[id]) continue;
      const pair=this.readReceipts(id);
      const selected=this.decodeReceipt(id,pair.current);
      if (selected) this.installed.set(id,selected.asset);
      const prior=this.decodeReceipt(id,pair.previous);
      if (prior) this.prior.set(id,prior);
    }
  }
  // ZIP verification, extraction and cold starts share a budget. Reserve a
  // permit only for the expensive operation, never while waiting for a picker
  // or for an active conversation to settle.
  async runLimited(task,signal) {
    if (signal?.aborted) throw failure('cancelled');
    if (this.#active<2) this.#active++;
    else {
      const waiter=Promise.withResolvers();
      const abort=()=>{
        if (this.#waiting.delete(waiter)) waiter.reject(failure('cancelled'));
      };
      this.#waiting.add(waiter);
      signal?.addEventListener('abort',abort,{once:true});
      try { await waiter.promise; }
      finally { signal?.removeEventListener('abort',abort); }
    }
    try {
      if (signal?.aborted) throw failure('cancelled');
      return await task();
    } finally {
      const [next]=this.#waiting;
      if (next) {
        this.#waiting.delete(next);
        next.resolve();
      } else this.#active--;
    }
  }
  readReceipts(id) {
    const read=prefix=>{
      try { return this.manager.read(prefix+'-'+id,null); }
      catch { return null; }
    };
    const record=read('update');
    if (!record || record.removed===true) return {};
    // Legacy installations split the receipts across two files. Once a
    // pair is written, even a null previous entry supersedes the old file.
    return Object.hasOwn(record,'current') ? record : {current:record,previous:read('running')};
  }
  isBuiltin(id,version) {
    return this.#bundled.has(id) && version===this.builtinVersion;
  }
  decodeReceipt(id,receipt) {
    try {
      if (!receipt || receipt.removed===true) return;
      if (Object.keys(receipt).length===1 && this.isBuiltin(id,receipt.builtin))
        return {receipt,version:receipt.builtin};
      const asset=decodeIndex(receipt,this.keys,this.known).get(id);
      if (asset) return {receipt:{payload:receipt.payload,signature:receipt.signature},version:asset.version,asset};
    } catch { /* Untrusted local receipts never select executable code. */ }
  }
  previous(id,version) {
    if (!version) invalid();
    if (this.installed.get(id)?.version===version) return this.installed.get(id);
    if (this.prior.get(id)?.version===version) return this.prior.get(id)?.asset;
    if (!this.isBuiltin(id,version)) invalid();
  }
  get builtinVersion() { return builtinCatalog().version; }
  current(id) {
    const connection=this.manager.connections[id];
    if (!connection) return;
    if (this.installed.has(id)) return this.installed.get(id)?.version ?? this.builtinVersion;
    const version=connection.adapter_version ?? (this.#bundled.has(id) ? this.builtinVersion : undefined);
    return typeof version==='string' && validVersion.test(version) ? version : undefined;
  }
  needsReceipt(id) {
    return !!this.manager.connections[id] && !this.installed.has(id) && !this.isBuiltin(id,this.current(id));
  }
  // A user moving from an emulated desktop can still have a valid receipt
  // for a tag that never shipped native ZIPs. Use it only to identify that
  // transition, never to authorize the old executable or a rollback.
  canMigrateArchitecture(id) {
    if (!this.#bundled.has(id) || this.installed.has(id) || this.manager.live.has(id)) return false;
    const version=this.current(id);
    if (!version || version.split('.').length!==6 || rank(version)>rank(this.builtinVersion)) return false;
    try {
      const other=process.arch==='arm64'?'x64':'arm64';
      const receipt=this.readReceipts(id).current;
      if (!receipt || receipt.removed===true) return false;
      return decodeIndex(receipt,this.keys,this.known,other).get(id)?.version===version;
    } catch { return false; }
  }
  selectedAsset(id) {
    if (!this.manager.connections[id]) return;
    if (this.needsReceipt(id)) throw failure('invalid_package');
    return this.installed.get(id);
  }
  // Called only after the service has released the generation and durably
  // removed its selection. A cache failure must never reconnect the host.
  async remove(id,version) {
    const {desktop,live,connections}=this.manager;
    if (!this.known.has(id) || live.has(id) || connections[id] || this.jobs.has(id))
      throw failure('session_busy');
    const targets=new Map();
    const add=asset=>targets.set(asset?.sha256??'builtin',asset);
    if (this.installed.has(id)) add(this.installed.get(id));
    if (this.prior.has(id)) add(this.prior.get(id).asset);
    if (this.isBuiltin(id,version)) add(undefined);
    const verified=[...targets.values()].some(a=>(a?.version??this.builtinVersion)===version);
    try { this.forget(id); }
    catch { return {cache:'retained',removed:0}; }
    if (!desktop.supports?.('adapter.remove')) return {cache:'unsupported'};
    let retained=!verified, removed=0;
    for (const asset of targets.values()) {
      try {
        const reply=await this.runLimited(()=>desktop.invoke('adapter.remove',
          {agent_id:id,...(asset&&{asset})}));
        if (reply?.removed===true) removed++;
        else if (reply?.removed!==false) retained=true;
      } catch { retained=true; }
    }
    return {cache:retained?'retained':'clean',removed};
  }
  forget(id) {
    // The connection deletion is already durable, even if this write fails.
    this.installed.delete(id);
    this.prior.delete(id);
    this.failures.delete(id);
    this.manager.save('update-'+id,{current:null,previous:null});
  }
  select(id,{asset,receipt}) {
    if (!asset && !this.isBuiltin(id,receipt?.builtin)) throw failure('invalid_package');
    const active=this.manager.connections[id]?.adapter_version;
    let previous=this.prior.get(id);
    // Keep the last committed release across any number of staged updates.
    // Switching back after a failed launch must still verify its original ZIP.
    if (active && active===this.current(id)) {
      const selection=this.decodeReceipt(id,this.readReceipts(id).current) ??
        (this.isBuiltin(id,active) ? {version:active,receipt:{builtin:active}} : undefined);
      if (this.installed.has(id) && (selection?.version!==active ||
          selection.asset?.sha256!==this.installed.get(id)?.sha256)) throw failure('invalid_package');
      if (selection?.version===active) previous=selection;
    }
    // Commit both receipts with one atomic rename before publishing either
    // selection in memory. A failed write leaves rollback retryable.
    this.manager.save('update-'+id,{current:receipt,previous:previous?.receipt??null});
    if (previous) this.prior.set(id,previous);
    this.installed.set(id,asset);
  }
  canRollback(id) {
    const prior=this.prior.get(id),current=this.current(id);
    return !!prior && !!current && rank(prior.version)<rank(current);
  }
  snapshot() {
    const rows=Array.from(this.known,id=>{
      const current=this.current(id);
      const active=this.manager.live.has(id)?this.manager.connections[id]?.adapter_version:undefined;
      const candidate=this.catalog?.get(id);
      const available=current&&candidate&&rank(candidate.version)>rank(current);
      return {id,current,active,latest:candidate?.version,notes:candidate?.notes,
        rollback:this.canRollback(id)?this.prior.get(id).version:undefined,
        available:!!available,percent:this.jobs.get(id)?.percent,error:this.failures.get(id)};
    });
    return {rows,configured:this.keys.length>0,builtin:!this.catalog,checking:!!this.checking,invalid:this.invalid,offline:this.offline};
  }
  offlineInstall(id,receipt,expected) {
    try {
      const asset=decodeIndex(receipt,this.keys,this.known).get(id);
      if (!asset || asset.version.split('.').length!==6 ||
          rank(asset.version)<rank(this.builtinVersion) || (expected && asset.version!==expected)) invalid();
      return {asset,receipt:{payload:receipt.payload,signature:receipt.signature}};
    } catch { throw failure('invalid_index'); }
  }
  // Repair a lost receipt without changing the latest offer or selecting a
  // different release. Only the signed index can authorize the archive.
  async repairReceipt(id,{offline,index}={}) {
    const version=this.current(id);
    if (!this.keys.length || !version || version.split('.').length!==6) throw failure('invalid_package');
    if (index) return this.offlineInstall(id,index,version);
    const prior=this.prior.get(id);
    if (prior?.asset?.version===version) return this.offlineInstall(id,prior.receipt,version);
    if (this.catalog?.get(id)?.version===version) return this.offlineInstall(id,this.receipt,version);
    if (offline) throw failure('invalid_package');
    let raw;
    try { raw=await this.download(version); }
    catch (e) { throw failure(e.message==='invalid_index'?'invalid_index':'download_failed'); }
    let receipt;
    try { receipt=JSON.parse(raw); }
    catch { throw failure('invalid_index'); }
    return this.offlineInstall(id,receipt,version);
  }
  // A packaged index describes the entire paired release. A later online
  // update may instead be a partial offer or add a supported agent.
  bundledInstall(id,probe,selected) {
    if (probe?.bundled===false && Object.keys(probe).length===1) return;
    try {
      const raw=probe?.index;
      if (probe?.bundled!==true || Object.keys(probe).length!==2 ||
          typeof raw!=='string' || Buffer.byteLength(raw)>65536 ||
          !this.known.has(id) || !this.#bundled.has(id)) invalid();
      const receipt=JSON.parse(raw);
      const index=verifiedIndex(receipt,this.keys);
      const {version,ids,adapters}=builtinCatalog();
      if (Object.keys(receipt).length!==2 || Object.keys(index).length!==2 ||
          version.split('.').length!==6 || Object.keys(index.adapters).length!==ids.length) invalid();
      const signed=assetsFor(index.adapters,ids);
      if (signed.size!==ids.length || !signed.has(id)) invalid();
      for (const [name,asset] of signed) {
        const artifacts=adapters[name].artifacts;
        const pin=artifacts[0];
        if (!Array.isArray(artifacts) || artifacts.length!==1 || pin.os!=='windows' || pin.arch!==process.arch ||
            pin.runtime_env!=='native' || pin.format!=='zip' || pin.entry!=='launch.mjs' ||
            Object.keys(index.adapters[name]).length!==4 || asset.version!==version ||
            asset.sha256!==pin.sha256 || asset.size_bytes!==pin.size_bytes) invalid();
      }
      const asset=signed.get(id);
      if (selected && (selected.version!==version || selected.sha256!==asset.sha256 ||
          selected.size_bytes!==asset.size_bytes)) invalid();
      return {asset,receipt,index_sha256:createHash('sha256').update(raw).digest('hex')};
    } catch { throw failure('invalid_index'); }
  }
  async firstInstall(id) {
    if (!this.keys.length) invalid();
    const offer=await this.refresh();
    if (!offer) throw Error(this.offline?'download_failed':'invalid_index');
    const asset=offer.catalog.get(id);
    if (!asset || rank(asset.version)<rank(this.builtinVersion)) invalid();
    return {asset,receipt:offer.receipt};
  }
  async refresh() {
    if (!this.keys.length) return;
    if (this.pending) return this.pending;
    if (this.jobs.size && this.catalog) return {catalog:this.catalog,receipt:this.receipt};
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
  begin(id) {
    const job={percent:0,...Promise.withResolvers()};
    this.failures.delete(id);
    this.jobs.set(id,job);
    this.manager.changed();
    return job;
  }
  finish(id) {
    this.jobs.get(id).resolve();
    this.jobs.delete(id);
    this.manager.changed();
  }
  async install(id) {
    if (this.checking) return;
    const rows=this.snapshot().rows.filter(row=>row.available && (id===row.id||id==='all'));
    const {catalog,receipt}=this;
    // A batch should never occupy all launcher workers or buffer every ZIP.
    for (const {id,current} of rows) {
      const m=this.manager;
      if (this.jobs.has(id) || this.current(id)!==current || catalog!==this.catalog) continue;
      if (m.jobs.has(id)) {
        this.failures.set(id,'session_busy');
        m.changed();
        continue;
      }
      const asset=catalog.get(id);
      const job=this.begin(id);
      try {
        const installed=await this.runLimited(()=>m.desktop.invoke('adapter.install',{agent_id:id,asset},{progress:({received,total})=>{
          const percent=Math.floor(received*100/total);
          if (percent!==job.percent) {
            job.percent=percent;
            m.changed();
          }
        }}));
        if (installed?.adapter_version!==asset.version) throw failure('invalid_package');
        this.select(id,{asset,receipt});
      } catch(e) {
        this.failures.set(id,e.code||'installation_io');
      } finally {
        this.finish(id);
      }
    }
  }
  async rollback(id) {
    const m=this.manager;
    if (!this.known.has(id) || !this.canRollback(id)) throw failure('invalid_request');
    if (this.jobs.has(id) || m.jobs.has(id)) throw failure('session_busy');
    this.begin(id);
    try {
      const previous=this.decodeReceipt(id,this.readReceipts(id).previous);
      const expected=this.prior.get(id);
      if (!previous || previous.version!==expected.version || previous.asset?.sha256!==expected.asset?.sha256)
        throw failure('invalid_package');
      const params={agent_id:id,...(previous.asset && {asset:previous.asset})};
      const verified=await this.runLimited(()=>m.desktop.invoke('adapter.verify',params));
      if (verified?.adapter_version!==previous.version) throw failure('invalid_package');
      // Like an update, rollback selects the package for the next activation.
      this.select(id,previous);
    } catch (e) {
      this.failures.set(id,e.code||'installation_io');
      throw e;
    } finally {
      this.finish(id);
    }
  }
}
