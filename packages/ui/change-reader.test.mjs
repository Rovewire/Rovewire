import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChangeReader } from './change-reader.js';
import { createStore } from './state.js';
import { deferContextLocation } from './workbench.js';

const version = { turn_id: 't', change_id: 'c', revision: '104' };
const first = { ...version, files: [{ file_id: 'f', path: 'old.js' }] };
const newer = { ...version, revision: '105', files: [{ file_id: 'f', path: 'new.js' }] };
const reply = (data, availability = 'available') => ({ result: { value: { ...data, data, availability } } });
const rejected = code => Promise.reject(Object.assign(Error(code), { code }));

function setup() {
  const store = Object.assign(createStore(), { activeKey: 's', bindingReady: true });
  const session = { key: 's', viewId: 'v', epoch: 'e', features: ['changes.summary', 'changes.diff'] };
  store.sessions.set(session.key, session);
  const transport = {
    getChangesSummary: async () => reply(first),
    getChangesDiff: async () => reply({ ...version, diff: 'unchanged' }),
  };
  const renders = [];
  const entry = () => store.changesCache.get('s:t');
  const reader = createChangeReader({ store, transport, render() { renders.push(entry()?.diffs.get(0)?.data?.diff); } });
  const load = () => reader.loadSummary('s', 't');
  const toggle = (open = true) => reader.toggleDiff('s', 't', 0, open);
  return { session, store, transport, load, toggle, entry, renders };
}

test('a successful response is rejected if it belongs to a different turn, file, change or revision', async () => {
  for (const mismatch of [{ turn_id: 'other' }, { change_id: 'other' }, { file_id: 'other' },
    { revision: '105' }, { revision: undefined }]) {
    const { store, transport, load, toggle, entry, renders } = setup();
    await load();
    transport.getChangesSummary = async () => reply(newer);
    transport.getChangesDiff = async () => reply({ ...version, ...mismatch, diff: 'wrong' });
    await toggle();
    assert.equal(entry().data, newer);
    assert.equal(entry().diffs.size, 0);
    assert.equal(store.expandedChangeFiles.has('s:t:0'), false);
    assert.match(store.notice.text, /文件列表已变化/);
    assert.equal(renders.includes('wrong'), false);
    transport.getChangesDiff = async () => reply({ ...version, revision: '105', diff: 'correct' });
    await toggle();
    assert.equal(entry().diffs.get(0).data.diff, 'correct');
  }
});

test('eviction permits a single retry only for an identical authorized file and revision', async () => {
  for (const next of [first, newer, { ...first, files: [{ file_id: 'other', path: 'old.js' }] }]) {
    const { transport, load, toggle, entry } = setup();
    await load();
    let reads = 0;
    transport.getChangesSummary = async () => reply(next);
    transport.getChangesDiff = async () => ++reads === 1 ? rejected('invalid_request') : reply({ ...version, diff: 'ok' });
    await toggle();
    assert.equal(reads, next === first ? 2 : 1);
    assert.equal(entry().diffs.get(0)?.data?.diff, next === first ? 'ok' : undefined);
  }
});

test('a replaced cache entry or a revoked operation discards late reads, retries and navigation', async () => {
  const { store, session, transport, load, toggle, entry, renders } = setup();
  const stale = Promise.withResolvers();
  transport.getChangesSummary = () => stale.promise;
  const request = load();
  store.changesCache.clear();
  transport.getChangesSummary = async () => reply(first);
  await load();
  stale.resolve(reply(newer));
  await request;
  assert.equal(entry().data, first);

  const history = [];
  const deferred = () => deferContextLocation(store, { seq: 't', fileIndex: 0 }, t => history.push(t));
  const locate = deferred();
  const delayed = Promise.withResolvers();
  transport.getChangesDiff = () => delayed.promise;
  const active = toggle();
  store.changesCache.clear();
  transport.getChangesSummary = async () => reply(newer);
  await load();
  delayed.resolve(reply({ ...version, diff: 'lost' }));
  await active;
  locate();
  assert.equal(history.length, 0);
  assert.equal(renders.includes('lost'), false);
  assert.equal(entry().diffs.size, 0);
  deferred()();
  assert.equal(history.length, 1);

  const late = Promise.withResolvers();
  transport.getChangesDiff = () => late.promise;
  const opening = toggle();
  let retries = 0;
  transport.getChangesSummary = () => retries++;
  session.features = ['changes.summary'];
  late.reject(Object.assign(Error(), { code: 'invalid_request' }));
  await opening;
  assert.equal(retries, 0);
  assert.equal(entry().diffs.size, 0);
});

test('a mismatched or unavailable summary never exposes files, and legacy data can still be opened', async () => {
  const { store, transport, load, toggle, entry } = setup();
  transport.getChangesSummary = async () => reply({ ...first, turn_id: 'other' });
  await load();
  assert.equal(entry().availability, 'error');
  assert.equal(entry().data, undefined);
  store.changesCache.clear();
  transport.getChangesSummary = async () => reply(first, 'unavailable');
  await load();
  assert.equal(entry().data, null);
  store.changesCache.clear();
  transport.getChangesSummary = async () => reply({ files: [{ path: 'legacy.js' }] });
  transport.getChangesDiff = async () => reply({ diff: 'legacy' });
  await load();
  await toggle();
  assert.equal(entry().diffs.get(0).data.diff, 'legacy');
});

test('failed summary and file reads retain only bounded categories, never transport messages or identifiers', async () => {
  for (const [code, category] of [
    ['payload_too_large', 'oversized'], ['permission_denied', 'denied'], ['internal_private_code', 'failed'],
    ['unsupported_capability', undefined],
  ]) {
    const { store, transport, load, toggle, entry } = setup();
    const fail = async () => { throw Object.assign(Error('private path and request_id'), { code }); };
    transport.getChangesSummary = fail;
    await load();
    assert.equal(entry().error, category);
    assert.doesNotMatch(JSON.stringify(entry()), /private|request_id/);
    store.changesCache.clear();
    transport.getChangesSummary = async () => reply(first);
    transport.getChangesDiff = fail;
    await load();
    await toggle();
    const file = entry().diffs.get(0);
    assert.equal(file.error, category);
    assert.doesNotMatch(JSON.stringify(file), /private|request_id/);
    assert.equal(file.availability, category ? 'error' : 'unavailable');
  }
});
