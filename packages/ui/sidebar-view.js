/**
 * Decoupled Sidebar View (Antigravity minimalist skeleton).
 *
 * Features:
 * - Minimal search + single "+ 新建会话" Secondary button with Directory + Dynamic Agent popover
 * - Normalized full-path working-directory grouping (never raw UUIDs, disambiguates same basename)
 * - Crisp Agent icons on left, relative time / running pulse / amber dot on right
 * - External/read-only sessions dimmed with "外部运行中" / "只读" label
 * - Minimal top-right filter menu dynamically derived from `store.status.hosts`
 * - Compact footer: environment label ("WSL: Ubuntu"), theme toggle, dynamic host dots & diagnostics trigger
 */
import { el } from './dom.js';
import {
  agentIcon,
  chevronIcon,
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
  resolveWorkspaceGroupKey,
} from './state.js';

const THEME_LABELS = {
  system: '跟随系统',
  dark: '暗色',
  light: '亮色',
};

export function createSidebarView(rootEl, callbacks) {
  let searchInputEl = null;
  let listScrollEl = null;
  let selectedNewDirKey = '';

  function buildWorkspaceChoices(store, hostEntries) {
    const workspaces = store.catalog?.workspaces || [];
    const byKey = new Map();

    for (const w of workspaces) {
      const info = resolveWorkspaceGroupKey(w.workspaceId, w.host, workspaces);
      const groupKey = info?.key || 'name:local';
      const baseName = info?.baseName || '本地工作区';
      let entry = byKey.get(groupKey);
      if (!entry) {
        entry = {
          key: groupKey,
          baseName,
          parentName: info?.parentName || '',
          fullPath: info?.fullPath || '',
          dirName: baseName,
          byHost: new Map(),
        };
        byKey.set(groupKey, entry);
      }
      if (w.canCreate !== false) {
        entry.byHost.set(w.host, w.workspaceId);
      }
    }

    // Disambiguate colliding basenames across distinct full paths
    const choices = [...byKey.values()];
    const baseCounts = new Map();
    for (const c of choices) {
      const k = c.baseName.toLowerCase();
      baseCounts.set(k, (baseCounts.get(k) || 0) + 1);
    }
    for (const c of choices) {
      if ((baseCounts.get(c.baseName.toLowerCase()) || 0) > 1 && c.parentName) {
        c.dirName = `${c.baseName} (${c.parentName})`;
      }
    }

    // Fallback when catalog hasn't arrived yet but status has host targets
    if (!choices.length && hostEntries.length) {
      const fallback = { key: 'name:rovewire', dirName: 'Rovewire', fullPath: '', byHost: new Map() };
      for (const h of hostEntries) {
        if (h.workspaceId) fallback.byHost.set(h.host, h.workspaceId);
      }
      if (fallback.byHost.size) choices.push(fallback);
    }

    return choices;
  }

  function renderNewSessionPopover(store, hostEntries) {
    if (!store.newSessionPopoverOpen) return null;
    const dirs = buildWorkspaceChoices(store, hostEntries);
    if (!selectedNewDirKey || !dirs.some((d) => d.key === selectedNewDirKey)) {
      selectedNewDirKey = dirs[0]?.key || '';
    }
    const activeDir = dirs.find((d) => d.key === selectedNewDirKey) || { key: '', dirName: 'Rovewire', byHost: new Map() };

    const dirSection = dirs.length > 0
      ? el(
          'div',
          { class: 'popover-section' },
          el('div', { class: 'popover-label', text: '目标工作目录' }),
          el(
            'div',
            { class: 'popover-dir-list' },
            ...dirs.map((d) =>
              el(
                'button',
                {
                  class: `popover-option${d.key === activeDir.key ? ' is-selected' : ''}`,
                  type: 'button',
                  title: d.fullPath || d.dirName,
                  onclick: (e) => {
                    e.stopPropagation();
                    selectedNewDirKey = d.key;
                    render(store);
                  },
                },
                folderIcon(14),
                el('span', { class: 'popover-option-title', text: d.dirName })
              )
            )
          )
        )
      : null;

    const hostRows = hostEntries.map((h) => {
      const hostKey = h.host;
      const connected = Boolean(h.connected);
      const wsId = activeDir.byHost.get(hostKey) || h.workspaceId || '';
      const canLaunch = connected && Boolean(wsId || hostKey);
      const modelHint = h.catalogModel || store.status?.model || '';

      return el(
        'button',
        {
          class: `popover-agent-row${connected ? '' : ' is-offline'}`,
          type: 'button',
          disabled: !canLaunch,
          'data-host': hostKey,
          onclick: (e) => {
            e.stopPropagation();
            callbacks.onCreateSession?.(hostKey, wsId);
          },
        },
        agentIcon(hostKey, 20),
        el(
          'div',
          { class: 'popover-agent-info' },
          el('div', { class: 'popover-agent-name', text: h.label || hostLabel(hostKey, store.status) }),
          el('div', {
            class: 'popover-agent-sub',
            text: connected ? (modelHint || '已连接 · 就绪') : `离线 (${h.status || '未连接'})`,
          })
        ),
        el('span', { class: `status-dot ${connected ? 'is-good' : 'is-danger'}` })
      );
    });

    return el(
      'div',
      {
        class: 'popover-panel new-session-popover',
        role: 'dialog',
        'aria-label': '新建会话',
        onclick: (e) => e.stopPropagation(),
      },
      dirSection,
      el(
        'div',
        { class: 'popover-section' },
        el('div', { class: 'popover-label', text: '选择 Agent 启动' }),
        hostRows.length
          ? el('div', { class: 'popover-agent-list' }, ...hostRows)
          : el('div', { class: 'trigger-note', text: '尚未发现可用宿主' })
      )
    );
  }

  function renderFilterPopover(store, counts, hostEntries) {
    if (!store.filterPopoverOpen) return null;

    const statusOptions = [
      { id: 'all', label: '全部会话', count: counts.all },
      { id: 'running', label: '运行中', count: counts.running },
      { id: 'awaiting', label: '等我处理', count: counts.awaiting },
    ];
    const hostOptions = [
      { id: '', label: '全部宿主' },
      ...hostEntries.map((h) => ({ id: h.host, label: h.label || hostLabel(h.host, store.status) })),
    ];

    return el(
      'div',
      {
        class: 'popover-panel filter-popover',
        role: 'menu',
        'aria-label': '筛选会话',
        onclick: (e) => e.stopPropagation(),
      },
      el('div', { class: 'popover-label', text: '按状态' }),
      ...statusOptions.map((opt) =>
        el(
          'button',
          {
            class: `popover-option${store.statusFilter === opt.id ? ' is-selected' : ''}`,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': String(store.statusFilter === opt.id),
            onclick: () => callbacks.onFilterChange?.({ statusFilter: opt.id }),
          },
          el('span', { class: 'popover-option-title', text: opt.label }),
          opt.count > 0
            ? el('span', { class: `popover-count${opt.id === 'awaiting' ? ' is-warn' : ''}`, text: String(opt.count) })
            : null
        )
      ),
      el('div', { class: 'popover-divider' }),
      el('div', { class: 'popover-label', text: '按宿主' }),
      ...hostOptions.map((opt) =>
        el(
          'button',
          {
            class: `popover-option${store.hostFilter === opt.id ? ' is-selected' : ''}`,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': String(store.hostFilter === opt.id),
            onclick: () => callbacks.onFilterChange?.({ hostFilter: opt.id }),
          },
          opt.id ? agentIcon(opt.id, 15) : null,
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
        item.pendingCount > 0 ? el('span', { class: 'trailing-count', text: String(item.pendingCount) }) : null
      );
    } else if (item.running) {
      trailing = el(
        'span',
        { class: 'session-trailing is-running', title: item.queueCount > 0 ? `运行中 · 队列 ${item.queueCount}` : '运行中' },
        el('span', { class: 'running-pulse-dot' })
      );
    } else if (item.isReadOnly) {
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
        role: 'listitem',
        'data-host': item.host,
        'data-mode': item.mode,
        title: `${hostLabel(item.host, store.status)} · ${item.title || '未命名会话'}${item.isReadOnly ? '（外部只读）' : ''}`,
        onclick: () => callbacks.onSelectSession?.(item),
      },
      el('span', { class: 'session-agent-slot' }, agentIcon(item.host, 18)),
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

    const anyHostOnline = hostEntries.some((h) => h.connected);

    const newBtn = el(
      'button',
      {
        id: 'new-session-btn',
        class: 'btn-secondary sidebar-new-btn',
        type: 'button',
        disabled: !anyHostOnline,
        'aria-expanded': String(store.newSessionPopoverOpen),
        onclick: (e) => {
          e.stopPropagation();
          callbacks.onToggleNewSessionPopover?.();
        },
      },
      plusIcon(15),
      el('span', { text: '新建会话' })
    );

    searchInputEl = el('input', {
      id: 'sidebar-search',
      class: 'sidebar-search-input',
      type: 'search',
      placeholder: '搜索对话或工作目录…',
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
        el(
          'div',
          { class: 'brand-mark' },
          el('span', { class: 'brand-dot' }),
          el('span', { class: 'brand-name', text: 'Rovewire' })
        ),
        el(
          'button',
          {
            id: 'refresh-catalog-btn',
            class: 'btn-ghost icon-only',
            type: 'button',
            title: '刷新会话目录',
            onclick: () => callbacks.onRefresh?.(),
          },
          refreshIcon(14)
        )
      ),
      el(
        'div',
        { class: 'sidebar-action-wrap' },
        newBtn,
        renderNewSessionPopover(store, hostEntries)
      ),
      el(
        'div',
        { class: 'sidebar-search-box' },
        searchIcon(14),
        searchInputEl
      )
    );

    const activeFilterLabel = [
      store.statusFilter === 'running' ? '运行中' : store.statusFilter === 'awaiting' ? '等我处理' : '',
      store.hostFilter ? hostLabel(store.hostFilter, store.status) : '',
    ].filter(Boolean).join(' · ');

    const filterHeader = el(
      'div',
      { class: 'sidebar-section-head' },
      el(
        'span',
        { class: 'sidebar-section-title' },
        '工作目录',
        activeFilterLabel ? el('span', { class: 'sidebar-active-filter', text: `· ${activeFilterLabel}` }) : null
      ),
      el(
        'div',
        { class: 'sidebar-filter-wrap' },
        el(
          'button',
          {
            id: 'sidebar-filter-btn',
            class: `btn-ghost icon-only compact${activeFilterLabel ? ' is-accent' : ''}`,
            type: 'button',
            title: '筛选会话',
            'aria-expanded': String(store.filterPopoverOpen),
            onclick: (e) => {
              e.stopPropagation();
              callbacks.onToggleFilterPopover?.();
            },
          },
          filterIcon(14),
          counts.awaiting > 0 && store.statusFilter !== 'awaiting'
            ? el('span', { class: 'filter-alert-dot', title: `${counts.awaiting} 个会话等你处理` })
            : null
        ),
        renderFilterPopover(store, counts, hostEntries)
      )
    );

    const listChildren = [...renderHostOfflineNotices(store)];

    if (!store.catalog) {
      listChildren.push(el('div', { class: 'sidebar-empty', text: '正在加载会话目录…' }));
    } else if (!groups.length) {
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
          chevronIcon(12, collapsed ? '' : 'is-open'),
          folderIcon(13),
          el('span', { class: 'dir-group-name', text: group.name }),
          el('span', { class: 'dir-group-count', text: String(group.items.length) })
        );

        const itemsBox = collapsed
          ? null
          : el(
              'div',
              { class: 'dir-group-items', role: 'list' },
              ...group.items.map((item) => renderSessionRow(item, store))
            );

        listChildren.push(el('div', { class: 'dir-group' }, groupHead, itemsBox));
      }
    }

    const moreBtns = [];
    for (const [hostKey, info] of Object.entries(store.catalog?.hosts || {})) {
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

    const hostDots = hostEntries.map((h) =>
      el('span', {
        class: `status-dot ${h.connected ? 'is-good' : 'is-danger'}`,
        title: `${h.label || hostLabel(h.host, store.status)}: ${h.connected ? '已连接' : h.status || '离线'}`,
      })
    );

    const footer = el(
      'div',
      { class: 'sidebar-footer' },
      el(
        'div',
        { class: 'env-badge', title: store.sseConnected ? '实时通道已连接' : '实时通道重连中' },
        el('span', { class: `status-dot ${store.sseConnected ? 'is-good' : 'is-warn'}` }),
        el('span', { class: 'env-badge-text', text: 'WSL: Ubuntu' })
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
          themeIcon(store.theme, 14)
        ),
        el(
          'button',
          {
            id: 'sidebar-diag-btn',
            class: `btn-ghost compact footer-diag-btn${store.diagnosticsOpen ? ' is-active' : ''}`,
            type: 'button',
            title: '打开宿主状态与诊断抽屉',
            onclick: () => callbacks.onToggleDiagnostics?.('overview'),
          },
          el('span', { class: 'footer-host-dots' }, ...hostDots),
          pulseIcon(13),
          el('span', { text: '诊断' })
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
