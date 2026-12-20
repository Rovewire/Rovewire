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

export const occupancyLabels = {
  managed_active: '本机运行中', managed_cooling: '等待交回桌面版',
  detached_idle: '可续聊', external_locked: '外部占用', external_unknown: '外部状态未知',
};
export function sendModes(session) {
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
