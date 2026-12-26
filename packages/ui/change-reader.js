import { featureEnabled } from './session-stream.js';

// A host can keep both change_id and file_id stable while replacing the files
// at a given index. R3 returns the same revision on a summary and its diffs.
// Older providers may omit identities entirely. Never drop a supplied one.
function sameChange(summary, result, file) {
  return result && ['turn_id', 'change_id', 'revision'].every(key => summary[key] === result[key]) &&
    (result.file_id == null || result.file_id === file.file_id);
}

function summaryEntry(value, seq) {
  const data = value?.data;
  if (data?.turn_id != null && data.turn_id !== String(seq)) throw Error('返回的文件列表与当前回合不符。');
  const available = value?.availability === 'available' && (!data?.availability || data.availability === 'available');
  return { loading: false, availability: available ? 'available' : 'unavailable',
    lifetime: value?.lifetime || 'session', data: available ? data : null, error: '', diffs: new Map() };
}

// Never retain transport messages, which may include local paths and IDs.
function failure(code) {
  if (code === 'unsupported_capability') return { availability: 'unavailable' };
  const error = code === 'payload_too_large' ? 'oversized' : code === 'permission_denied' ? 'denied' : 'failed';
  return { availability: 'error', error };
}

export function createChangeReader({ store, transport, render }) {
  const cache = store.changesCache;
  const readable = key => store.bindingReady && store.activeKey === key &&
    featureEnabled(store.sessions.get(key), 'changes.summary');

  async function loadSummary(key, seq) {
    const id = key + ':' + seq;
    if (!readable(key) || cache.has(id)) return;
    const loading = { loading: true, diffs: new Map() };
    cache.set(id, loading);
    try {
      const res = await transport.getChangesSummary(key, { seq });
      if (cache.get(id) !== loading) return;
      if (!readable(key)) return cache.delete(id);
      cache.set(id, summaryEntry(res.result?.value, seq));
    } catch (error) {
      if (cache.get(id) !== loading) return;
      if (!readable(key)) return cache.delete(id);
      cache.set(id, { loading: false, diffs: new Map(), ...failure(error?.code) });
    }
    if (store.activeKey === key) render();
  }

  async function toggleDiff(key, seq, index, open) {
    const id = key + ':' + seq;
    const entry = cache.get(id);
    const file = entry?.data?.files?.[index];
    const allowed = () => readable(key) && featureEnabled(store.sessions.get(key), 'changes.diff');
    if (!allowed() || entry?.availability !== 'available' || !Number.isSafeInteger(index) ||
        !file || file.binary || file.oversized) return;
    const fileKey = id + ':' + index;
    store.expandedChangeFiles.set(fileKey, open);
    const previous = entry.diffs.get(index);
    if (!open || (previous && !previous.error)) return render();

    const loading = { loading: true };
    entry.diffs.set(index, loading);
    render();
    // A permission change or replacement history window retires the entire
    // cache entry. Never let a late read repopulate it or start a retry.
    function current() {
      if (cache.get(id) !== entry || entry.diffs.get(index) !== loading) return false;
      if (allowed()) return true;
      entry.diffs.delete(index);
      return false;
    }
    function changed(fresh) {
      store.expandedChangeFiles.delete(fileKey);
      store.notice = { kind: 'warn', text: '文件列表已变化，已收起原来的差异。' };
      if (fresh) cache.set(id, fresh);
      else cache.delete(id);
      const refresh = fresh ? undefined : loadSummary(key, seq);
      render();
      return refresh;
    }

    const read = () => transport.getChangesDiff(key, { seq, index });
    try {
      let result;
      try {
        result = await read();
      } catch (error) {
        if (!current()) return;
        // The local service retains only a short list of summaries. Restore a
        // retired one once, and retry only for exactly the same file.
        if (error?.code !== 'invalid_request' || !file.file_id) throw error;
        const response = await transport.getChangesSummary(key, { seq });
        if (!current()) return;
        const fresh = summaryEntry(response.result?.value, seq);
        if (!sameChange(entry.data, fresh.data, file) || fresh.data.files?.[index]?.file_id !== file.file_id) {
          return changed(fresh);
        }
        result = await read();
      }
      if (!current()) return;
      const value = result.result?.value;
      if (value?.availability === 'available' && (!value.data?.availability || value.data.availability === 'available')) {
        if (!sameChange(entry.data, value.data, file)) return changed();
        entry.diffs.set(index, { loading: false, availability: 'available', data: value.data });
      } else entry.diffs.set(index, { loading: false, availability: 'unavailable' });
    } catch (error) {
      if (!current()) return;
      if (error?.code === 'stale_revision') return changed();
      entry.diffs.set(index, { loading: false, ...failure(error?.code) });
    }
    render();
  }

  return { loadSummary, toggleDiff };
}
