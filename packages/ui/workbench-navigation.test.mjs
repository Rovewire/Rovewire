import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindBackGesture } from './workbench-navigation.js';

function gesture() {
  const listeners = new Map();
  const root = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    setPointerCapture(id) { this.captured = id; },
  };
  const page = {
    contains: () => true, classList: { add() {}, remove() {} }, matches: () => false,
    getAnimations: () => [], getBoundingClientRect: () => ({ left: 0 }), clientWidth: 390, style: {},
  };
  const scroller = { closest: () => null };
  let backs = 0;
  bindBackGesture(root, () => page, () => backs++);
  const dispatch = (type, x, y = 210, target = scroller) => listeners.get(type)({
    type, target, pointerType: 'touch', pointerId: 7, isPrimary: true,
    clientX: x, clientY: y, timeStamp: type === 'pointerdown' ? 1 : 361,
  });
  return { root, page, dispatch, get backs() { return backs; } };
}

test('transfer of implicit capture from a child scroller must not cancel the edge gesture', () => {
  const g = gesture();
  g.dispatch('pointerdown', 9);
  g.dispatch('pointermove', 29);
  assert.equal(g.root.captured, 7);
  g.dispatch('lostpointercapture', 58);
  g.dispatch('pointermove', 198);
  assert.equal(g.page.style.translate, '189px 0');
  g.dispatch('pointerup', 198);
  g.dispatch('lostpointercapture', 198, 210, g.root);
  assert.equal(g.page.style.translate, '');
  assert.equal(g.backs, 1);
});

test('shell cancellation, short drags, scrolling and touches outside the edge never navigate', () => {
  for (const kind of ['pointercancel', 'lostpointercapture', 'short', 'vertical', 'outside', 'control']) {
    const g = gesture();
    const x = kind === 'short' ? 50 : 198;
    const target = kind === 'control' ? { closest: () => ({}) } : undefined;
    g.dispatch('pointerdown', kind === 'outside' ? 100 : 9, 210, target);
    if (kind === 'vertical') g.dispatch('pointermove', 12, 280);
    g.dispatch('pointermove', x);
    if (kind.endsWith('cancel') || kind.endsWith('capture')) g.dispatch(kind, x, 210, g.root);
    g.dispatch('pointerup', x);
    assert.ok(!g.page.style.translate, kind);
    assert.equal(g.backs, 0, kind);
  }
});
