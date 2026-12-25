// Only publish an entire contiguous cut. A null result requests a fresh baseline.
export function mergeLive(base, page) {
  if (!base?.active || page.rebaseline_required || page.epoch !== base.epoch) return null;
  let after = BigInt(base.after);
  const blocks = new Map(base.blocks.map(b => [b.block_id, b]));
  for (const f of page.frames) {
    if (f.epoch !== base.epoch || f.turn_id !== base.turn_id || f.attempt_id !== base.attempt_id ||
        BigInt(f.index) !== after + 1n || BigInt(f.through_index) < BigInt(f.index) || f.truncated) return null;
    after = BigInt(f.through_index);
    const b = f.payload;
    if (f.kind === 'content.delta') {
      const prior = blocks.get(b.block_id);
      if (!prior || prior.kind !== b.kind || prior.text == null) return null;
      blocks.set(b.block_id, { ...prior, revision: f.through_revision, text: prior.text + b.text });
    } else if (['content.started','content.completed','tool.execution'].includes(f.kind)) {
      if (b.block_id !== f.entity_id) return null;
      blocks.set(b.block_id, b);
    } else return null;
  }
  if (String(after) !== page.next || blocks.size > 256) return null;
  const next = { ...base, after: page.next, blocks: [...blocks.values()] };
  return new TextEncoder().encode(JSON.stringify(next)).length <= 524288 ? next : null;
}

// Occupancy shares one vocabulary across the sidebar, conversation header,
// composer hint and send-button title. "Not managed yet" is the normal,
// resumable state; only external_locked blocks an ordinary send.
export const occupancyLabels = {
  managed_active: '本机运行中',
  managed_cooling: '空闲',
  detached_idle: '未接管 · 发送即续聊',
  external_locked: '外部占用 · 请回外部应用停止',
  external_unknown: '未接管 · 发送即续聊',
};

export const externalLockedCopy = {
  title: '这段对话正在外部应用里进行',
  hint: '请回到外部应用手动停止该会话，然后点「重试」继续。',
  independence: '分叉和停止外部旧对话互不影响：分叉不需要先停；停了也不影响分叉。',
  forkTitle: '从最后一条已完成回合分叉出新对话，不改动外部旧对话。',
  stillLocked: '外部应用仍占用这段对话。请在外部应用停止该会话后重试，或分叉继续。',
  released: '外部占用已解除，可以继续发送。',
  readOnlyHint: '请回到外部应用手动停止该会话；当前会话为只读。',
  blockedSend: '外部应用正在使用这段对话。请回到外部应用停止该会话，然后点「重试」；也可以分叉继续。',
};

// A feature may be advertised by the snapshot features array and/or by
// capabilities.operations. Accept either representation, with an explicit
// operations flag taking precedence over the derived array when both exist.
export function featureEnabled(session, feature) {
  const op = session?.capabilities?.operations?.[feature];
  if (op && typeof op.enabled === 'boolean') return op.enabled;
  return Array.isArray(session?.features) && session.features.includes(feature);
}

export function canForkSession(session) {
  if (!session || session.mode === 'read') return false;
  return featureEnabled(session, 'session.fork_latest');
}

// A warm, idle runtime need not be a desktop session or offer handoff.
export function canReleaseSession(session) {
  return session?.mode === 'continue' && session.controls?.can_release === true &&
    featureEnabled(session, 'session.release');
}

// The only actionable state for external occupancy. For external_unknown and
// detached_idle this returns null: those are ordinary, resumable sessions.
export function occupancyNotice(session) {
  if (session?.occupancy !== 'external_locked') return null;
  const readOnly = session.mode === 'read';
  const canFork = canForkSession(session);
  return {
    label: occupancyLabels.external_locked,
    title: externalLockedCopy.title,
    hint: readOnly ? externalLockedCopy.readOnlyHint : externalLockedCopy.hint,
    independence: canFork ? externalLockedCopy.independence : '',
    forkTitle: externalLockedCopy.forkTitle,
    canFork,
    retryLabel: '重试',
    forkLabel: '分叉',
  };
}

// Feedback after the user pressed Retry on the external-lock notice. The
// caller has already installed the fresh snapshot, so this only chooses words.
export function occupancyRetryNotice(session) {
  if (session?.occupancy === 'external_locked') return { kind: 'warn', text: externalLockedCopy.stillLocked };
  if (session?.mode === 'read') return { kind: 'info', text: '外部占用已解除；当前会话为只读。' };
  return { kind: 'good', text: externalLockedCopy.released };
}

export function occupancyHint(session) {
  switch (session?.occupancy) {
    case 'external_locked': return '外部占用中，可先写草稿；请回到外部应用停止后点「重试」';
    case 'external_unknown':
    case 'detached_idle': return '未接管，发送即续聊';
    default: return '';
  }
}

export function occupancyCompactHint(session) {
  switch (session?.occupancy) {
    case 'external_locked': return '外部占用中，可先写草稿';
    case 'external_unknown':
    case 'detached_idle': return '未接管，发送即续聊';
    default: return '';
  }
}

export function sendModes(session) {
  if (session?.occupancy === 'external_locked') return [];
  return (session.submitModes || []).filter(m => session.running
    ? m !== 'start' && (m !== 'steer' || session.controls?.can_steer)
    : m === 'start' && session.controls?.can_submit);
}

// The launcher selects the host's keyboard convention. Never silently
// substitute a different placement when the requested one is unavailable.
export function sendMode(session, modified = false) {
  const modes = sendModes(session);
  if (session.runningEnterMode === 'steer') {
    const requested = modified ? 'queue' : session.running ? 'steer' : 'start';
    return modes.includes(requested) ? requested : undefined;
  }
  if (session.running && modified) return modes.includes('steer') ? 'steer' : undefined;
  return modes.find(mode => mode === 'follow_up') ?? modes.find(mode => mode === 'queue') ?? modes[0];
}

// Preserve media playback on a no-op sync. A cursor alone does not identify
// revisions, redactions or changes in resource availability.
export function reconcileHistory(current, next) {
  if (!current || !next.viewId || !Array.isArray(current.rows) || !Array.isArray(next.rows) ||
      ['key', 'sessionId', 'viewId', 'epoch', 'mode'].some(field => current[field] !== next[field])) return;
  retainOlderHistory(current, next);
  if (current.cut === next.cut && current.rows.length === next.rows.length &&
      current.rows.every((row, i) => row === next.rows[i] || JSON.stringify(row) === JSON.stringify(next.rows[i]))) {
    next.rows = current.rows;
  }
}

// Retain explicitly requested pages only while the new server window overlaps.
function retainOlderHistory(current, next) {
  if (!current.expandedHistory || !next.hasMore ||
      ![next.next, current.cut, next.cut].every(id => typeof id === 'string' && /^\d+$/.test(id)) ||
      BigInt(current.cut) > BigInt(next.cut) || BigInt(current.cut) < BigInt(next.next)) return;
  const start = BigInt(next.next);
  const earlier = current.rows.filter(row => /^\d+$/.test(row.cursor) && BigInt(row.cursor) < start);
  if (!earlier.length) return;
  next.rows = earlier.concat(next.rows);
  next.next = current.next;
  next.hasMore = current.hasMore;
  next.expandedHistory = true;
}
