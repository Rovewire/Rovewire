// Only the known options below are allowed to reach style properties. A theme
// file never carries CSS, URLs, environment details or session information.
export const presets = {
  glacier: ['Rovewire',      ['#ffffff', '#171717', '#285fc2'], ['#191919', '#f2f2f2', '#3169c7']],
  tide:    ['青碧',           ['#f8fcfb', '#132626', '#0f766e'], ['#131d1e', '#e9f5f4', '#2db6a5']],
  paper:   ['暖灰',           ['#fcfaf6', '#302a26', '#95512c'], ['#211e1c', '#f4efe6', '#d99266']],
  mist:    ['冷灰',           ['#f7f9fc', '#192331', '#475980'], ['#171c25', '#e6ebf5', '#88a7da']],
  alloy:   ['钛灰与黄',       ['#f3f3f2', '#232424', '#e4b722'], ['#1c1d1e', '#f3f2ee', '#ecc645']],
};
const fonts = {
  system: '"Segoe UI Variable Text", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif',
  sans: '"Inter", "Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif',
  serif: 'Georgia, "Noto Serif SC", "Songti SC", SimSun, serif',
};
const monoFonts = {
  system: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  jetbrains: '"JetBrains Mono", "Cascadia Code", ui-monospace, Consolas, monospace',
  cascadia: '"Cascadia Code", "Cascadia Mono", Consolas, ui-monospace, monospace',
};
export const modes = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']];
export const themeOptions = {
  preset: Object.entries(presets).map(([key, [name]]) => [key, name]),
  contrast: [['system', '跟随系统'], ['more', '开启'], ['normal', '关闭']],
  font: [['system', '系统默认'], ['sans', '无衬线'], ['serif', '衬线']],
  monoFont: [['system', '系统默认'], ['jetbrains', 'JetBrains Mono'], ['cascadia', 'Cascadia Code']],
  size: [13, 14, 15, 16, 17, 18, 20].map(n => [n, n + ' px']),
  density: [['compact', '紧凑'], ['normal', '标准'], ['relaxed', '宽松']],
  width: [[640, '紧凑'], [768, '标准'], [920, '宽'], [1080, '超宽']],
  motion: [['subtle', '轻柔'], ['normal', '标准'], ['full', '舒展']],
};

export const defaultAppearance = {
  preset: 'glacier', contrast: 'system', font: 'system', monoFont: 'jetbrains',
  size: 15, density: 'normal', width: 768, motion: 'normal', reduced: false,
  light: {}, dark: {},
};

const activeKey = 'rw_local_appearance_v1';
const savedKey = 'rw_local_appearance_backup_v1';
export const maxThemeBytes = 16 * 1024;
export const validColor = color => typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validOverrides(colors) {
  return object(colors) && Object.entries(colors).every(([key, value]) =>
    ['background', 'foreground', 'accent'].includes(key) && validColor(value));
}

// Validation is atomic. Reject unsupported versions and unknown keys rather
// than partially applying a file and silently discarding part of a theme.
export function decodeTheme(text) {
  if (typeof text !== 'string' || text.length > maxThemeBytes) return null;
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const prefs = data?.appearance;
  if (!object(data) || data.version !== 1 || Object.keys(data).length !== 3 ||
      !modes.some(([id]) => data.mode === id) || !object(prefs) ||
      Object.keys(prefs).length !== Object.keys(defaultAppearance).length ||
      typeof prefs.reduced !== 'boolean' || !validOverrides(prefs.light) || !validOverrides(prefs.dark) ||
      !Object.entries(themeOptions).every(([key, choices]) =>
        choices.some(([id]) => prefs[key] === id))) return null;
  return data;
}

export function encodeTheme(mode, appearance) {
  return JSON.stringify({ version: 1, mode, appearance }, null, 2);
}

function readTheme(key) {
  try { return decodeTheme(localStorage.getItem(key)); } catch { return null; }
}

function writeTheme(key, mode, appearance) {
  try {
    localStorage.setItem(key, encodeTheme(mode, appearance));
    return true;
  } catch {
    return false;
  }
}

export function savedTheme() { return readTheme(savedKey); }
export function saveTheme(mode, appearance) { return writeTheme(savedKey, mode, appearance); }

const white = '#ffffff';
const black = '#000000';
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

function mix(from, to, portion) {
  const target = rgb(to);
  return '#' + rgb(from).map((channel, i) =>
    Math.round(channel + (target[i] - channel) * portion).toString(16).padStart(2, '0')).join('');
}

function luminance(hex) {
  const [r, g, b] = rgb(hex).map(n => n / 255).map(n =>
    n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

export function contrastRatio(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const bestInk = color => contrastRatio(color, white) > contrastRatio(color, black) ? white : black;

// Search in the direction of a known accessible endpoint. The final check is
// against a rounded 8-bit color, including for grays close to the threshold.
function adjust(from, to, accepts) {
  if (accepts(from)) return from;
  let low = 0, high = 1;
  for (let i = 0; i < 9; i++) {
    const middle = (low + high) / 2;
    if (accepts(mix(from, to, middle))) high = middle;
    else low = middle;
  }
  return mix(from, to, high);
}

// Custom colors are independent in the two modes. Derive auxiliary surfaces,
// text and state colors from the real canvas, even when its polarity changes.
export function resolveAppearance(mode, prefs, system = {}) {
  const scheme = mode === 'system' ? system.dark ? 'dark' : 'light' : mode;
  const high = prefs.contrast === 'more' || (prefs.contrast === 'system' && system.contrast);
  const [base, foreground, accent] = presets[prefs.preset][scheme === 'dark' ? 2 : 1];
  const wanted = { background: base, foreground, accent, ...prefs[scheme] };
  const ink = bestInk(wanted.background);
  const dark = ink === white;
  const paper = dark ? black : white;
  const minimum = high ? 7 : 4.5;
  const fits = color => contrastRatio(color, ink) >= minimum;
  const canvas = adjust(wanted.background, paper, fits);
  // Interpolate from the same rounded endpoints so all intermediate
  // surfaces stay within the tested range, even on saturated backgrounds.
  const height = dark ? 0.128 : 0.09;
  const front = adjust(mix(canvas, ink, height), canvas, fits);
  const surface = level => mix(canvas, front, level / height);
  const visible = (color, ratio = minimum) =>
    contrastRatio(color, front) >= ratio && contrastRatio(color, canvas) >= ratio;
  const text = color => adjust(color, ink, value => visible(value));
  const primary = text(wanted.foreground);
  const secondary = text(mix(primary, canvas, dark ? 0.23 : 0.27));
  const muted = text(mix(primary, canvas, 0.4));
  const button = adjust(wanted.accent, ink, value =>
    contrastRatio(value, canvas) >= 3 && contrastRatio(value, bestInk(value)) >= minimum);
  const buttonInk = bestInk(button);
  const hover = mix(button, buttonInk === white ? black : white, 0.1);
  const good = text(dark ? '#69d3a3' : '#187350');
  const warn = text(dark ? '#f0bc63' : '#925208');
  const danger = text(dark ? '#ff8a98' : '#b72942');
  const alpha = (color, value) => color + Math.round(value * 255).toString(16).padStart(2, '0');
  const density = { compact: -4, normal: 0, relaxed: 4 }[prefs.density];
  const reduced = Boolean(prefs.reduced || system.reduced);
  const scale = { subtle: 0.8, normal: 1, full: 1.15 }[prefs.motion];
  const duration = value => reduced ? '0ms' : Math.round(value * scale) + 'ms';
  const px = value => value + 'px';
  const variables = {
    'surface-l0': canvas,
    'surface-l1': surface(dark ? 0.014 : 0.031),
    'surface-l2': dark ? surface(0.055) : canvas,
    'surface-l3': dark ? surface(0.072) : canvas,
    'surface-hover': alpha(ink, high ? 0.09 : 0.052),
    'surface-active': surface(dark ? 0.1 : 0.088),
    'surface-user-bubble': surface(dark ? 0.087 : 0.064),
    'surface-code': surface(dark ? 0.044 : 0.031),
    'surface-shell': surface(dark ? 0.024 : 0.038),
    'composer-fill': dark ? front : surface(0.033),
    'text-primary': primary, 'text-secondary': secondary, 'text-muted': muted,
    'border-l1': alpha(ink, high ? 0.3 : 0.07),
    'border-l2': alpha(ink, high ? 0.45 : 0.14),
    'border-l3': alpha(ink, high ? 0.6 : 0.18),
    'shadow-l2': dark ? 'none' : '0 1px 4px rgb(0 0 0 / 5%)',
    'shadow-l3': dark ? '0 5px 20px rgb(0 0 0 / 20%)' : '0 6px 24px rgb(0 0 0 / 10%)',
    scrim: alpha(black, dark ? 0.48 : 0.24),
    'wordmark-filter': dark ? 'invert(1)' : 'none',
    'shell-text': primary, 'shell-muted': muted, 'shell-border': 'var(--border-l2)',
    'shell-add': good, 'shell-del': danger, 'shell-hunk': text(dark ? '#7dd3fc' : '#125582'),
    accent: button, 'accent-ink': buttonInk, 'accent-bright': text(wanted.accent),
    'accent-hover': contrastRatio(hover, canvas) >= 3 ? hover : button, 'accent-soft': alpha(button, 0.1),
    good, 'good-soft': alpha(good, 0.11),
    warn, 'warn-soft': alpha(warn, 0.11), 'warn-border': alpha(warn, 0.3),
    danger, 'danger-soft': alpha(danger, 0.1), 'danger-border': alpha(danger, 0.3),
    'ripple-color': alpha(ink, 0.11), 'ripple-on-primary': alpha(buttonInk, 0.17),
    'font-sans': fonts[prefs.font], 'font-mono': monoFonts[prefs.monoFont],
    'body-text': px(prefs.size), 'ui-text': px(prefs.size - 1),
    'ui-caption': px(Math.max(11, prefs.size - 3)), 'ui-heading': px(prefs.size + 1),
    'reading-width': px(prefs.width), 'density-step': px(density),
    'menu-row': px(32 + density + Math.max(0, prefs.size - 15)),
    'dur-tier1-in': duration(145), 'dur-tier1-out': duration(115),
    'dur-tier2': duration(230), 'dur-tier3-press': duration(90),
    'dur-tier3-release': duration(190), 'dur-ripple': duration(330),
    'dur-page': duration(260),
  };
  return { mode, scheme, dark, reduced, systemReduced: Boolean(system.reduced), high: Boolean(high), wanted, variables, prefs };
}

let current, media;

export function currentAppearance() { return current; }

// Keep the original three-way preference in the app store. Only subscribe
// once, including across repeated visits to the settings workspace.
export function applyAppearance(mode, prefs = current?.prefs || readTheme(activeKey)?.appearance || defaultAppearance) {
  if (!media) {
    media = {
      dark: window.matchMedia('(prefers-color-scheme: dark)'),
      contrast: window.matchMedia('(prefers-contrast: more)'),
      reduced: window.matchMedia('(prefers-reduced-motion: reduce)'),
    };
    for (const query of Object.values(media)) {
      query.addEventListener('change', () => applyAppearance(current.mode));
    }
  }
  current = resolveAppearance(mode, prefs, {
    dark: media.dark.matches, contrast: media.contrast.matches, reduced: media.reduced.matches,
  });
  const root = document.documentElement;
  if (mode === 'system') delete root.dataset.theme;
  else root.dataset.theme = mode;
  root.dataset.reducedMotion = String(current.reduced);
  root.dataset.contrast = current.high ? 'more' : 'normal';
  root.dataset.density = prefs.density;
  root.style.colorScheme = current.dark ? 'dark' : 'light';
  for (const [name, value] of Object.entries(current.variables)) {
    root.style.setProperty('--' + name, value);
  }
  window.dispatchEvent(new Event('rw-appearance'));
}

export function changeAppearance(prefs) {
  applyAppearance(current.mode, prefs);
  return writeTheme(activeKey, current.mode, prefs);
}
