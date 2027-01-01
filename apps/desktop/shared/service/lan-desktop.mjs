import {waitFor} from './wait-for.mjs';
import { randomUUID } from 'node:crypto';
import {RecentHistory} from './lan-history.mjs';
import { LanPairing } from './lan-pairing.mjs';
import { LanChannel } from './lan-channel.mjs';
import { LanHost } from './lan-host.mjs';
import { LanIndex, remoteId } from './lan-index.mjs';
import { lanError } from './lan-trust.mjs';

const empty = () => ({hosts:{},workspaces:[],sessions:[]});

export class LanDesktop {
  #devices = new Map();

  constructor(options) {
    this.history = new RecentHistory(options.root);
    this.options = options;
    this.hub = options.hub;
    this.readFile = options.readFile;
    this.inventoryReady = options.inventoryReady ?? (()=>true);
    this.localHost = new LanHost(options);
    this.pairing = new LanPairing({...options,
      workspaces:()=>this.localHost.choices(),
      receive:(frame,id)=>this.#devices.get(id)?.receive(frame),
      changed:()=>this.#changed(),
      detached:id=>this.#devices.get(id)?.detached(),
    });
    this.pairing.localTasks = ()=>[...this.hub.sessions.entries()].flatMap(([key,e])=>{
      const controls = e.state?.controls;
      if (e.mode==='read' || e.state?.occupancy==='external_active' || !controls?.active_attempt_id) return [];
      return [{key,attemptId:controls.active_attempt_id,title:e.title || e.host,canStop:controls.can_cancel===true}];
    });
    this.pairing.stopTask = ({key,attemptId})=>this.hub.cancelTurn(key,{attemptId,requestId:randomUUID()});
    this.pairing.localAction = input=>this.#localAction(input);
    this.pairing.refreshSummary = force=>this.refreshSummary(force);
    this.hub.combineStatus = local => {
      const agents = {...local.agents};
      for (const d of this.#devices.values()) if (d.visible) Object.assign(agents,d.index.agents());
      return {...local,agents,hosts:agents,lan:this.pairing.status()};
    };
    this.hub.onActivity = entry => {
      for (const d of this.#devices.values()) d.activity(entry);
      this.refreshSummary();
    };
    this.#sync();
  }

  refreshSummary(force=false) {
    const p=this.pairing;
    if (p.slots.size<=3 || p.stopping || !p.settings.serve || !this.inventoryReady()) return;
    this.forceSummary ||= force;
    if (this.summarizing) { this.repeatSummary=true; return; }
    this.summarizing=true;
    setImmediate(async()=>{
      const group=p.group, force=this.forceSummary;
      this.forceSummary=false;
      this.repeatSummary=false;
      try {
        if (!group || p.stopping || !group.settings.serve) return;
        const grant={role:'host',workspaces:p.offered().workspaces};
        if (!grant.workspaces.length) return p.announce(undefined,force);
        const source=new LanHost({...this.options,pairing:{peer:grant,connected:true}});
        const data=await source.overview();
        if (p.group===group && !p.stopping) p.announce(data,force);
        else this.repeatSummary=true;
      } catch { /* A later activity will retry against current grants. */ }
      finally {
        this.summarizing=false;
        if (this.repeatSummary) this.refreshSummary();
      }
    });
  }

  get host() { return this.#devices.values().next().value?.host ?? this.localHost; }
  get index() { return this.#devices.values().next().value?.index; }

  #sync() {
    const peers = this.pairing.peers();
    const current=new Map(peers.map(p=>[p.id,p]));
    for (const [id,d] of this.#devices) {
      if (current.get(id)?.association===d.association) continue;
      const merged=!!current.get(id)?.sources?.[d.association];
      d.close(!merged && !this.pairing.groups.some(g=>g.id===d.networkId && g.members.some(m=>m.id===d.id)));
      this.#devices.delete(id);
    }
    const offer=peers.length ? this.pairing.offered() : undefined;
    for (const peer of peers) {
      if (!this.#devices.has(peer.id)) this.#devices.set(peer.id,new PeerDesktop(this,peer));
      this.#devices.get(peer.id).update(peer,offer);
    }
  }

  #localAction(input) {
    if (input.revision!==this.pairing.revision) throw lanError('stale_revision');
    if (input.action==='direct') return this.#direct(input);
    if (input.action==='registerWorkspace') {
      const d = this.#devices.get(input.id);
      if (!d?.visible || !d.canRegister) throw lanError('grant_denied');
      return d.channel.request('registerWorkspace',{body:{path:input.path}});
    }
    const entries = [...this.history.files.values()].filter(m=>{
      const device = this.#devices.get(m.owner);
      if (!device) return false;
      if (input.action!=='recent' && device.index.sources(m.shareId).some(s=>s.scope===m.scope)) return true;
      return device.index.scope===m.scope && device.remote.workspaces.some(w=>w.id===m.shareId);
    });
    if (input.action==='storage') return {entries:entries.map(({id,title,owner,bytes,scope})=>({
      id,owner,bytes,title:this.#devices.get(owner).index.scope!==scope ? '整合后待核验的会话' :
        this.#devices.get(owner).visible ? title : '已隐藏的会话',
    }))};
    if (input.action==='recent') {
      const entry = entries.find(m=>m.id===input.id);
      if (!entry || !this.#devices.get(entry.owner).visible) throw lanError('grant_denied');
      return this.history.read(entry.id);
    }
    if (input.action==='clear' && Array.isArray(input.ids) && input.ids.every(id=>entries.some(m=>m.id===id))) {
      this.history.clear(input.ids);
      this.pairing.invalidateViews();
      this.hub.broadcast('status');
      return {status:'ok'};
    }
    throw lanError('grant_denied');
  }

  async #direct({id,mark}) {
    const device=this.#devices.get(id);
    const slot=this.pairing.slots.get(id);
    if (!device?.visible || !slot?.available || slot.state.state==='paused' ||
        !slot.summary?.sessions.some(s=>s.mark===mark)) throw lanError('grant_denied');
    await this.pairing.action({action:'retry',id,revision:this.pairing.revision},this);
    const ready=await waitFor(()=>{
      if (this.#devices.get(id)!==device || !device.visible || slot.state.state==='paused')
        throw lanError('grant_denied');
      return device.index.online;
    },12000);
    if (!ready) throw lanError('peer_unavailable');
    return {network:this.pairing.group.id};
  }

  #changed() {
    this.#sync();
    this.hub.broadcast('status');
    if (this.pairing.slots.size>3 && this.lastTopology!==this.pairing.group.members) {
      this.lastTopology=this.pairing.group.members;
      this.refreshSummary(true);
    }
  }

  publish() {
    this.pairing.publishSettings();
    this.#sync();
  }

  #route(key) {
    const d = [...this.#devices.values()].find(d=>d.visible && d.index.prefix && key?.startsWith(d.index.prefix));
    if (!d) throw lanError('grant_denied');
    return d;
  }

  async catalog(query,localRead) {
    if (remoteId(query.hostFilter)) return this.#route(query.hostFilter).catalog(query,empty);
    if (query.hostFilter) return localRead(query);
    const local = Promise.resolve(localRead(query));
    const devices = [...this.#devices.values()].filter(d=>d.visible);
    const [data,...rows] = await Promise.all([local,...devices.map(d=>d.catalog(query,async()=>{
      await local;
      return empty();
    }))]);
    for (const [i,row] of rows.entries()) {
      if (!devices[i].visible || this.#devices.get(devices[i].id)!==devices[i]) continue;
      Object.assign(data.hosts,row.hosts);
      data.workspaces.push(...row.workspaces);
      data.sessions.push(...row.sessions);
    }
    return data;
  }

  closeClient(id) {
    this.pairing.cancel(id);
    for (const d of this.#devices.values()) d.unwatch(id);
  }

  async subscribe(id,body) {
    if (typeof body?.visible!=='boolean' || Object.keys(body).length!==2) throw lanError('grant_denied');
    const remote = remoteId(body.binding_id);
    const device = remote && body.visible ? this.#route(body.binding_id) : null;
    if (!remote) this.hub.subscribe(id,body);
    if (body.visible) {
      for (const d of this.#devices.values()) if (d!==device) d.unwatch(id);
      if (device) await device.subscribe(id,body);
    } else if (remote) {
      for (const d of this.#devices.values()) if (body.binding_id.startsWith(d.index.prefix)) await d.subscribe(id,body);
    }
  }

  async request(op,binding,body,clientId) {
    return this.#route(binding || body.host).request(op,binding,body,clientId);
  }

  stop() {
    for (const d of this.#devices.values()) d.close(false);
    return this.pairing.stop();
  }
}

class PeerDesktop {
  #clients = new Map();
  // A cut and a before cursor can survive a same-length rewrite. Pin the
  // view actually sent to each reader, including across transient link loss.
  #historyViews = new WeakMap();
  #instance = randomUUID();
  #revision;
  #linkEpoch = 0;
  #published;
  #catalogWindow;

  constructor(desktop,peer) {
    const {hub,options,pairing} = desktop;
    this.desktop = desktop;
    this.hub = hub;
    this.id = peer.id;
    this.association = peer.association;
    this.networkId = pairing.group.id;
    const device = this;
    const common = {
      local:pairing.local,
      get connected() { return Boolean(pairing.slots.get(device.id)?.active); },
      send:frame=>pairing.send(frame,device.id),
    };
    const controller = Object.create(common,{peer:{get:()=>this.remote}});
    const server = Object.create(common,{peer:{get:()=>this.grant}});
    this.remote = {...peer,role:'controller',workspaces:peer.remote.workspaces};
    this.host = new LanHost({...options,pairing:server});
    this.index = new LanIndex(controller,options.root);
    this.index.history = desktop.history;
    this.channel = new LanChannel({pairing:controller,
      handle:(...args)=>this.host.handle(...args),notify:frame=>this.#notify(frame)});
    this.link = common;
  }

  receive(frame) {
    if (frame.t!=='request' && !this.visible) return;
    this.channel.receive(frame);
  }

  activity(entry) {
    if (!this.link.connected || !this.grant || !this.host.visible(entry)) return;
    try { this.link.send({t:'catalog.changed'}); }
    catch { /* A later refresh will recover the latest catalog. */ }
    this.#refreshCatalog();
  }

  #clear(code) {
    this.#catalogWindow = undefined;
    for (const client of this.#clients.values()) client.window=undefined;
    this.#linkEpoch++;
    this.channel.reset(code);
    this.host.reset();
  }

  detached() {
    this.#clear('disconnected');
    this.#published = null;
    this.index.ready = false;
  }

  update(peer,offer) {
    const {pairing} = this.desktop;
    this.canRegister = peer.remote.register === true;
    this.visible = offer.control === true && peer.remote.serve === true;
    this.remote = {...peer,role:'controller',workspaces:peer.remote.workspaces};
    this.grant = peer.remote.control === true && offer.serve === true ?
      {...peer,role:'host',workspaces:offer.workspaces,register:offer.register===true} : null;
    const slot=pairing.slots.get(peer.id);
    this.preview = !slot.active && slot.available && slot.state.state!=='paused' && this.visible
      ? slot.summary : undefined;
    if (this.preview) this.index.inventory(this.preview.agents);
    const revision = JSON.stringify([this.visible,this.remote.workspaces,this.grant?.workspaces,this.grant?.register]);
    if (revision !== this.#revision) {
      this.#revision = revision;
      this.#historyViews = new WeakMap();
      this.#clear('grant_denied');
      this.#published = null;
      if (!this.visible) this.#clients.clear();
      this.index.prune();
      const grants=new Set(peer.remote.workspaces.map(w=>w.id));
      this.desktop.history.retain(this.index.scope,grants);
      if (this.link.connected && peer.remote.serve) {
        for (const source of this.index.sources()) this.desktop.history.retain(source.scope,grants);
      }
    }
    this.publish();
  }

  publish() {
    if (!this.link.connected || !this.grant || !this.desktop.inventoryReady()) return;
    const agents = this.host.inventory();
    const revision = JSON.stringify(agents);
    if (this.#published === revision) return;
    if (this.#published) this.#clear('grant_denied');
    this.link.send({t:'inventory',instance:this.#instance,agents});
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
      this.#catalogWindow = undefined;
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
        const {hostFilter,workspaceFilter,query,page} = remoteQuery;
        const delta = !hostFilter && !workspaceFilter && !query && !page;
        const previous = this.#catalogWindow;
        const body = delta ? {...remoteQuery,delta,base:previous?.tag} : remoteQuery;
        const result = await this.channel.request('catalog',{body});
        if (epoch!==this.#linkEpoch) return;
        if (result.patch) {
          if (!previous || previous.tag!==result.base || !Array.isArray(result.patch) ||
              result.patch.length>512) throw lanError('stale_cursor');
          result.sessions = result.patch.map(item=>{
            if (typeof item!=='number') return item;
            if (!Number.isInteger(item) || !previous.sessions[item]) throw lanError('stale_cursor');
            return previous.sessions[item];
          });
        }
        if (delta && typeof result.tag==='string' && Array.isArray(result.sessions) &&
            result.sessions.length<=512) this.#catalogWindow = {tag:result.tag,sessions:result.sessions};
        return result;
      } catch (error) {
        if (epoch===this.#linkEpoch) this.#catalogWindow = undefined;
        if (onlyRemote) throw error;
      }
    };
    const [data,rows] = await Promise.all([local,read()]);
    // A local scan can outlive a disconnect and reconnect to the same
    // grants. A matching workspace list cannot validate old bindings.
    if (epoch !== this.#linkEpoch) return data;
    const other = this.index.catalog(remoteQuery,this.index.online ? rows : undefined);
    if (this.preview && !this.index.online && !query.page) {
      const matches=row=>(!remoteQuery.hostFilter || row.host===remoteQuery.hostFilter) &&
        (!query.workspaceFilter || row.workspaceId===query.workspaceFilter);
      const needle=(query.query??'').toLowerCase();
      other.sessions=this.preview.sessions.filter(row=>matches(row) && row.title.toLowerCase().includes(needle))
        .map(row=>({...this.index.project(row,true),dial:true}));
      other.workspaces=this.preview.spaces.filter(matches).map(row=>this.index.project(row,true));
    }
    Object.assign(data.hosts,other.hosts);
    data.workspaces.push(...other.workspaces);
    data.sessions.push(...other.sessions);
    return data;
  }

  async #watch({stream,key},visible) {
    if (this.index.online) await this.channel.request('subscribe',{key,stream,body:{visible}});
  }

  unwatch(id) {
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
      if (visible && previous) this.unwatch(id);
      return;
    }
    if (!visible) {
      // Removing a pairing can reach the service before the browser hides
      // its old view. Teardown must never touch a newer subscription.
      if (previous && this.index.prefix + previous.key === binding_id) this.unwatch(id);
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
      const file = await this.desktop.readFile(id);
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
    const previous=op==='snapshot' && stream ? client.window : undefined;
    if (op==='snapshot') body={...body,allowRowsDelta:!!previous && body.rowsTag===previous.tag};
    const requestId = body.requestId;
    try {
      const generation = this.desktop.history.generation;
      const data = await this.channel.request(op,{key,body,stream});
      if (op === 'history' && (!body.viewId || body.viewId !== view())) throw lanError('stale_cursor');
      if (op === 'exchange') return {...data,request_id:body.request_id};
      for (const field of ['snapshot','session']) {
        if (!data[field]) continue;
        const source=data[field];
        const delta=source.rowsDelta;
        if (delta) {
          if (!body.allowRowsDelta || !previous || previous.tag!==delta.base || previous.view!==source.viewId ||
              !Array.isArray(delta.items) || delta.items.length>2048) throw lanError('stale_cursor');
          source.rows=delta.items.map(item=>{
            const row=Number.isInteger(item)?previous.rows[item]:item;
            if (!row || typeof row!=='object' || Array.isArray(row)) throw lanError('stale_cursor');
            return row;
          });
          delete source.rowsDelta;
        }
        const row = this.index.project(source);
        if (!row.key || row.key !== row.bindingId ||
            (binding && op !== 'fork' && row.key !== binding)) throw lanError('grant_denied');
        if (op==='snapshot' && stream && this.#clients.get(clientId)===client && Array.isArray(row.rows)) {
          client.window=row.rowsTag && Buffer.byteLength(JSON.stringify(row.rows))<=4*1024*1024 ?
            {tag:row.rowsTag,view:row.viewId,rows:row.rows}:undefined;
        }
        if (typeof row.viewId === 'string' && row.viewId.length <= 256) {
          const views = this.#historyViews.get(reader) ?? new Map();
          // Match the session hub's bounded set of open bindings.
          views.delete(row.key);
          if (views.size >= 16) views.delete(views.keys().next().value);
          views.set(row.key,row.viewId);
          this.#historyViews.set(reader,views);
        }
        try {
          const original=data[field];
          this.desktop.history.remember(this.index.scope,this.id,original,generation,
            this.index.sources(original.shareId).map(s=>s.scope));
        } catch { /* A cache failure must never turn a successful command into a retry. */ }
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

  close(forget) {
    clearImmediate(this.refresh);
    this.visible = false;
    this.detached();
    if (forget) {
      for (const source of this.index.sources()) this.desktop.history.retain(source.scope,new Set());
      this.desktop.history.retain(this.index.scope,new Set());
      this.remote = null;
      this.index.prune();
    }

  }
}
