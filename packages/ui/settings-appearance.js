import { el } from './dom.js';
import { themeIcon } from './icons.js';
import { createSettingsPage, settingsButton, settingsSelect } from './settings-page.js';
import {
  changeAppearance, currentAppearance, decodeTheme, defaultAppearance, encodeTheme, maxThemeBytes,
  modes, resolveAppearance, savedTheme, saveTheme, themeOptions, validColor,
} from './theme.js';

function modePreviews(choose) {
  function scene(scheme) {
    return el('span', { class: 'theme-scene', dataset: { scheme }, 'aria-hidden': 'true' },
      el('span', { class: 'theme-scene-side' }),
      el('span', { class: 'theme-scene-prompt' }),
      el('span', { class: 'theme-scene-reply' }),
      el('span', { class: 'theme-scene-input' }));
  }
  const previews = el('fieldset', { class: 'theme-previews' },
    el('legend', { class: 'sr-only', text: '颜色模式' }),
    ...modes.map(([value, label]) =>
      el('label', { class: 'theme-preview', title: label },
        el('input', { type: 'radio', class: 'sr-only', name: 'theme', value, 'aria-label': label,
          onchange: () => choose(value) }),
        ...(value === 'system' ? [scene('light'), scene('dark')] : [scene(value)]))));
  function sync(theme) {
    for (const radio of previews.elements) radio.checked = radio.value === theme.mode;
    for (const scheme of ['light', 'dark']) {
      const { variables } = resolveAppearance(scheme, theme.prefs, { contrast: theme.high });
      for (const key of ['surface-l0', 'text-primary', 'accent-bright']) {
        previews.style.setProperty('--' + scheme + '-' + key, variables[key]);
      }
    }
  }
  return { previews, sync };
}

function colorField(key, title, change) {
  const picker = el('input', { type: 'color', 'aria-label': '选择' + title });
  const hex = el('input', { type: 'text', 'aria-label': title + '色值', maxlength: '7',
    autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const field = el('div', { class: 'setting-color' }, picker, hex);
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
    if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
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
    if (picker.value !== value.toLowerCase()) picker.value = value;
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
    description: '选择应用中的颜色、字体和布局',
  });
  const { previews, sync: syncPreviews } = modePreviews(onThemeChange);
  const selects = new Map();
  const colors = new Map();
  const notice = el('p', { class: 'setting-feedback', role: 'status' });
  const prefs = () => currentAppearance().prefs;
  function change(next, message = '') {
    const saved = changeAppearance(next);
    notice.textContent = saved ? message : '更改已应用，但此浏览器无法保存偏好。';
  }
  function option(group, key, label, note, keywords = '') {
    const control = settingsSelect(label, themeOptions[key], value => {
      const values = { ...prefs(), [key]: value };
      if (key === 'preset') {
        values.light = {};
        values.dark = {};
      }
      change(values);
    });
    selects.set(key, control.querySelector('select'));
    group.row(key, label, note, control, keywords);
  }

  const visual = page.section('视觉风格');
  visual.row('mode', '颜色模式', '使用浅色或深色模式，或跟随系统设置。', previews, '亮色 暗色 夜间');
  option(visual, 'contrast', '高对比度模式', '让文字、图标和控件更易辨别。', '无障碍');
  option(visual, 'preset', '主题', '选择预设会恢复它的浅色和深色配色。', '预设 青碧 暖灰 冷灰 钛灰 黄色');
  for (const [key, name, note] of [
    ['accent', '强调色', '用于选中项、按钮和链接。'],
    ['background', '背景', '设置当前模式下的背景色。'],
    ['foreground', '前景', '设置主要文字的颜色。'],
  ]) {
    const color = colorField(key, name, change);
    colors.set(key, color);
    visual.row(key, name, note, color.field, '自定义颜色 色值');
  }
  const adjusted = el('p', { class: 'setting-feedback' });
  visual.group.append(adjusted);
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
  function load({ mode, appearance }, message) {
    change(appearance, message);
    if (mode !== currentAppearance().mode) onThemeChange(mode);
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
  const open = settingsButton('导入', () => picker.click());
  picker.addEventListener('change', async () => {
    const file = picker.files?.[0];
    if (!file) return;
    picker.value = '';
    open.disabled = true;
    try {
      if (file.size > maxThemeBytes) {
        notice.textContent = '主题文件过大，请选择 16 KB 以内的 JSON 文件。';
        return;
      }
      const profile = decodeTheme(await file.text());
      if (profile) load(profile, '主题已导入。');
      else notice.textContent = '无法识别主题，请选择从 Rovewire 导出的 JSON 文件。';
    } catch {
      notice.textContent = '无法读取文件，请重新选择。';
    } finally { open.disabled = false; }
  });
  manage.row('transfer', '导入与导出', '用 JSON 文件在设备之间传递外观设置。',
    actions(picker, open, settingsButton('导出', downloadTheme)), '主题文件');
  const reset = settingsButton('恢复默认', () => {
    load({ mode: 'system', appearance: defaultAppearance }, '已恢复默认外观。');
  });
  manage.row('reset', '恢复默认外观', '保留已保存的主题。', reset, '重置');
  manage.group.append(notice);

  function sync() {
    const theme = currentAppearance();
    syncPreviews(theme);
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
  window.addEventListener('rw-appearance', sync);
  sync();
  return page;
}
