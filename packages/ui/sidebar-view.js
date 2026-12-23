import { syncButton } from './agent-connections.js';
import { renderSessionLauncher } from './session-launcher.js';
import { el, reveal, toggleDisclosure, retirePanel } from './dom.js';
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
  formatRelativeTime, waitingForAgent,
  forkOriginLabel,
  getHostEntries,
  groupSessionsByWorkspace,
  hostLabel,
} from './state.js';

const THEME_LABELS = {
  system: '跟随系统',
  dark: '暗色',
  light: '亮色',
};

export function themePicker(theme,choose) {
  const entries=Object.entries(THEME_LABELS);
  const current=Math.max(0,entries.findIndex(([value])=>value===theme));
  function show(open,index=current){
    menu.hidden=!open;
    trigger.setAttribute('aria-expanded',String(open));
    if(open){
      options[index].focus({preventScroll:true});
      reveal(menu,'translateY(-4px)',true);
    }
  }
  const options=entries.map(([value,text])=>el('button',{
    type:'button',role:'menuitemradio','aria-checked':String(value===theme),tabindex:'-1',
    class:'popover-option',text,onclick:()=>{show(false);choose?.(value);},
  }));
  const menu=el('div',{class:'theme-menu',id:'theme-menu',role:'menu','aria-label':'外观',hidden:true},...options);
  const trigger=el('button',{id:'theme-select',class:'theme-trigger',type:'button',
    'aria-label':'外观，'+entries[current][1],'aria-haspopup':'menu','aria-controls':'theme-menu',
    'aria-expanded':'false',onclick:()=>show(menu.hidden)},entries[current][1],chevronIcon(12));
  const picker=el('div',{class:'theme-picker',onfocusout:event=>{
    if(!picker.contains(event.relatedTarget)) show(false);
  },onkeydown:event=>{
    const i=options.indexOf(event.target);
    const n=options.length;
    if(event.key==='Escape'&&!menu.hidden){
      show(false);
      trigger.focus();
    }else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      show(true,event.key==='Home'?0:event.key==='End'?n-1:i<0?current:(i+n+(event.key==='ArrowDown'?1:-1))%n);
    }else return;
    event.preventDefault();
    event.stopPropagation();
  }},trigger,menu);
  return picker;
}

export function createSidebarView(rootEl, callbacks) {
  let searchOpen = false;
  let previousQuery = '';
  let listPosition = 0;
  const searchInput = el('input', {
    id: 'sidebar-search', class: 'sidebar-search-input', type: 'search',
    placeholder: '搜索会话或目录', 'aria-label': '搜索会话或工作目录', autocomplete: 'off',
    oninput: e => callbacks.onSearchChange?.(e.target.value),
  });
  const searchButton = el('button', {
    id: 'search-btn', class: 'btn-ghost icon-only compact', type: 'button',
    title: '搜索会话 (Ctrl / ⌘ K)', 'aria-label': '搜索会话', 'aria-expanded': 'false',
    'aria-controls': 'sidebar-search', onclick: () => toggleSearch(true),
  }, searchIcon(18));
  const addButton=el('button',{type:'button',class:'btn-ghost icon-only compact folder-add',
    'aria-label':'添加工作区',title:'添加工作区',onclick:()=>callbacks.onDirectory('workspace')},
    folderIcon(19),plusIcon(11));
  const brand = el('div', { class: 'sidebar-brand-content' },
    el('img', { class: 'brand-mark', src: '/wordmark.svg', alt: 'Rovewire', width: 122, height: 32 }),
    searchButton);
  const searchBox = el('div', { class: 'sidebar-search-box', inert: true },
    searchIcon(16), searchInput, el('button', {
      class: 'btn-ghost icon-only compact', type: 'button', title: '关闭搜索', 'aria-label': '关闭搜索',
      onclick: () => toggleSearch(false),
    }, closeIcon(16)));
  const brandRow = el('div', { class: 'sidebar-brand-row' }, brand, searchBox);
  const filterWrap = el('div', { class: 'sidebar-filter-wrap' });
  const header = el('div', { class: 'sidebar-top' },
    el('div', { class: 'sidebar-header-tools' }, brandRow, filterWrap));

  const tools=el('div',{class:'workspace-tools'},el('span',{text:'工作区'}));
  function toggleSearch(open) {
    if (open !== searchOpen) {
      searchOpen = open;
      if(tools.isConnected)searchButton.hidden=open;
      brand.inert = open;
      searchBox.inert = !open;
      searchButton.setAttribute('aria-expanded', String(open));
      brandRow.classList.toggle('is-searching', open);
      if (open) listPosition = listScrollEl?.scrollTop || 0;
      else previousQuery = searchInput.value;
      searchInput.value = open ? previousQuery : '';
      callbacks.onSearchChange?.(searchInput.value);
      if (!open) listScrollEl.scrollTop = listPosition;
    }
    if (open) {
      searchInput.focus({ preventScroll: true });
      searchInput.select();
    } else searchButton.focus({ preventScroll: true });
  }

  header.addEventListener('keydown', e => {
    if (!searchOpen || e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      toggleSearch(false);
    } else if (e.target === searchInput && ['ArrowDown', 'Enter'].includes(e.key)) {
      e.preventDefault();
      const first = listScrollEl.querySelector('.session-row');
      if (e.key === 'Enter') first?.click();
      else first?.focus();
    }
  });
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

  const statusLabels = { all: '全部', running: '运行中', awaiting: '待处理' };
  function renderFilterPopover(store, hostEntries, counts) {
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
        'aria-label': '筛选会话',
        onclick: (e) => e.stopPropagation(),
      },
      el('div', { class: 'popover-label', text: '会话状态' }),
      ...Object.entries(statusLabels).map(([id, label]) => el('button', {
        type: 'button', class: 'popover-option' + (store.statusFilter === id ? ' is-selected' : ''),
        'data-filter': id, 'aria-pressed': String(store.statusFilter === id),
        onclick: () => callbacks.onFilterChange?.({ statusFilter: id }),
      }, el('span', { class: 'popover-option-title', text: label }),
      el('span', { class: 'filter-count', text: String(counts[id]) }))),
      el('div', { class: 'popover-label', text: 'Agent' }),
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
      ),
      el('button', { id: 'refresh-catalog-btn', class: 'popover-option',
        type: 'button', onclick: () => callbacks.onRefresh?.() }, refreshIcon(16), '刷新会话目录')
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
      trailing = el('span', {
        class: 'session-readonly-tag',
        text: item.externalLabel || '只读',
        title: item.externalLabel || '只读',
      });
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
        title: `${hostLabel(item.host, store.status)} · ${item.title || '未命名会话'}${item.isReadOnly ? '（外部只读）' : item.externalLabel ? '（' + item.externalLabel + '）' : ''}`,
        onclick: () => callbacks.onSelectSession?.(item),
      },
      el('span', { class: 'session-agent-slot' }, agentIcon(hostLabel(item.host, store.status), 16, { announce: true })),
      el(
        'span',
        { class: 'session-row-main' },
        el('span', { class: 'session-row-title', text: item.title || '未命名会话' }),
        forkOriginLabel(item) && el('span', {
          class: 'session-fork-badge', text: '分叉', title: forkOriginLabel(item),
        }),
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

  function renderSettings(store, hosts) {
    const online = hosts.filter(h => h.connected).length;
    const warning = !store.sseConnected ? '正在重连'
      : store.status?.gateway?.state === 'error' ? '网关不可用' : online < hosts.length ? '部分 Agent 离线' : '';
    const toggle = el('button', {
      id: 'settings-btn', class: 'btn-ghost settings-btn', type: 'button',
      'aria-expanded': String(store.settingsOpen),
      onclick: event => {
        event.stopPropagation();
        callbacks.onToggleSettings?.();
      },
    }, el('span', { class: 'settings-gear', 'aria-hidden': 'true', text: '⚙︎' }), '设置',
    warning && el('span', { class: 'status-dot is-warn', role: 'status', title: warning, 'aria-label': warning }));

    const summary = warning || (hosts.length ? String(online) + '/' + hosts.length : '暂无 Agent');
    const panel = store.settingsOpen && el('div', {
      class: 'popover-panel settings-panel', role: 'group', 'aria-label': '设置',
      onclick: event => event.stopPropagation(),
    },
    el('div', { class: 'settings-row' },themeIcon(store.theme,18), '外观',themePicker(store.theme,callbacks.onThemeChange)),
    el('div', { class: 'settings-environment', text: store.catalog?.environment || '本机' }),
    store.status?.connections?.adapters && el('button',{type:'button',class:'btn-ghost settings-row',
      text:'适配器更新',onclick:callbacks.onAdapterUpdates}),
    store.status?.connections && el('button',{type:'button',class:'btn-ghost settings-row',text:'Agent 与连接',onclick:callbacks.onConnections}),
    el('button', {
      id: 'sidebar-diag-btn', class: 'btn-ghost settings-row', type: 'button',
      title: hosts.map(h => `${h.label} · ${h.connected ? '已连接' : '离线'}`).join('\n'),
      onclick: () => callbacks.onToggleDiagnostics?.('overview'),
    }, pulseIcon(18), '连接与诊断',
    el('span', { class: 'footer-host-count', text: summary })),
    callbacks.onShutdown && el('button', {
      id:'shutdown-btn', class:'btn-ghost settings-row', type:'button', onclick:callbacks.onShutdown,
    }, '退出 Rovewire'));
    return el('div', { class: 'sidebar-footer' }, toggle, panel);
  }

  function render(store) {
    const prevScroll = listScrollEl?.scrollTop || 0;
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

    const managed=store.status?.connections;
    const dirs=managed?.directories||[];
    const idle=!store.searchQuery.trim()&&!store.hostFilter&&store.statusFilter==='all';
    if(managed&&idle){
      for(const {id,path} of dirs){
        if(!groups.some(g=>g.groupKey==='group:'+id))groups.push({id:'dir:group:'+id,
          groupKey:'group:'+id,name:path.split(/[\\/]/).pop(),fullPath:path,items:[]});
      }
    }
    const newBtn = el(
      'button',
      {
        id: 'new-session-btn',
        class: 'btn-secondary sidebar-new-btn',
        type: 'button',
        disabled: store.selectingSession || waitingForAgent(store.status),
        'aria-expanded': String(store.newSessionPopoverOpen),
        onclick: (e) => {
          e.stopPropagation();
          callbacks.onToggleNewSessionPopover?.();
        },
      },
      plusIcon(17),
      el('span', { text: '新建会话' })
    );

    const actionRow = el('div', { class: 'sidebar-action-wrap' }, newBtn, renderNewSessionPopover(store));

    const filtered = store.statusFilter !== 'all' || store.hostFilter;
    const filterButton = el('button', {
      id: 'sidebar-filter-btn', type: 'button', title: '筛选会话', 'aria-label': '筛选会话',
      class: 'btn-ghost icon-only compact' + (filtered ? ' is-accent' : ''),
      'aria-expanded': String(store.filterPopoverOpen),
      onclick: e => { e.stopPropagation(); callbacks.onToggleFilterPopover?.(); },
    }, filterIcon(18));
    const listChildren = [...renderHostOfflineNotices(store)];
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
      },store.notice.retry && el('button',{type:'button',class:'btn-secondary compact',text:'重试',onclick:store.notice.retry})));
    }

    if(managed&&idle&&store.catalog&&!store.catalog.sessions.length){
      const agents=managed.installations.filter(r=>r.connected);
      if(agents.length)listChildren.push(el('div',{class:'workspace-empty'},
        ...agents.map(r=>el('div',{},agentIcon(r.label,17),el('span',{text:r.label}),
          syncButton(r,callbacks.onDirectory,Boolean(r.phase)))),
        el('button',{type:'button',class:'btn-ghost',text:'添加工作区',disabled:managed.updating,
          onclick:()=>callbacks.onDirectory('workspace')})));
    }
    if (store.catalogError) {
      listChildren.push(el('div', { class: 'sidebar-empty', role: 'alert', text: '目录刷新失败，请重试' }));
    }
    if (!store.catalog && !store.catalogError) {
      listChildren.push(el('div', { class: 'sidebar-empty', text: '正在加载会话目录…' }));
    } else if (store.catalog && !groups.length) {
      const emptyMsg = waitingForAgent(store.status) ? '暂无会话' : store.statusFilter === 'awaiting'
        ? '暂无待处理会话'
        : store.statusFilter === 'running'
          ? '当前没有运行中的对话'
          : store.searchQuery.trim()
            ? '未找到匹配的会话'
            : '暂无历史会话，点击上方「新建会话」开始';
      if(!managed||!idle||!managed.installations.some(r=>r.connected))listChildren.push(el('div', { class: 'sidebar-empty', text: emptyMsg }));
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
            onclick: e => toggleDisclosure(e.currentTarget, listScrollEl, () => callbacks.onToggleGroup?.(group.id)),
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

        const dir=dirs.find(d=>'group:'+d.id===group.groupKey);
        const remove=dir&&el('button',{type:'button',class:'btn-ghost icon-only compact workspace-remove',
          disabled:managed.updating,title:'从 Rovewire 移除工作区并撤销授权，保留原会话',
          'aria-label':'移除工作区 '+group.name,onclick:()=>callbacks.onDirectory('remove',dir.id)},closeIcon(14));
        listChildren.push(el('div', { class: 'dir-group' }, groupHead,remove,itemsBox));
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

    const footer = renderSettings(store, hostEntries);
    if (!store.settingsOpen && !store.newSessionPopoverOpen && !store.filterPopoverOpen) {
      retirePanel(rootEl.querySelector('.popover-panel'), document.body);
    }
    const active = rootEl.querySelector('.session-row.is-active')?.title;
    // Preserve the search field and IME composition while the results change.
    if (!header.isConnected) rootEl.append(header);
    header.querySelector('.sidebar-action-wrap')?.remove();
    header.append(actionRow);
    if(managed){
      addButton.disabled=!!managed.updating;
      tools.append(searchButton,filterWrap,addButton);
      header.append(tools);
      searchButton.hidden=searchOpen;
    }
    while (header.nextElementSibling) header.nextElementSibling.remove();
    filterWrap.replaceChildren(filterButton);
    if (store.filterPopoverOpen) filterWrap.append(renderFilterPopover(store, hostEntries, counts));
    rootEl.append(listScrollEl, footer);
    const selected = rootEl.querySelector('.session-row.is-active');
    if (selected && selected.title !== active) reveal(selected, 'translateX(-4px)', true);
    listScrollEl.scrollTop = prevScroll;

    if (searchOpen) listScrollEl.onkeydown = e => {
      if (e.key === 'Escape') return toggleSearch(false);
      if (!['ArrowUp', 'ArrowDown'].includes(e.key) || !e.target.matches('.session-row')) return;
      e.preventDefault();
      const rows = [...listScrollEl.querySelectorAll('.session-row')];
      const index = rows.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1);
      (index < 0 ? searchInput : rows[index])?.focus();
    };
  }

  return { render, toggleSearch };
}
