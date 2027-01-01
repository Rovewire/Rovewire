import {createHash,randomUUID} from 'node:crypto';
import {deviceInfo,isPort,lanError} from './lan-trust.mjs';

const deny = () => { throw lanError('grant_denied'); };
export const uuid = value => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
const unique = values => [...new Set(values)].sort();
const byId = (a,b) => a.id.localeCompare(b.id);
function digest(value) {
  const h = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-');
}

export function shares(rows) {
  if (!Array.isArray(rows) || rows.length > 256) throw lanError('invalid_request');
  return rows.map(({id,name}) => {
    if (typeof id !== 'string' || !id || id.length > 128 ||
        typeof name !== 'string' || !name || name.length > 512) throw lanError('invalid_request');
    return {id,name};
  });
}

export function policy(input={}, choices=[], previous) {
  if (['control','serve'].some(field=>input[field]!==undefined && typeof input[field]!=='boolean')) deny();
  const mode = input.mode ?? (input.workspaces?.length ? 'partial' : 'none');
  if (!['none','partial','all'].includes(mode)) deny();
  const ids = input.workspaces ?? [];
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) deny();
  const workspaces = mode === 'partial' ? shares(choices.filter(row=>ids.includes(row.id))) : [];
  if (mode === 'partial' && workspaces.length !== ids.length) throw lanError('workspace_unavailable');
  return {mode,workspaces,control:input.control ?? previous?.control ?? true,
    serve:input.serve ?? previous?.serve ?? true,
    register:mode === 'all' && previous?.mode === 'all' && previous.register === true};
}

export function combinePolicy(a,b) {
  const mode = [a.mode,b.mode].includes('all') ? 'all' :
    [a.mode,b.mode].includes('partial') ? 'partial' : 'none';
  const workspaces = mode === 'partial' ? shares([...new Map([...a.workspaces,...b.workspaces].map(w=>[w.id,w])).values()]) : [];
  return {mode,workspaces,control:a.control || b.control,serve:a.serve || b.serve,
    register:mode === 'all' && (a.register || b.register)};
}

// For larger personal groups use stable ring neighbours for background
// traffic. A direct foreground connection can still be requested by ID.
export function neighbours(group,local) {
  const ids = unique(group.members.map(m=>m.id));
  if (ids.length<=4) return new Set(ids.filter(id=>id!==local.id));
  const n=ids.length, index=ids.indexOf(local.id);
  return new Set([ids[(index+n-1)%n],ids[(index+1)%n]]);
}

export function newGroup(local,id=randomUUID()) {
  return {id,origins:[id],members:[{...deviceInfo(local),ticket:randomUUID()}],removed:[],
    settings:policy(),links:{},name:'我的设备'};
}

// Only membership crosses a trusted connection. Local consent, addresses,
// remembered remote grants and user pauses never come from another member.
export function roster(group) {
  const {members,removed,origins} = group;
  if (![members,removed,origins].every(a=>Array.isArray(a) && a.length<=4096) ||
      !origins.length || !origins.every(uuid) || !removed.every(uuid)) deny();
  const seen = new Set();
  const rows = members.map(row=>{
    if (!uuid(row.ticket) || seen.has(row.ticket)) deny();
    seen.add(row.ticket);
    return {...deviceInfo(row),ticket:row.ticket};
  });
  const roots = unique(origins);
  const revoked = new Set(removed);
  return {id:roots.length === 1 ? roots[0] : digest(roots), origins:roots,
    members:rows.filter(m=>!revoked.has(m.ticket)).sort(byId),removed:unique(removed)};
}

export function combineRoster(group,other) {
  const right = roster(other);
  const members = new Map([...group.members,...right.members].map(m=>[m.ticket,m]));
  for (const row of group.members) if (members.get(row.ticket).id !== row.id) deny();
  const result = roster({members:[...members.values()],removed:unique([...group.removed,...right.removed]),
    origins:unique([...group.origins,...right.origins])});
  return {...group,...result};
}

export const member = (group,id) => group?.members.find(m=>m.id === id);
export const members = (group,local) => [...new Map((group?.members ?? [])
  .filter(m=>m.id !== local.id).map(m=>[m.id,m])).values()];

// Build once per roster projection. A merged device may own more than one ticket.
export function ticketIndex(group) {
  const index=new Map();
  for (const {id,ticket} of group.members) {
    if (!index.has(id)) index.set(id,[]);
    index.get(id).push(ticket);
  }
  return index;
}
export function association(group,local,id,index=ticketIndex(group)) {
  const tickets = [...(index.get(local.id)??[]),...(index.get(id)??[])].sort();
  if (tickets.length === 2 && tickets.every(t=>t === digest([group.id,id]) ||
      t === digest([group.id,local.id]))) return group.id;
  return digest([group.id,...tickets]);
}

export function initialGroups(profile) {
  const {peer,local,networks} = profile;
  if (networks) {
    if (!Array.isArray(networks) || new Set(networks.map(n=>n.id)).size !== networks.length) deny();
    for (const group of networks) {
      if (roster(group).id !== group.id || !member(group,local.id) || !group.links ||
          !['none','partial','all'].includes(group.settings.mode)) deny();
      shares(group.settings.workspaces);
    }
    return networks;
  }
  if (!peer) return [];
  const {role,association:id,ip,port,workspaces} = peer;
  if (!['controller','host'].includes(role) || !uuid(id) || peer.id === local.id || !isPort(port)) deny();
  const group = newGroup(local,id);
  group.members = [local,peer].map(d=>({...deviceInfo(d),ticket:digest([id,d.id])})).sort(byId);
  const host = role === 'host';
  group.settings = {...policy(),serve:host,control:!host,
    mode:host && workspaces.length?'partial':'none',workspaces:host?shares(workspaces):[]};
  group.links[peer.id] = {ip,port,role,legacy:true,
    remote:{serve:!host,control:host,workspaces:host?[]:shares(workspaces)}};
  return [group];
}
