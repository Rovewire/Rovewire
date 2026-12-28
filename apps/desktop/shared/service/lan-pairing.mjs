import { randomUUID } from 'node:crypto';
import { deviceInfo, deviceProfile, isPort, lanError, matchesProof, newInvite, proof, reconnect } from './lan-trust.mjs';
import { discoverLan, lanInterfaces, onLink } from './lan-discovery.mjs';
import { openLanWire } from './lan-wire.mjs';

const pendingError = new Set(['invalid_code','code_expired','rate_limited','denied','invite_closed','pairing_busy']);
const uuid = value => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
const limit = (fn, ms) => setTimeout(fn,ms).unref();

function shares(rows) {
  if (!Array.isArray(rows) || rows.length > 256) throw lanError('invalid_request');
  return rows.map(({id,name}) => {
    if (typeof id !== 'string' || !id || id.length > 128 ||
        typeof name !== 'string' || !name || name.length > 512) throw lanError('invalid_request');
    return {id,name};
  });
}

function selection(ids, choices) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw lanError('invalid_request');
  const rows = shares(choices.filter(row => ids.includes(row.id)));
  if (rows.length !== ids.length) throw lanError('workspace_unavailable');
  return rows;
}

// The transport authenticates the peer key. A dialer's direction never
// confers permission: the persistent role was chosen during initial consent.
export class LanPairing {
  #links = new Map();
  #workers = new Map();
  #found = new Map();
  #flows = new Map();
  #revision = randomUUID();
  #state = {state:'disconnected'};
  #epoch = 0;

  constructor({gateway, root, host = '0.0.0.0', discoveryPort, profile = deviceProfile(root),
    workspaces, changed, receive, detached, now = Date.now, wireFactory = openLanWire, discovery = discoverLan}) {
    Object.assign(this, {gateway,root,host,discoveryPort,profile,workspaces,changed,receive,detached,now,wireFactory,discovery});
    if (profile.peer) {
      const p = profile.peer;
      deviceInfo(p);
      shares(p.workspaces);
      if (!['controller','host'].includes(p.role) || !uuid(p.association) || p.id === profile.local.id ||
          !isPort(p.port)) throw lanError('invalid_identity');
    }
    this.retry = reconnect({dial:() => this.#resume(), change:state => this.#change(state), now});
  }

  get peer() { return this.profile.peer; }
  get local() { return this.profile.local; }
  get connected() { return Boolean(this.active); }
  start() {
    if (!this.peer || this.stopping || this.active || ['connecting','retrying'].includes(this.#state.state)) return;
    this.#change({state:'connecting'});
    this.retry.start(true);
  }

  status() {
    const p = this.peer;
    return {local:this.local, ...(p && {peer:{...deviceInfo(p), role:p.role, workspaces:p.workspaces,
      revision:this.#revision, ...this.#state,
      ...(this.#state.state === 'exhausted' && {listening:Boolean(this.wire && this.discoverySocket)})}})};
  }

  #change(state) {
    this.#state = state;
    this.#maintainListener();
    this.changed();
  }

  // Losing the local endpoint must not spend another outgoing retry or
  // disable incoming recovery after the last one. A manual pause is final.
  #maintainListener() {
    clearTimeout(this.reopen);
    if (this.stopping || !this.peer || this.#state.state === 'paused' ||
        (this.wire && this.discoverySocket)) return;
    if (!this.wire && !['exhausted','disconnected'].includes(this.#state.state)) return;
    this.reopen = limit(async () => {
      try {
        if (this.wire) await this.#listen(this.wire);
        else await this.#ensure();
        if (this.#state.state === 'exhausted' && this.discoverySocket) this.changed();
      } catch { /* The passive listener is independent of active dialing. */ }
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
        if (!this.peer && this.client) {
          this.#endInteraction();
          this.error = 'peer_unavailable';
        }
        this.#maintainListener();
        if (!this.stopping && this.#state.state === 'exhausted') this.changed();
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
        offer:() => this.#currentInvite(), paired:() => this.peer,
        received:info => {
          if (this.peer) this.locator?.(info);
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
          if (this.#state.state === 'exhausted') this.changed();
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
    if (this.invitation?.expiresAt > this.now() && !this.peer) return this.invitation;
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
    if (!this.browsing || this.peer || this.stopping) return;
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
    if (this.peer || (this.client && this.client !== client)) throw lanError('pairing_busy');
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
    if (['grants','retry','disconnect','unpair'].includes(action) &&
        (!this.peer || input.revision !== this.#revision)) throw lanError('stale_revision');
    if (['invite','discover','join','cancel'].includes(action)) {
      this.#selectFlow(client,action,flow);
      if (action === 'cancel') return this.status();
      const epoch = this.#epoch;
      try { await this.#ensure(); }
      catch (error) {
        if (this.client === client && epoch === this.#epoch) this.#cancel(client);
        throw error;
      }
      if (this.peer || epoch !== this.#epoch || this.client !== client) throw lanError('invite_closed');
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
        const workspaces = selection(input.workspaces, this.workspaces());
        const association = randomUUID();
        this.#remember(entry,'host',association,workspaces);
        this.wire.allow(entry.link);
        this.#send(entry,{t:'approved',association,workspaces});
        this.#activate(entry);
      }
    } else if (action === 'grants' && this.peer?.role === 'host') {
      const workspaces = selection(input.workspaces,this.workspaces());
      this.profile.save({...this.peer, workspaces});
      this.#revision = randomUUID();
      if (this.active) {
        try { this.#send(this.active, {t:'shares',workspaces}); }
        catch { this.wire.close(this.active.link); }
      }
      this.changed();
    } else if (action === 'retry' && this.peer) {
      this.start();
    } else if ((action === 'disconnect' || action === 'unpair') && this.peer) {
      this.#leave(action === 'unpair', true);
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
    if (this.pending) status.pending = {...this.pending.device, approvalId:this.pending.approvalId};
    if (this.joining) status.joining = this.joining.device;
    if (this.invitation || this.peer?.role === 'host') status.workspaces = this.workspaces();
    if (!this.peer && this.error) status.error = this.error;
    return status;
  }

  #register(info, outgoing) {
    const {link, ip, id} = info;
    if (this.stopping || !this.wire || id === this.local.id || this.#links.size >= 8 ||
        !onLink(ip,lanInterfaces(this.host)) || this.#state.state === 'paused' ||
        (this.peer ? this.peer.id !== id : !outgoing && !this.#currentInvite())) {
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

  async #join({id,code},epoch) {
    if (this.joining || !this.browsing || this.invitation) throw lanError('pairing_busy');
    const info = this.#found.get(id);
    if (!info || this.now()-info.seen > 7000) throw lanError('peer_unavailable');
    const request = randomUUID();
    const verify = side => proof(code,id,this.local.id,info.token,request,side);
    const hello = {t:'pair', token:info.token, request, device:this.local, port:this.wire.port, proof:verify('controller')};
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
      Object.assign(entry, {device:joining.device, port:info.port, expected:verify('host')});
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
    this.pending = entry;
    this.#send(entry,{t:'pending', proof:check('host')});
  }

  #remember(entry,role,association,workspaces) {
    this.profile.save({...entry.device, role, association, ip:entry.ip, port:entry.port, workspaces});
    this.#revision = randomUUID();
    this.#endInteraction();
  }

  #message(link, data) {
    const entry = this.#links.get(link);
    if (!entry || entry.ending || !data || typeof data.t !== 'string') throw lanError('invalid_request');
    if (this.active === entry) {
      if (data.t === 'bye') return this.#leave(data.forget === true,false);
      if (data.t === 'shares' && this.peer.role === 'controller') {
        const workspaces = shares(data.workspaces);
        if (JSON.stringify(workspaces) !== JSON.stringify(this.peer.workspaces)) {
          this.profile.save({...this.peer,workspaces});
          this.#revision = randomUUID();
          this.changed();
        }
        return;
      }
      return this.receive(data);
    }
    if (this.peer) return this.#handshake(entry,data);
    if (!entry.outgoing && !entry.device && data.t === 'pair') return this.#incomingPair(entry,data);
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
        this.wire.allow(link);
        return;
      }
      if (data.t === 'approved' && entry.expected === null && uuid(data.association)) {
        this.#remember(entry,'controller',data.association,shares(data.workspaces));
        return this.#activate(entry);
      }
    }
    throw lanError('grant_denied');
  }

  async #locate(peer) {
    if (!this.discoverySocket) return peer;
    const lookup = Promise.withResolvers();
    const receive = info => { if (info.id === peer.id) lookup.resolve({...peer,...info}); };
    this.locator = receive;
    const timeout = limit(() => lookup.resolve(peer),650);
    try {
      this.discoverySocket.find(peer.id);
      return await lookup.promise;
    } catch {
      return peer;
    } finally {
      clearTimeout(timeout);
      if (this.locator === receive) this.locator = null;
    }
  }

  async #resume() {
    const peer = this.peer, epoch = this.#epoch;
    await this.#ensure();
    const current = () => epoch === this.#epoch && peer.association === this.peer?.association && !this.active && !this.stopping;
    if (!current()) return;
    const target = await this.#locate(peer);
    if (!current()) return;
    if (!onLink(target.ip,lanInterfaces(this.host))) throw lanError('peer_unavailable');
    const channel = this.wire;
    const opened = await channel.dial(target);
    if (!current() || channel !== this.wire) {
      channel.close(opened.link);
      if (current()) throw lanError('peer_unavailable');
      return;
    }
    const entry = this.#register(opened,true);
    if (!entry || entry.id !== peer.id) throw lanError('peer_unavailable');
    const wait = entry.wait = Promise.withResolvers();
    channel.allow(entry.link);
    this.#send(entry,{t:'resume',association:peer.association,port:channel.port,device:this.local});
    await wait.promise;
  }

  #handshake(entry,data) {
    const peer = this.peer;
    if (this.#state.state === 'paused' || entry.id !== peer.id || data.device?.id !== peer.id ||
        data.association !== peer.association || !isPort(data.port) ||
        data.t !== (entry.outgoing ? 'resumed' : 'resume')) throw lanError('grant_denied');
    entry.device = deviceInfo(data.device);
    entry.port = data.port;
    if (!entry.outgoing) {
      this.wire.allow(entry.link);
      this.#send(entry,{t:'resumed',association:peer.association,port:this.wire.port,device:this.local});
    }
    this.#activate(entry);
  }

  #activate(entry) {
    const peer = this.peer;
    // Both ends choose the same stream during simultaneous dialing.
    if (this.active) {
      const preferred = this.local.id < entry.id;
      if (this.active.outgoing === preferred || entry.outgoing !== preferred) return this.wire.close(entry.link);
    }
    if (peer.name !== entry.device.name || peer.ip !== entry.ip || peer.port !== entry.port) {
      this.profile.save({...peer,...entry.device,ip:entry.ip,port:entry.port});
    }
    this.retry.stop();
    clearTimeout(entry.timer);
    const previous = this.active;
    this.active = entry;
    entry.wait?.resolve();
    if (previous) { this.detached(); this.wire.close(previous.link); }
    if (peer.role === 'host') this.#send(entry,{t:'shares',workspaces:peer.workspaces});
    this.#change({state:'connected'});
  }

  #closed(link) {
    const entry = this.#links.get(link);
    if (!entry) return;
    this.#links.delete(link);
    clearTimeout(entry.timer);
    entry.wait?.reject(lanError('disconnected'));
    if (this.pending === entry) this.pending = null;
    if (this.joining === entry) { this.joining = null; this.error = 'peer_unavailable'; }
    if (entry !== this.active) {
      if (entry.ending && !this.peer && !this.client) this.#idle();
      return;
    }
    this.active = null;
    this.detached();
    if (this.peer && !this.stopping) this.retry.start(false);
  }

  #leave(forget, local) {
    this.retry.stop();
    this.#epoch++;
    const active = this.active;
    this.active = null;
    if (forget) this.profile.save(null);
    this.detached();
    for (const entry of this.#links.values()) {
      if (entry === active && local) {
        this.#finish(entry,{t:'bye',forget});
      } else this.wire?.close(entry.link);
    }
    if (forget && (!active || !local)) this.#idle();
    this.#change({state:local && !forget ? 'paused' : 'disconnected'});
  }

  send(data) {
    if (!this.active) throw lanError('disconnected');
    this.#send(this.active,data);
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.reopen);
    this.retry.stop();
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
