// A cut is publishable only after every frame has been checked. Returning
// null asks the normal session synchronizer for a new baseline.
const cursor = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value);

// Only cuts produced here are reused. Never keep the transcript alive for
// accounting. A replacement or a split UTF-16 pair needs a full recount.
const sizes = new WeakMap();
const octets = value => Buffer.byteLength(JSON.stringify(value));

export function mergeLive(base, page) {
  if (!base?.active || !cursor(base.after) || !Array.isArray(base.blocks) ||
      !Array.isArray(page?.frames) || page.rebaseline_required || page.epoch !== base.epoch) return null;
  // Idle long polls must not copy, encode or invalidate the active transcript.
  if (!page.frames.length) return page.next === base.after ? base : null;
  let after = BigInt(base.after);
  const blocks = new Map(base.blocks.map(block => [block.block_id, block]));
  let bytes = sizes.get(base);
  for (const frame of page.frames) {
    if (frame?.epoch !== base.epoch || frame.turn_id !== base.turn_id ||
        frame.attempt_id !== base.attempt_id || frame.truncated || !cursor(frame.index) ||
        !cursor(frame.through_index) || BigInt(frame.index) !== after + 1n) return null;
    const through = BigInt(frame.through_index);
    if (through <= after) return null;
    if (frame.kind === 'usage.updated') {
      after = through;
      continue;
    }
    const block = frame.payload;
    if (typeof block?.block_id !== 'string' || block.block_id !== frame.entity_id) return null;
    if (frame.kind === 'content.delta') {
      const prior = blocks.get(block.block_id);
      if (!prior || prior.kind !== block.kind || typeof prior.text !== 'string' ||
          typeof block.text !== 'string') return null;
      if (bytes !== undefined) {
        if (!cursor(prior.revision) || !cursor(frame.through_revision) ||
            (/[\uD800-\uDBFF]$/.test(prior.text) && /^[\uDC00-\uDFFF]/.test(block.text))) {
          bytes = undefined;
        } else {
          bytes += octets(block.text) - 2 + frame.through_revision.length - prior.revision.length;
        }
      }
      blocks.set(block.block_id, {...prior, revision:frame.through_revision, text:prior.text + block.text});
    } else if (['content.started', 'content.completed', 'tool.execution'].includes(frame.kind)) {
      bytes = undefined;
      blocks.set(block.block_id, block);
    } else return null;
    if (blocks.size > 256) return null;
    after = through;
  }
  if (String(after) !== page.next) return null;
  const next = {...base, after:page.next, blocks:[...blocks.values()]};
  bytes = bytes === undefined ? octets(next) : bytes + page.next.length - base.after.length;
  if (bytes > 524288) return null;
  sizes.set(next, bytes);
  return next;
}
