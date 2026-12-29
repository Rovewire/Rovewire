import { randomUUID } from 'node:crypto';
import { LanPairing } from './lan-pairing.mjs';
import { LanChannel } from './lan-channel.mjs';
import { LanHost } from './lan-host.mjs';
import { LanIndex, remoteId } from './lan-index.mjs';
import { lanError } from './lan-trust.mjs';

export class LanDesktop {
  #clients = new Map();
  // A cut and a before cursor can survive a same-length rewrite. Pin the
  // view actually sent to each reader, including across transient link loss.
  #historyViews = new WeakMap();
  #instance = randomUUID();
  #revision;
  #linkEpoch = 0;
  #published;

  constructor(options) {
    this.hub = options.hub;
    this.readFile = options.readFile;
    this.inventoryReady = options.inventoryReady ?? (()=>true);
    this.pairing = new LanPairing({...options,
      workspaces:()=>this.host.choices(),
      receive:frame=>this.channel.receive(frame),
      changed:()=>this.#changed(),
      detached:()=>this.#detached(),
    });
    this.host = new LanHost({...options,pairing:this.pairing});
    this.index = new LanIndex(this.pairing,options.root);
    this.channel = new LanChannel({pairing:this.pairing,
      handle:(...args)=>this.host.handle(...args),notify:frame=>this.#notify(frame)});
    this.hub.combineStatus = local => {
      const agents = {...local.agents,...this.index.agents()};
      return {...local,agents,hosts:agents,lan:this.pairing.status()};
    };
    this.hub.onActivity = entry => {
      if (!this.pairing.connected || this.pairing.peer?.role !== 'host' || !this.host.visible(entry)) return;
      try { this.pairing.send({t:'catalog.changed'}); }
      catch { /* A later refresh will recover the latest catalog. */ }
      this.#refreshCatalog();
    };
  }

  #clear(code) {
    this.#linkEpoch++;
    this.channel.reset(code);
    this.host.reset();
  }

  #detached() {
    this.#clear('disconnected');
    this.#published = null;
    this.index.ready = false;
  }

  #changed() {
    const peer = this.pairing.peer;
    const revision = JSON.stringify([peer?.association,peer?.workspaces]);
    if (revision !== this.#revision) {
      this.#revision = revision;
      this.#historyViews = new WeakMap();
      this.#clear('grant_denied');
      this.#published = null;
      if (!this.index.peer) this.#clients.clear();
      this.index.prune();
    }
    this.publish();
    this.hub.broadcast('status');
  }

  publish() {
    // An empty startup catalog is not a revocation. Wait for the local
    // installations and pinned workspaces before replacing a saved index.
    if (!this.pairing.connected || this.pairing.peer?.role !== 'host' || !this.inventoryReady()) return;
    const agents = this.host.inventory();
    const revision = JSON.stringify(agents);
    if (this.#published === revision) return;
    if (this.#published) this.#clear('grant_denied');
    this.pairing.send({t:'inventory',instance:this.#instance,agents});
    this.#published = revision;
  }

  #refreshCatalog() {
    if (this.refresh) return;
    this.refresh = setImmediate(()=>{
      this.refresh = null;
      for (const client of this.hub.clients.values()) this.hub.event(client,'catalog.changed',{});
    });
  }

  #notify(frame) {
    if (frame.t === 'catalog.changed') return this.#refreshCatalog();
    if (frame.t === 'inventory') {
      this.#linkEpoch++;
      if (this.index.ready) this.channel.reset('grant_denied');
      const previous = this.index.instance;
      this.index.inventory(frame.agents,frame.instance);
      if (previous && this.index.instance !== previous) {
        this.#clients.clear();
        this.#historyViews = new WeakMap();
      }
      this.index.prune();
      this.hub.broadcast('status');
      for (const client of this.#clients.values()) this.#watch(client,true).catch(()=>{});
      return;
    }
    for (const [id,client] of this.#clients) {
      if (client.stream !== frame.stream || client.key !== frame.key) continue;
      const local = this.hub.clients.get(id);
      if (local) this.hub.event(local,'changed',{binding_id:this.index.prefix+client.key});
    }
  }

  async catalog(query,localRead) {
    const onlyRemote = remoteId(query.hostFilter);
    const local = onlyRemote ? Promise.resolve({hosts:{},workspaces:[],sessions:[]}) : localRead(query);
    if (!this.index.peer || query.hostFilter && !onlyRemote) return local;
    const epoch = this.#linkEpoch;
    const remoteQuery = {...query,hostFilter:onlyRemote ? this.index.unwrap(query.hostFilter) : ''};
    const read = async () => {
      if (!this.index.online) return;
      try {
        return await this.channel.request('catalog',{body:remoteQuery});
      } catch (error) {
        if (onlyRemote) throw error;
      }
    };
    const [data,rows] = await Promise.all([local,read()]);
    // A local scan can outlive a disconnect and reconnect to the same
    // grants. A matching workspace list cannot validate old bindings.
    if (epoch !== this.#linkEpoch) return data;
    const other = this.index.catalog(remoteQuery,this.index.online ? rows : undefined);
    Object.assign(data.hosts,other.hosts);
    data.workspaces.push(...other.workspaces);
    data.sessions.push(...other.sessions);
    return data;
  }

  async #watch({stream,key},visible) {
    if (this.index.online) await this.channel.request('subscribe',{key,stream,body:{visible}});
  }

  closeClient(id) {
    this.pairing.cancel(id);
    this.#unwatch(id);
  }

  #unwatch(id) {
    const client = this.#clients.get(id);
    if (!client) return;
    this.#clients.delete(id);
    this.#watch(client,false).catch(()=>{});
  }

  async subscribe(id,body) {
    const local = this.hub.clients.get(id);
    if (!local?.res || typeof body?.visible !== 'boolean' || Object.keys(body).length !== 2) throw lanError('grant_denied');
    const {binding_id,visible} = body;
    const previous = this.#clients.get(id);
    if (!remoteId(binding_id)) {
      this.hub.subscribe(id,body);
      if (visible && previous) this.#unwatch(id);
      return;
    }
    if (!visible) {
      // Removing a pairing can reach the service before the browser hides
      // its old view. Teardown must never touch a newer subscription.
      if (previous && this.index.prefix + previous.key === binding_id) this.#unwatch(id);
      return;
    }
    const key = this.index.unwrap(binding_id);
    const was = local.key;
    local.key = null;
    this.hub.unwatch(was);
    const client = {stream:previous?.stream ?? randomUUID(),key};
    this.#clients.set(id,client);
    try { await this.#watch(client,true); }
    catch (error) {
      if (this.#clients.get(id) === client && this.index.online) this.#clients.delete(id);
      throw error;
    }
  }

  async #upload(key,files,epoch) {
    if (!Array.isArray(files) || files.length > 8 || new Set(files).size !== files.length ||
        files.some(id=>typeof id !== 'string' || !id)) throw lanError('invalid_request');
    const uploaded = [];
    const scope = this.index.scope;
    for (const id of files) {
      const file = await this.readFile(id);
      if (epoch !== this.#linkEpoch || this.index.scope !== scope) throw lanError('grant_denied');
      const reply = await this.channel.request('upload',{key,body:{...file,requestId:id}});
      if (reply.sha256 !== file.sha256 || !reply.token) throw lanError('invalid_request');
      uploaded.push(reply.token);
    }
    return uploaded;
  }

  async request(op,binding,body,clientId) {
    if (!this.index.online) throw lanError('disconnected');
    const key = binding && this.index.unwrap(binding);
    const client = this.#clients.get(clientId);
    const stream = client?.key === key ? client?.stream : undefined;
    if (!key) body = {...body,host:this.index.unwrap(body.host)};
    if (op === 'workspace') body = {...body,hostRef:this.index.unwrap(body.hostRef)};
    if (op === 'exchange') body = {...body,target:{...body.target,binding_id:key}};
    if (op === 'submit' && body.files?.length) {
      // A local read is outside the channel's pending request set. Even a
      // reconnect to the same peer must not resume a previous send.
      const epoch = this.#linkEpoch;
      const files = await this.#upload(key,body.files,epoch);
      if (epoch !== this.#linkEpoch) throw lanError('grant_denied');
      body = {...body,files};
    }
    const reader = this.hub.clients.get(clientId) ?? this;
    const view = () => this.#historyViews.get(reader)?.get(binding);
    if (op === 'history') body = {...body,viewId:view() ?? null};
    const requestId = body.requestId;
    try {
      const data = await this.channel.request(op,{key,body,stream});
      if (op === 'history' && (!body.viewId || body.viewId !== view())) throw lanError('stale_cursor');
      if (op === 'exchange') return {...data,request_id:body.request_id};
      for (const field of ['snapshot','session']) {
        if (!data[field]) continue;
        const row = this.index.project(data[field]);
        if (!row.key || row.key !== row.bindingId ||
            (binding && op !== 'fork' && row.key !== binding)) throw lanError('grant_denied');
        if (typeof row.viewId === 'string' && row.viewId.length <= 256) {
          const views = this.#historyViews.get(reader) ?? new Map();
          // Match the session hub's bounded set of open bindings.
          views.delete(row.key);
          if (views.size >= 16) views.delete(views.keys().next().value);
          views.set(row.key,row.viewId);
          this.#historyViews.set(reader,views);
        }
        data[field] = row;
      }
      return data;
    } catch (error) {
      if (error.code === 'outcome_unknown') {
        error.requestId = requestId;
        if (error.confirmed) error.confirmed.bindingId = this.index.prefix + error.confirmed.bindingId;
      }
      throw error;
    }
  }

  stop() {
    clearImmediate(this.refresh);
    const closed = this.pairing.stop();
    this.#detached();
    return closed;
  }
}
