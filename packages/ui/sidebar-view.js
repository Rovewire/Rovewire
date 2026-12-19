import { renderSessionLauncher } from './session-launcher.js';
import { el } from './dom.js';
import {
  agentIcon,
  chevronIcon,
  closeIcon,
  filterIcon,
  folderIcon,
  plusIcon,
  pulseIcon,
  refreshIcon,
  searchIcon,
  themeIcon,
} from './icons.js';
import {
  formatRelativeTime,
  getHostEntries,
  groupSessionsByWorkspace,
  hostLabel,
} from './state.js';

const THEME_LABELS = {
  system: '跟随系统',
  dark: '暗色',
  light: '亮色',
};

export function createSidebarView(rootEl, callbacks) {
  let searchInputEl = null;
  let listScrollEl = null;

  function renderNewSessionPopover(store) {
    if (!store.newSessionPopoverOpen) return null;
    return el('div', {
      class: 'popover-panel new-session-popover',
      role: 'dialog',
      'aria-label': '新建会话',
      onclick: (e) => e.stopPropagation(),
    }, renderSessionLauncher(store, callbacks));
  }

  function renderFilterPopover(store, hostEntries) {
    if (!store.filterPopoverOpen) return null;

    const hostOptions = [
      { id: '', label: '全部 Agent' },
      ...hostEntries.map((h) => ({ id: h.host, label: h.label || hostLabel(h.host, store.status) })),
    ];

    return el(
      'div',
      {
        class: 'popover-panel filter-popover',
        role: 'group',
        'aria-label': '按 Agent 筛选',
        onclick: (e) => e.stopPropagation(),
      },
      ...hostOptions.map((opt) =>
        el(
          'button',
          {
            class: `popover-option${store.hostFilter === opt.id ? ' is-selected' : ''}`,
            type: 'button',
            'aria-pressed': String(store.hostFilter === opt.id),
            onclick: () => callbacks.onFilterChange?.({ hostFilter: opt.id }),
          },
          opt.id ? agentIcon(opt.label, 15) : null,
          el('span', { class: 'popover-option-title', text: opt.label })
        )
      )
    );
  }

  function renderSessionRow(item, store) {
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

    return el(
      'button',
      {
        class: [
          'session-row',
          isActive ? 'is-active' : '',
          item.isReadOnly ? 'is-readonly' : '',
        ].filter(Boolean).join(' '),
        type: 'button',
        'aria-current': isActive ? 'true' : null,
        'data-host': item.host,
        'data-mode': item.mode,
        title: `${hostLabel(item.host, store.status)} · ${item.title || '未命名会话'}${item.isReadOnly ? '（外部只读）' : ''}`,
        onclick: () => callbacks.onSelectSession?.(item),
      },
      el('span', { class: 'session-agent-slot' }, agentIcon(hostLabel(item.host, store.status), 19, { announce: true })),
      el(
        'span',
        { class: 'session-row-main' },
        el('span', { class: 'session-row-title', text: item.title || '未命名会话' }),
        item.hasDraft ? el('span', { class: 'session-draft-dot', title: '有未发送草稿' }) : null
      ),
      trailing
    );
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

  function render(store) {
    const prevScroll = listScrollEl ? listScrollEl.scrollTop : 0;
    const wasSearchFocused = searchInputEl && document.activeElement === searchInputEl;
    const selStart = wasSearchFocused ? searchInputEl.selectionStart : null;
    const selEnd = wasSearchFocused ? searchInputEl.selectionEnd : null;

    const hostEntries = getHostEntries(store.status, store.catalog);
    const { groups, counts } = groupSessionsByWorkspace(
      store.catalog?.sessions || [],
      store.catalog?.workspaces || [],
      {
        boundSessions: store.sessions,
        drafts: store.drafts,
        hostFilter: store.hostFilter,
        statusFilter: store.statusFilter,
        searchQuery: store.searchQuery,
      }
    );

    const newBtn = el(
      'button',
      {
        id: 'new-session-btn',
        class: 'btn-primary sidebar-new-btn',
        type: 'button',
        disabled: store.selectingSession,
        'aria-expanded': String(store.newSessionPopoverOpen),
        onclick: (e) => {
          e.stopPropagation();
          callbacks.onToggleNewSessionPopover?.();
        },
      },
      plusIcon(17),
      el('span', { text: '新建会话' })
    );

    searchInputEl = el('input', {
      id: 'sidebar-search',
      class: 'sidebar-search-input',
      type: 'search',
      placeholder: '搜索会话或目录',
      'aria-label': '搜索会话或工作目录',
      value: store.searchQuery,
      autocomplete: 'off',
      oninput: (e) => callbacks.onSearchChange?.(e.target.value),
    });

    const header = el(
      'div',
      { class: 'sidebar-top' },
      el(
        'div',
        { class: 'sidebar-brand-row' },
        el('img', { class: 'brand-mark', src: '/wordmark.svg', alt: 'Rovewire', width: 142, height: 36 }),
        el(
          'button',
          {
            id: 'refresh-catalog-btn',
            class: 'btn-ghost icon-only',
            type: 'button',
            title: '刷新会话目录',
            onclick: () => callbacks.onRefresh?.(),
          },
          refreshIcon(17)
        )
      ),
      el(
        'div',
        { class: 'sidebar-action-wrap' },
        newBtn,
        renderNewSessionPopover(store)
      ),
      el(
        'div',
        { class: 'sidebar-search-box' },
        searchIcon(16),
        searchInputEl
      )
    );

    const filters = [
      { id: 'all', label: '全部' },
      { id: 'running', label: '运行中' },
      { id: 'awaiting', label: '待处理' },
    ];
    const filterHeader = el(
      'div',
      { class: 'sidebar-section-head' },
      el('div', { class: 'session-filters', role: 'group', 'aria-label': '按会话状态筛选' },
        ...filters.map(({ id, label }) => el(
          'button',
          {
            type: 'button',
            'data-filter': id,
            'aria-pressed': String(store.statusFilter === id),
            onclick: () => callbacks.onFilterChange?.({ statusFilter: id }),
          },
          label,
          id !== 'all' && counts[id] > 0 && el('span', {
            class: 'filter-count',
            text: counts[id] > 99 ? '99+' : String(counts[id]),
          })
        ))
      ),
      el(
        'div',
        { class: 'sidebar-filter-wrap' },
        el(
          'button',
          {
            id: 'sidebar-filter-btn',
            class: `btn-ghost icon-only compact${store.hostFilter ? ' is-accent' : ''}`,
            type: 'button',
            title: '按 Agent 筛选',
            'aria-expanded': String(store.filterPopoverOpen),
            onclick: (e) => {
              e.stopPropagation();
              callbacks.onToggleFilterPopover?.();
            },
          },
          filterIcon(17)
        ),
        renderFilterPopover(store, hostEntries)
      )
    );

    const listChildren = [...renderHostOfflineNotices(store)];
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
      }));
    }

    if (store.catalogError) {
      listChildren.push(el('div', { class: 'sidebar-empty', role: 'alert', text: '目录刷新失败，请重试' }));
    }
    if (!store.catalog && !store.catalogError) {
      listChildren.push(el('div', { class: 'sidebar-empty', text: '正在加载会话目录…' }));
    } else if (store.catalog && !groups.length) {
      const emptyMsg = store.statusFilter === 'awaiting'
        ? '暂无待处理会话'
        : store.statusFilter === 'running'
          ? '当前没有运行中的对话'
          : store.searchQuery.trim()
            ? '未找到匹配的会话'
            : '暂无历史会话，点击上方「新建会话」开始';
      listChildren.push(el('div', { class: 'sidebar-empty', text: emptyMsg }));
    } else {
      for (const group of groups) {
        const collapsed = store.collapsedGroups.has(group.id);
        const groupHead = el(
          'button',
          {
            class: `dir-group-head${collapsed ? ' is-collapsed' : ''}${group.isGeneral ? ' is-general' : ''}`,
            type: 'button',
            title: group.fullPath || group.name,
            'aria-expanded': String(!collapsed),
            onclick: () => callbacks.onToggleGroup?.(group.id),
          },
          chevronIcon(14, collapsed ? '' : 'is-open'),
          folderIcon(15),
          el('span', { class: 'dir-group-name', text: group.name }),
          el('span', { class: 'dir-group-count', text: String(group.items.length) })
        );

        const itemsBox = collapsed
          ? null
          : el(
              'div',
              { class: 'dir-group-items' },
              ...group.items.map((item) => renderSessionRow(item, store))
            );

        listChildren.push(el('div', { class: 'dir-group' }, groupHead, itemsBox));
      }
    }

    const moreBtns = [];
    for (const [hostKey, info] of Object.entries(store.catalog?.hosts || {})) {
      if (store.hostFilter && store.hostFilter !== hostKey) continue;
      if (info?.hasMore && info.next) {
        moreBtns.push(
          el('button', {
            class: 'btn-ghost sidebar-more-btn',
            type: 'button',
            text: `加载更多 ${hostLabel(hostKey, store.status)} 会话`,
            onclick: () => callbacks.onLoadMore?.(hostKey, info.next),
          })
        );
      }
    }
    if (moreBtns.length) {
      listChildren.push(el('div', { class: 'sidebar-more-wrap' }, ...moreBtns));
    }

    listScrollEl = el('div', { class: 'sidebar-scroll' }, ...listChildren);

    const online = hostEntries.filter((h) => h.connected).length;
    const summary = hostEntries.map((h) => `${h.label} · ${h.connected ? '已连接' : '离线'}`).join('\n');
    const environment = store.catalog?.environment || '本机';

    const footer = el(
      'div',
      { class: 'sidebar-footer' },
      el(
        'div',
        { class: 'env-badge', title: store.sseConnected ? '实时通道已连接' : '实时通道重连中' },
        el('span', { class: `status-dot ${store.sseConnected ? 'is-good' : 'is-warn'}` }),
        el('span', { class: 'env-badge-text', text: store.sseConnected ? environment : '正在重连' })
      ),
      el(
        'div',
        { class: 'sidebar-footer-actions' },
        el(
          'button',
          {
            id: 'theme-toggle-btn',
            class: 'btn-ghost icon-only compact',
            type: 'button',
            title: `主题：${THEME_LABELS[store.theme] || '跟随系统'}（点击切换）`,
            onclick: () => callbacks.onCycleTheme?.(),
          },
          themeIcon(store.theme, 17)
        ),
        el(
          'button',
          {
            id: 'sidebar-diag-btn',
            class: `btn-ghost compact footer-diag-btn${store.diagnosticsOpen ? ' is-active' : ''}`,
            type: 'button',
            title: summary || '查看连接状态',
            onclick: () => callbacks.onToggleDiagnostics?.('overview'),
          },
          pulseIcon(16),
          el('span', { text: '诊断' }),
          hostEntries.length > 0 && el('span', {
            class: 'footer-host-count',
            text: `${online}/${hostEntries.length}`,
            'aria-label': `${hostEntries.length} 个 Agent 中 ${online} 个已连接`,
          })
        )
      )
    );

    rootEl.replaceChildren(header, filterHeader, listScrollEl, footer);
    listScrollEl.scrollTop = prevScroll;

    if (wasSearchFocused && searchInputEl) {
      searchInputEl.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null) {
        try { searchInputEl.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }

  return { render };
}
