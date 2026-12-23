import { createQuickSettings } from './settings-view.js';
import { createSessionLauncher } from './session-launcher.js';
import { el, reveal, retirePanel } from './dom.js';
import {
  agentIcon,
  chevronIcon,
  closeIcon,
  conversationIcon,
  filterIcon,
  fileTypeIcon,
  folderIcon,
  moreIcon,
  plusIcon,
  refreshIcon,
  searchIcon,
  settingsIcon,
  sidePanelIcon,
} from './icons.js';
import {
  forkOriginLabel,
  formatRelativeTime,
  gatewayReady,
  getHostEntries,
  groupSessionsByWorkspace, workspaceChoices,
  hostLabel,
  launchTarget,
  waitingForAgent,
  workbenchHint,
} from './state.js';

export function createSidebarView(rootEl, callbacks) {
  let listScrollEl;
  let currentStore;
  let actionAnchor;
  const rowKeys = new WeakMap();
  const groupHeads = new Map();
  const rowKey = item => JSON.stringify([item.host, item.hostRef, item.workspaceId, item.nativeHandle || item.boundKey]);
  const actions = el('div', {
    id: 'session-actions', class: 'popover-panel session-actions', role: 'group', popover: 'auto', tabindex: '-1',
    'aria-label': '会话操作', onclick: event => event.stopPropagation(),
    onkeydown: event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = actionAnchor?.trigger;
      const row = actionAnchor?.restoreRow && trigger.closest('.session-item')?.querySelector('.session-row:enabled');
      actions.hidePopover();
      (row || trigger)?.focus({ preventScroll: true });
    },
  });
  function detachActionTrigger() {
    if (!actionAnchor) return;
    if (actionAnchor.key) {
      actionAnchor.trigger.setAttribute('aria-expanded', 'false');
      actionAnchor.trigger.popoverTargetElement = null;
    }
    actionAnchor = null;
  }

  // Keep the popover mounted while catalog and stream updates replace the list.
  actions.addEventListener('beforetoggle', event => {
    if (event.newState === 'closed') detachActionTrigger();
  });
  window.addEventListener('resize', positionActions);
  new ResizeObserver(positionActions).observe(rootEl);
  document.body.append(actions);
  const searchInput = el('input', {
    id: 'sidebar-search', class: 'sidebar-search-input', type: 'search',
    placeholder: '搜索会话、目录或 Agent', 'aria-label': '搜索会话、工作目录或 Agent',
    autocomplete: 'off', autofocus: true, oninput: () => renderResults(true),
  });
  const searchButton = el('button', {
    id: 'search-btn', class: 'btn-ghost icon-only compact', type: 'button',
    title: '搜索会话 (Ctrl / ⌘ K)', 'aria-label': '搜索会话', 'aria-haspopup': 'dialog',
    'aria-controls': 'session-search', 'aria-keyshortcuts': 'Control+k Meta+k', onclick: () => toggleSearch(true),
  }, searchIcon(19));
  const brandRow = el('div', { class: 'sidebar-brand-row' },
    el('img', { class: 'brand-mark', src: '/wordmark.svg', alt: 'Rovewire', width: 122, height: 32 }),
    searchButton);
  const filterWrap = el('div', { class: 'sidebar-filter-wrap' });
  const header = el('div', { class: 'sidebar-top' },
    el('div', { class: 'sidebar-header-tools' }, brandRow, filterWrap));

  const searchStatus = el('div', { class: 'search-summary', role: 'status' });
  const results = el('div', { class: 'search-results' });
  const searchDialog = el('dialog', {
    id: 'session-search', class: 'session-search', 'aria-label': '搜索会话',
    onclick: e => { if (e.target === searchDialog) toggleSearch(false); },
    onkeydown: e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        toggleSearch(false);
        return;
      }
      const rows = [...results.querySelectorAll('.session-row:not(:disabled)')];
      if (e.key === 'Enter' && e.target === searchInput) {
        e.preventDefault();
        rows[0]?.click();
      } else if (['ArrowDown', 'ArrowUp'].includes(e.key) && (e.target === searchInput || rows.includes(e.target))) {
        e.preventDefault();
        const next = rows.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1);
        (next < 0 ? searchInput : rows[next])?.focus();
      }
    },
  }, el('div', { class: 'search-content' },
    el('div', { class: 'sidebar-search-box' }, searchIcon(21), searchInput,
      el('button', {
        class: 'btn-ghost search-clear', type: 'button', text: '清空', 'aria-label': '清空搜索',
        onclick: () => {
          searchInput.value = '';
          renderResults(true);
          searchInput.focus();
        },
      }),
      el('button', { class: 'btn-ghost icon-only', type: 'button', title: '关闭搜索 (Esc)',
        'aria-label': '关闭搜索', onclick: () => toggleSearch(false) }, closeIcon(19))),
    searchStatus, results));
  document.body.append(searchDialog);

  function renderResults(reset = false) {
    if (!searchDialog.open) return;
    const store = currentStore;
    const { groups, counts } = groupSessionsByWorkspace(
      store.catalog?.sessions || [], store.catalog?.workspaces || [],
      { boundSessions: store.sessions, activeKey: store.activeKey, drafts: store.drafts,
        searchQuery: searchInput.value, status: store.status });
    const scroll = results.scrollTop;
    const focused = rowKeys.get(results.querySelector('.session-row:focus'));
    searchStatus.textContent = !store.sseConnected && store.catalog ? '连接中断，已加载的会话暂时无法打开'
      : store.catalogError ? '目录刷新失败，结果可能不完整'
      : !store.catalog ? '正在加载会话目录…'
        : (searchInput.value.trim() ? '已加载的会话中匹配 ' : '全部工作区 · 已加载 ') + counts.all + ' 个会话';
    const nodes = groups.flatMap(group => [
      el('h3', { class: 'search-folder', title: group.fullPath || group.name }, folderIcon(15), group.name),
      ...group.items.map(item => renderSessionRow(item, store, true)),
    ]);
    if (store.catalog && !nodes.length) nodes.push(el('div', { class: 'sidebar-empty',
      text: searchInput.value.trim() ? '没有匹配的会话' : '暂无会话' }));
    results.replaceChildren(...nodes, ...renderLoadMore(store, ''));
    results.scrollTop = reset ? 0 : scroll;
    if (focused) {
      const row = [...results.querySelectorAll('.session-row:enabled')].find(node => rowKeys.get(node) === focused);
      (row || searchInput).focus({ preventScroll: true });
    }
  }

  function toggleSearch(open) {
    if (!open) return searchDialog.close();
    if (!searchDialog.open) {
      if (actionAnchor) actions.hidePopover();
      searchDialog.showModal();
      renderResults(true);
    }
    searchInput.focus({ preventScroll: true });
    searchInput.select();
  }

  const newButton = el('button', {
    id: 'new-session-btn', class: 'btn-secondary sidebar-new-btn', type: 'button',
    'aria-haspopup': 'dialog', 'aria-controls': 'new-session-dialog',
    onclick: event => {
      event.stopPropagation();
      callbacks.onNewSession();
    },
  }, plusIcon(17), el('span', { text: '新建会话' }));
  const actionRow = el('div', { class: 'sidebar-action-wrap' }, newButton);
  header.append(actionRow);
  let launchGroupId;
  const launcher = createSessionLauncher(callbacks);
  const launchBody = el('div', { class: 'new-session-body' }, launcher.root);
  const launchDialog = el('dialog', {
    id: 'new-session-dialog', class: 'new-session-dialog', 'aria-labelledby': 'new-session-heading',
    onclick: event => {
      event.stopPropagation();
      if (event.target === launchDialog) callbacks.onClosePopovers();
    },
    onkeydown: event => event.stopPropagation(),
    oncancel: event => {
      event.preventDefault();
      if (!launcher.goBack()) callbacks.onClosePopovers();
    },
  },
    el('header', { class: 'new-session-heading' },
      launcher.back, el('h2', { id: 'new-session-heading' }, launcher.title),
      el('button', {
        type: 'button', class: 'btn-ghost icon-only', 'aria-label': '关闭新建会话',
        title: '关闭 (Esc)', onclick: callbacks.onClosePopovers,
      }, closeIcon(19))),
    launchBody);
  document.body.append(launchDialog);

  function renderNewSessionDialog(store) {
    newButton.disabled = store.selectingSession || waitingForAgent(store.status);
    const direct = !store.activeKey && !store.catalog?.workspaces?.length && !store.catalogError;
    newButton.setAttribute('aria-controls', direct ? 'conversation-root' : 'new-session-dialog');
    newButton.setAttribute('aria-haspopup', direct ? 'false' : 'dialog');
    if (direct) newButton.removeAttribute('aria-expanded');
    else newButton.setAttribute('aria-expanded', String(store.newSessionDialogOpen));
    if (!store.newSessionDialogOpen) {
      if (launchDialog.open) {
        launchDialog.close();
        launcher.reset();
        const trigger = groupHeads.get(launchGroupId) || newButton;
        launchGroupId = null;
        if (!store.selectingSession) callbacks.onReturnFocus(trigger);
      }
      return;
    }
    launcher.render(store);
    if (!launchDialog.open) {
      launchDialog.showModal();
      launchBody.scrollTop = 0;
      launchBody.querySelector('.workspace-picker:not([hidden]) .workspace-trigger:enabled, .workspace-action:not([hidden]):enabled, .start-composer:not([hidden]) textarea')?.focus({ preventScroll: true });
    }
  }

  const statusLabels = { all: '全部', running: '运行中', awaiting: '待处理' };
  function renderFilterPopover(store, hostEntries, counts) {
    if (!store.filterPopoverOpen) return null;

    const hostOptions = [
      { id: '', label: '全部 Agent' },
      ...hostEntries.map((h) => ({ id: h.host, label: h.label || hostLabel(h.host, store.status) })),
    ];

    const section = (title, options) => el('section', { class: 'filter-section', 'aria-label': title },
      el('div', { class: 'popover-label', text: title }),
      el('div', { class: 'filter-options' }, ...options));

    return el(
      'div',
      {
        class: 'popover-panel filter-popover',
        role: 'group',
        'aria-label': '筛选会话',
        onclick: (e) => e.stopPropagation(),
      },
      section('会话状态', Object.entries(statusLabels).map(([id, label]) => el('button', {
        type: 'button', class: 'popover-option' + (store.statusFilter === id ? ' is-selected' : ''),
        'data-filter': id, 'aria-pressed': String(store.statusFilter === id),
        onclick: () => callbacks.onFilterChange?.({ statusFilter: id }),
      }, el('span', { class: 'popover-option-title', text: label }),
      el('span', { class: 'filter-count', text: String(counts[id]) })))),
      section('Agent', hostOptions.map((opt) =>
        el(
          'button',
          {
            class: `popover-option${store.hostFilter === opt.id ? ' is-selected' : ''}`,
            type: 'button',
            'data-host-filter': opt.id, 'aria-pressed': String(store.hostFilter === opt.id),
            onclick: () => callbacks.onFilterChange?.({ hostFilter: opt.id }),
          },
          opt.id ? agentIcon(opt.label, 15) : null,
          el('span', { class: 'popover-option-title', text: opt.label, title: opt.label })
        )
      )),
      el('button', { id: 'refresh-catalog-btn', class: 'popover-option',
        type: 'button', onclick: () => callbacks.onRefresh?.() }, refreshIcon(16), '刷新会话目录')
    );
  }

  function positionActions() {
    if (!actionAnchor || !actions.matches(':popover-open')) return;
    const { trigger, point, group, key } = actionAnchor;
    const rect = trigger.getBoundingClientRect();
    const list = listScrollEl.getBoundingClientRect();
    if (!rect.width || ((key || group) && (rect.bottom < list.top || rect.top > list.bottom))) {
      actions.hidePopover();
      return;
    }
    const top = point?.y ?? (rect.bottom + actions.offsetHeight + 10 < innerHeight
      ? rect.bottom + 4 : rect.top - actions.offsetHeight - 4);
    const left = point?.x ?? rect.right - actions.offsetWidth;
    actions.style.top = Math.max(6, Math.min(innerHeight - actions.offsetHeight - 6, top)) + 'px';
    actions.style.left = Math.max(6, Math.min(innerWidth - actions.offsetWidth - 6, left)) + 'px';
  }

  function actionButton(icon, title, run, disabled = false) {
    return el('button', {
      type: 'button', class: 'popover-option', disabled,
      onclick: () => { actions.hidePopover(); run(); },
    }, icon, el('span', { class: 'popover-option-title', text: title }));
  }

  function showActions(label, items) {
    const open = actions.matches(':popover-open');
    const focused = actions.querySelector('button:focus')?.textContent;
    actions.setAttribute('aria-label', label);
    actions.replaceChildren(...items);
    if (!open) actions.showPopover();
    positionActions();
    const buttons = [...actions.querySelectorAll('button:enabled')];
    if (!open || focused) {
      (buttons.find(button => button.textContent === focused) || buttons[0] || actions).focus({ preventScroll: true });
    }
  }

  function showRowActions(trigger, item, store, { point, restoreRow } = {}) {
    detachActionTrigger();
    actionAnchor = { trigger, key: rowKeys.get(trigger), point, restoreRow };
    trigger.popoverTargetElement = actions;
    trigger.setAttribute('aria-expanded', 'true');
    const active = Boolean(item.boundKey && item.boundKey === store.activeKey);
    const host = getHostEntries(store.status, store.catalog).find(h => h.host === item.host);
    const ready = store.sseConnected && gatewayReady(store.status) && host?.connected &&
      (!active || store.bindingReady) && !store.selectingSession;
    const directory = workspaceChoices(store.catalog.workspaces).find(dir => dir.key === item.groupKey);
    const { workspaceId } = launchTarget(directory, host);
    const action = (icon, title, run) => actionButton(icon, title, run, !ready);
    const items = [
      el('div', { class: 'popover-label' }, agentIcon(host?.label, 16), host?.label || item.host),
      active ? action(refreshIcon(17), '同步会话', () => callbacks.onSyncSession?.())
        : action(conversationIcon(17), '打开会话', () => callbacks.onSelectSession?.(item)),
      action(sidePanelIcon(17), '会话详情', () => callbacks.onSelectSession?.(item, 'activity')),
      action(fileTypeIcon('generic', 17), '文件收发箱', () => callbacks.onSelectSession?.(item, 'files')),
    ];
    if (workspaceId && workspaceId === item.workspaceId && !store.catalogError) {
      items.push(action(plusIcon(17), '在此目录新建会话', () => callbacks.onCreateSession?.(item.host, workspaceId)));
    }
    items.push(el('div', { class: 'action-limit', text: ready ? '重命名、归档暂不可用' : '等待会话连接就绪' }));
    showActions('会话操作', items);
  }

  function renderContextActions(store) {
    const { group } = actionAnchor;
    if (!group) {
      showActions('侧栏操作', [
        actionButton(plusIcon(17), '新建会话', () => newButton.click(), newButton.disabled),
        actionButton(searchIcon(17), '搜索会话', () => {
          // A modal opened from a dismissed popover needs a durable return target.
          searchButton.focus({ preventScroll: true });
          toggleSearch(true);
        }),
        actionButton(refreshIcon(17), '刷新会话目录', () => callbacks.onRefresh?.()),
      ]);
      return;
    }

    // Refreshes replace the header. Only the current directory's grants apply.
    const trigger = groupHeads.get(group.id);
    if (!trigger) return actions.hidePopover();
    actionAnchor.trigger = trigger;
    const collapsed = store.collapsedGroups.has(group.id);
    const items = [];
    const directory = !group.isGeneral && workspaceChoices(store.catalog?.workspaces)
      .find(dir => dir.key === group.groupKey);
    if (directory && [...directory.byHost.values()].some(Boolean)) {
      const ready = store.sseConnected && gatewayReady(store.status) && !store.catalogError &&
        !store.selectingSession && !store.updatingWorkspaces &&
        getHostEntries(store.status, store.catalog).some(host => launchTarget(directory, host).workspaceId);
      items.push(actionButton(plusIcon(17), '在此目录新建会话', () => {
        launchGroupId = group.id;
        callbacks.onNewSession(directory.key);
      }, !ready));
    }
    items.push(actionButton(chevronIcon(17, collapsed ? '' : 'is-open'),
      collapsed ? '展开分组' : '收起分组', () => {
        trigger.focus({ preventScroll: true });
        trigger.click();
      }));
    showActions('工作区操作', items);
  }

  function contextPoint(event, trigger) {
    if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY };
    const rect = trigger.getBoundingClientRect();
    return { x: rect.left, y: rect.bottom };
  }

  function openContextActions(event, group) {
    event.preventDefault();
    if (actionAnchor) actions.hidePopover();
    callbacks.onClosePopovers?.();
    const trigger = group ? groupHeads.get(group.id) : searchButton;
    if (!trigger) return;
    actionAnchor = { trigger, point: contextPoint(event, trigger), group };
    renderContextActions(currentStore);
  }

  rootEl.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || !event.target.matches(
      '.sidebar, .sidebar-top, .sidebar-header-tools, .sidebar-brand-row, .sidebar-action-wrap, ' +
      '.sidebar-scroll, .sidebar-empty, .dir-group, .dir-group-body, .dir-group-items, ' +
      '.activity-shortcuts, .sidebar-more-wrap, .sidebar-footer'
    )) return;
    openContextActions(event);
  });

  function renderSessionRow(item, store, search = false) {
    const isActive = Boolean(item.boundKey && item.boundKey === store.activeKey);

    let trailing = null;
    if (item.awaiting) {
      trailing = el(
        'span',
        { class: 'session-trailing is-awaiting', title: '等待你处理' },
        el('span', { class: 'status-dot is-warn' }),
        el('span', { class: 'sr-only', text: '待处理' }),
        item.pendingCount > 0 ? el('span', { class: 'trailing-count', text: String(item.pendingCount) }) : null
      );
    } else if (item.running) {
      trailing = el(
        'span',
        { class: 'session-trailing is-running', title: item.queueCount > 0 ? `运行中 · 队列 ${item.queueCount}` : '运行中' },
        el('span', { class: 'status-dot is-running' }),
        el('span', { class: 'sr-only', text: '运行中' })
      );
    } else if (item.isReadOnly || item.occupancy?.startsWith('external_')) {
      trailing = el('span', { class: 'session-readonly-tag', text: item.externalLabel || '只读' });
    } else {
      const rel = formatRelativeTime(item.lastActivity);
      if (rel) trailing = el('span', { class: 'session-time', text: rel });
    }

    const label = hostLabel(item.host, store.status);
    const name = [item.displayTitle, item.displayHint].filter(Boolean).join(' ');
    const row = el(
      'button',
      {
        class: [
          'session-row',
          isActive ? 'is-active' : '',
          item.isReadOnly ? 'is-readonly' : '',
        ].filter(Boolean).join(' '),
        type: 'button',
        disabled: !store.sseConnected || !gatewayReady(store.status) || (store.status.agents ?? store.status.hosts)?.[item.host]?.connected === false,
        'aria-current': isActive ? 'true' : null,
        'data-host': item.host,
        'data-mode': item.mode,
        title: [`${label} · ${name}${item.isReadOnly ? '（外部只读）' : ''}`, forkOriginLabel(item)].filter(Boolean).join(' · '),
        onclick: () => {
          if (search) toggleSearch(false);
          callbacks.onSelectSession?.(item);
        },
      },
      el('span', { class: 'session-agent-slot' }, agentIcon(label, 16, { announce: !search })),
      el(
        'span',
        { class: 'session-row-main' },
        el('span', { class: 'session-row-title', text: item.displayTitle }),
        item.displayHint && el('span', { class: 'session-hint', text: item.displayHint }),
        item.hasDraft ? el('span', { class: 'session-draft-dot', title: '有未发送草稿' }) : null
      ),
      search && el('span', { class: 'search-host', text: label, title: label }),
      trailing
    );
    rowKeys.set(row, rowKey(item));
    if (search) return row;
    function openActions(event) {
      event.preventDefault();
      event.stopPropagation();
      const context = event.type !== 'click';
      if (!context && actionAnchor?.trigger === more) return actions.hidePopover();
      if (actionAnchor) actions.hidePopover();
      const restoreRow = context && !more.contains(event.target);
      const point = context ? contextPoint(event, restoreRow ? row : more) : null;
      showRowActions(more, item, store, { point, restoreRow });
      // Closing a filter can rebuild the list. Bind its row key first.
      callbacks.onClosePopovers?.();
    }
    const more = el('button', {
      type: 'button', class: 'btn-ghost compact icon-only session-more', title: '会话操作',
      'aria-label': name + ' · 会话操作', 'aria-expanded': 'false', 'aria-controls': actions.id,
      onclick: openActions,
    }, moreIcon(17));
    rowKeys.set(more, rowKeys.get(row));
    return el('div', {
      class: 'session-item', oncontextmenu: openActions,
      onkeydown: event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openActions(event);
      },
    }, row, more);
  }

  function renderHostOfflineNotices(store) {
    const hosts = store.catalog?.hosts;
    if (!hosts) return [];
    const notices = [];
    for (const [key, info] of Object.entries(hosts)) {
      if (!info) continue;
      if (info.state === 'offline') {
        notices.push(
          el('div', { class: 'sidebar-notice is-offline', text: `${hostLabel(key, store.status)} 离线（${info.reason || '不可达'}）` })
        );
      } else if (info.state === 'error') {
        notices.push(
          el('div', { class: 'sidebar-notice is-warn', text: `${hostLabel(key, store.status)} 目录异常：${info.error?.message || info.error?.code || 'error'}` })
        );
      }
    }
    return notices;
  }

  const quick = createQuickSettings(callbacks);
  const settings = el('button', {
    id: 'settings-btn', class: 'btn-ghost settings-btn', type: 'button',
    'aria-controls': 'settings-root', onclick: callbacks.onToggleSettings,
  }, settingsIcon(18), '设置');
  const statusButton = el('button', {
    id: 'sidebar-status-btn', class: 'btn-ghost sidebar-status-btn', type: 'button',
    'aria-label': '连接与诊断',
    onclick: event => callbacks.onToggleDiagnostics?.('overview', event.currentTarget.id),
  });
  const footer = el('div', { class: 'sidebar-footer' },
    el('div', { class: 'settings-access', role: 'group', 'aria-label': '设置' }, settings, quick.trigger),
    quick.panel, statusButton);

  function renderFooter(store, hosts) {
    const online = hosts.filter(h => h.connected).length;
    const warning = !store.sseConnected ? '正在重连' : !hosts.length ? '暂无接入'
      : online === 0 ? 'Agent 离线' : online < hosts.length ? '部分 Agent 离线' : '';
    const environment = store.catalog?.environment || store.status?.environment || '本机';
    settings.setAttribute('aria-expanded', String(store.settingsOpen));
    statusButton.title = warning || environment + ' · 连接与诊断';
    statusButton.replaceChildren(
      el('span', { class: 'status-dot ' + (warning ? 'is-warn' : 'is-good') }),
      el('span', { class: 'sidebar-environment', text: warning || environment }),
      ...(hosts.length && !warning ? [el('span', { class: 'footer-host-count', text: online + '/' + hosts.length })] : []));
    quick.render(store);
  }

  function renderLoadMore(store, hostFilter) {
    const buttons = [];
    for (const [host, info] of Object.entries(store.catalog?.hosts || {})) {
      if ((hostFilter && hostFilter !== host) || !info?.hasMore || !info.next) continue;
      buttons.push(el('button', {
        class: 'btn-ghost sidebar-more-btn', type: 'button',
        text: '加载更多 ' + hostLabel(host, store.status) + ' 会话',
        onclick: () => callbacks.onLoadMore?.(host, info.next),
      }));
    }
    return buttons;
  }

  function render(store) {
    currentStore = store;
    const prevScroll = listScrollEl?.scrollTop || 0;
    const focused = rootEl.querySelector('.session-item button:focus');
    const focusedKey = rowKeys.get(focused);
    let restoreFocus;
    const hostEntries = getHostEntries(store.status, store.catalog);
    const { groups, counts } = groupSessionsByWorkspace(
      store.catalog?.sessions || [],
      store.catalog?.workspaces || [],
      {
        boundSessions: store.sessions,
        activeKey: store.activeKey,
        drafts: store.drafts,
        hostFilter: store.hostFilter,
        statusFilter: store.statusFilter,
      }
    );

    const previousFilter = store.filterPopoverOpen && filterWrap.querySelector('.filter-popover');
    const filterScroll = previousFilter && [...previousFilter.querySelectorAll('.filter-options')].map(list => list.scrollTop);
    const focusedFilter = previousFilter && previousFilter.querySelector('button:focus');
    const filtered = store.statusFilter !== 'all' || store.hostFilter;
    const filterButton = el('button', {
      id: 'sidebar-filter-btn', type: 'button', title: '筛选会话', 'aria-label': '筛选会话',
      class: 'btn-ghost icon-only compact' + (filtered ? ' is-accent' : ''),
      'aria-expanded': String(store.filterPopoverOpen),
      onclick: e => { e.stopPropagation(); callbacks.onToggleFilterPopover?.(); },
    }, filterIcon(18));
    groupHeads.clear();
    const listChildren = [...renderHostOfflineNotices(store)];
    if (!filtered && store.status?.connections) {
      for (const directory of workspaceChoices(store.catalog?.workspaces)) {
        if (!groups.some(group => group.groupKey === directory.key)) {
          groups.push({ id: 'dir:' + directory.key, groupKey: directory.key, name: directory.label,
            fullPath: directory.fullPath, items: [] });
        }
      }
    }
    let refreshedAction;
    if (store.statusFilter === 'all' && (counts.awaiting || counts.running)) {
      const shortcuts = ['awaiting', 'running'].filter(id => counts[id]).map(id =>
        el('button', { type: 'button', class: 'btn-ghost compact',
          onclick: () => callbacks.onFilterChange?.({ statusFilter: id }) },
        el('span', { class: 'status-dot ' + (id === 'awaiting' ? 'is-warn' : 'is-running') }),
        statusLabels[id] + ' ' + counts[id]));
      listChildren.push(el('div', { class: 'activity-shortcuts' }, ...shortcuts));
    }
    if (store.statusFilter !== 'all') {
      const label = statusLabels[store.statusFilter];
      listChildren.unshift(el('button', {
        class: 'active-host-filter', type: 'button', 'aria-label': '清除' + label + '筛选',
        onclick: () => callbacks.onFilterChange?.({ statusFilter: 'all' }),
      }, label, closeIcon(14)));
    }
    if (store.hostFilter) {
      const label = hostLabel(store.hostFilter, store.status);
      listChildren.unshift(el('button', {
        class: 'active-host-filter',
        type: 'button',
        'aria-label': `清除 ${label} 筛选`,
        onclick: () => callbacks.onFilterChange?.({ hostFilter: '' }),
      }, agentIcon(label, 16), el('span', { text: label }), closeIcon(14)));
    }
    if (store.notice && store.narrowView === 'list') {
      listChildren.unshift(el('div', {
        class: 'launch-message mobile-notice',
        role: store.notice.kind === 'error' ? 'alert' : 'status',
        text: store.notice.text,
      }, store.notice.retry && el('button', {
        type: 'button', class: 'btn-secondary compact', text: '重试', onclick: store.notice.retry,
      })));
    }

    if (store.catalogError) {
      listChildren.push(el('div', { class: 'sidebar-empty', role: 'alert', text: '目录刷新失败，请重试' }));
    }
    if (!store.catalog && !store.catalogError) {
      listChildren.push(el('div', { class: 'sidebar-empty', text: '正在加载会话目录…' }));
    } else if (store.catalog && !groups.length) {
      const noDirectory = !filtered && store.status?.connections && !store.catalog.workspaces?.length;
      const emptyMsg = workbenchHint(store.status) || (noDirectory
        ? '选择工作目录后，会话会显示在这里。'
        : store.statusFilter === 'awaiting'
        ? '暂无待处理会话'
        : store.statusFilter === 'running'
          ? '当前没有运行中的对话'
          : '暂无历史会话，点击上方「新建会话」开始');
      const connect = store.status?.connections && waitingForAgent(store.status) && callbacks.onConnections;
      listChildren.push(el('div', { class: 'sidebar-empty', text: emptyMsg },
        connect && el('button', { type: 'button', class: 'btn-secondary', onclick: connect, text: 'Agent 与连接' })));
    } else {
      const choices = workspaceChoices(store.catalog.workspaces || []);
      for (const group of groups) {
        const collapsed = store.collapsedGroups.has(group.id);
        const groupHead = el(
          'button',
          {
            class: `dir-group-head${group.isGeneral ? ' is-general' : ''}`,
            type: 'button',
            title: group.fullPath || group.name,
            'aria-expanded': String(!collapsed),
            oncontextmenu: event => openContextActions(event, group),
            onclick: () => {
              callbacks.onToggleGroup?.(group.id);
              const closed = store.collapsedGroups.has(group.id);
              groupHead.setAttribute('aria-expanded', String(!closed));
              groupHead.querySelector('.rw-chevron').classList.toggle('is-open', !closed);
              itemsBox.inert = closed;
            },
          },
          chevronIcon(16, collapsed ? '' : 'is-open'),
          folderIcon(16),
          el('span', { class: 'dir-group-name', text: group.name }),
          el('span', { class: 'dir-group-count', text: String(group.items.length) })
        );

        groupHeads.set(group.id, groupHead);
        const itemsBox = el('div', { class: 'dir-group-body', inert: collapsed },
          el('div', { class: 'dir-group-items' },
            ...group.items.map(item => {
              const entry = renderSessionRow(item, store);
              if (!collapsed && (focusedKey || actionAnchor)) {
                const trigger = entry.querySelector('.session-more');
                const key = rowKeys.get(trigger);
                if (key === actionAnchor?.key) refreshedAction = { item, trigger };
                if (key === focusedKey) restoreFocus = focused.classList.contains('session-more')
                  ? trigger : entry.querySelector('.session-row');
              }
              return entry;
            })));
        const directory = choices.find(c => c.key === group.groupKey);
        const hosts = directory?.byHost;
        const activeHost = store.sessions.get(store.activeKey)?.host;
        const host = [store.hostFilter, activeHost, ...group.items.map(i => i.host), ...(hosts?.keys() || [])]
          .find(h => hosts?.get(h) && hostEntries.some(e => e.host === h && e.connected) && (!store.hostFilter || store.hostFilter === h));
        const create = !group.isGeneral && el('button', {
          type: 'button', class: 'btn-ghost icon-only compact workspace-create',
          disabled: !host || store.selectingSession,
          title: host ? '新建会话 · ' + hostLabel(host, store.status) : '请先连接 Agent 并授权工作区',
          'aria-label': '在 ' + group.name + ' 新建会话',
          onclick: () => callbacks.onCreateSession(host, hosts.get(host)),
        }, plusIcon(15));
        listChildren.push(el('div', { class: 'dir-group' }, groupHead, create, itemsBox));
      }
    }

    const more = renderLoadMore(store, store.hostFilter);
    if (more.length) listChildren.push(el('div', { class: 'sidebar-more-wrap' }, ...more));

    listScrollEl = el('div', { class: 'sidebar-scroll', onscroll: positionActions }, ...listChildren);

    renderFooter(store, hostEntries);
    if (!store.settingsOpen && !store.newSessionDialogOpen && !store.filterPopoverOpen) {
      retirePanel(filterWrap.querySelector('.filter-popover'), document.body);
    }
    const active = rootEl.querySelector('.session-row.is-active')?.title;
    // Keep dialog and quick-settings triggers mounted across status updates.
    if (!header.isConnected) rootEl.append(header, footer);
    filterWrap.replaceChildren(filterButton);
    if (store.filterPopoverOpen) {
      const panel = renderFilterPopover(store, hostEntries, counts);
      filterWrap.append(panel);
      if (previousFilter) {
        panel.querySelectorAll('.filter-options').forEach((list, i) => { list.scrollTop = filterScroll[i]; });
        if (focusedFilter) {
          const match = [...panel.querySelectorAll('button')].find(button =>
            button.dataset.filter === focusedFilter.dataset.filter &&
            button.dataset.hostFilter === focusedFilter.dataset.hostFilter);
          (match || filterButton).focus({ preventScroll: true });
        }
      }
    }
    if (header.nextElementSibling === footer) footer.before(listScrollEl);
    else header.nextElementSibling.replaceWith(listScrollEl);
    const selected = rootEl.querySelector('.session-row.is-active');
    if (selected && selected.title !== active) reveal(selected, 'none', true);
    listScrollEl.scrollTop = prevScroll;
    restoreFocus?.focus({ preventScroll: true });
    renderNewSessionDialog(store);

    if (actionAnchor && !actionAnchor.key && !store.filterPopoverOpen && !store.newSessionDialogOpen) {
      renderContextActions(store);
    } else if (actionAnchor) {
      if (!refreshedAction || store.selectingSession || store.filterPopoverOpen || store.newSessionDialogOpen) {
        actions.hidePopover();
      } else {
        showRowActions(refreshedAction.trigger, refreshedAction.item, store, actionAnchor);
      }
    }
    renderResults();
  }

  return { render, toggleSearch };
}
