import { el } from './dom.js';
import { rovewireMark, themeIcon } from './icons.js';
import { createSettingsPage, settingsButton, settingsSelect } from './settings-page.js';
import {
  changeAppearance, currentAppearance, decodeTheme, defaultAppearance, encodeTheme, maxThemeBytes,
  modes, resolveAppearance, savedTheme, saveTheme, themeOptions, validColor,
} from './theme.js';

export function colorModeControl(name, choose) {
  return el('fieldset', { class: name },
    el('legend', { class: 'sr-only', text: '颜色模式' }),
    ...modes.map(([value, label]) =>
      el('label', { class: name + '-option', title: label },
        el('input', { class: 'sr-only', type: 'radio', name, value, onchange: () => choose(value) }),
        themeIcon(value, 16), label)));
}

function paletteControl(choose) {
  const samples = new Map();
  const field = el('fieldset', { class: 'theme-palettes' },
    el('legend', { class: 'sr-only', text: '主题预设' }));
  for (const [value, label] of themeOptions.preset) {
    const radio = el('input', { type: 'radio', class: 'sr-only', name: 'preset', value, onchange: () => choose(value) });
    const sample = el('span', { class: 'theme-sample', 'aria-hidden': 'true' },
      rovewireMark(22), el('span', { text: 'Aa' }));
    field.append(el('label', { class: 'theme-palette', title: label }, radio, sample, label));
    samples.set(value, { radio, sample });
  }
  // Recompute inactive samples only when the mode or contrast changes.
  // A color picker drag only needs to paint the active scheme.
  let previous;
  function sync(theme) {
    for (const [preset, { radio, sample }] of samples) {
      radio.checked = theme.prefs.preset === preset;
      if (!radio.checked && previous?.scheme === theme.scheme && previous.high === theme.high &&
          previous.prefs.preset !== preset) continue;
      const { variables } = radio.checked ? theme : resolveAppearance(theme.scheme,
        { ...theme.prefs, preset, light: {}, dark: {} }, { contrast: theme.high });
      sample.style.backgroundColor = variables['surface-l0'];
      sample.style.color = variables['text-primary'];
      sample.style.setProperty('--palette-accent', variables.accent);
    }
    previous = theme;
  }
  return { field, sync };
}

function colorField(key, title, change) {
  const picker = el('input', { type: 'color', 'aria-label': '选择' + title });
  const hex = el('input', { type: 'text', 'aria-label': title + '色值', maxlength: '7',
    autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  // Some embedded WebKit builds turn type=color into an ordinary text
  // field. Keep a single editable value there, with the same color sample.
  const native = picker.type === 'color';
  const swatch = el('span', { class: 'setting-swatch' }, native && picker);
  const field = el(native ? 'div' : 'label', { class: 'setting-color' }, swatch, hex);
  const old = () => currentAppearance().wanted[key];
  function choose(value) {
    if (!validColor(value) || value.toLowerCase() === old().toLowerCase()) return;
    const { scheme, prefs } = currentAppearance();
    change({ ...prefs, [scheme]: { ...prefs[scheme], [key]: value } });
  }
  function commit() {
    const value = hex.value.trim();
    choose(value.startsWith('#') ? value : '#' + value);
    hex.value = old();
  }
  hex.addEventListener('change', commit);
  hex.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || !['Enter', 'Escape'].includes(event.key)) return;
    if (event.key === 'Escape' && hex.value === old()) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') hex.value = old();
    else commit();
    hex.select();
  });
  // A native picker can send several samples per frame while being dragged.
  let frame;
  picker.addEventListener('input', () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      choose(picker.value);
    });
  });
  picker.addEventListener('change', () => {
    cancelAnimationFrame(frame);
    frame = 0;
    choose(picker.value);
  });
  function sync(theme) {
    const value = theme.wanted[key];
    if (document.activeElement !== hex) hex.value = value;
    swatch.style.backgroundColor = value;
    if (native && picker.value !== value.toLowerCase()) picker.value = value;
  }
  return { field, sync };
}

function downloadTheme() {
  const { mode, prefs } = currentAppearance();
  const file = new Blob([encodeTheme(mode, prefs)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = el('a', { download: 'Rovewire-theme.json', href: url });
  link.click();
  requestAnimationFrame(() => URL.revokeObjectURL(url));
}

export function createAppearancePage({ onThemeChange }) {
  const page = createSettingsPage({
    id: 'appearance', title: '外观', category: '应用', icon: () => themeIcon('light', 18),
    description: '调整这台设备上的配色和阅读体验。',
  });
  const mode = colorModeControl('theme-mode', onThemeChange);
  const selects = new Map();
  const colors = new Map();
  const notice = el('p', { class: 'setting-feedback', role: 'status' });
  const prefs = () => currentAppearance().prefs;
  function change(next, message = '', output = notice) {
    const saved = changeAppearance(next);
    output.textContent = saved ? message : '更改已应用，但此浏览器无法保存偏好。';
  }
  function option(group, key, label, note, keywords = '') {
    const control = settingsSelect(label, themeOptions[key], value => change({ ...prefs(), [key]: value }));
    selects.set(key, control.querySelector('select'));
    group.row(key, label, note, control, keywords);
  }

  const visual = page.section('主题');
  visual.row('mode', '颜色模式', '', mode, '亮色 暗色 夜间 跟随系统 浅色 深色');
  const palettes = paletteControl(preset => change({ ...prefs(), preset, light: {}, dark: {} }));
  visual.row('preset', '主题预设', '切换预设将重置浅色和深色配色。', palettes.field,
    themeOptions.preset.map(([, name]) => name).join(' ') + ' 黄色');
  option(visual, 'contrast', '高对比度模式', '让文字、图标和控件更易辨别。', '无障碍');

  const custom = page.section('自定义配色');
  custom.group.classList.add('setting-palette-colors');
  const currentMode = el('span');
  const revertColors = settingsButton('还原配色', () => {
    const { scheme } = currentAppearance();
    change({ ...prefs(), [scheme]: {} });
  }, 'btn-ghost compact');
  custom.group.querySelector('h2').append(currentMode, revertColors);
  for (const [key, name] of [['accent', '强调色'], ['background', '背景'], ['foreground', '前景']]) {
    const color = colorField(key, name, change);
    colors.set(key, color);
    custom.row(key, name, '', color.field, '自定义颜色 色值 ' + (key === 'accent' ? '主题色' : name + '色'));
  }
  const adjusted = el('p', { class: 'setting-feedback', role: 'status' });
  custom.group.append(adjusted);
  const type = page.section('文字与布局');
  option(type, 'font', '字体', '选择界面和对话正文的字体。', '系统字体 衬线');
  option(type, 'size', '字号', '调整正文大小，界面文字会一同缩放。', '字体大小');
  option(type, 'monoFont', '等宽字体', '用于代码块和命令输出，未安装时使用本机字体。', '代码 终端');
  option(type, 'density', '界面密度', '调整列表与控件间距。', '紧凑 宽松');
  option(type, 'width', '对话正文宽度', '同时调整对话内容和输入框的最大宽度。', '阅读宽度');
  const motion = page.section('动态效果');
  option(motion, 'motion', '动画强度', '调整页面切换和控件反馈的节奏。', '动效');
  const reduce = el('input', { type: 'checkbox', role: 'switch', 'aria-label': '减少动态效果',
    onchange: () => change({ ...prefs(), reduced: reduce.checked }) });
  const reduceRow = motion.row('reduced', '减少动态效果', '关闭页面滑动和大部分动画。',
    el('label', { class: 'setting-switch' }, reduce, el('span')), '动效 无障碍');

  const manage = page.section('主题管理');
  const actions = (...controls) => el('div', { class: 'setting-actions' }, ...controls);
  function load({ mode, appearance }, message, output) {
    if (mode !== currentAppearance().mode) onThemeChange(mode);
    change(appearance, message, output);
  }
  const restore = settingsButton('恢复', () => {
    const snapshot = savedTheme();
    if (snapshot) load(snapshot, '已恢复保存的主题。');
    else notice.textContent = '找不到已保存的主题。';
  });
  restore.disabled = !savedTheme();
  const save = settingsButton('保存', () => {
    const saved = saveTheme(currentAppearance().mode, prefs());
    notice.textContent = saved ? '主题已保存在此浏览器。' : '此浏览器无法保存主题。';
    if (saved) restore.disabled = false;
  });
  manage.row('snapshot', '保存与恢复', '在此浏览器保留一份当前外观，方便稍后恢复。', actions(restore, save), '备份');
  const picker = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
  const open = settingsButton('导入', () => {
    cancelImport();
    picker.click();
  });
  const hint = '用 JSON 文件在设备之间传递外观设置。';
  const transfer = manage.row('transfer', '导入与导出', hint,
    actions(picker, open, settingsButton('导出', downloadTheme)), '主题文件');
  const feedback = transfer.querySelector('.setting-note');
  feedback.classList.add('setting-feedback');
  feedback.setAttribute('role', 'status');
  open.setAttribute('aria-describedby', feedback.id);
  let pendingImport;
  function cancelImport() {
    if (!pendingImport && feedback.textContent === hint) return;
    pendingImport = null;
    open.removeAttribute('aria-busy');
    feedback.classList.remove('is-error');
    if (feedback.textContent !== hint) feedback.textContent = hint;
  }
  // A slow file provider must not overwrite a later edit, restore or import.
  page.element.addEventListener('input', () => { if (pendingImport) cancelImport(); });
  picker.addEventListener('change', async () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file || !previous) return;
    const request = {};
    pendingImport = request;
    notice.textContent = '';
    open.setAttribute('aria-busy', 'true');
    if (document.activeElement === picker || document.activeElement === document.body) {
      open.focus({ preventScroll: true });
    }
    let profile, error;
    try {
      if (file.size > maxThemeBytes) error = '主题文件过大，请选择 16 KB 以内的 JSON 文件。';
      else profile = decodeTheme(await file.text());
    } catch {
      error = '无法读取文件，请重新选择。';
    }
    if (pendingImport !== request) return;
    cancelImport();
    if (profile) load(profile, '主题已导入。', feedback);
    else {
      feedback.classList.add('is-error');
      feedback.textContent = error || '无法识别主题，请选择从 Rovewire 导出的 JSON 文件。';
    }
    if (document.activeElement === open) transfer.scrollIntoView({ block: 'nearest' });
  });
  const reset = settingsButton('恢复默认', () => {
    load({ mode: 'system', appearance: defaultAppearance }, '已恢复默认外观。');
  });
  manage.row('reset', '恢复默认外观', '保留已保存的主题。', reset, '重置');
  manage.group.append(notice);

  let previous;
  function sync() {
    const theme = currentAppearance();
    if (previous === theme) return;
    cancelImport();
    previous = theme;
    for (const input of mode.elements) input.checked = input.value === theme.mode;
    currentMode.textContent = theme.scheme === 'dark' ? '深色' : '浅色';
    revertColors.disabled = !Object.keys(theme.prefs[theme.scheme]).length;
    palettes.sync(theme);
    for (const [key, select] of selects) select.value = theme.prefs[key];
    for (const color of colors.values()) color.sync(theme);
    const corrections = [['background', 'surface-l0', '背景'], ['foreground', 'text-primary', '前景'],
      ['accent', 'accent', '强调色']].filter(([key, variable]) =>
      theme.wanted[key].toLowerCase() !== theme.variables[variable]);
    adjusted.textContent = corrections.length
      ? '为了保持清晰，已自动调整' + corrections.map(([, , label]) => label).join('、') + '的显示颜色。' : '';
    selects.get('motion').disabled = theme.reduced;
    reduce.checked = theme.reduced;
    reduce.disabled = theme.systemReduced;
    reduceRow.querySelector('.setting-note').textContent = theme.systemReduced
      ? '系统已启用减少动态效果。' : '关闭页面滑动和大部分动画。';
  }
  page.show = () => {
    if (!previous) window.addEventListener('rw-appearance', sync);
    sync();
  };
  page.hide = () => {
    cancelImport();
    previous = null;
    window.removeEventListener('rw-appearance', sync);
  };
  return page;
}
