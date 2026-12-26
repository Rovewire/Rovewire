import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from './state.js';
import { useFakeDom } from './test-dom.mjs';
import { buildTimelineSegments } from './timeline-model.js';
import { createTimelineView } from './timeline-view.js';

const tool = { kind: 'tool', callId: 'edit', name: 'edit', status: 'completed', availability: 'available' };
const stepFor = row => buildTimelineSegments([row]).segments[0].steps[0];

test('expanded tool logs and Pi diffs preserve leading indentation, blank lines and trailing whitespace', t => {
  const { root } = useFakeDom(t);
  const store = createStore();
  const output = '    pass  \n\n\treturn\n';
  const diff = ' context\n-old\n+new  \n\n';
  const session = { key: 's', host: 'pi', rows: [{ ...tool, output, details: { diff } }] };
  store.activeKey = session.key;
  store.bindingReady = true;
  store.sessions.set(session.key, session);
  store.expandedSteps.set('s:tool:edit', true);
  const view = createTimelineView({}, { close() {} }, new Map());
  root.append(view.element);
  t.after(view.disconnect);
  view.update(session, store);
  assert.equal(root.querySelector('.step-detail-pre').textContent, output);
  assert.equal(root.querySelector('.diff-code-view').textContent, diff);
});

test('blank logs do not create empty disclosures or mask a useful patch or diagnostic', () => {
  const blank = ' \t\n ';
  const empty = stepFor({ ...tool, output: blank, error: blank, details: { diff: blank, patch: blank } });
  assert.equal(empty.hasDetail, false);
  assert.equal(empty.output, '');
  assert.equal(empty.piDetails, null);
  const patch = '\n  context\r\n+next\r\n';
  const error = '  at check()\n';
  const step = stepFor({ ...tool, output: blank, error, details: { diff: blank, patch } });
  assert.equal(step.piDetails.diff, patch);
  assert.equal(step.errorText, error);
  const failed = stepFor({ ...tool, status: 'failed', error: { name: 'Error', reason: error } });
  assert.equal(failed.errorText, 'Error: ' + error);
  assert.equal(step.output, '');
  assert.equal(step.hasDetail, true);
});

test('unavailable tool outputs are never read, even with independently available arguments', () => {
  for (const access of [{ availability: 'restricted' }, { availability: 'not_recorded' }, { restricted: true }]) {
    const step = stepFor({ kind: 'tool', name: 'read', status: 'completed', ...access,
      argumentsState: 'available', arguments: { path: 'public.txt' },
      get output() { assert.fail('read unavailable output'); },
      get details() { assert.fail('read unavailable diff'); },
      get error() { assert.fail('read unavailable error'); },
    });
    assert.equal(step.hasDetail, true);
    assert.match(step.summary, /public\.txt/);
    assert.equal(step.output, '');
    assert.equal(step.errorText, '');
    assert.equal(step.piDetails, null);
  }
});
