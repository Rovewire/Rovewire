import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { lanError } from './lan-trust.mjs';
import { sessionAction, sessionRead } from './session-api.mjs';

// All remote controllers reach the same owner entry. Acquire order here,
// before asynchronous admission, never by a remote clock or cursor.
const operations=new WeakMap();
const ordered=new Set(['submit','respond','cancel','queue']);
const reads = new Set(['snapshot','history','candidates']);
const exchanges = new Set(['interaction.read','job.list','agent.list','resource.read']);
const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const deny = () => { throw lanError('grant_denied'); };

// Gateway request.lookup is independent of the active binding. Scope every
// remote id (also for the original write) before it enters the local journal.
function scopedId(association,scope,id) {
  if (typeof id !== 'string' || !id || id.length > 256) throw lanError('invalid_request');
  const h = hash([association,scope,id]);
  return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-');
}

function translateReceipt(data, original, remote) {
  if (!original) return data;
  const receipt = item => {
    if (item?.receipt_id === remote) item.receipt_id = original;
    if (item?.client_message_id === remote) item.client_message_id = original;
  };
  for (const value of [data, data.confirmed, data.result, data.lookup, data.lookup?.result, data.lookup?.outcome]) {
    if (!value) continue;
    if (value.requestId === remote) value.requestId = original;
    if (value.original_request_id === remote) value.original_request_id = original;
    receipt(value);
    receipt(value.receipt);
  }
  return data;
}

export class LanHost {
  #observers = new Map();
  #uploads = new Map();
  #messages = new Map();
  #catalogWindow;

  constructor({hub,mounts,workspaceAccess,scheduler,pairing,exchange,deliver,registerWorkspace}) {
    Object.assign(this,{hub,mounts,workspaceAccess,scheduler,pairing,exchange,deliver,registerWorkspace});
  }

  // Use the same applied grant and pinned directory as the local file panel.
  // Names and mount IDs alone must never transfer consent to a different root.
  #roots() {
    const rows = [];
    for (const [host,hostRef] of Object.entries(this.hub.refs)) {
      for (const mount of this.mounts[host] ?? []) {
        const row = {host,hostRef,workspaceId:mount.id};
        const pin = this.workspaceAccess.grant(row);
        if (!pin) continue;
        const shareId = hash([pin.path,pin.identity]);
        rows.push({...row, shareId, name:basename(pin.path) || '工作区', parent:basename(dirname(pin.path))});
      }
    }
    return rows;
  }

  choices() {
    const unique = new Map(this.#roots().map(row=>[row.shareId,row]));
    const rows = [...unique.values()];
    return rows.map(({shareId:id,name,parent})=>({
      id, name:rows.some(row=>row.shareId !== id && row.name === name)
        ? `${name} · ${parent} · ${id.slice(0,6)}` : name,
    }));
  }

  #authorized() {
    const peer = this.pairing.peer;
    if (peer?.role !== 'host' || !this.pairing.connected) deny();
    const allowed = new Set(peer.workspaces.map(item=>item.id));
    return this.#roots().filter(row=>allowed.has(row.shareId));
  }

  #require({host,workspaceId,hostRef}) {
    return this.#authorized().find(row=>row.host === host && row.workspaceId === workspaceId &&
      (!hostRef || hostRef === row.hostRef)) ?? deny();
  }

  visible(entry) {
    return this.#authorized().some(row=>row.hostRef === entry.hostRef && row.host === entry.host &&
      row.workspaceId === entry.workspaceId);
  }

  inventory() {
    const agents = [];
    const roots = this.#authorized();
    for (const agent of Object.values(this.hub.localStatus().agents)) {
      const {host,hostRef,label,version,connected} = agent;
      const shares = roots.filter(row=>row.host === host && row.hostRef === hostRef)
        .map(({workspaceId,shareId})=>({workspaceId,shareId}));
      if (shares.length) agents.push({host,hostRef,label,version,connected,shares});
    }
    return agents;
  }

  async overview() {
    const catalog=await this.#catalog({hostFilter:'',workspaceFilter:'',query:'',page:'',limit:50});
    return {sessions:catalog.sessions};
  }

  async #catalog(body) {
    const {hostFilter, workspaceFilter, query, page, limit} = body;
    if (![hostFilter,workspaceFilter,query,page].every(value=>typeof value === 'string' && value.length <= 8192) ||
        !Number.isInteger(limit) || limit < 1 || limit > 256) throw lanError('invalid_request');
    const allowed = new Map();
    for (const {host,workspaceId} of this.#authorized()) {
      if (!allowed.has(host)) allowed.set(host,[]);
      allowed.get(host).push(workspaceId);
    }
    const data = await this.hub.catalog({allowed,hostFilter,workspaceFilter,query,page,limit});
    const roots = this.#authorized();
    const find = item => roots.find(row=>row.host === item.host && row.hostRef === item.hostRef &&
      row.workspaceId === item.workspaceId);
    const workspaces = [], sessions = [], hosts = {};
    for (const workspace of data.workspaces) {
      const row = find(workspace);
      if (row) workspaces.push({...workspace,label:row.name,groupId:row.shareId,
        shareId:row.shareId,canBrowseFiles:this.workspaceAccess.canBrowse(workspace)});
    }
    for (const item of data.sessions) {
      const row = find(item);
      if (row) sessions.push({...item,shareId:row.shareId});
    }
    for (const [host,info] of Object.entries(data.hosts)) {
      if (!roots.some(row=>row.host === host)) continue;
      hosts[host] = {...info,count:sessions.filter(s=>s.host === host && !s.ephemeral).length};
    }
    // Only the first unfiltered page is eligible. A row can move when
    // another thread runs, so reference its previous position by digest.
    if (hostFilter || workspaceFilter || query || page || !body.delta ||
        sessions.length > 512) return {workspaces,sessions,hosts};
    const previous = this.#catalogWindow;
    const tag = randomUUID();
    const hashes = sessions.map(hash);
    this.#catalogWindow = {tag,indices:new Map(hashes.map((h,i)=>[h,i]))};
    if (!previous || previous.tag!==body.base) return {workspaces,sessions,hosts,tag};
    const patch = hashes.map((h,i)=>previous.indices.get(h) ?? sessions[i]);
    return {workspaces,hosts,tag,base:previous.tag,patch};
  }

  #subscribe(stream,key,visible) {
    if (typeof stream !== 'string' || !/^[0-9a-f-]{36}$/.test(stream) || typeof visible !== 'boolean') {
      throw lanError('invalid_request');
    }
    const previous = this.#observers.get(stream);
    if (previous) {
      previous.close();
      this.#observers.delete(stream);
    }
    if (visible) {
      if (this.#observers.size >= 4) throw lanError('backpressure');
      const observer = this.hub.addObserver(binding => {
        try {
          this.#require(this.hub.sessions.get(binding) ?? deny());
          this.pairing.send({t:'changed',stream,key:binding});
        } catch { /* A grant or channel was retired during the read. */ }
      });
      try {
        this.hub.subscribe(observer.id,{visible,binding_id:key});
        this.#observers.set(stream,{...observer,key});
      } catch (error) { observer.close(); throw error; }
    }
    return {status:'ok'};
  }

  reset() {
    this.#catalogWindow = undefined;
    for (const observer of this.#observers.values()) observer.close();
    this.#observers.clear();
    this.#uploads.clear();
    if (!this.pairing.peer) this.#messages.clear();
  }

  // Live events can arrive before a submit reply. Match the same client ID
  // on all reads without changing the owner's history or its receipt journal.
  #echoes(result,association,key) {
    for (const view of [result.session,result.snapshot,result]) {
      if (!Array.isArray(view?.rows)) continue;
      view.rows = view.rows.map(row=>{
        const origin = row.kind === 'user' && this.#messages.get(row.clientMessageId);
        return origin && origin.association === association && origin.key === key
          ? {...row,clientMessageId:origin.id} : row;
      });
    }
  }

  // Compare only the already authorized, client-facing projection. A cut
  // alone cannot detect a revised tool result or a newly redacted field.
  // Only row fingerprints and an opaque tag remain on the owner.
  #window(watch,tag,session,allowPatch) {
    if (!watch || !Array.isArray(session?.rows)) return;
    const {hostRef,workspaceId,shareId,sessionId,nativeHandle,mode,epoch,viewId,cut,next,hasMore,rows} = session;
    if (![sessionId,epoch,viewId,mode,cut].every(value=>typeof value === 'string' && value)) return;
    const digest = hash([hostRef,workspaceId,shareId,sessionId,nativeHandle,mode,epoch,viewId,cut,next,hasMore,rows]);
    if (watch.digest !== digest) {
      const view=hash([hostRef,workspaceId,shareId,sessionId,nativeHandle,mode,epoch,viewId]);
      const hashes=rows.length<=2048?rows.map(hash):[];
      if (allowPatch && tag && tag===watch.tag && view===watch.view && hashes.length) {
        const patch=hashes.map((h,i)=>watch.positions.get(h)??rows[i]);
        if (patch.some(Number.isInteger)) {
          session.rowsDelta={base:tag,items:patch};
          delete session.rows;
        }
      }
      watch.positions=new Map(hashes.map((h,i)=>[h,i]));
      watch.view=view;
      watch.digest = digest;
      watch.tag = randomUUID();
    }
    session.rowsTag = watch.tag;
    if (tag === watch.tag) {
      delete session.rows;
      session.rowsUnchanged = true;
    }
  }

  handle(op,payload,signal) {
    if (op === 'registerWorkspace') {
      const grant = this.pairing.peer;
      const verify = ()=>{
        if (signal.aborted || !this.pairing.connected || !grant?.register ||
            !this.pairing.peer?.register || grant.association!==this.pairing.peer.association) deny();
      };
      verify();
      const path = payload.body?.path;
      if (!this.registerWorkspace || typeof path!=='string' || !path || path.length>4096 || path.includes('\0') ||
          path.startsWith('\\\\') || path.startsWith('//')) deny();
      return this.registerWorkspace(path,verify);
    }
    if (op === 'subscribe') {
      if (payload.body?.visible !== false) this.#require(this.hub.sessions.get(payload.key) ?? deny());
      return this.#subscribe(payload.stream,payload.key,payload.body?.visible);
    }
    const run=()=>this.scheduler.withSignal(signal,()=>this.#execute(op,payload,signal));
    if (!ordered.has(op)) return run();
    const entry=this.hub.sessions.get(payload.key);
    if (!entry) return Promise.reject(lanError('stale_binding'));
    const queue=operations.get(entry)??{ready:Promise.resolve(),pending:0};
    if (queue.pending>=32) return Promise.reject(lanError('backpressure'));
    operations.set(entry,queue);
    queue.pending++;
    const result=queue.ready.then(()=>{
      if (signal.aborted || this.hub.sessions.get(payload.key)!==entry) throw lanError('stale_binding');
      return run();
    });
    const done=()=>{ if (!--queue.pending) operations.delete(entry); };
    queue.ready=result.then(done,done);
    return result;
  }

  async #execute(op,{key,body,stream},signal) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw lanError('invalid_request');
    if (op === 'catalog') return this.#catalog(body);
    const open = op === 'create' || op === 'bind';
    const entry = open ? body : this.hub.sessions.get(key);
    if (!entry) throw lanError('stale_binding');
    const row = this.#require(entry);
    const scope = [row.hostRef,row.shareId,row.workspaceId,open ? op : key];
    const association = this.pairing.peer.association;
    const verify = () => {
      if (signal.aborted || this.pairing.peer?.association !== association ||
          this.#require(row).shareId !== row.shareId) deny();
      if (!open && this.hub.sessions.get(key) !== entry) throw lanError('stale_binding');
    };
    const watch = this.#observers.get(stream);
    const client = watch?.key === key ? watch.id : undefined;
    const id = body.requestId;
    const remote = scopedId(association,scope,id ?? randomUUID());
    const input = {...body,requestId:remote};
    const run = async () => {
      if (open) {
        const session = op === 'create' ? await this.hub.createSession(input) : await this.hub.bindSession(input);
        return {status:'ok',session};
      }
      // Older controllers do not send a view. New controllers send null
      // until they have read a snapshot under the current grant.
      if (op === 'history' && body.viewId !== undefined &&
          (!body.viewId || body.viewId !== entry.historyWindow?.view_id)) throw lanError('stale_cursor');
      if (reads.has(op)) return sessionRead(this.hub,key,op,body,client);
      if (op === 'workspace') return this.workspaceAccess.request({
        key,clientId:client,body,signal:AbortSignal.any([signal,AbortSignal.timeout(12_000)]),
      });
      if (op === 'exchange') {
        if (!exchanges.has(body.op) || body.target?.binding_id !== key ||
            body.target?.session_id !== entry.target.session_id) deny();
        return this.exchange({...body,request_id:remote},verify);
      }
      if (op === 'upload') {
        if (entry.mode !== 'continue' || !entry.features.has('message.submit') ||
            typeof body.data !== 'string' || body.data.length > 12 * 1024 * 1024) deny();
        const {name,sha256} = body;
        const item = await this.deliver({name,sha256,transfer_id:remote},Buffer.from(body.data,'base64'));
        verify();
        const token = randomUUID();
        if (this.#uploads.size >= 64) this.#uploads.delete(this.#uploads.keys().next().value);
        this.#uploads.set(token,{key,resourceId:item.resource_id});
        return {token,sha256:item.sha256,bytes:item.bytes};
      }
      if (op === 'submit' && body.files) {
        if (!Array.isArray(body.files) || body.files.length > 8) throw lanError('invalid_request');
        input.files = body.files.map(token=>{
          const item = this.#uploads.get(token);
          if (!item || item.key !== key) deny();
          return item.resourceId;
        });
      }
      if (id && (op === 'submit' || op === 'lookup')) {
        this.#messages.set(remote,{association,key,id});
        if (this.#messages.size > 512) this.#messages.delete(this.#messages.keys().next().value);
      }
      return sessionAction(this.hub,key,op,input);
    };
    try {
      const result = await run();
      verify();
      for (const item of [result.session,result.snapshot]) if (item) {
        if (item.hostRef !== row.hostRef || item.workspaceId !== row.workspaceId || item.host !== row.host) deny();
        item.shareId = row.shareId;
      }
      this.#echoes(result,association,key);
      if (op === 'snapshot' && client && this.#observers.get(stream) === watch) {
        this.#window(watch,body.rowsTag,result.session,body.allowRowsDelta===true);
      }
      return translateReceipt(result,id,remote);
    } catch (error) {
      if (error.code === 'outcome_unknown') translateReceipt(error,id,remote);
      throw error;
    }
  }
}
