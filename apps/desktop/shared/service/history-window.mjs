// Match history.page's newest-first window. Keep raw records so that a
// tool result can update its earlier call, even across several sync pulls.
const LIMIT = 50;
const MAX_BYTES = 524288;
const cursor = value => typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value);

// A committed cursor is the only reason to continue an opening read. Never
// forward arbitrary native diagnostics or treat slot pressure as progress.
export function historyProgress(error) {
  if (error?.code === 'outcome_unknown' && error.stage === 'refresh') error = error.cause;
  if (error?.code !== 'backpressure') return;
  if (typeof error.historyProgress === 'string' && /^[1-9]\d{0,18}$/.test(error.historyProgress))
    return error.historyProgress;
  if (error.stage !== 'observation' || error.effect !== 'none' || error.retryable !== true ||
      typeof error.native_code !== 'string') return;
  return /^history_import:([1-9]\d{0,18})$/.exec(error.native_code)?.[1];
}

function append(page, delta, view, session) {
  if (delta.reset_required || delta.resync_required || (delta.view_id && delta.view_id !== view) ||
      delta.has_more !== false || !Array.isArray(delta.events) || !Array.isArray(page.records) ||
      delta.events.length > LIMIT || !cursor(delta.latest_cursor)) return null;
  let position = BigInt(page.cut);
  for (const event of delta.events) {
    if (event?.view_id !== view || event.session_id !== session ||
        event.cursor !== String(++position)) return null;
  }
  if (String(position) !== delta.latest_cursor) return null;
  if (!delta.events.length) return page;

  // The complete suffix must fit on its own. Its JSON includes both brackets,
  // so each older record costs its encoded bytes plus one separating comma.
  let bytes = Buffer.byteLength(JSON.stringify(delta.events));
  if (bytes > MAX_BYTES) return null;
  let start = page.records.length;
  const earliest = Math.max(0, start + delta.events.length - LIMIT);
  let prior = BigInt(page.cut);
  while (start > earliest) {
    const record = page.records[start - 1];
    if (record?.view_id !== view || record.session_id !== session || record.cursor !== String(prior--)) return null;
    bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
    if (bytes > MAX_BYTES) break;
    start--;
  }
  const records = page.records.slice(start).concat(delta.events);
  const first = records[0].cursor;
  const more = first !== '1' && (page.has_more || first !== page.records[0]?.cursor);
  return { ...page, records, cut: delta.latest_cursor, has_more: more, next: more ? first : null };
}

// Common admits a native record up to 1 MiB. Gateway adds journal metadata.
// Keep normal pages small and retry a refused read once, for one record only.
// Cursors and the grant-bound target are identical on both reads.
const SINGLE_RECORD_BYTES = 2 * 1024 * 1024;
export async function historyPage(call, target, range = {}) {
  let result;
  try {
    result = await call('history.page', target, {...range, limit:LIMIT});
  } catch (error) {
    if (error.code !== 'payload_too_large') throw error;
    result = await call('history.page', target, {...range, limit:1, max_bytes:SINGLE_RECORD_BYTES});
  }
  if (!result || (result.resync_required !== true && !Array.isArray(result.records)))
    throw Object.assign(Error('invalid_response'), {code:'invalid_response'});
  if (result.resync_required !== true) {
    const records = result.records;
    const budget = records.length === 1 ? SINGLE_RECORD_BYTES : MAX_BYTES;
    if (Buffer.byteLength(JSON.stringify(records)) > budget)
      throw Object.assign(Error('payload_too_large'), {code:'payload_too_large'});
  }
  return result;
}

export async function readHistoryWindow(entry, call, invalidate) {
  const page = entry.historyWindow;
  const view = page?.view_id ?? page?.records?.at(-1)?.view_id;
  if (view && cursor(page.cut) && entry.features.has('sync.pull')) {
    try {
      const delta = await call('sync.pull', entry.target, { view_id: view, after: page.cut, limit: LIMIT });
      // Forget a revoked cut before a replacement read can stall or fail.
      // A large or incomplete delta alone does not invalidate the view.
      if (delta.reset_required || (delta.view_id && delta.view_id !== view)) invalidate?.();
      else if (delta.resync_required) invalidate?.('resync');
      const updated = append(page, delta, view, entry.target.session_id);
      if (updated) return updated;
    } catch (error) {
      if (['cursor_expired','history_reverted','stale_cursor'].includes(error.code)) invalidate?.();
      else if (!['unsupported_capability','payload_too_large'].includes(error.code)) throw error;
    }
  }
  const current=await historyPage(call,entry.target);
  // A gateway may still own the previous full checkpoint on host restart.
  // Only retry an unpinned opening read against the freshly reset view.
  if (entry.preview && current.resync_required && !view) return historyPage(call,entry.target);
  return current;
}
