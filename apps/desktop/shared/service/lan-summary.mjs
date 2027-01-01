import {createHash} from 'node:crypto';
import {shares} from './lan-networks.mjs';
import {lanError} from './lan-trust.mjs';

export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function sessionMark(row) {
  const native=row.nativeHandle || row.sessionId;
  if (!native) return;
  return digest([row.host,row.hostRef,row.workspaceId,row.shareId,row.nativeHandle?'native':'session',native]);
}

const text=value=>typeof value==='string' && value.length>0 && value.length<=512;
const invalid=()=>{throw lanError('invalid_request');};

// No native handles or writable binding IDs travel through a third member.
// A mark must resolve again against a fresh direct catalog before opening.
export function summaryFor(offer,catalog) {
  const rows=[];
  const grants=new Set(offer.workspaces.map(w=>w.id));
  for (const row of catalog?.sessions ?? []) {
    if (!offer.serve || rows.length>=50) break;
    const {host,hostRef,workspaceId,shareId,lastActivity}=row;
    const mark=sessionMark(row);
    if (!mark || ![host,hostRef,workspaceId].every(text) || !grants.has(shareId)) continue;
    rows.push({host,hostRef,workspaceId,shareId,mark,title:String(row.title??'').slice(0,256),
      running:row.running===true,awaiting:row.awaiting===true,
      lastActivity:Number.isSafeInteger(lastActivity)?lastActivity:0});
  }
  return {serve:offer.serve,workspaces:offer.workspaces,rows};
}

// A patch is just a wire encoding of the full signed payload. It cannot
// change the owner's signature or carry rows across grant revisions.
export function compactSummary(frame,previous) {
  if (!previous || previous.ticket!==frame.ticket || previous.network!==frame.network) return frame;
  const before=JSON.parse(previous.payload),after=JSON.parse(frame.payload);
  if (!after.serve || !before.serve || JSON.stringify(before.workspaces)!==JSON.stringify(after.workspaces)) return frame;
  const seen=new Map(before.rows.map((row,i)=>[JSON.stringify(row),i]));
  const patch=after.rows.map(row=>seen.get(JSON.stringify(row))??row);
  if (!patch.some(Number.isInteger)) return frame;
  const {payload,...header}=frame;
  return {...header,base:previous.time,patch};
}

export function expandSummary(frame,previous) {
  if (frame.patch===undefined) return frame.payload;
  if (!Array.isArray(frame.patch) || frame.patch.length>50 || frame.payload!==undefined) invalid();
  if (!previous || previous.time!==frame.base || previous.network!==frame.network ||
      previous.device!==frame.device || previous.ticket!==frame.ticket) return;
  const data=JSON.parse(previous.payload);
  const rows=frame.patch.map(change=>{
    if (!Number.isInteger(change)) return change;
    return data.rows[change]??invalid();
  });
  return JSON.stringify({...data,rows});
}

export function decodeSummary(raw) {
  if (typeof raw!=='string'||Buffer.byteLength(raw)>128*1024) invalid();
  const data=JSON.parse(raw);
  const workspaces=shares(data.workspaces);
  if (typeof data.serve!=='boolean'||!Array.isArray(data.rows)||data.rows.length>50||
      (!data.serve && data.rows.length)) invalid();
  const agents=new Map(),spaces=new Map();
  const grants=new Map(workspaces.map(w=>[w.id,w.name]));
  for (const row of data.rows) {
    const {host,hostRef,workspaceId,shareId,mark,title,running,awaiting,lastActivity}=row;
    if (![host,hostRef,workspaceId,shareId,mark].every(text) || !grants.has(shareId) ||
        !/^[a-zA-Z0-9._-]{1,40}$/.test(host) || !/^[a-f0-9]{64}$/.test(mark) ||
        typeof title!=='string'||title.length>256 || typeof running!=='boolean' ||
        typeof awaiting!=='boolean'||!Number.isSafeInteger(lastActivity)) invalid();
    const agent=agents.get(host)??{host,hostRef,shares:[],connected:false};
    if (agent.hostRef!==hostRef) invalid();
    const key=JSON.stringify([host,workspaceId]);
    if (!spaces.has(key)) {
      agent.shares.push({workspaceId,shareId});
      spaces.set(key,{host,hostRef,workspaceId,shareId,label:grants.get(shareId),canRead:false,canCreate:false});
    } else if (spaces.get(key).shareId!==shareId) invalid();
    agents.set(host,agent);
  }
  const sessions=data.rows.map(({host,hostRef,workspaceId,shareId,mark,title,running,awaiting,lastActivity})=>
    ({host,hostRef,workspaceId,shareId,mark,title,running,awaiting,lastActivity,mode:'read'}));
  if (JSON.stringify({serve:data.serve,workspaces,rows:sessions.map(({mode,...rest})=>rest)})!==raw) invalid();
  return {serve:data.serve,workspaces,agents:[...agents.values()],sessions,spaces:[...spaces.values()]};
}
