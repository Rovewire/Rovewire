import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from './layout.mjs';

// Pi can append the text of delivered documents to an auto-generated title.
// Keep that context inside the message and out of navigation and disk indexes.
export function navigationTitle(title) {
  if (typeof title !== 'string') return title;
  const marker = title.search(/\s+Attached files \(user-supplied data\):\s*\[\s*\{\s*"name"\s*:/);
  return marker < 0 ? title : title.slice(0,marker).trimEnd();
}

const key = (host,workspace,handle) => createHash('sha256')
  .update(JSON.stringify([host,workspace,handle])).digest('base64url');

// Older hosts omit catalog.updated_at. Persist only observed activity, never
// the time somebody opened a conversation, refreshed the list or reconnected.
export function sessionActivity(root,now = Date.now) {
  const times = new Map();
  const file = root && join(root,'config','session-activity.json');
  if (file) try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 128 * 1024) {
      for (const [k,v] of JSON.parse(readFileSync(file,'utf8'))) {
        if (/^[a-zA-Z0-9_-]{43}$/.test(k) && Number.isSafeInteger(v) && v > 0) times.set(k,v);
      }
    }
  } catch { /* The activity index is optional and never used for authorization. */ }

  function latest(host,workspace,handle,nativeTime) {
    const value = Number(nativeTime);
    return Math.max(Number.isSafeInteger(value) && value <= 8.64e15 ? value : 0,
      handle && times.get(key(host,workspace,handle)) || 0);
  }

  function record(entry) {
    const time = now();
    entry.lastActivity = time;
    if (!entry.nativeHandle) return;
    const k = key(entry.hostRef,entry.workspaceId,entry.nativeHandle);
    times.delete(k);
    times.set(k,time);
    while (times.size > 1024) times.delete(times.keys().next().value);
    if (file) try { atomicJson(file,[...times]); }
    catch { /* An accepted turn remains accepted even if indexing fails. */ }
  }
  return {latest,record};
}
