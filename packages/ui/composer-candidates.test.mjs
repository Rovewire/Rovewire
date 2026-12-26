import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './state.js';
import { createComposerCandidates } from './composer-candidates.js';

function fixture(capabilities = { files: true }) {
  const store = createStore();
  store.bindingReady = true;
  store.activeKey = 'a';
  store.sessions.set('a', { key: 'a', capabilities });
  const calls = [];
  const candidates = createComposerCandidates({
    store, render() {}, localCommands: () => [{ id: 'sync' }],
    transport: { getCandidates(key, { kind, query, signal }) {
      return new Promise((resolve, reject) => calls.push({ key, kind, query, signal, reject,
        reply(id) { resolve({ supported: true, candidates: [{ id }] }); } }));
    } },
  });
  const type = (text, cursor) => {
    store.drafts.a = text;
    return candidates.update(text, cursor);
  };
  return { store, calls, candidates, type };
}

test('slash completion stays available for a bare command but cannot replace its arguments', async () => {
  const { store, calls, candidates, type } = fixture();
  const bare = type('/S');
  calls[0].reply('summarize');
  await bare;
  assert.deepEqual(store.trigger.items.map(item => item.id), ['summarize', 'sync']);
  const edit = type('/summarize', 3);
  calls[1].reply('summarize');
  await edit;
  assert.equal(store.trigger.open, true);

  for (const draft of ['/summarize 保留这段话', '/summarize\t目录', '/summarize\n第一行\n第二行']) {
    for (const cursor of [1, 3, '/summarize'.length]) {
      const change = type(draft, cursor);
      assert.equal(calls.length, 2);
      await change;
      assert.equal(candidates.pending, false);
      assert.equal(store.trigger.open, false);
      assert.equal(store.drafts.a, draft);
    }
  }
});

test('adding arguments cancels a late slash menu and still permits file mentions', async () => {
  const { store, calls, candidates, type } = fixture();
  const search = type('/sum');
  const draft = '/summarize @readme';
  const change = type(draft, 4);
  assert.equal(calls[0].signal.aborted, true);
  calls[0].reply('summarize');
  await Promise.all([search, change]);
  assert.equal(candidates.pending, false);
  assert.equal(store.trigger.open, false);
  const mention = type(draft);
  assert.equal(calls[1].kind, 'file');
  calls[1].reply('README.md');
  await mention;
  assert.equal(store.trigger.kind, 'at');
  assert.equal(store.trigger.start, draft.indexOf('@'));
});

test('stale paths cannot be selected or overwrite newer results when requests finish in reverse order', async () => {
  const { store, calls, candidates, type } = fixture();
  const first = type('@a');
  calls[0].reply('alpha');
  await first;
  assert.equal(store.trigger.items[0].id, 'alpha');
  const second = type('@ab');
  assert.deepEqual(store.trigger.items, []);
  assert.equal(candidates.pending, true);
  const third = type('@abc');
  assert.equal(calls[1].signal.aborted, true);
  calls[2].reply('abc.txt');
  await third;
  calls[1].reply('ab.txt');
  await second;
  assert.equal(store.trigger.items[0].id, 'abc.txt');
  assert.equal(candidates.pending, false);
  assert.equal(store.trigger.end, 4);
});

test('session candidates work independently of file support and file failures', async () => {
  for (const files of [true, false]) {
    const { store, calls, type } = fixture({ files, candidateKinds: ['session'] });
    const pending = type('x @s');
    assert.equal(calls.length, files ? 2 : 1);
    if (files) calls[0].reject(Error('offline'));
    calls.at(-1).reply('session-two');
    await pending;
    assert.equal(store.trigger.items[0].group, 'session');
    assert.equal(store.trigger.start, 2);
  }
});

test('closing, changing session permissions or switching sessions invalidates candidate consumption', async () => {
  for (const kind of ['close', 'change', 'navigate']) {
    const { store, calls, candidates, type } = fixture();
    const pending = type('/doc');
    if (kind === 'close') candidates.close();
    if (kind === 'change') store.sessions.set('a', { key: 'a', epoch: '2' });
    if (kind === 'navigate') store.activeKey = 'b';
    calls[0].reply('doc');
    await pending;
    assert.equal(store.trigger.open, false);
    assert.equal(candidates.pending, false);
  }
});
