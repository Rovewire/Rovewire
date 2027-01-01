import {association,combinePolicy,combineRoster,initialGroups,member,members,neighbours,newGroup,policy,roster,shares,ticketIndex,uuid} from './lan-networks.mjs';
import {compactSummary,decodeSummary,expandSummary,summaryFor} from './lan-summary.mjs';
import { randomUUID } from 'node:crypto';
import { deviceInfo, deviceProfile, isPort, lanError, matchesProof, newInvite, proof, reconnect, verifyPresence } from './lan-trust.mjs';
import { discoverLan, lanInterfaces, onLink } from './lan-discovery.mjs';
import { openLanWire } from './lan-wire.mjs';

const pendingError = new Set(['invalid_code','code_expired','rate_limited','denied','invite_closed','pairing_busy']);
const limit = (fn, ms) => setTimeout(fn,ms).unref();

// The transport authenticates the peer key. A dialer's direction never
// confers permission. Each side chooses its own settings per network.
export class LanPairing {
  #links = new Map();
  #workers = new Map();
  #found = new Map();
  #flows = new Map();
  #revision = randomUUID();
  slots = new Map();
  stoppingTasks = new Map();
  #epoch = 0;
  #lastSummary;

  constructor({gateway, root, host = '0.0.0.0', discoveryPort, profile = deviceProfile(root),
    workspaces, changed, receive, detached, now = Date.now, wireFactory = openLanWire, discovery = discoverLan}) {
    Object.assign(this, {gateway,root,host,discoveryPort,profile,workspaces,changed,receive,detached,now,wireFactory,discovery});
    this.groups = initialGroups(profile);
    this.#sync();
    this.heartbeat = setInterval(()=>this.#pulse(true),5000).unref();
  }

  get local() { return this.profile.local; }
  get group() { return this.groups[0]; }
  get peer() { return this.peers()[0] ?? null; }
  get connected() { return [...this.slots.values()].some(s=>s.active); }
  get settings() { return this.group?.settings ?? policy(); }
  get revision() { return this.#revision; }
  invalidateViews() { this.#revision = randomUUID(); }

  offered() {
    const {control,serve,mode,register,workspaces} = this.settings;
    const active = mode === 'all' ? shares(this.workspaces()) : workspaces;
    // Retain opaque grant IDs to distinguish a temporary pause from
    // withdrawal. No new project names are disclosed during a pause.
    return {control,serve,mode,register:serve && register,
      workspaces:serve ? active : active.map(({id})=>({id,name:'已隐藏'}))};
  }

  peers(group=this.group) {
    if (!group) return [];
    const index=ticketIndex(group);
    const shared=group.settings.mode==='all' ? this.workspaces() : group.settings.workspaces;
    return members(group,this.local).map(m=>{
      const saved = group.links[m.id] ?? {};
      const role = saved.role ?? 'controller';
      const remote = saved.remote ?? {serve:false,control:false,workspaces:[]};
      return {...deviceInfo(m),...saved,role,remote,association:association(group,this.local,m.id,index),
        workspaces:role === 'host' ? shared : remote.workspaces};
    });
  }

  #sync(paired) {
    const peers = this.peers();
    const current=new Map(peers.map(p=>[p.id,p.association]));
    for (const [id,s] of this.slots) {
      if (current.get(id)===s.association) continue;
      this.slots.delete(id);
      this.#drop(s);
    }
    for (const p of peers) {
      if (this.slots.has(p.id)) continue;
      const s = {id:p.id,association:p.association,state:{state:p.paused?'paused':'disconnected'}};
      s.retry = reconnect({dial:()=>this.#resume(s),change:state=>this.#change(s,state),now:this.now});
      this.slots.set(p.id,s);
      if (paired && p.id !== paired && !p.paused) queueMicrotask(()=>this.#background(s));
    }
  }

  #save(groups,paired,revise=true) {
    // Remember obsolete associations only for authenticated removal and
    // merge notices. They never grant access to a new network's RPCs.
    const next = groups[0];
    if (next && revise && next.members!==this.group?.members) {
      const present=new Set(next.members.map(m=>m.id));
      for (const old of this.groups.filter(g=>g.origins.every(id=>next.origins.includes(id)))) {
        for (const p of this.peers(old)) {
          if (!present.has(p.id)) {
            next.retired = {...next.retired,[p.id]:p.association};
            continue;
          }
          if (old.id===next.id) continue;
          const link = next.links[p.id] ?? {};
          const prior = [...new Set([...(link.prior ?? []),...(p.prior ?? []),p.association])];
          const sources={...link.sources,...p.sources,[p.association]:{
            label:old.name+' · '+old.id.slice(0,8),grants:p.remote.workspaces.map(w=>w.id),
          }};
          // Old grants only identify private local records to recheck. A
          // new connection must explicitly establish the current grant.
          next.links = {...next.links,[p.id]:{...link,remote:undefined,prior,sources,
            paused:p.paused || link.paused || false}};
        }
      }
    }
    const primary = groups.length ? this.peers(groups[0])[0] ?? null : null;
    if (this.profile.saveNetworks) this.profile.saveNetworks(groups,primary);
    else this.profile.save(primary);
    if (this.group?.id!==next?.id) this.#lastSummary=undefined;
    this.groups = groups;
    if (revise) this.#revision = randomUUID();
    this.#sync(paired);
  }

  #patch(id,patch,revise=false) {
    const g = this.group;
    this.#save([{...g,links:{...g.links,[id]:{...g.links[id],...patch}}},...this.groups.slice(1)],null,revise);
  }

  start() {
    if (!this.groups.length && this.profile.peer) {
      this.groups = initialGroups(this.profile);
      this.#sync();
    }
    if (this.groups.length && !this.profile.networks && this.profile.saveNetworks) this.#save(this.groups);
    if (this.group) for (const id of neighbours(this.group,this.local)) this.#start(this.slots.get(id));
  }

  #background(s) {
    if (this.group && neighbours(this.group,this.local).has(s.id)) this.#start(s);
  }

  #start(s) {
    if (this.slots.get(s.id)!==s || this.stopping || s.active ||
        ['connecting','retrying','paused'].includes(s.state.state)) return;
    this.#change(s,{state:'connecting'});
    s.retry.start(true);
  }

  status() {
    if (this.stoppingTasks.size && this.localTasks) {
      const running=this.localTasks();
      for (const id of this.stoppingTasks.keys()) if (!running.some(t=>t.attemptId===id)) this.stoppingTasks.delete(id);
    }
    const revision = this.#revision;
    const peers = this.peers().map(p=>{
      const s = this.slots.get(p.id);
      const canControl = this.settings.control === true && p.remote.serve === true;
      return {...deviceInfo(p),role:p.role,workspaces:p.role==='host' || canControl ? p.workspaces : [],
        remoteWorkspaces:canControl ? p.remote.workspaces : [],canControl,
        canRegister:this.settings.control === true && p.remote.serve === true && p.remote.register === true,
        revision,...s.state,available:s.available===true,...(s.state.state === 'exhausted' && {listening:Boolean(this.wire && this.discoverySocket)})};
    });
    return {local:this.local,revision,peers,...(peers.length && {peer:peers[0]}),
      networks:this.groups.map(g=>({id:g.id,name:g.name,origins:g.origins,count:members(g,this.local).length+1})),
      stoppingTasks:[...this.stoppingTasks.values()],permissions:this.settings};
  }

  #change(s,state) {
    s.state = state;
    this.#maintainListener();
    this.changed();
  }

  #maintainListener() {
    clearTimeout(this.reopen);
    if (this.stopping || !this.peer || (this.wire && this.discoverySocket)) return;
    this.reopen = limit(async () => {
      try {
        if (this.wire) await this.#listen(this.wire);
        else await this.#ensure();
        this.changed();
      } catch { /* The listener is independent of outgoing retries. */ }
      this.#maintainListener();
    },5000);
  }

  async #ensure() {
    if (this.stopping) throw lanError('disconnected');
    if (!this.opening) this.opening = this.#open().catch(error => {
      this.opening = null;
      throw error;
    });
    await this.opening;
    if (this.stopping || !this.wire) throw lanError('disconnected');
  }

  async #open() {
    const {host, gateway, root, profile} = this;
    const wire = await this.wireFactory({
      host, gateway, root, profile, port:0,
      track:(shutdown,closed) => {
        this.#workers.set(shutdown,closed);
        closed.then(() => this.#workers.delete(shutdown));
      },
      opened:info => this.#register(info,false),
      message:(link,data) => this.#message(link,data),
      closed:link => this.#closed(link),
      lost:() => {
        if (this.wire !== wire) return;
        this.wire = this.opening = null;
        this.discoverySocket?.close();
        this.discoverySocket = null;
        for (const key of this.#links.keys()) this.#closed(key);
        if (this.client) {
          this.#endInteraction();
          this.error = 'peer_unavailable';
        }
        this.#maintainListener();
        if (!this.stopping) this.changed();
      },
    });
    if (this.stopping) { wire.shutdown(); return; }
    this.wire = wire;
    if (!this.peer && !this.client) return this.#idle();
    await this.#listen(wire);
  }

  async #listen(wire) {
    try {
      const socket = await this.discovery({
        host:this.host, port:this.discoveryPort, self:{...this.local, port:wire.port},
        offer:() => this.#currentInvite(), paired:id => this.slots.has(id) || this.group?.retired?.[id] ? {id} : null,
        received:info => {
          if (!info.token) this.slots.get(info.id)?.locator?.(info);
          else if (this.browsing && (this.#found.size < 64 || this.#found.has(info.id))) {
            this.#found.set(info.id,{...info,seen:this.now()});
          }
        },
        failed:() => {
          if (this.discoverySocket !== socket) return;
          this.discoverySocket = null;
          socket.close();
          this.error = 'discovery_unavailable';
          this.#maintainListener();
          this.changed();
        },
      });
      if (this.wire === wire && !this.stopping) this.discoverySocket = socket;
      else socket.close();
    } catch {
      if (this.wire !== wire) return;
      this.error = 'discovery_unavailable';
      this.#maintainListener();
    }
  }

  #currentInvite() {
    if (this.invitation?.expiresAt > this.now()) return this.invitation;
  }

  #rotate() {
    const old = this.pending;
    this.pending = null;
    if (old) this.#refuse(old, 'code_expired');
    clearTimeout(this.rotation);
    const invitation = this.invitation = newInvite(this.now());
    this.rotation = limit(() => this.#rotate(), invitation.expiresAt - this.now());
    const text = JSON.stringify({version:1, id:this.local.id, token:invitation.token, code:invitation.code});
    invitation.render = this.wire.qr(text).then(rows => { invitation.qr = rows; }, () => {
      if (this.invitation === invitation) this.error = 'peer_unavailable';
    });
  }

  #browse() {
    clearTimeout(this.browseTimer);
    if (!this.browsing || this.stopping) return;
    try {
      if (!this.discoverySocket) throw lanError('discovery_unavailable');
      this.discoverySocket.browse();
      if (this.error === 'discovery_unavailable') this.error = undefined;
    } catch { this.error = 'discovery_unavailable'; }
    this.browseTimer = limit(() => this.#browse(), 2000);
  }

  #endInteraction() {
    this.#epoch++;
    clearTimeout(this.browseTimer);
    clearTimeout(this.rotation);
    this.browsing = false;
    this.invitation = this.pending = this.joining = this.client = this.error = null;
    this.#found.clear();
  }

  cancel(client) {
    this.#flows.delete(client);
    this.#cancel(client);
  }

  #cancel(client) {
    if (client !== this.client) return;
    const pending = this.pending, joining = this.joining;
    this.#endInteraction();
    if (pending) this.#refuse(pending,'invite_closed');
    if (joining?.link != null) this.wire?.close(joining.link);
    if (!this.peer) this.#idle();
  }

  #idle() {
    if (this.peer || this.client || !this.wire) return;
    const wire = this.wire;
    this.wire = this.opening = null;
    this.discoverySocket?.close();
    this.discoverySocket = null;
    for (const key of this.#links.keys()) this.#closed(key);
    wire.shutdown();
  }

  // Remember closed flows until the client leaves. An HTTP cancel may
  // overtake its own start, or arrive after the next visit has started.
  #selectFlow(client, action, flow) {
    if (!Number.isSafeInteger(flow) || flow < 1) throw lanError('invalid_request');
    const last = this.#flows.get(client) ?? 0;
    if (action === 'cancel') {
      if (flow >= last) {
        this.#flows.set(client,flow);
        this.#cancel(client);
      }
      return;
    }
    if ((this.client && this.client !== client)) throw lanError('pairing_busy');
    if (flow < last || (flow === last && !this.client) || (action === 'join' && flow !== last)) {
      throw lanError('invite_closed');
    }
    if (flow > last) {
      this.#cancel(client);
      this.#flows.set(client,flow);
    }
    this.client = client;
  }

  async action(input, client) {
    const {action, flow} = input;
    if (!client || this.stopping) throw lanError('invalid_request');
    if (action==='tasks') return {tasks:this.localTasks?.() ?? []};
    if (['storage','clear','recent','registerWorkspace','direct'].includes(action) && this.localAction) return this.localAction(input);
    const target = this.slots.get(input.id ?? (this.slots.size===1 ? this.peer?.id : ''));
    if (['grants','permissions','danger','switch','merge','retry','disconnect','unpair'].includes(action)
        && (!this.group || input.revision !== this.#revision)) throw lanError('stale_revision');
    if (['invite','discover','join','cancel'].includes(action)) {
      this.#selectFlow(client,action,flow);
      if (action === 'cancel') return this.status();
      const epoch = this.#epoch;
      try { await this.#ensure(); }
      catch (error) {
        if (this.client === client && epoch === this.#epoch) this.#cancel(client);
        throw error;
      }
      if (epoch !== this.#epoch || this.client !== client) throw lanError('invite_closed');
      if (action === 'invite') {
        if (this.browsing || this.joining) throw lanError('pairing_busy');
        if (!this.#currentInvite()) this.#rotate();
        await this.invitation.render;
        if (epoch !== this.#epoch) throw lanError('invite_closed');
      } else if (action === 'discover') {
        if (this.invitation) throw lanError('pairing_busy');
        this.browsing = true;
        this.#browse();
      } else await this.#join(input,epoch);
    } else if (action === 'accept' || action === 'deny') {
      const entry = this.pending;
      if (this.client !== client || !this.#currentInvite()) throw lanError('code_expired');
      if (!entry || entry.id !== input.id || entry.approvalId !== input.approvalId) throw lanError('stale_revision');
      if (action === 'deny') {
        this.pending = null;
        this.#refuse(entry,'denied');
        this.#rotate();
      } else {
        const group = this.group ?? newGroup(this.local,entry.networkId);
        if (group.id !== entry.networkId || member(group,entry.id) || entry.review && !entry.confirmed) {
          throw lanError('stale_revision');
        }
        const settings = input.permissions ? policy(input.permissions,this.workspaces(),group.settings)
          : this.peer ? group.settings : policy(input,this.workspaces());
        const ticket = randomUUID();
        let next = {...group,settings,members:[...group.members,{...entry.device,ticket}]};
        if (entry.merge) {
          if (!input.merge || input.merge !== entry.merge.id) throw lanError('stale_revision');
          next = combineRoster(group,entry.merge);
          next.settings = settings;
        }
        if (!entry.review) this.wire.allow(entry.link);
        this.#enroll(next,entry,'host');
        this.#send(entry,{t:'approved',association:this.slots.get(entry.id).association,
          workspaces:this.offered().workspaces,group:roster(next),name:group.name,offer:this.offered()});
        this.#activate(entry);
      }
    } else if (action === 'confirm') {
      const entry = this.joining;
      if (this.client!==client || !entry?.review || entry.expected!==null || entry.confirmed ||
          input.id!==entry.id || input.networkId!==entry.networkId) throw lanError('stale_revision');
      entry.settings = policy(input.permissions,this.workspaces());
      entry.merge = input.merge && this.group && this.group.id !== entry.networkId ? roster(this.group) : null;
      this.#send(entry,{t:'confirm',networkId:entry.networkId,merge:entry.merge});
      entry.confirmed = true;
    } else if (action === 'permissions' || action === 'danger' || action === 'grants' && this.peer?.role === 'host') {
      let settings;
      if (action === 'danger') {
        if (this.settings.mode !== 'all' || typeof input.register !== 'boolean') throw lanError('grant_denied');
        settings = {...this.settings,register:input.register};
      } else settings = policy(input,this.workspaces(),this.settings);
      this.#save([{...this.group,settings},...this.groups.slice(1)]);
      this.publishSettings();
      this.changed();
    } else if (action === 'switch' || action === 'merge') {
      const other = this.groups.find(g=>g.id===input.networkId && g!==this.group);
      if (!other) throw lanError('stale_revision');
      const rest = this.groups.filter(g=>g!==other);
      if (action === 'switch') {
        const tasks = this.localTasks?.() ?? [];
        if (input.stop && !Array.isArray(input.stop)) throw lanError('invalid_request');
        const selected = (input.stop??[]).map(stop=>{
          const task = tasks.find(t=>t.key===stop.key && t.attemptId===stop.attemptId && t.canStop);
          if (!task) throw lanError('stale_revision');
          return task;
        });
        this.#cancel(this.client);
        this.#offline();
        this.#save([other,...rest]);
        for (const task of new Set(selected)) {
          this.stoppingTasks.set(task.attemptId,task);
          Promise.resolve().then(()=>this.stopTask(task)).then(()=>{
            if (!this.localTasks().some(t=>t.attemptId===task.attemptId)) this.stoppingTasks.delete(task.attemptId);
            this.changed();
          },()=>this.changed());
        }
      } else {
        const merged = combineRoster(this.group,other);
        merged.settings = combinePolicy(this.settings,other.settings);
        this.#merge(merged);
      }
      this.start();
      this.changed();
    } else if (action === 'retry' && target) {
      if (target.state.state==='paused') {
        this.#patch(target.id,{paused:false});
        target.state = {state:'disconnected'};
      }
      this.#start(target);
    } else if (action === 'disconnect' && target) {
      this.#patch(target.id,{paused:true});
      this.#drop(target,{t:'bye'});
      this.#change(target,{state:'paused'});
    } else if (action === 'unpair' && target) {
      const g = this.group;
      const removed = [...g.removed,...g.members.filter(m=>m.id===target.id).map(m=>m.ticket)];
      const next = {...g,...roster({...g,removed}),links:{...g.links}};
      delete next.links[target.id];
      this.#drop(target,{t:'bye',forget:true});
      this.#save([next,...this.groups.slice(1)]);
      this.#broadcast({t:'members',group:roster(next)});
      this.changed();
    } else if (action !== 'inspect') throw lanError('invalid_request');
    else if (flow !== undefined && !this.peer && (this.client !== client || this.#flows.get(client) !== flow)) {
      throw lanError('invite_closed');
    }
    return this.#inspect(client);
  }

  #inspect(client) {
    const status = this.status();
    if (this.client && this.client !== client) return status;
    if (this.invitation && !this.#currentInvite()) this.#rotate();
    if (this.invitation?.qr) {
      const {code, expiresAt, qr} = this.invitation;
      status.invite = {code,expiresAt,qr};
    }
    if (this.browsing) {
      for (const [key,item] of this.#found) if (this.now()-item.seen > 7000) this.#found.delete(key);
      status.discovered = Array.from(this.#found.values(), deviceInfo);
    }
    if (this.pending && (!this.pending.review || this.pending.confirmed)) {
      status.pending = {...this.pending.device,approvalId:this.pending.approvalId,networkId:this.pending.networkId,
        merge:this.pending.merge?.id};
    }
    if (this.joining) {
      const e = this.joining;
      status.joining = {...e.device,...(e.review && !e.confirmed && e.networkId && {networkId:e.networkId,nameOfNetwork:e.networkName})};
    }
    status.workspaces = this.workspaces();
    if (this.client && this.error) status.error = this.error;
    return status;
  }

  #register(info, outgoing) {
    const {link, ip, id} = info;
    if (this.stopping || !this.wire || id === this.local.id || this.#links.size >= 8 ||
        !onLink(ip,lanInterfaces(this.host)) || this.slots.get(id)?.state.state === 'paused' ||
        (!outgoing && !this.slots.has(id) && !this.group?.retired?.[id] && !this.#currentInvite())) {
      this.wire?.close(link);
      return;
    }
    const entry = {link, ip, id, outgoing, timer:limit(() => this.wire?.close(link),10_000)};
    this.#links.set(link,entry);
    return entry;
  }

  #send(entry, data) { this.wire.send(entry.link,data); }
  #finish(entry, message) {
    const wire = this.wire;
    entry.ending = true;
    clearTimeout(entry.timer);
    try {
      wire.send(entry.link,message);
      entry.timer = limit(() => wire.close(entry.link),1500);
    } catch {
      // Transport backpressure must not undo a local disconnect.
      wire.close(entry.link);
    }
  }

  #refuse(entry, code) { this.#finish(entry,{t:'reject',code}); }

  async #join({id,code,review},epoch) {
    if (this.joining || !this.browsing || this.invitation) throw lanError('pairing_busy');
    const info = this.#found.get(id);
    if (!info || this.now()-info.seen > 7000) throw lanError('peer_unavailable');
    const request = randomUUID();
    const verify = side => proof(code,id,this.local.id,info.token,request,side);
    const hello = {t:'pair',review:review===true, token:info.token, request, device:this.local, port:this.wire.port, proof:verify('controller')};
    const joining = this.joining = {device:deviceInfo(info)};
    this.error = null;
    try {
      const channel = this.wire;
      const opened = await channel.dial(info);
      if (epoch !== this.#epoch || this.joining !== joining || opened.id !== id || this.wire !== channel) {
        channel.close(opened.link);
        throw lanError('invite_closed');
      }
      const entry = this.#register(opened,true);
      if (!entry) throw lanError('peer_unavailable');
      Object.assign(entry, {device:joining.device,review:review===true, port:info.port, expected:verify('host')});
      this.joining = entry;
      this.#send(entry,hello);
    } catch (error) {
      if (this.joining === joining) this.joining = null;
      throw error;
    }
  }

  #incomingPair(entry, data) {
    const invite = this.#currentInvite();
    if (!invite || data.token !== invite.token) return this.#refuse(entry,'code_expired');
    if (this.pending) return this.#refuse(entry,'pairing_busy');
    if (invite.failures >= 5) return this.#refuse(entry,'rate_limited');
    if (data.device?.id !== entry.id || !uuid(data.request) || !isPort(data.port)) throw lanError('invalid_request');
    const check = side => proof(invite.code, this.local.id, entry.id, invite.token, data.request, side);
    if (!matchesProof(check('controller'),data.proof)) {
      invite.failures++;
      return this.#refuse(entry,'invalid_code');
    }
    clearTimeout(entry.timer);
    entry.port = data.port;
    entry.device = deviceInfo(data.device);
    entry.approvalId = randomUUID();
    entry.review = data.review === true;
    entry.networkId = this.group?.id ?? randomUUID();
    this.pending = entry;
    this.#send(entry,{t:'pending', proof:check('host'),networkId:entry.networkId,name:this.group?.name ?? '我的设备'});
    if (entry.review) this.wire.allow(entry.link);
  }

  #enroll(group,entry,role) {
    if (!member(group,this.local.id) || !member(group,entry.id)) throw lanError('grant_denied');
    const joined = this.groups.filter(g=>group.origins.includes(g.id) || g.origins.every(id=>group.origins.includes(id)));
    const rest = this.groups.filter(g=>!joined.includes(g));
    const links = {...group.links,[entry.id]:{role,ip:entry.ip,port:entry.port}};
    if (this.group && group.id!==this.group.id) {
      if (joined.includes(this.group)) this.#broadcast({t:'merge',group:roster(group)});
      else this.#offline();
    }
    this.#save([{...group,links},...rest],entry.id);
    this.#endInteraction();
    this.#broadcast({t:'members',group:roster(group)});
    this.publishSettings();
  }

  #merge(group) {
    const joined = this.groups.filter(g=>g.origins.every(id=>group.origins.includes(id)));
    if (!joined.includes(this.group)) throw lanError('grant_denied');
    for (const g of joined) if (g!==this.group) group.settings = combinePolicy(group.settings,g.settings);
    this.#broadcast({t:'merge',group:roster(group)});
    this.#save([group,...this.groups.filter(g=>!joined.includes(g))]);
    this.changed();
    this.start();
  }

  #offline() {
    this.#pulse(false);
    this.#broadcast({t:'bye'});
  }

  announce(catalog,force=false) {
    if (!this.group || this.slots.size<=3 || !this.profile.signPresence || this.stopping) return;
    const payload=JSON.stringify(summaryFor(this.offered(),catalog));
    if (Buffer.byteLength(payload)>128*1024) return;
    if (!force && this.#lastSummary?.payload===payload) return;
    const frame={t:'directory',network:this.group.id,device:this.local.id,
      ticket:member(this.group,this.local.id).ticket,time:Math.max(this.now(),(this.#lastSummary?.time??0)+1),
      online:true,payload};
    frame.signature=this.profile.signPresence(frame);
    this.#lastSummary=frame;
    this.#relay(frame);
  }

  #directory(frame,entry) {
    const {network,device,ticket,time,signature}=frame;
    const s=this.slots.get(device);
    if (!s || network!==this.group.id || time<=(s.lastDirectory??0) ||
        !this.group.members.some(m=>m.id===device && m.ticket===ticket)) return;
    const payload=expandSummary(frame,s.lastFrame);
    if (payload===undefined && frame.patch!==undefined) {
      if (Number.isSafeInteger(time) && time>0 && time<=this.now()+5000)
        this.#send(entry,{t:'directory-full',device,time});
      return;
    }
    if (typeof payload!=='string'||payload.length>128*1024) return;
    const signed={t:'directory',network,device,ticket,time,payload,online:true,signature};
    if (!verifyPresence(signed,this.now())) return;
    const data=decodeSummary(payload);
    s.lastDirectory=time;
    s.lastFrame=signed;
    this.#relay(signed,entry.id);
    if (s.active || s.state.state==='paused') return;
    if (time>=(s.lastSeen??0)) {
      s.lastSeen=time;
      this.#availability(s,true);
    }
    const same=s.summary?.raw===payload;
    s.summary={...data,raw:payload};
    const remote=this.group.links[device]?.remote;
    if (!remote || remote.serve!==data.serve || JSON.stringify(remote.workspaces)!==JSON.stringify(data.workspaces)) {
      this.#patch(device,{remote:{...remote,serve:data.serve,workspaces:data.workspaces}},true);
      this.changed();
    } else if (!same) this.changed();
  }

  #pulse(online) {
    if (!this.slots.size || !this.group || !this.profile.signPresence || this.stopping) return;
    const now = this.now();
    const frame = {t:'presence',network:this.group.id,device:this.local.id,
      ticket:member(this.group,this.local.id).ticket,time:now,online};
    frame.signature = this.profile.signPresence(frame);
    this.#relay(frame);
    let changed = false;
    for (const s of this.slots.values()) {
      if (s.available && !s.active && now-s.lastSeen>=20000) {
        s.available=false;
        changed=true;
      }
    }
    if (changed) this.changed();
  }

  #relay(frame,from) {
    for (const id of neighbours(this.group,this.local)) {
      const s=this.slots.get(id);
      if (s?.active && !s.active.legacy && id!==from && id!==frame.device) {
        try {
          const entry=s.active;
          if (frame.t!=='directory' || !entry.patches) this.#send(entry,frame);
          else {
            const sent=entry.sent??=new Map();
            this.#send(entry,compactSummary(frame,sent.get(frame.device)));
            sent.delete(frame.device);
            if (sent.size>=16) sent.delete(sent.keys().next().value);
            sent.set(frame.device,frame);
          }
        } catch { /* A later update can reach the neighbour. */ }
      }
    }
  }

  #availability(slot,online) {
    const changed=slot.available!==online;
    slot.available=online;
    // A late joiner can miss the initial directory before its ring links
    // exist. Only the owner can sign a fresh overview under current grants.
    // Reply once on arrival, never on a steady heartbeat or a direct link.
    if (changed && online && !slot.active && slot.state.state!=='paused' && this.settings.serve)
      this.refreshSummary?.(true);
  }

  #presence(frame,from) {
    const s = this.slots.get(frame.device);
    if (!s || frame.network!==this.group.id || frame.time<=s.lastSeen ||
        !this.group.members.some(m=>m.id===frame.device && m.ticket===frame.ticket) ||
        !verifyPresence(frame,this.now())) return;
    const previous = s.available;
    s.lastSeen = frame.time;
    this.#availability(s,frame.online);
    // Forward only the fields covered by the original signature.
    const {network,device,ticket,time,online,signature}=frame;
    this.#relay({t:'presence',network,device,ticket,time,online,signature},from);
    if (previous!==s.available && !s.active) this.changed();
  }

  #broadcast(data) {
    for (const s of this.slots.values()) if (s.active) {
      if (s.active.legacy && data.t!=='bye') continue;
      try { this.#send(s.active,data); } catch { this.wire.close(s.active.link); }
    }
  }

  publishSettings() {
    if (!this.group) return;
    const offer = this.offered();
    const version = JSON.stringify(offer);
    if (this.slots.size>3 && version!==this.offerVersion) {
      this.offerVersion=version;
      this.announce();
      this.refreshSummary?.();
    }
    for (const s of this.slots.values()) if (s.active && s.active.version!==version) {
      try {
        if (s.active.legacy) {
          if (this.group.links[s.id]?.role==='host') {
            this.#send(s.active,{t:'shares',workspaces:offer.serve ? offer.workspaces : []});
          }
        } else this.#send(s.active,{t:'shares',...offer});
        s.active.version = version;
      } catch { this.wire.close(s.active.link); }
    }
  }

  #updateRemote(entry,data) {
    const remote = {workspaces:shares(data.workspaces),serve:data.serve === true,
      control:data.control === true,register:data.register === true && data.mode==='all'};
    const previous = this.group.links[entry.id]?.remote;
    if (JSON.stringify(previous) === JSON.stringify(remote)) return;
    this.#patch(entry.id,{remote},true);
    this.changed();
  }

  #message(link, data) {
    const entry = this.#links.get(link);
    if (!entry || entry.ending || !data || typeof data.t !== 'string') throw lanError('invalid_request');
    const slot = this.slots.get(entry.id);
    if (slot?.active === entry) {
      if (data.t==='presence') return this.#presence(data,entry.id);
      if (data.t==='directory') return this.#directory(data,entry);
      if (data.t==='directory-full') {
        const frame=entry.sent?.get(data.device);
        if (frame && frame.time===data.time && frame.network===this.group.id &&
            this.group.members.some(m=>m.id===frame.device && m.ticket===frame.ticket) &&
            verifyPresence(frame,this.now())) {
          entry.sent.delete(data.device);
          this.#send(entry,frame);
        }
        return;
      }
      if (data.t === 'bye') {
        if (data.forget===true) this.#revoked();
        else {
          this.#drop(slot);
          this.#change(slot,{state:'disconnected'});
        }
        return;
      }
      if (entry.legacy) {
        if (data.t==='shares' && this.group.links[entry.id].role==='controller') {
          return this.#updateRemote(entry,{serve:true,control:false,workspaces:data.workspaces});
        }
        return this.receive(data,entry.id);
      }
      if (data.t === 'shares') return this.#updateRemote(entry,data);
      if (data.t === 'members' || data.t === 'merge') {
        if (data.patches===true) entry.patches=true;
        const incoming = roster(data.group);
        if (!this.group.origins.every(id=>incoming.origins.includes(id)) ||
            data.t === 'members' && incoming.id!==this.group.id) throw lanError('grant_denied');
        const next = combineRoster(this.group,incoming);
        if (!member(next,this.local.id)) return this.#revoked();
        if (next.id!==this.group.id) return this.#merge(next);
        if (JSON.stringify(roster(next)) === JSON.stringify(roster(this.group))) return;
        next.links = Object.fromEntries(Object.entries(next.links).filter(([id])=>member(next,id)));
        this.#save([next,...this.groups.slice(1)],entry.id);
        this.#broadcast({t:'members',group:roster(next)});
        this.changed();
        return;
      }
      return this.receive(data,entry.id);
    }
    if (!entry.outgoing && !entry.device && data.t === 'pair' && !slot) return this.#incomingPair(entry,data);
    if (entry===this.pending && data.t==='confirm' && entry.review && !entry.confirmed &&
        data.networkId===entry.networkId && this.#currentInvite()) {
      entry.merge = data.merge ? roster(data.merge) : null;
      if (entry.merge && (!member(entry.merge,entry.id) || entry.merge.id===entry.networkId)) throw lanError('grant_denied');
      entry.confirmed = true;
      return;
    }
    if (this.joining === entry) {
      if (data.t === 'reject' && pendingError.has(data.code)) {
        this.error = data.code;
        this.joining = null;
        return this.wire.close(link);
      }
      if (data.t === 'pending' && entry.expected && matchesProof(entry.expected,data.proof)) {
        clearTimeout(entry.timer);
        entry.timer = limit(() => this.wire?.close(link),185_000);
        entry.expected = null;
        entry.networkId = data.networkId;
        entry.networkName = data.name;
        this.wire.allow(link);
        return;
      }
      if (data.t === 'approved' && entry.expected === null && uuid(data.association) &&
          (!entry.review || entry.confirmed)) {
        const incoming = roster(data.group);
        if (entry.merge ? !entry.merge.origins.every(id=>incoming.origins.includes(id)) :
            incoming.id!==entry.networkId || this.groups.some(g=>g.id===incoming.id)) throw lanError('grant_denied');
        const group = {...newGroup(this.local),...incoming,settings:entry.settings ?? policy()};
        if (entry.merge) group.settings = combinePolicy(this.settings,group.settings);
        if (association(group,this.local,entry.id)!==data.association) throw lanError('grant_denied');
        this.#enroll(group,entry,'controller');
        this.#updateRemote(entry,data.offer);
        return this.#activate(entry);
      }
    }
    if (slot) return this.#handshake(slot,entry,data);
    if (data.t==='resume' && data.device?.id===entry.id && uuid(data.association) &&
        this.group?.retired?.[entry.id]===data.association) {
      return this.#finish(entry,{t:'removed',association:data.association});
    }
    throw lanError('grant_denied');
  }

  #revoked() {
    this.#cancel(this.client);
    this.#save(this.groups.slice(1));
    this.changed();
    this.start();
  }

  async #locate(peer,s) {
    if (!this.discoverySocket) return peer;
    const lookup = Promise.withResolvers();
    const receive = info => { if (info.id === peer.id) lookup.resolve({...peer,...info}); };
    s.locator = receive;
    const timeout = limit(() => lookup.resolve(peer),650);
    try {
      this.discoverySocket.find(peer.id);
      return await lookup.promise;
    } catch {
      return peer;
    } finally {
      clearTimeout(timeout);
      if (s.locator === receive) s.locator = null;
    }
  }

  async #resume(s) {
    const generation = s.generation;
    const current = () => this.slots.get(s.id)===s && generation===s.generation && !s.active &&
      s.state.state!=='paused' && !this.stopping;
    await this.#ensure();
    if (!current()) return;
    const peer = this.peers().find(p=>p.id===s.id);
    const target = await this.#locate(peer,s);
    if (!current()) return;
    if (!target.ip || !onLink(target.ip,lanInterfaces(this.host))) throw lanError('peer_unavailable');
    const channel = this.wire;
    const opened = await channel.dial(target);
    if (!current() || channel !== this.wire || opened.id!==s.id) {
      channel.close(opened.link);
      if (current()) throw lanError('peer_unavailable');
      return;
    }
    const entry = this.#register(opened,true);
    if (!entry) throw lanError('peer_unavailable');
    const wait = entry.wait = Promise.withResolvers();
    channel.allow(entry.link);
    this.#send(entry,{t:'resume',deviceNetwork:true,association:s.association,prior:peer.prior,port:channel.port,device:this.local});
    await wait.promise;
  }

  #handshake(s,entry,data) {
    if (s.state.state==='paused') throw lanError('grant_denied');
    if (entry.outgoing && data.t==='removed' && data.association===s.association) return this.#revoked();
    const prior = this.group.links[s.id]?.prior ?? [];
    if (data.t==='upgrade' && data.association===s.association && (entry.outgoing || entry.upgrading)) {
      const migrated = roster(data.group);
      if (!this.group.origins.every(id=>migrated.origins.includes(id)) || migrated.id===this.group.id ||
          !member(migrated,s.id)) throw lanError('grant_denied');
      const merged = combineRoster(this.group,migrated);
      if (!member(merged,this.local.id)) return this.#revoked();
      return this.#merge(merged);
    }
    if (!entry.outgoing && data.t==='resume' && data.device?.id===s.id && data.association!==s.association) {
      if (prior.includes(data.association)) {
        this.wire.allow(entry.link);
        return this.#finish(entry,{t:'upgrade',group:roster(this.group),association:data.association});
      }
      if (Array.isArray(data.prior) && data.prior.includes(s.association)) {
        this.wire.allow(entry.link);
        entry.upgrading = true;
        return this.#send(entry,{t:'needUpgrade',association:s.association});
      }
    }
    if (entry.outgoing && data.t==='needUpgrade' && prior.includes(data.association)) {
      return this.#finish(entry,{t:'upgrade',group:roster(this.group),association:data.association});
    }
    if (data.device?.id !== s.id || data.association !== s.association ||
        !isPort(data.port) || data.t !== (entry.outgoing ? 'resumed' : 'resume')) throw lanError('grant_denied');
    // Only an already paired two-device association can speak the old
    // protocol. Its original direction remains authoritative until both
    // sides advertise device networks. No release number is involved.
    entry.legacy = data.deviceNetwork!==true && this.group.links[s.id]?.legacy===true &&
      s.association===this.group.id;
    entry.device = deviceInfo(data.device);
    entry.port = data.port;
    if (!entry.outgoing) {
      this.wire.allow(entry.link);
      this.#send(entry,{t:'resumed',deviceNetwork:true,association:s.association,port:this.wire.port,device:this.local});
    }
    this.#activate(entry);
  }

  #activate(entry) {
    const s = this.slots.get(entry.id);
    if (s.active) {
      const preferred = this.local.id < entry.id;
      if (s.active.outgoing === preferred || entry.outgoing !== preferred) return this.wire.close(entry.link);
    }
    const previous = s.active;
    s.retry.stop();
    clearTimeout(entry.timer);
    const link = this.group.links[s.id];
    if (link?.ip!==entry.ip || link?.port!==entry.port) this.#patch(s.id,{ip:entry.ip,port:entry.port});
    s.active = entry;
    entry.wait?.resolve();
    if (previous) { this.detached(s.id); this.wire.close(previous.link); }
    s.summary=undefined;
    if (!entry.legacy) this.#send(entry,{t:'members',patches:true,group:roster(this.group)});
    this.publishSettings();
    this.#change(s,{state:'connected'});
    if (!entry.legacy && this.slots.size>3) {
      if (!this.settings.serve) this.announce(undefined,true);
      else this.refreshSummary?.(true);
    }
  }

  #closed(link) {
    const entry = this.#links.get(link);
    if (!entry) return;
    this.#links.delete(link);
    clearTimeout(entry.timer);
    entry.wait?.reject(lanError('disconnected'));
    if (this.pending === entry) this.pending = null;
    if (this.joining === entry) { this.joining = null; this.error = 'peer_unavailable'; }
    const s = this.slots.get(entry.id);
    if (entry !== s?.active) {
      if (entry.ending && !this.peer && !this.client) this.#idle();
      return;
    }
    s.active = null;
    this.detached(s.id);
    if (!this.stopping) s.retry.start(false);
  }

  #drop(s,goodbye) {
    s.retry.stop();
    s.generation = randomUUID();
    const active = s.active;
    s.active = null;
    this.detached(s.id);
    for (const entry of this.#links.values()) if (entry.id===s.id && !entry.ending) {
      if (entry===active && goodbye) this.#finish(entry,goodbye);
      else this.wire?.close(entry.link);
    }
  }

  send(data,id) {
    const s = this.slots.get(id ?? (this.slots.size===1 ? this.peer?.id : ''));
    if (!s?.active) throw lanError('disconnected');
    this.#send(s.active,data);
  }

  stop() {
    clearInterval(this.heartbeat);
    this.stopping = true;
    clearTimeout(this.reopen);
    for (const s of this.slots.values()) s.retry.stop();
    this.#endInteraction();
    this.#idleAfterStop();
    for (const shutdown of this.#workers.keys()) shutdown();
    return Promise.all(this.#workers.values());
  }

  #idleAfterStop() {
    this.discoverySocket?.close();
    this.wire?.shutdown();
    for (const link of this.#links.keys()) this.#closed(link);
  }
}
