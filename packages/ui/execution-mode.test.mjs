import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canSelectMode, confirmedMode, matchesMode, modeLabel } from './execution-mode.js';

const executionMode = { revision: 'v1', mode_id: 'plan', source: 'effective' };
const session = {
  key: 's', mode: 'continue', executionMode,
  features: ['mode.list', 'mode.select'], capabilities: { operations: {
    'mode.list': { enabled: true }, 'mode.select': { enabled: true, scopes: ['session'] },
  } },
};

test('execution mode is optional and independent of session access and permission presets', () => {
  assert.equal(modeLabel({ mode: 'read', permissions: { current: 'plan' } }), '');
  assert.equal(modeLabel(session), 'plan');
  assert.equal(modeLabel({ executionMode: { ...executionMode, source: 'cached' } }), 'plan（缓存）');
  assert.equal(modeLabel({ executionMode: { mode_id: null } }), '');
  assert.equal(canSelectMode(session), true);
  for (const change of [
    { mode: 'read' }, { running: true }, { occupancy: 'external_locked' },
    { executionMode: null }, { executionMode: { mode_id: 'plan' } },
    { capabilities: {} }, { capabilities: { operations: { 'mode.select': { scopes: 'session_and_host_default' } } } },
    { capabilities: { operations: { 'mode.select': { enabled: false, scopes: ['session'] } } } },
    { capabilities: { operations: { ...session.capabilities.operations, 'mode.list': { enabled: false } } } },
  ]) assert.equal(canSelectMode({ ...session, ...change }), false);
});

test('a changed revision or mode makes the displayed choices stale', () => {
  assert.equal(matchesMode(executionMode, { ...executionMode }), true);
  assert.equal(matchesMode(executionMode, { ...executionMode, revision: 'v2' }), false);
  assert.equal(matchesMode({ ...executionMode, mode_id: 'build' }, executionMode), false);
  assert.equal(matchesMode(null, executionMode), false);
});

test('mode switching requires a matching receipt, revision, scope and snapshot', () => {
  const ok = {
    receipt: { state: 'completed', effect: 'applied' }, scope_effect: 'session',
    current: executionMode, revision: 'v1',
  };
  assert.equal(confirmedMode(ok, session, 'plan'), true);
  assert.equal(confirmedMode(ok, session, 'other'), false);
  assert.equal(confirmedMode(ok, { ...session, executionMode: null }, 'plan'), false);
  for (const change of [{ scope_effect: 'session_and_host_default' }, { current: null }, { revision: 'v2' },
    { receipt: { state: 'accepted', effect: 'admitted' } }, { receipt: { state: 'completed', effect: 'unknown' } }]) {
    assert.equal(confirmedMode({ ...ok, ...change }, session, 'plan'), false);
  }
});
