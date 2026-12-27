import { el, reveal } from './dom.js';
import { adapterKeywords } from './agent-connections.js';
import {
  agentIcon, backIcon, chevronIcon, closeIcon, connectionsIcon, folderIcon, keyboardIcon,
  pulseIcon, refreshIcon, searchIcon, settingsIcon,
} from './icons.js';
import { environmentLabel, gatewayReady, getHostEntries } from './state.js';
import { SIDEBAR_GROUPS, getSidebarGrouping, setSidebarGrouping } from './sidebar-model.js';
import { colorModeControl, createAppearancePage } from './settings-appearance.js';
import { createPairingPage } from './settings-pairing.js';
import { createSettingsPage, searchSettings, settingsButton, settingsSelect } from './settings-page.js';

function connectionWarning(store) {
  if (!store.status) return '';
  if (store.status.gateway?.state === 'error') return '服务异常';
  return store.sseConnected ? '' : '正在重连';
}

// The footer owns both actions and the menu anchor. Keep the list independent
// of whether the primary action opens local settings or an account menu.
export function createQuickSettings(callbacks) {
  const theme = colorModeControl('quick-theme', callbacks.onThemeChange);
  const trigger = el('button', {
    class: 'btn-ghost quick-settings-trigger', id: 'quick-settings-btn', type: 'button',
    title: '快捷设置', 'aria-label': '快捷设置', 'aria-controls': 'quick-settings',
    'aria-expanded': 'false', popovertarget: 'quick-settings',
  }, chevronIcon(15));
  function shortcut(icon, label, run) {
    return el('button', {
      class: 'btn-ghost quick-setting', type: 'button',
      onclick: () => { panel.hidePopover(); run(); },
    }, icon, label);
  }
  const panel = el('div', {
    id: 'quick-settings', class: 'popover-panel quick-settings', popover: 'auto', role: 'group',
    'aria-label': '快捷设置', onclick: event => event.stopPropagation(),
  }, theme,
    shortcut(pulseIcon(17), '连接与诊断', callbacks.onSettingsDiagnostics),
    shortcut(settingsIcon(17), '全部设置', callbacks.onOpenSettings));
  const settings = el('button', {
    id: 'settings-btn', class: 'btn-ghost settings-btn', type: 'button',
    'aria-controls': 'settings-root', 'aria-describedby': 'sidebar-status', onclick: callbacks.onToggleSettings,
  }, settingsIcon(18), '设置');
  const warning = el('span', { id: 'sidebar-status', class: 'sidebar-status', role: 'status' });
  const access = el('div', { class: 'settings-access', role: 'group', 'aria-label': '设置' },
    settings, warning, trigger);
  const footer = el('div', { class: 'sidebar-footer' }, access, panel);

  function position() {
    if (!panel.matches(':popover-open')) return;
    if (trigger.closest('[inert]')) return panel.hidePopover();
    const box = trigger.getBoundingClientRect();
    const footer = panel.parentElement;
    const bounds = footer.getBoundingClientRect();
    const gutter = parseFloat(getComputedStyle(footer).paddingInlineStart) || 8;
    const width = Math.min(320, bounds.width - 2 * gutter);
    panel.style.width = width + 'px';
    panel.style.left = Math.max(8, bounds.right - gutter - width) + 'px';
    panel.style.bottom = Math.max(8, innerHeight - box.top + 6) + 'px';
    panel.style.maxHeight = Math.max(0, box.top - 14) + 'px';
  }
  const resize = new ResizeObserver(position);
  panel.addEventListener('beforetoggle', event => {
    const opening = event.newState === 'open';
    trigger.setAttribute('aria-expanded', String(opening));
    if (!opening) return resize.disconnect();
    requestAnimationFrame(() => {
      if (!panel.matches(':popover-open')) return;
      resize.observe(panel.parentElement);
      position();
      if (!panel.matches(':popover-open')) return;
      reveal(panel, 'translateY(4px)', true);
      theme.querySelector(':checked')?.focus({ preventScroll: true });
    });
  });
  window.addEventListener('resize', position);
  function render(store) {
    const message = connectionWarning(store);
    if (warning.textContent !== message) warning.textContent = message;
    settings.setAttribute('aria-expanded', String(store.settingsOpen));
    for (const input of theme.elements) input.checked = input.value === store.theme;
    if (store.settingsOpen || store.newSessionDialogOpen || store.filterPopoverOpen) panel.hidePopover();
  }
  return { footer, trigger, panel, render };
}

export function connectionSummary(store) {
  if (!store.status) return '正在连接';
  if (store.status.gateway?.state === 'starting') return '正在启动';
  if (!gatewayReady(store.status)) return '本机服务不可用';
  if (!store.sseConnected) return '正在重连';
  const entries = getHostEntries(store.status, store.catalog);
  if (!entries.length) return store.catalogError ? '无法读取接入信息' : '暂无 Agent';
  return entries.filter(host => host.connected).length + '/' + entries.length + ' 已连接';
}

function createGeneralPage(callbacks) {
  const page = createSettingsPage({
    id: 'general', title: '常规', category: '应用', icon: () => settingsIcon(18),
    description: '管理工作台偏好和本机服务',
  });
  const workbench = page.section('工作台');
  const grouping = settingsSelect('会话列表分组',
    SIDEBAR_GROUPS.map(({ value, label }) => [value, label]), setSidebarGrouping);
  workbench.row('grouping', '会话列表分组', '选择侧栏中工作区和 Agent 的排列方式。', grouping, '排序 导航');
  function link(tab, id, title) {
    const label = el('span');
    const button = el('button', {
      type: 'button', id, class: 'btn-ghost setting-link', 'aria-label': title,
      onclick: () => callbacks.onDiagnostics(tab, id),
    }, label, chevronIcon(16));
    return { label, button };
  }
  const files = link('files', 'settings-files-btn', '文件收发箱');
  workbench.row('files', '文件收发箱', '查看、上传或另存本地文件。', files.button, '附件 下载');
  const service = page.section('本机服务');
  const diagnostic = link('overview', 'sidebar-diag-btn', '连接与诊断');
  const defaultNote = '检查运行环境和会话状态。';
  const connection = service.row('diagnostics', '连接与诊断', defaultNote,
    diagnostic.button, '设备 系统 操作系统 平台 运行环境 协议 日志 网关 Agent');
  const environmentNote = connection.querySelector('.setting-note');
  const failure = el('p', { class: 'setting-feedback', role: 'alert' });
  let stopping = false;
  let offline = false;
  const shutdown = settingsButton('退出', async () => {
    if (stopping) return;
    stopping = shutdown.disabled = true;
    failure.textContent = '';
    try {
      failure.textContent = await callbacks.onShutdown() || '';
    } finally {
      stopping = false;
      shutdown.disabled = offline;
    }
  }, 'btn-secondary is-danger-text');
  shutdown.id = 'shutdown-btn';
  const exit = service.row('shutdown', '退出 Rovewire', '停止本机服务和正在运行的任务。', shutdown, '关闭');
  exit.querySelector('.setting-copy').append(failure);
  page.sync = store => {
    grouping.querySelector('select').value = getSidebarGrouping();
    files.label.textContent = store.inbox.length + ' 个文件';
    diagnostic.label.textContent = connectionSummary(store);
    const environment = environmentLabel(store.catalog?.environment || store.status?.environment) || defaultNote;
    if (environmentNote.textContent !== environment) environmentNote.textContent = environment;
    exit.hidden = !callbacks.onShutdown || !store.status;
    offline = !store.sseConnected || callbacks.connectionView?.sessionReady === false;
    shutdown.disabled = stopping || offline;
  };
  return page;
}

function createShortcutPage() {
  const page = createSettingsPage({
    id: 'shortcuts', title: '快捷键', category: '应用', icon: () => keyboardIcon(18),
    description: '使用键盘浏览工作台和编辑消息',
  });
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  function key(group, id, name, ...keys) {
    group.row(id, name, '', el('div', { class: 'setting-keys' },
      ...keys.map(text => el('kbd', { text }))), keys.join(' '));
  }
  const app = page.section('导航');
  key(app, 'settings', '打开设置', modifier, ',');
  key(app, 'search', '搜索会话或设置', modifier, 'K');
  key(app, 'sidebar', '展开或收起桌面侧栏', modifier, 'B');
  key(app, 'back', '关闭当前菜单或返回上一级', 'Esc');
  const editing = page.section('消息');
  key(editing, 'send', '发送消息', 'Enter');
  key(editing, 'newline', '换行', 'Shift', 'Enter');
  key(editing, 'commands', '选择命令', '/');
  key(editing, 'mention', '查找可引用的文件或会话', '@');
  return page;
}

function createWorkspacePage(callbacks) {
  const page = createSettingsPage({
    id: 'workspaces', title: '工作区', category: '工作台', icon: () => folderIcon(18),
    description: '管理本机 Agent 可访问的目录',
  });
  const grants = page.section('已授权工作区');
  const add = settingsButton('添加工作区', () => callbacks.onDirectory('workspace'));
  grants.row('add', '目录授权', '移除授权后会保留原文件和会话。', add, '添加工作区 文件夹 撤销 移除');
  const list = el('div', { class: 'authorized-directories' });
  const notice = el('p', { class: 'setting-feedback', role: 'status' });
  grants.group.append(list, notice);
  let lastDirectories, lastDisabled;
  page.sync = store => {
    const managed = store.status?.connections;
    page.available = Boolean(managed && callbacks.onDirectory);
  };
  page.show = store => {
    const managed = store.status.connections;
    const disabled = Boolean(store.updatingWorkspaces || store.selectingSession || managed.updating ||
      !store.sseConnected || !store.status.ready || callbacks.connectionView?.sessionReady === false);
    // Directory snapshots are replaced by the gateway. Adapter progress
    // may bring fresh objects for identical grants; preserve keyboard focus.
    const directories = managed.directories ?? [];
    const changed = lastDirectories !== directories && (lastDirectories?.length !== directories.length ||
      directories.some(({ id, path, offline }, index) => {
        const prior = lastDirectories[index];
        return prior.id !== id || prior.path !== path || prior.offline !== offline;
      }));
    lastDirectories = directories;
    if (changed) {
      list.replaceChildren(...directories.map(directory =>
        el('div', { class: 'setting-directory' }, folderIcon(17),
          el('span', { class: 'setting-path', text: directory.path }),
          directory.offline && el('span', { class: 'setting-state', text: '离线' }),
          el('button', {
            class: 'btn-ghost icon-only', type: 'button', title: '撤销授权并移除工作区',
            'aria-label': '移除工作区 ' + directory.path, onclick: () => callbacks.onDirectory('remove', directory.id),
          }, closeIcon(16)))));
    }
    if (changed || disabled !== lastDisabled) {
      lastDisabled = disabled;
      add.disabled = disabled;
      for (const button of list.querySelectorAll('button')) button.disabled = disabled;
    }
    const role = store.workspaceNotice?.kind === 'error' ? 'alert' : 'status';
    const message = store.workspaceNotice?.text || '';
    if (notice.getAttribute('role') !== role) notice.setAttribute('role', role);
    if (notice.textContent !== message) notice.textContent = message;
  };
  return page;
}

function createAgentPage({ connectionView }, updates = false) {
  const page = createSettingsPage(updates ? {
    id: 'adapters', title: '适配器更新', category: '工作台', icon: () => refreshIcon(18),
    description: '更新将在下次连接时生效，当前会话可继续使用。',
  } : {
    id: 'agents', title: 'Agent 与连接', category: '工作台', icon: () => connectionsIcon(18),
    description: '查看工作台当前可用的 Agent 和连接状态。',
  });
  const summary = page.intro.textContent;
  const panel = el('div', { class: 'settings-agent-panel' });
  page.content.append(panel);
  let lastHosts;
  page.sync = store => {
    const managed = store.status?.connections && connectionView;
    page.available = updates
      ? Boolean(managed && Array.isArray(store.status.connections.adapters?.rows))
      : Boolean(managed || getHostEntries(store.status, store.catalog).length);
    const description = !updates && managed
      ? '连接本机 Agent 后，可以同步工作区。已连接的 Agent 可读写导入的目录。' : summary;
    if (page.intro.textContent !== description) page.intro.textContent = description;
    const keywords = updates ? '检查 安装 下载 版本 重试' : '连接管理 手动添加 扫描 忽略 恢复 离线导入 同步工作区';
    page.keywords = managed ? keywords + ' ' + adapterKeywords(store.status.connections, updates) : '';
  };
  page.show = store => {
    if (store.status?.connections && connectionView) {
      lastHosts = null;
      connectionView.mountSettings(panel, updates, !store.sseConnected || !store.status.ready);
      return;
    }
    // Gateways without installation management still expose live host status.
    connectionView?.unmountSettings(panel);
    const entries = getHostEntries(store.status, store.catalog);
    const key = JSON.stringify([store.sseConnected, entries.map(h => [h.host, h.label, h.version, h.connected])]);
    if (key === lastHosts) return;
    lastHosts = key;
    panel.replaceChildren(...entries.map(host => el('div', { class: 'setting-agent' },
      agentIcon(host.label, 19),
      el('span', { class: 'setting-path', text: host.label }),
      host.version && el('span', { class: 'setting-state', text: host.version }),
      el('span', { class: 'status-dot ' + (host.connected && store.sseConnected ? 'is-good' : 'is-warn') }),
      !store.sseConnected ? '正在重连' : host.connected ? '已连接' : '未连接')));
  };
  page.hide = () => connectionView?.unmountSettings(panel);
  return page;
}

// Keep the group list, search results and each detail's scroll container alive
// independently. Only the shell owns browser history and exits from this view.
export function createSettingsView(root, callbacks) {
  const shell = root.closest('#app-shell');
  const compact = () => shell.dataset.layout === 'compact';
  const back = el('button', {
    type: 'button', class: 'btn-ghost settings-back', onclick: () => callbacks.onBack({ exit: true }),
  }, backIcon(18), '返回工作台');
  const input = el('input', {
    type: 'search', placeholder: '搜索设置', 'aria-label': '搜索设置', autocomplete: 'off', maxlength: '120',
  });
  const menu = el('div', { class: 'settings-menu' });
  const results = el('div', { class: 'settings-menu', 'aria-label': '搜索结果', hidden: true });
  const searchStatus = el('span', { class: 'sr-only', role: 'status' });
  const nav = el('nav', { class: 'settings-nav', 'aria-label': '设置导航' },
    back, el('label', { class: 'settings-search' }, searchIcon(17), input), searchStatus, menu, results);
  const up = el('button', {
    type: 'button', class: 'btn-ghost settings-up', 'aria-label': '返回设置菜单', onclick: () => callbacks.onBack(),
  }, backIcon(18), '设置');
  const detail = el('div', { class: 'settings-detail-pane' }, el('header', { class: 'settings-mobile-bar' }, up));
  let pages, selected, active, currentStore, layer = null, wasOpen = false, returnTo, searchOnBack = false;
  let query = '', resultIds = '';

  function mount() {
    pages = [createGeneralPage, createAppearancePage, createShortcutPage, createWorkspacePage,
      createAgentPage, createPairingPage, options => createAgentPage(options, true)]
      .map(create => create(callbacks));
    const groups = new Map();
    for (const page of pages) {
      if (!groups.has(page.category)) {
        const group = el('section', { class: 'settings-nav-group' }, el('h2', { text: page.category }));
        groups.set(page.category, group);
        menu.append(group);
      }
      page.button = el('button', {
        type: 'button', class: 'btn-ghost settings-nav-link', 'aria-controls': page.element.id,
        dataset: { page: page.id }, onclick: event => activate(page, null, event.currentTarget),
      }, page.icon(), page.title, chevronIcon(15));
      groups.get(page.category).append(page.button);
      detail.append(page.element);
    }
    root.append(nav, detail);
    selected = pages[0];
    new MutationObserver(syncLayers).observe(shell, { attributes: true, attributeFilter: ['data-layout'] });
  }

  // Keep inactive content in place for scroll restoration; only the visible
  // page updates lists, subscribes to changes or talks to the gateway.
  function show(page) {
    if (active !== page) active?.hide?.();
    active = page;
    active?.show?.(currentStore);
  }

  function syncLayers() {
    if (!wasOpen) return;
    const narrow = compact();
    const showing = Boolean(layer);
    const focus = document.activeElement;
    if (root.dataset.detail !== String(showing)) root.dataset.detail = String(showing);
    if (nav.inert !== (narrow && showing)) nav.inert = narrow && showing;
    if (detail.inert !== (narrow && !showing)) detail.inert = narrow && !showing;
    show(detail.inert ? null : selected);
    if (nav.inert && nav.contains(focus)) selected.heading.focus({ preventScroll: true });
    if (detail.inert && detail.contains(focus)) selected.button.focus({ preventScroll: true });
  }

  function select(page, animate) {
    const changed = page !== selected;
    selected = page;
    if (changed || page.element.hidden) {
      for (const item of pages) {
        item.element.hidden = item !== page;
        if (item === page) item.button.setAttribute('aria-current', 'page');
        else item.button.removeAttribute('aria-current');
      }
    }
    syncLayers();
    if (changed && animate && !compact()) reveal(page.element, 'translateY(5px)', true);
  }

  function activate(page, row, button) {
    const push = layer !== page.id;
    returnTo = button;
    layer = page.id;
    select(page, true);
    if (push) callbacks.onSettingsNavigate?.(page.id);
    if (row) {
      row.node.setAttribute('tabindex', '-1');
      row.node.addEventListener('blur', () => row.node.removeAttribute('tabindex'), { once: true });
      row.node.focus({ preventScroll: true });
      const box = row.node.getBoundingClientRect();
      const viewport = page.element.getBoundingClientRect();
      page.element.scrollTop += box.top - viewport.top - (viewport.height - box.height) / 2;
    } else if (compact() || results.contains(button)) {
      page.heading.focus({ preventScroll: true });
    }
  }

  function updateSearch() {
    const next = input.value.trim();
    const hits = next ? searchSettings(pages, next) : [];
    const ids = hits.map(({ page, row }) => row?.id || page.id).join(' ');
    if (next === query && ids === resultIds) return;
    query = next;
    resultIds = ids;
    results.hidden = !query;
    menu.hidden = Boolean(query);
    if (!query) {
      results.replaceChildren();
      searchStatus.textContent = '';
      return;
    }
    results.replaceChildren(...hits.map(({ page, row }) => el('button', {
      type: 'button', class: 'btn-ghost settings-result',
      onclick: event => activate(page, row, event.currentTarget),
    }, page.icon(), el('span', { class: 'settings-result-label' },
      row?.label || page.title, row && el('small', { text: page.title })))));
    searchStatus.textContent = hits.length + ' 项结果';
    if (!hits.length) results.append(el('p', { class: 'settings-no-results', text: '没有匹配的设置' }));
    results.scrollTop = 0;
  }
  input.addEventListener('input', event => { if (!event.isComposing) updateSearch(); });
  input.addEventListener('compositionend', () => updateSearch());
  nav.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && input.value) {
      event.preventDefault();
      event.stopPropagation();
      input.value = '';
      updateSearch();
      input.focus({ preventScroll: true });
      return;
    }
    if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const targets = [input, ...(query ? results : menu).querySelectorAll('button:not([hidden])')];
    const index = targets.indexOf(event.target);
    if (index < 0 || targets.length < 2) return;
    if (event.key === 'Enter') {
      if (index !== 0 || !query) return;
      event.preventDefault();
      targets[1].click();
    } else {
      event.preventDefault();
      targets[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }
  });

  function render(store) {
    currentStore = store;
    if (!store.settingsOpen) {
      if (wasOpen) {
        show(null);
        layer = null;
        searchOnBack = false;
      }
      wasOpen = false;
      return;
    }
    if (!pages) mount();
    const opening = !wasOpen;
    if (opening) {
      returnTo = null;
      input.value = '';
      updateSearch();
    }
    wasOpen = true;
    let changed = false;
    for (const page of pages) {
      page.sync?.(store);
      if (page.button.hidden !== !page.available) {
        page.button.hidden = !page.available;
        changed = true;
      }
    }
    if (opening || changed) {
      for (const group of menu.children) group.hidden = !group.querySelector('button:not([hidden])');
    }
    if (query) updateSearch();
    const target = pages.find(page => page.available && page.id === layer);
    if (!selected.available || (layer && !target)) layer = null;
    select(target || (opening || !selected.available ? pages[0] : selected), false);
    if (opening && !store.diagnosticsOpen) {
      (compact() && layer ? selected.heading : back).focus({ preventScroll: true });
    }
  }

  function navigate(id) {
    layer = id || null;
    if (!wasOpen) return;
    const target = pages.find(page => page.available && page.id === layer);
    if (!target) layer = null;
    select(target || (compact() ? selected : pages[0]), true);
    if (searchOnBack && !layer) {
      searchOnBack = false;
      input.focus({ preventScroll: true });
      input.select();
    } else if (compact() && layer) {
      selected.heading.focus({ preventScroll: true });
    } else {
      const fallback = query ? results.querySelector('button') || back : selected.button;
      const previous = !layer && returnTo?.isConnected && !returnTo.closest('[hidden]') && returnTo;
      (previous || fallback).focus({ preventScroll: true });
    }
  }

  return {
    render, navigate,
    get page() { return layer; },
    back() {
      if (!layer) return false;
      navigate(null);
      return true;
    },
    focusSearch() {
      if (compact() && layer) {
        searchOnBack = true;
        callbacks.onBack();
      } else {
        input.focus({ preventScroll: true });
        input.select();
      }
    },
  };
}
