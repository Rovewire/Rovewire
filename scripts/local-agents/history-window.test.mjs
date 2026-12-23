import assert from 'node:assert/strict';
import test from 'node:test';
import { readHistoryWindow } from '../../apps/desktop/shared/service/history-window.mjs';

const record = (cursor, fields = {}) => ({
  view_id: 'view', session_id: 'session', cursor: String(cursor), ...fields,
});
const page = { records: [record(1)], cut: '1', has_more: false };
const session = (historyWindow = page) => ({
  historyWindow, target: { binding_id: 'binding', session_id: 'session' }, features: new Set(['sync.pull']),
});
const suffix = (events = []) => ({
  events, latest_cursor: events.at(-1)?.cursor ?? '1', has_more: false,
});

test('load the newest page first, then avoid replaying an unchanged transcript', async () => {
  const entry = session(null);
  const ops = [];
  const call = async (op, target, body) => {
    assert.equal(target, entry.target);
    ops.push([op, body]);
    return op === 'history.page' ? page : suffix();
  };
  entry.historyWindow = await readHistoryWindow(entry, call);
  assert.equal(await readHistoryWindow(entry, call), page);
  assert.deepEqual(ops, [
    ['history.page', { limit: 50 }],
    ['sync.pull', { view_id: 'view', after: '1', limit: 50 }],
  ]);
});

test('keep a rolling page with exact cursors and a tool result crossing the pull boundary', async () => {
  const start = 9007199254740993n;
  const records = Array.from({ length: 49 }, (_, i) => record(start + BigInt(i)));
  records.push(record(start + 49n, { kind: 'tool.changed', payload: { call_id: 'x' } }));
  const prior = { cut: records.at(-1).cursor, records, has_more: true, next: String(start) };
  const result = record(start + 50n, { kind: 'tool.result', payload: { call_id: 'x' } });
  const updated = await readHistoryWindow(session(prior), async () => suffix([result]));
  assert.equal(updated.cut, result.cursor);
  assert.equal(updated.next, String(start + 1n));
  assert.equal(updated.has_more, true);
  assert.deepEqual(updated.records, [...records.slice(1), result]);
});

test('use a fresh page on an ambiguous suffix, a missed window or an oversized combined page', async () => {
  for (const value of [
    suffix([record(3)]), suffix([record(2, { view_id: 'other' })]),
    suffix([record(2, { session_id: 'other' })]), { ...suffix(), latest_cursor: '2' },
    { ...suffix(), has_more: true }, suffix([record(2, { payload: 'x'.repeat(524288) })]),
    { code: 'stale_cursor' }, { code: 'unsupported_capability' }, { code: 'payload_too_large' },
  ]) {
    const ops = [];
    const fresh = { records: [record(9)], cut: '9', has_more: true, next: '9' };
    const updated = await readHistoryWindow(session(), async op => {
      ops.push(op);
      if (op === 'history.page') return fresh;
      if (value.code) throw value;
      return value;
    });
    assert.equal(updated, fresh);
    assert.deepEqual(ops, ['sync.pull', 'history.page']);
  }
});

test('do not retry or return cached data on revocation or transient gateway failures', async () => {
  for (const code of ['grant_denied', 'backpressure', 'gateway_unavailable']) {
    const calls = [];
    const error = Object.assign(Error(code), { code });
    await assert.rejects(readHistoryWindow(session(), async op => {
      calls.push(op);
      throw error;
    }), error);
    assert.deepEqual(calls, ['sync.pull']);
  }
});

test('history-only bindings and empty sessions require no subscription support', async () => {
  const entry = session();
  entry.features.clear();
  for (const current of [entry, session({ records: [], cut: '0' })]) {
    assert.equal(await readHistoryWindow(current, async op => op), 'history.page');
  }
});
