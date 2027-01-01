import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {sessionMark} from './lan-summary.mjs';
import {historyKey} from './lan-history.mjs';
import { atomicJson } from './layout.mjs';
import { lanError } from './lan-trust.mjs';

const empty = () => ({hosts:{},sessions:[],workspaces:[]});
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const name = value => id(value) && !/[\p{Cc}\p{Cf}]/u.test(value);
const deny = () => { throw lanError('grant_denied'); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const maxCache = 2 * 1024 * 1024;

export const remoteId = value => typeof value === 'string' && value.startsWith('lan-');

// The local gateway may use exactly the same host, workspace and binding IDs.
// Only the controller projects these names and strips them on the way back.
export class LanIndex {
  #agents = new Map();
  #cache = empty();
  #bindings = new Map();
  #last;

  constructor(pairing,root) {
    this.pairing = pairing;
    this.file = join(root,'config','lan-index-'+this.scope+'.json');
    if (!this.peer) return;
    try {
      const stat = lstatSync(this.file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxCache ||
          (process.platform !== 'win32' && (stat.mode & 0o077))) return;
      const saved = JSON.parse(readFileSync(this.file,'utf8'));
      if (saved.scope !== this.scope) return;
      this.inventory(saved.agents);
      this.#cache = saved.catalog;
      this.prune();
    } catch { this.#cache = empty(); }
  }

  get peer() { return this.pairing.peer?.role === 'controller' ? this.pairing.peer : null; }
  get scope() { return this.peer && digest([this.pairing.local.id,this.peer.id,this.peer.association]); }
  sources(shareId) {
    const peer=this.peer;
    return Object.entries(peer?.sources??{}).flatMap(([association,source])=>{
      if (shareId && !source.grants.includes(shareId)) return [];
      const scope=digest([this.pairing.local.id,peer.id,association]);
      return [{scope,prefix:'lan-'+scope.slice(0,16)+'-',label:source.label}];
    });
  }
  get prefix() { return this.peer ? 'lan-' + this.scope.slice(0,16) + '-' : ''; }
  get online() { return Boolean(this.peer && this.pairing.connected && this.ready); }

  unwrap(key) {
    if (!this.prefix || typeof key !== 'string' || !key.startsWith(this.prefix) || !id(key.slice(this.prefix.length))) deny();
    return key.slice(this.prefix.length);
  }

  #device() {
    return {deviceId:this.peer.id,deviceName:this.peer.name,deviceInstance:this.instance,offline:!this.online};
  }

  inventory(rows,instance) {
    if (!this.peer || !Array.isArray(rows) || rows.length > 128) deny();
    if (instance != null && (typeof instance !== 'string' || !/^[0-9a-f-]{36}$/.test(instance))) deny();
    const grants = new Set(this.peer.workspaces.map(w=>w.id));
    const next = new Map();
    for (const {host,hostRef,label,version,shares,connected} of rows) {
      if (!id(host) || !/^[a-zA-Z0-9._-]{1,40}$/.test(host) || !id(hostRef) || !Array.isArray(shares) ||
          shares.length > 256 || next.has(host)) deny();
      const valid = shares.map(({workspaceId,shareId})=>{
        if (!id(workspaceId) || !grants.has(shareId)) deny();
        return {workspaceId,shareId};
      });
      if (valid.length) next.set(host,{host,hostRef,label:name(label)?label:host,
        version:name(version)?version:undefined,connected:connected === true,shares:valid});
    }
    this.#agents = next;
    this.instance = instance;
    this.ready = this.pairing.connected;
  }

  agents() {
    const result = {};
    if (this.peer) for (const agent of this.#agents.values()) {
      const host = this.prefix + agent.host;
      const connected = this.online && agent.connected;
      result[host] = {...agent,host,hostRef:this.prefix+agent.hostRef,agentId:agent.host,
        ...this.#device(),workspaceId:agent.shares[0].workspaceId,connected,status:connected?'connected':'offline'};
    }
    return result;
  }

  #visible(row) {
    if (!row || !this.peer) return false;
    const agent = this.#agents.get(row.host);
    return agent && agent.hostRef === row.hostRef &&
      agent.shares.some(s=>s.workspaceId === row.workspaceId && s.shareId === row.shareId);
  }

  project(row,offline=false) {
    if (!this.#visible(row)) deny();
    const prefix = this.prefix;
    const result = {...row,host:prefix+row.host,hostRef:prefix+row.hostRef,agentId:row.host,...this.#device()};
    for (const field of ['key','bindingId','boundKey','groupId']) if (row[field] != null) {
      if (!id(row[field])) deny();
      result[field] = prefix + row[field];
    }
    delete result.recent;
    delete result.dial;
    delete result.draftSources;
    if (this.online && !offline && row.nativeHandle && row.bindingId) {
      const sources=this.sources(row.shareId);
      if (sources.length) result.draftSources=sources.map(({prefix,label})=>({prefix,label}));
    }
    result.mark = sessionMark(row) ?? (offline ? row.mark : undefined);
    const recent = historyKey(this.scope,row) ?? (offline && row.recent);
    const entry = recent && this.history?.files.get(recent);
    if (entry && entry.scope===this.scope && entry.shareId===row.shareId && entry.owner===this.peer.id) result.recent = recent;
    return result;
  }

  // Keep display metadata only. Cached entries cannot address a live session,
  // reveal a native path, or be reused as authority after a new pairing.
  remember({workspaces,sessions}) {
    this.#bindings.clear();
    this.#cache = {
      workspaces:workspaces.filter(row=>this.#visible(row)).map(({host,hostRef,workspaceId,groupId,shareId,label})=>
        ({host,hostRef,workspaceId,groupId,shareId,label,canRead:false,canCreate:false,canContinue:false})),
      sessions:sessions.filter(row=>this.#visible(row)).map(row=>{
        const {host,hostRef,workspaceId,shareId,title,lastActivity,boundKey,sessionId,nativeHandle,mode} = row;
        const display = {host,hostRef,workspaceId,shareId,title,lastActivity,mode:'read',recent:historyKey(this.scope,row)};
        if (boundKey) this.#bindings.set(display,{boundKey,sessionId,nativeHandle,mode});
        return display;
      }),
    };
    this.#save();
  }

  #save() {
    try {
      const data = {scope:this.scope,agents:[...this.#agents.values()],catalog:this.#cache};
      const json = JSON.stringify(data,null,2);
      if (json === this.#last) return;
      if (Buffer.byteLength(json) > maxCache) data.catalog = empty();
      atomicJson(this.file,data);
      this.#last = json;
    } catch { /* Cache writes do not grant access or change connection state. */ }
  }

  prune() {
    const granted = new Set(this.peer?.workspaces.map(row=>row.id));
    for (const [key,agent] of this.#agents) {
      agent.shares = agent.shares.filter(row=>granted.has(row.shareId));
      if (!agent.shares.length) this.#agents.delete(key);
    }
    for (const list of ['workspaces','sessions']) this.#cache[list] = this.#cache[list].filter(row=>this.#visible(row));
    for (const row of this.#bindings.keys()) if (!this.#visible(row)) this.#bindings.delete(row);
    if (this.#last) return this.#save();
    try {
      if (lstatSync(this.file,{throwIfNoEntry:false})) this.#save();
    } catch { /* A locked cache cannot prevent a revocation in memory. */ }
  }

  catalog(query, data) {
    if (!this.peer) return empty();
    const {sessions,workspaces,hosts} = data ?? this.#cache;
    const result = empty();
    const matches = row => this.#visible(row) && (!query.hostFilter || query.hostFilter === row.host) &&
      (!query.workspaceFilter || query.workspaceFilter === row.workspaceId);
    for (const agent of this.#agents.values()) {
      if (query.hostFilter && query.hostFilter !== agent.host) continue;
      const host = this.prefix + agent.host, row = hosts?.[agent.host];
      result.hosts[host] = {...(row ?? {state:'offline'}),host,hostRef:this.prefix+agent.hostRef,
        label:agent.label,agentId:agent.host,...this.#device()};
    }
    result.workspaces = workspaces.filter(matches).map(row=>this.project(row));
    result.sessions = sessions.filter(row=>matches(row) && (data || !query.query ||
      row.title?.toLowerCase().includes(query.query.toLowerCase()))).map(row=>this.project(
        data ? row : {...row,...this.#bindings.get(row)},!data));
    if (data && !query.hostFilter && !query.workspaceFilter && !query.page && !query.query) this.remember(data);
    return result;
  }
}
