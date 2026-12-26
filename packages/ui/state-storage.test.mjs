import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore, STORAGE_KEYS as keys } from './state.js';

function sharedStorage(t, initial = {}) {
  const entries = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const reads = [], writes = [];
  function install(name, value) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else delete globalThis[name];
    });
  }
  install('localStorage', {
    getItem(key) { reads.push(key); return entries.get(key) ?? null; },
    setItem(key, value) { writes.push(key); entries.set(key, value); },
  });
  install('navigator', {});
  return { reads, writes, install, get: key => JSON.parse(entries.get(key) ?? 'null') };
}

test('independent editors keep unrelated unsent text, including through an authorized rebind', t => {
  const { get } = sharedStorage(t, {
    [keys.DRAFTS]: { old: 'unsent', b: 'initial' },
    [keys.PENDING_REQ]: { old: { requestId: 'unsettled' } },
    [keys.SELECTED_FILES]: { old: ['previous-resource'] },
  });
  const first = createStore(), second = createStore();
  second.saveDraft('b', 'edited elsewhere');
  assert.equal(first.drafts.b, 'initial');
  delete first.drafts.old;
  first.saveDraft('new', 'unsent');
  assert.deepEqual(get(keys.DRAFTS), { new: 'unsent', b: 'edited elsewhere' });
  second.saveDraft('b', '');
  const reopened = createStore();
  assert.deepEqual(reopened.drafts, { new: 'unsent', b: '' });
  assert.deepEqual(reopened.pendingRequests, { old: { requestId: 'unsettled' } });
  assert.deepEqual(reopened.selectedFiles, { old: ['previous-resource'] });
});

test('independent pending requests survive reload, and stale receipts cannot erase newer ones', t => {
  const { get } = sharedStorage(t);
  const a = createStore(), b = createStore();
  a.pendingRequests.a = { requestId: 'old', text: 'queued' };
  a.savePendingRequests();
  const stale = createStore();
  b.pendingRequests.b = { requestId: 'other' };
  b.savePendingRequests();
  assert.deepEqual(createStore().pendingRequests, { ...a.pendingRequests, ...b.pendingRequests });
  delete a.pendingRequests.a;
  a.savePendingRequests();
  assert.deepEqual(get(keys.PENDING_REQ), { b: { requestId: 'other' } });
  a.pendingRequests.a = { requestId: 'fresh' };
  a.savePendingRequests();
  delete stale.pendingRequests.a;
  stale.savePendingRequests();
  delete b.pendingRequests.b;
  b.savePendingRequests();
  assert.deepEqual(get(keys.PENDING_REQ), { a: { requestId: 'fresh' } });
});

test('file delivery merges only new metadata and never unions selections across bindings', t => {
  const previous = { resource_id: 'prior', sha256: 'c'.repeat(64) };
  const { get } = sharedStorage(t, {
    [keys.DELIVERIES]: [previous], [keys.SELECTED_FILES]: { old: ['prior'] },
  });
  const a = createStore(), b = createStore();
  const one = { resource_id: 'one', sha256: 'a'.repeat(64) };
  const two = { resource_id: 'two', sha256: 'b'.repeat(64) };
  a.inbox = [one, ...a.inbox];
  a.selectedFiles.a = ['one'];
  a.saveFiles();
  b.inbox = [two, ...b.inbox];
  b.selectedFiles.b = ['two'];
  b.saveFiles();
  assert.deepEqual(get(keys.DELIVERIES), [two, one, previous]);
  assert.deepEqual(get(keys.SELECTED_FILES), { old: ['prior'], a: ['one'], b: ['two'] });
  assert.deepEqual(a.selectedFiles, { old: ['prior'], a: ['one'] });
  assert.deepEqual(b.selectedFiles, { old: ['prior'], b: ['two'] });
  a.selectedFiles.a = [];
  a.saveFiles();
  b.selectedFiles.b = ['two', 'prior'];
  b.saveFiles();
  assert.deepEqual(createStore().selectedFiles, { old: ['prior'], a: [], b: ['two', 'prior'] });
  assert.deepEqual(createStore().inbox, [two, one, previous]);
});

test('typing batches one storage read per frame without re-parsing an unchanged snapshot', t => {
  const { reads, writes, install, get } = sharedStorage(t, {
    [keys.DRAFTS]: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i, 'long '.repeat(80)])),
  });
  const frames = new Map();
  let frame = 0;
  install('requestAnimationFrame', callback => { frames.set(++frame, callback); return frame; });
  install('cancelAnimationFrame', id => frames.delete(id));
  const store = createStore();
  const parse = t.mock.method(JSON, 'parse');
  reads.length = 0;
  for (let i = 1; i <= 50; i++) store.saveDraft('a', String(i), { typing: true });
  assert.equal(store.drafts.a, '50');
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  assert.equal(frame, 1);
  frames.get(frame)();
  store.saveDraft('a', 'final', { typing: true });
  store.flushDrafts();
  assert.ok(!frames.has(frame));
  store.flushDrafts();
  assert.deepEqual(reads, [keys.DRAFTS, keys.DRAFTS]);
  assert.deepEqual(writes, [keys.DRAFTS, keys.DRAFTS]);
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(get(keys.DRAFTS).a, 'final');
  assert.equal(Object.keys(get(keys.DRAFTS)).length, 201);
});

test('explicit flush and request receipts bypass a pending typing lock, with no delayed replay', t => {
  const { install, writes, get } = sharedStorage(t);
  let frame;
  install('requestAnimationFrame', callback => { frame = callback; return 1; });
  install('cancelAnimationFrame', () => {});
  const waiting = [];
  navigator.locks = { request(key, commit) {
    assert.equal(key, keys.DRAFTS);
    waiting.push(commit);
    return Promise.resolve();
  } };
  const a = createStore(), b = createStore();
  a.saveDraft('a', 'first', { typing: true });
  frame();
  a.saveDraft('a', 'second', { typing: true });
  frame();
  assert.equal(waiting.length, 1);
  assert.deepEqual(writes, []);
  b.saveDraft('b', 'other');
  a.pendingRequests.a = { requestId: 'pending' };
  a.savePendingRequests();
  assert.deepEqual(get(keys.PENDING_REQ).a, { requestId: 'pending' });
  a.flushDrafts();
  assert.deepEqual(get(keys.DRAFTS), { a: 'second', b: 'other' });
  b.saveDraft('b', 'newer');
  waiting[0]();
  assert.deepEqual(get(keys.DRAFTS), { a: 'second', b: 'newer' });
  assert.deepEqual(writes, [keys.DRAFTS, keys.PENDING_REQ, keys.DRAFTS, keys.DRAFTS]);
});

test('a failed storage write keeps local edits for retry without overwriting another tab', t => {
  const { get } = sharedStorage(t);
  const a = createStore(), b = createStore();
  const save = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('quota'); };
  const file = { resource_id: 'added', sha256: 'a'.repeat(64) };
  a.inbox = [file];
  a.selectedFiles.a = ['added'];
  a.saveFiles();
  a.saveDraft('a', 'unsaved');
  assert.equal(a.drafts.a, 'unsaved');
  assert.equal(get(keys.SELECTED_FILES), null);
  localStorage.setItem = save;
  b.saveDraft('b', 'saved');
  b.inbox = [{ resource_id: 'other' }];
  b.selectedFiles.b = ['other'];
  b.saveFiles();
  a.saveFiles();
  a.flushDrafts();
  assert.deepEqual(get(keys.DRAFTS), { a: 'unsaved', b: 'saved' });
  assert.deepEqual(get(keys.SELECTED_FILES), { a: ['added'], b: ['other'] });
  assert.deepEqual(get(keys.DELIVERIES), [file, { resource_id: 'other' }]);
});
