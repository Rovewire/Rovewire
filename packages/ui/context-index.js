// History rows are immutable snapshots. Reconciliation preserves their array
// identity across live text updates and replaces it on redaction or paging.
const history = new WeakMap();
const tagged = new WeakMap();

function hasReference(row) {
  if (tagged.has(row)) return tagged.get(row);
  const text = row.text;
  const yes = typeof text === 'string' && text.includes('[rovewire-ref:');
  tagged.set(row, yes);
  return yes;
}

// Piggyback on the timeline's existing pass. Only pointers to committed
// resources are collected here; no Markdown or tool payload is parsed.
export function collectContext(rows) {
  if (!Array.isArray(rows) || history.has(rows)) return;
  const index = { resources: [], changes: [], latest: null, gaps: { count: 0, recent: [] } };
  history.set(rows, { pointers: index });
  return row => {
    if (row.kind === 'user' || row.kind === 'assistant') {
      if (row.kind === 'user') index.latest = null;
      if (row.restricted || (row.availability && row.availability !== 'available')) return;
      const reference = hasReference(row);
      if (reference || row.media?.length) index.resources.push({ row, reference });
    } else if (row.kind === 'event' && row.eventKey === 'workspace.changes') {
      const seq = row.value?.seq ?? row.cursor;
      if (seq == null || seq === '') return;
      index.latest = { seq, cursor: row.cursor, turn: row.value?.turn_id ?? seq };
      index.changes.push(index.latest);
    } else if (row.kind === 'turn' && row.turnId && row.turnId !== index.latest?.turn) {
      index.latest = null;
    } else if (row.kind === 'gap') {
      const { gaps } = index;
      gaps.count++;
      gaps.recent.unshift({ cursor: row.cursor, code: typeof row.code === 'string' && row.code.trim() || 'gap' });
      if (gaps.recent.length > 20) gaps.recent.pop();
    }
  };
}

// A standalone file inspector can open before the timeline is mounted.
// A task overview never initiates a history traversal.
export function projectContext(rows, project, cachedOnly) {
  if (!cachedOnly && !history.has(rows)) {
    const collect = collectContext(rows);
    if (collect) for (const row of rows) if (row && typeof row === 'object') collect(row);
  }
  const entry = history.get(rows);
  if (!entry) return;
  if (entry.pointers) {
    entry.index = project(entry.pointers);
    delete entry.pointers;
  }
  return entry.index;
}
