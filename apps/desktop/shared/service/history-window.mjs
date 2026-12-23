// Match history.page's newest-first window. Keep raw records so that a
// tool result can update its earlier call, even across several sync pulls.
const LIMIT = 50;
const MAX_BYTES = 524288;
const cursor = value => typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value);

function append(page, delta, view, session) {
  if (delta.reset_required || (delta.view_id && delta.view_id !== view) || delta.has_more !== false || !Array.isArray(delta.events) ||
      delta.events.length > LIMIT || !cursor(delta.latest_cursor)) return null;
  let position = BigInt(page.cut);
  for (const event of delta.events) {
    if (event?.view_id !== view || event.session_id !== session ||
        event.cursor !== String(++position)) return null;
  }
  if (String(position) !== delta.latest_cursor) return null;
  if (!delta.events.length) return page;

  const records = page.records.concat(delta.events).slice(-LIMIT);
  // Re-page at the byte boundary instead of approximating the Gateway's
  // serialization or retaining a large previous tool output indefinitely.
  if (Buffer.byteLength(JSON.stringify(records)) > MAX_BYTES) return null;
  const first = records[0].cursor;
  return { ...page, records, cut: delta.latest_cursor, has_more: first !== '1', next: first === '1' ? null : first };
}

export async function readHistoryWindow(entry, call) {
  const page = entry.historyWindow;
  const view = page?.view_id ?? page?.records?.at(-1)?.view_id;
  if (view && cursor(page.cut) && entry.features.has('sync.pull')) {
    try {
      const delta = await call('sync.pull', entry.target, { view_id: view, after: page.cut, limit: LIMIT });
      const updated = append(page, delta, view, entry.target.session_id);
      if (updated) return updated;
    } catch (error) {
      if (!['cursor_expired', 'history_reverted', 'stale_cursor', 'unsupported_capability', 'payload_too_large'].includes(error.code)) throw error;
    }
  }
  return call('history.page', entry.target, { limit: LIMIT });
}
