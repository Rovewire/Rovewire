import { el, reveal } from './dom.js';
import {
  agentIcon, backIcon, chevronIcon, closeIcon, fileTypeIcon, folderIcon, modelIcon, plusIcon,
  pulseIcon, refreshIcon, settingsIcon, themeIcon,
} from './icons.js';
import { getHostEntries } from './state.js';

function themeControl(name, choose) {
  return el('fieldset', { class: 'theme-options' },
    el('legend', { class: 'sr-only', text: '主题' }),
    ...[['system', '跟随系统'], ['light', '亮色'], ['dark', '暗色']].map(([value, label]) =>
      el('label', { class: 'theme-option' },
        el('input', { class: 'sr-only', type: 'radio', name, value,
          onchange: () => choose(value) }),
        themeIcon(value, 17), label)));
}

function syncTheme(control, theme) {
  for (const input of control.elements) input.checked = input.value === theme;
}

export function createQuickSettings(callbacks) {
  const theme = themeControl('quick-theme', callbacks.onThemeChange);
  const trigger = el('button', {
    class: 'btn-ghost quick-settings-trigger', id: 'quick-settings-btn', type: 'button',
    title: '快捷设置', 'aria-label': '快捷设置', 'aria-controls': 'quick-settings',
    'aria-expanded': 'false', popovertarget: 'quick-settings',
  }, chevronIcon(15));
  function shortcut(icon, label, run) {
    return el('button', {
      class: 'btn-ghost settings-row', type: 'button',
      onclick: () => { panel.hidePopover(); run(); },
    }, icon, label);
  }
  const agents = shortcut(modelIcon(17), 'Agent 与连接', callbacks.onConnections);
  const updates = shortcut(refreshIcon(17), '适配器更新', callbacks.onAdapterUpdates);
  const panel = el('div', {
    id: 'quick-settings', class: 'popover-panel quick-settings', popover: 'auto', role: 'group',
    'aria-label': '快捷设置', onclick: e => e.stopPropagation(),
    onkeydown: event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      panel.hidePopover();
      trigger.focus({ preventScroll: true });
    },
  }, el('div', { class: 'popover-label', text: '外观' }), theme, agents, updates,
    shortcut(pulseIcon(17), '连接与诊断', callbacks.onSettingsDiagnostics),
    shortcut(settingsIcon(17), '全部设置', callbacks.onOpenSettings));
  function position() {
    if (!panel.matches(':popover-open')) return;
    const box = trigger.getBoundingClientRect();
    const left = trigger.parentElement.getBoundingClientRect().left;
    panel.style.left = Math.max(8, Math.min(left, innerWidth - panel.offsetWidth - 8)) + 'px';
    panel.style.bottom = Math.max(8, innerHeight - box.top + 6) + 'px';
    panel.style.maxHeight = Math.max(0, box.top - 14) + 'px';
  }
  panel.addEventListener('beforetoggle', event => {
    const opening = event.newState === 'open';
    trigger.setAttribute('aria-expanded', String(opening));
    if (opening) requestAnimationFrame(() => {
      position();
      if (!panel.matches(':popover-open')) return;
      reveal(panel, 'translateY(4px)', true);
      theme.querySelector(':checked')?.focus({ preventScroll: true });
    });
  });
  window.addEventListener('resize', position);
  function render(store) {
    syncTheme(theme, store.theme);
    agents.hidden = !store.status?.connections;
    updates.hidden = !store.status?.connections?.adapters;
    agents.disabled = updates.disabled = !store.sseConnected || !store.status?.ready;
    if (store.newSessionDialogOpen || store.filterPopoverOpen) panel.hidePopover();
    position();
  }
  return { trigger, panel, render };
}

export function createSettingsView(root, callbacks) {
  const back = el('button', {
    class: 'btn-ghost icon-only compact settings-back', type: 'button', title: '返回工作台', 'aria-label': '返回工作台',
    onclick: callbacks.onBack,
  }, backIcon(19));
  const themes = themeControl('theme', callbacks.onThemeChange);
  const environment = el('span', { class: 'settings-detail' });
  const hosts = el('div', { class: 'settings-hosts' });
  const count = el('span', { class: 'settings-detail' });
  const openTab = (tab, icon, title, detail) => el('button', {
    id: tab === 'overview' ? 'sidebar-diag-btn' : 'settings-files-btn',
    type: 'button', class: 'btn-ghost settings-row', onclick: event => callbacks.onDiagnostics(tab, event.currentTarget.id),
  }, icon, title, detail, chevronIcon(15));

  const agents = el('button', {
    type: 'button', class: 'btn-ghost settings-row', onclick: callbacks.onConnections,
  }, modelIcon(18), 'Agent 与连接', el('span', { class: 'settings-detail', text: '管理接入和同步' }), chevronIcon(15));
  const updates = el('button', {
    type: 'button', class: 'btn-ghost settings-row', onclick: callbacks.onAdapterUpdates,
  }, refreshIcon(18), '适配器更新', el('span', { class: 'settings-detail' }), chevronIcon(15));
  const directoryList = el('div', { class: 'authorized-directories' });
  const addDirectory = el('button', {
    type: 'button', class: 'btn-ghost settings-row', onclick: () => callbacks.onDirectory('workspace'),
  }, plusIcon(18), '添加工作区');
  const directoryNotice = el('div', { class: 'workspace-feedback', role: 'status' });
  const directories = el('section', {}, el('h2', { text: '已授权工作区' }), directoryList, addDirectory, directoryNotice);
  const shutdown = el('button', {
    id: 'shutdown-btn', type: 'button', class: 'btn-ghost settings-row', text: '退出 Rovewire',
    onclick: callbacks.onShutdown,
  });
  const service = el('section', {}, shutdown);
  let directoryState;

  root.append(el('header', { class: 'chat-topbar page-heading' },
    el('div', { class: 'chat-topbar-left' }, back, el('h1', { class: 'chat-title', text: '设置' }))),
    el('div', { class: 'settings-content' },
      el('section', {}, el('h2', { text: '外观' }), themes),
      el('section', {}, el('h2', { text: '本机工作台' }),
        agents, updates,
        openTab('overview', pulseIcon(18), '连接与诊断', environment),
        hosts,
        openTab('files', fileTypeIcon('generic', 18), '文件收发箱', count)),
      directories,
      el('section', {}, el('h2', { text: '跨设备' }),
        ...['设备管理', '任务委派'].map(title => el('button', {
          class: 'btn-ghost settings-row', type: 'button', disabled: true,
        }, title, el('span', { class: 'settings-detail', text: '暂不可用' })))),
      service));

  function render(store) {
    const opening = root.hidden && store.settingsOpen;
    root.hidden = !store.settingsOpen;
    root.inert = store.diagnosticsOpen;
    if (root.hidden || root.inert) return;
    syncTheme(themes, store.theme);
    const managed = store.status?.connections;
    const offline = !store.sseConnected || !store.status?.ready;
    agents.hidden = !managed;
    agents.disabled = updates.disabled = offline;
    updates.hidden = !managed?.adapters;
    const updateCount = managed?.adapters?.rows?.filter(row => row.available).length;
    updates.querySelector('.settings-detail').textContent = updateCount ? updateCount + ' 项可更新' : '';
    directories.hidden = !managed;
    service.hidden = !callbacks.onShutdown || !store.status;
    shutdown.disabled = !store.sseConnected;
    if (managed) {
      const disabled = Boolean(store.updatingWorkspaces || store.selectingSession || managed.updating || offline);
      addDirectory.disabled = disabled;
      const state = JSON.stringify([managed.directories, disabled]);
      if (state !== directoryState) {
        directoryState = state;
        directoryList.replaceChildren(...(managed.directories ?? []).map(directory =>
          el('div', { class: 'settings-row' }, folderIcon(17),
            el('span', { class: 'settings-host-label', text: directory.path }),
            directory.offline && el('span', { class: 'settings-detail', text: '离线' }),
            el('button', {
              class: 'btn-ghost icon-only compact', type: 'button', disabled, title: '撤销授权并移除工作区',
              'aria-label': '移除工作区 ' + directory.path, onclick: () => callbacks.onDirectory('remove', directory.id),
            }, closeIcon(15)))));
      }
      directoryNotice.textContent = store.workspaceNotice?.text || '';
      directoryNotice.setAttribute('role', store.workspaceNotice?.kind === 'error' ? 'alert' : 'status');
    }
    environment.textContent = store.catalog?.environment || store.status?.environment || '本机';
    count.textContent = store.inbox.length + ' 个文件';
    const entries = getHostEntries(store.status, store.catalog);
    hosts.replaceChildren(...entries.map(host => el('div', { class: 'settings-row' },
      agentIcon(host.label, 18), el('span', { class: 'settings-host-label', text: host.label }),
      el('span', { class: 'settings-detail' },
        el('span', { class: 'status-dot ' + (host.connected && store.sseConnected ? 'is-good' : 'is-warn') }),
        !store.sseConnected ? '正在重连' : host.connected ? '已连接' : '未连接'))));
    if (!entries.length) hosts.append(store.catalogError ? '无法加载接入信息' : '暂无接入信息');
    if (opening) back.focus({ preventScroll: true });
  }

  return { render };
}
