import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAppearance, changeAppearance, contrastRatio, currentAppearance, decodeTheme, defaultAppearance,
  encodeTheme, maxThemeBytes, presets, resolveAppearance, savedTheme, saveTheme,
} from './theme.js';

test('default palette uses the selected scheme and retains separate color choices', () => {
  const prefs = { ...defaultAppearance, light: { accent: '#17547b' } };
  const light = resolveAppearance('system', prefs, { dark: false });
  const dark = resolveAppearance('system', prefs, { dark: true });
  assert.equal(light.variables.accent, '#17547b');
  assert.equal(dark.variables.accent, '#3169c7');
  assert.equal(dark.variables['surface-l0'], '#0d0d0e');
  assert.equal(dark.variables['surface-l1'], '#19191a');
  assert.equal(dark.variables['surface-l2'], '#222223');
  assert.equal(dark.variables['surface-l3'], '#2c2c2c');
  assert.equal(dark.variables['accent-bright'], '#8bb6ff');
  assert.equal(dark.variables['composer-fill'], '#202020');
  assert.equal(light.variables['composer-fill'], '#f5f5f5');
  assert.equal(resolveAppearance('dark', { ...prefs, preset: 'neutral' }).variables['surface-l0'], '#191919');
  assert.equal(resolveAppearance('light', prefs, { dark: true }).scheme, 'light');
  assert.equal(resolveAppearance('dark', prefs, { dark: false }).scheme, 'dark');
  assert.equal(resolveAppearance('light', defaultAppearance).variables.accent, '#285fc2');
});

test('contrast survives presets, inverted surfaces, mid-grays and indistinguishable input colors', () => {
  const cases = Object.keys(presets).map(preset => ({ ...defaultAppearance, preset }));
  for (const color of ['#000000', '#ffffff', '#eeeeee', '#757575', '#777777', '#a6477b', '#379371', '#d02481', '#4934d4', '#333dcd']) {
    const overrides = { foreground: color, background: color, accent: color };
    cases.push({ ...defaultAppearance, light: overrides, dark: overrides });
  }
  for (const prefs of cases) {
    for (const mode of ['light', 'dark']) {
      for (const contrast of [false, true]) {
        const { variables: vars } = resolveAppearance(mode, prefs, { contrast });
        const minimum = contrast ? 7 : 4.5;
        for (const bg of ['surface-l0', 'surface-l1', 'surface-l2', 'surface-l3', 'surface-active',
          'surface-user-bubble', 'composer-fill', 'surface-code', 'surface-shell']) {
          for (const color of ['text-primary', 'text-secondary', 'text-muted', 'accent-bright',
            'good', 'warn', 'danger', 'shell-add', 'shell-del', 'shell-hunk']) {
            assert.ok(contrastRatio(vars[color], vars[bg]) >= minimum, color + ' on ' + bg);
          }
        }
        assert.ok(contrastRatio(vars.accent, vars['accent-ink']) >= minimum);
        assert.ok(contrastRatio(vars['accent-hover'], vars['accent-ink']) >= minimum);
        assert.ok(contrastRatio(vars.accent, vars['surface-l0']) >= 3);
      }
    }
  }
});

test('system accessibility takes precedence over animation, density and typography compose', () => {
  const prefs = { ...defaultAppearance, size: 18, width: 920, density: 'compact', motion: 'full',
    font: 'serif', monoFont: 'cascadia' };
  const { variables: vars } = resolveAppearance('system', prefs, { reduced: true });
  assert.equal(vars['dur-page'], '0ms');
  assert.equal(vars['dur-ripple'], '0ms');
  assert.equal(vars['ui-text'], '17px');
  assert.equal(vars['body-text'], '18px');
  assert.equal(vars['density-step'], '-4px');
  assert.equal(vars['reading-width'], '920px');
  assert.match(vars['font-sans'], /Georgia/);
  assert.match(vars['font-mono'], /^"Cascadia/);
  assert.equal(resolveAppearance('dark', { ...prefs, reduced: true }).reduced, true);
  assert.equal(resolveAppearance('light', { ...prefs, contrast: 'more' }).high, true);
  assert.equal(resolveAppearance('light', { ...prefs, contrast: 'normal' }, { contrast: true }).high, false);
});

test('theme transfer accepts complete known values only and rejects injected or malformed fields', () => {
  const appearance = { ...defaultAppearance, size: 18, light: { foreground: '#0123AB' } };
  const data = { version: 1, mode: 'light', appearance };
  assert.deepEqual(decodeTheme(encodeTheme('light', appearance)), data);
  for (const patch of [
    { preset: '__proto__' }, { size: '18' }, { font: 'url(https://invalid.example)' },
    { accent: 'red' }, { reduced: 'true' }, { density: null }, { width: 10000 },
    { light: { background: 'red' } }, { light: { foreground: '#123456 !important' } },
    { dark: { token: '#123456' } }, { light: [] }, { dark: null }, { motion: undefined },
  ]) assert.equal(decodeTheme(encodeTheme('light', { ...appearance, ...patch })), null);
  for (const text of ['wrong', 'null', '[]', '{}', JSON.stringify({ ...data, version: 2 }),
    JSON.stringify({ ...data, mode: 'url()' }), JSON.stringify({ ...data, extra: true }),
    ' '.repeat(maxThemeBytes) + JSON.stringify(data)]) assert.equal(decodeTheme(text), null);
});

test('the head entry restores the full palette before a store exists and only listens once', async t => {
  const original = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage };
  t.after(() => Object.assign(globalThis, original));
  const window = new EventTarget(), queries = [], styles = new Map();
  window.matchMedia = name => {
    queries.push(name);
    return Object.assign(new EventTarget(), { matches: false });
  };
  const root = { dataset: {}, style: { setProperty: (name, value) => styles.set(name, value) } };
  const document = { documentElement: root, getElementById: id => id === 'workbench-theme' ? {} : null };
  const saved = new Map([
    ['rw_local_theme_v1', 'dark'],
    ['rw_local_appearance_v1', encodeTheme('system', {
      ...defaultAppearance, dark: { background: '#10283b' }, density: 'compact', width: 920,
    })],
  ]);
  const storage = { getItem: key => saved.get(key), setItem: () => { throw Error('disabled'); } };
  Object.assign(globalThis, { document, window, localStorage: storage });
  const entry = await import('./theme.js?initial-paint');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.dataset.density, 'compact');
  assert.equal(styles.get('--surface-l0'), '#10283b');
  assert.equal(styles.get('--reading-width'), '920px');
  assert.equal(entry.getThemePreference(), 'dark');
  entry.setThemePreference('light');
  assert.equal(styles.get('--surface-l0'), '#ffffff');
  assert.equal(entry.getThemePreference(), 'light');
  assert.equal(queries.length, 3);
});

test('appearance tracks system changes once; storage failures do not prevent live editing', t => {
  const targets = new Map(), saved = new Map(), styles = new Map();
  const window = new EventTarget();
  window.matchMedia = name => {
    const query = new EventTarget();
    targets.set(name, query);
    return query;
  };
  const root = { dataset: {}, style: { setProperty: (name, value) => styles.set(name, value) } };
  const original = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage };
  t.after(() => Object.assign(globalThis, original));
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  Object.assign(globalThis, { document: { documentElement: root }, window, localStorage: storage });
  applyAppearance('system');
  const dark = targets.get('(prefers-color-scheme: dark)');
  dark.matches = true;
  dark.dispatchEvent(new Event('change'));
  assert.equal(styles.get('--surface-l0'), '#0d0d0e');
  assert.equal(root.dataset.theme, undefined);
  applyAppearance('light');
  assert.equal(targets.get('(prefers-color-scheme: dark)'), dark);
  assert.equal(styles.get('--surface-l0'), '#ffffff');
  assert.equal(changeAppearance({ ...defaultAppearance, width: 640 }), true);
  assert.equal(saveTheme('dark', defaultAppearance), true);
  assert.deepEqual(savedTheme(), { version: 1, mode: 'dark', appearance: defaultAppearance });
  storage.setItem = () => { throw Error('disabled'); };
  assert.equal(changeAppearance({ ...defaultAppearance, width: 920 }), false);
  assert.equal(currentAppearance().prefs.width, 920);
  assert.equal(styles.get('--reading-width'), '920px');
  assert.equal(savedTheme().mode, 'dark');
});
