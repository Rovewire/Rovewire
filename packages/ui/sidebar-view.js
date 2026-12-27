import { createQuickSettings } from './settings-view.js';
import { createSessionLauncher } from './session-launcher.js';
import {
  SIDEBAR_GROUPS, createSidebarProjection, creationTarget, flattenGroups, getSidebarGrouping,
  loadSidebarFolds, loadSidebarView, matchesDevice, saveSidebarFolds, sessionRowKey,
  setSidebarGrouping, sidebarPositionKey, sidebarViewKey,
} from './sidebar-model.js';
import { createSidebarList } from './sidebar-list.js';
import { el, loadStorageJson, noticeButton, reveal, retirePanel, saveStorageJson } from './dom.js';
import {
  agentIcon,
  alertIcon,
  checkIcon,
  chevronIcon,
  closeIcon,
  connectionsIcon,
  conversationIcon,
  draftIcon,
  filterIcon,
  fileTypeIcon,
  folderIcon,
  moreIcon,
  plusIcon,
  pulseIcon,
  refreshIcon,
  searchIcon,
  sidePanelIcon,
} from './icons.js';
import {
  forkOriginLabel,
  formatRelativeTime,
  gatewayReady,
  getHostEntries,
  hasRemoteWorkspaceAccess,
  hostLabel,
  isRemoteHost,
  launchTarget,
  matchesBoundSession,
  sessionDevice,
  waitingForAgent,
  workbenchHint,
} from './state.js';

export function createSidebarView(rootEl, callbacks) {
  const project = createSidebarProjection();
  let searchProject = createSidebarProjection();
  let currentStore;
  let actionAnchor;
  let hosts;
  let directories;
  let view = loadSidebarView();
  let deviceFilter = '';
  let peerId;
  let listVersion;
  let visibleGroups;
  let searchGroups;
  let pageVersion, searchPageVersion;
  let scrollScope, catalogDepth, pendingScroll;
  const layoutKeys = [...SIDEBAR_GROUPS.map(({ value }) => value), 'recent'];
  const positions = new Map();
  const saved = loadStorageJson(sidebarPositionKey, {});
  let savedDepth = saved?.depth;
  for (const value of layoutKeys) {
    if (Number.isFinite(saved?.[value]) && saved[value] >= 0) positions.set(value, saved[value]);
  }

  const listScrollEl = el('div', {
    class: 'sidebar-scroll', onscroll: positionActions,
    onkeydown: event => navigate(event, list),
  });
  const notices = el('div', { class: 'sidebar-notices' });
  const list = createSidebarList(listScrollEl, '会话列表', row => row.item
    ? renderSessionRow(row) : renderGroup(row.group, row.closed), notices);
  const pagination = el('div', { class: 'sidebar-more-wrap' });
  listScrollEl.append(notices, list.root, pagination);

  let saveTimer;
  // A short first page clamps scrollTop and fires a real scroll event.
  // Preserve the requested position only while the reader stays there.
  function waitingForPage() {
    if (pendingScroll && Math.abs(listScrollEl.scrollTop - pendingScroll.top) > 1) pendingScroll = null;
    return pendingScroll;
  }
  function saveScroll() {
    clearTimeout(saveTimer);
    if (!scrollScope || !listScrollEl.clientHeight || waitingForPage()) return;
    const position = list.position;
    const depth = position && catalogDepth > 50 ? Math.min(256, catalogDepth) : undefined;
    if (positions.get(scrollScope) === position && savedDepth === depth) return;
    positions.set(scrollScope, position);
    if (!layoutKeys.includes(scrollScope)) return;
    savedDepth = depth;
    saveStorageJson(sidebarPositionKey, { depth,
      ...Object.fromEntries(layoutKeys.map(value => [value, positions.get(value)])) });
  }
  // Discrete wheel steps and scrollTop changes may each fire scrollend.
  // Flush immediately on scope change and pagehide, once per burst otherwise.
  listScrollEl.addEventListener('scroll', () => {
    if (waitingForPage()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveScroll, 180);
  }, { passive: true });
  window.addEventListener('pagehide', saveScroll);

  // Keep keyboard traversal independent of which window is mounted.
  function navigate(event, target) {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    const input = event.target === searchInput;
    const submit = input && event.key === 'Enter';
    const down = event.key === 'ArrowDown';
    const up = event.key === 'ArrowUp';
    const start = !input && event.key === 'Home';
    const end = !input && event.key === 'End';
    if (!submit && !up && !down && !start && !end) return;
    if (!input && !target.root.contains(event.target)) return;
    event.preventDefault();
    const direction = up || end ? -1 : 1;
    let index = start ? 0 : end ? target.rows.length - 1 : input ? 0 : target.indexOf(event.target) + direction;
    if (input && up) return;
    for (; index >= 0 && index < target.rows.length; index += direction) {
      const { group, item } = target.rows[index];
      if (group && (target !== list || !hasContents(group))) continue;
      if (item && !enabled(item)) continue;
      const button = target.focus(index);
      if (submit) button?.click();
      return;
    }
    if (target === searchList && up) searchInput.focus();
  }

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
    autocomplete: 'off', autofocus: true,
    oninput: event => { if (!event.isComposing) renderResults(true); },
    oncompositionend: () => renderResults(true),
  });
  const searchButton = el('button', {
    id: 'search-btn', class: 'btn-ghost sidebar-search-btn', type: 'button',
    title: '搜索会话 (Ctrl / ⌘ K)', 'aria-label': '搜索会话', 'aria-haspopup': 'dialog',
    'aria-controls': 'session-search', 'aria-keyshortcuts': 'Control+k Meta+k', onclick: () => toggleSearch(true),
  }, searchIcon(17), '搜索');
  const reloadButton = el('button', {
    id: 'reload-sessions-btn', class: 'btn-ghost sidebar-search-btn', type: 'button', hidden: true,
    title: '刷新会话目录', onclick: () => callbacks.onRefresh?.(),
  }, refreshIcon(16), '刷新');
  const collapse = callbacks.onToggleSidebar && el('button', {
    id: 'sidebar-collapse-btn', class: 'btn-ghost icon-only compact', type: 'button',
    title: '收起侧栏 (Ctrl / ⌘ B)', 'aria-label': '收起侧栏', 'aria-keyshortcuts': 'Control+b Meta+b',
    onclick: () => callbacks.onToggleSidebar(),
  }, sidePanelIcon(20));
  const filterButton = el('button', {
    id: 'sidebar-filter-btn', type: 'button', class: 'btn-ghost icon-only compact',
    title: '筛选与分组', 'aria-label': '筛选与分组',
    onclick: event => { event.stopPropagation(); callbacks.onToggleFilterPopover?.(); },
  }, filterIcon(18));
  const filterWrap = el('div', { class: 'sidebar-filter-wrap' }, filterButton);
  const brandRow = el('div', { class: 'sidebar-brand-row' },
    el('img', { class: 'brand-mark', src: '/wordmark.svg', alt: 'Rovewire', width: 122, height: 32 }),
    filterWrap, collapse);
  const header = el('div', { class: 'sidebar-top' }, brandRow);
  const searchStatus = el('div', { class: 'search-summary', role: 'status' });
  const results = el('div', { class: 'search-results' });
  const searchList = createSidebarList(results, '搜索结果', row => {
    if (row.item) return renderSessionRow(row, true);
    const device = groupDevice(row.group);
    return el('h3', {
      class: 'search-folder' + (device.offline ? ' is-offline' : ''), title: groupTitle(row.group, device),
    }, folderIcon(15), el('span', { text: row.group.name }), deviceSuffix(device));
  });
  const searchMore = el('div', { class: 'sidebar-more-wrap' });
  results.append(searchList.root, searchMore);
  const searchDialog = el('dialog', {
    id: 'session-search', class: 'session-search', 'aria-label': '搜索会话',
    onclick: event => { if (event.target === searchDialog) toggleSearch(false); },
    onclose: () => {
      if (searchDialog.open) return;
      searchGroups = null;
      searchProject = createSidebarProjection();
      searchList.update([], null);
      searchMore.replaceChildren();
    },
    onkeydown: event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Escape') return navigate(event, searchList);
      event.preventDefault();
      event.stopPropagation();
      toggleSearch(false);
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
    const { groups, counts } = searchProject(store, 'workspace', searchInput.value, deviceFilter);
    const query = searchInput.value.trim();
    const summary = !store.sseConnected && store.catalog ? '连接中断，已加载的会话暂时无法打开'
      : store.catalogError ? '目录刷新失败，结果可能不完整'
      : !store.catalog ? '正在加载会话目录…'
      : !counts.all ? query ? '没有匹配的会话' : '暂无会话'
      : (query ? '已加载的会话中匹配 ' : '全部工作区 · 已加载 ') + counts.all + ' 个会话';
    const text = deviceFilter ? deviceLabel(deviceFilter) + ' · ' + summary : summary;
    if (searchStatus.textContent !== text) searchStatus.textContent = text;
    const rows = groups === searchGroups ? searchList.rows : flattenGroups(groups, new Set());
    searchList.update(rows, listVersion, reset ? 0 : null);
    if (groups !== searchGroups || reset || pageVersion !== searchPageVersion) {
      renderLoadMore(searchMore, store, '');
      searchPageVersion = pageVersion;
    }
    searchGroups = groups;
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

  const startActions = {
    new: { label: '新建会话', icon: plusIcon, run: () => callbacks.onNewSession() },
    connect: { label: '连接 Agent', icon: connectionsIcon, run: () => callbacks.onConnections(newButton) },
    diagnose: { label: '查看诊断', icon: pulseIcon, run: () => callbacks.onToggleDiagnostics('overview', newButton.id) },
  };
  let startAction = startActions.new;
  const newButton = el('button', {
    id: 'new-session-btn', class: 'btn-ghost sidebar-new-btn', type: 'button',
    'aria-haspopup': 'dialog', 'aria-controls': 'new-session-dialog',
    onclick: event => {
      event.stopPropagation();
      startAction.run();
    },
  }, startAction.icon(17), el('span', { text: startAction.label }));

  function switchView(next) {
    if (view === next) return;
    if (actionAnchor) actions.hidePopover();
    view = next;
    saveStorageJson(sidebarViewKey, view);
    render(currentStore);
    reveal(listScrollEl, 'translateY(3px)', true);
  }

  const viewButtons = ['workspace', 'recent'].map(value => el('button', {
    type: 'button', class: 'btn-ghost compact', dataset: { sidebarView: value },
    text: value === 'recent' ? '最近会话' : '工作区',
    onclick: () => switchView(value),
  }));
  const views = el('div', {
    class: 'sidebar-views', role: 'group', 'aria-label': '会话视图',
    onkeydown: event => {
      if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
      const next = { ArrowLeft: 0, Home: 0, ArrowRight: 1, End: 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      viewButtons[next].focus({ preventScroll: true });
      viewButtons[next].click();
    },
  }, ...viewButtons);
  const shortcuts = el('div', { class: 'activity-shortcuts' });
  const collection = el('div', { class: 'sidebar-collection' }, views, shortcuts);

  header.append(el('div', { class: 'sidebar-commands' }, newButton, searchButton, reloadButton), collection);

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
    const waiting = waitingForAgent(store.status);
    const empty = waiting && !store.catalog?.sessions?.length && !store.catalog?.workspaces?.length;
    searchButton.hidden = filterWrap.hidden = collection.hidden = empty;
    reloadButton.hidden = !empty || !gatewayReady(store.status) || !callbacks.onRefresh;
    reloadButton.disabled = Boolean(store.catalogRefreshing);
    const setup = waiting && store.status.gateway?.state !== 'starting';
    const action = setup && gatewayReady(store.status) && store.status.connections && callbacks.onConnections
      ? startActions.connect : setup && callbacks.onToggleDiagnostics ? startActions.diagnose : startActions.new;
    if (action !== startAction) {
      startAction = action;
      newButton.replaceChildren(action.icon(17), el('span', { text: action.label }));
    }
    newButton.disabled = store.selectingSession || (waiting && action === startActions.new);
    const direct = !store.activeKey && !store.catalog?.workspaces?.length && !store.catalogError;
    const dialog = action === startActions.new && !direct;
    newButton.setAttribute('aria-controls', action === startActions.connect ? 'settings-root'
      : action === startActions.diagnose ? 'diagnostics-root' : dialog ? 'new-session-dialog' : 'conversation-root');
    newButton.setAttribute('aria-haspopup', dialog ? 'dialog' : 'false');
    if (!dialog) newButton.removeAttribute('aria-expanded');
    else newButton.setAttribute('aria-expanded', String(store.newSessionDialogOpen));
    if (!store.newSessionDialogOpen) {
      if (launchDialog.open) {
        launchDialog.close();
        launcher.reset();
        const trigger = findGroupHead(launchGroupId) || newButton;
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

  function deviceLabel(value) {
    if (!value) return '全部设备';
    return value === 'local' ? '本机' : sessionDevice({ deviceId: peerId }, currentStore.status).name;
  }

  function chooseDevice(value) {
    deviceFilter = value;
    const { hostFilter, status } = currentStore;
    const clearHost = hostFilter && !matchesDevice({ host: hostFilter }, status, value);
    callbacks.onFilterChange(clearHost ? { hostFilter: '' } : {});
  }

  function groupDevice(group) {
    const source = group.deviceId || group.offline ? group : group.items[0] || group;
    return sessionDevice(source, currentStore.status);
  }

  function groupTitle(group, device) {
    return [group.fullPath || group.name, device.remote && device.name, device.offline && '离线'].filter(Boolean).join(' · ');
  }

  function deviceSuffix(device) {
    return device.remote && el('span', { class: 'dir-device', text: '· ' + device.name });
  }

  function renderFilter(store, hostEntries, counts, peerChanged) {
    filterButton.classList.toggle('is-accent', store.statusFilter !== 'all' || Boolean(store.hostFilter || deviceFilter));
    filterButton.setAttribute('aria-expanded', String(store.filterPopoverOpen));
    const previous = filterWrap.querySelector('.filter-popover');
    if (!store.filterPopoverOpen) {
      if (previous) {
        filterButton.removeAttribute('aria-controls');
        if (!store.settingsOpen && !store.newSessionDialogOpen) retirePanel(previous, document.body);
        if (previous.parentElement === filterWrap) previous.remove();
      }
      return;
    }
    const options = [
      { host: '', label: '全部 Agent' },
      ...hostEntries.filter(entry => matchesDevice(entry, store.status, deviceFilter)),
    ];
    const section = (label, items) => el('section', { class: 'filter-section', 'aria-label': label },
      el('div', { class: 'popover-label', text: label }), el('div', { class: 'filter-options' }, ...items));
    const option = (key, value, label, selected, choose, icon, count) => el('button', {
      class: 'popover-option' + (selected ? ' is-selected' : ''), type: 'button',
      ['data-' + key]: value, 'aria-pressed': String(selected), onclick: choose,
    }, icon, el('span', { class: 'popover-option-title', text: label, title: label }),
    count != null && el('span', { class: 'filter-count', text: count }), selected && checkIcon(15));
    const panel = el('div', {
      class: 'popover-panel filter-popover', id: 'sidebar-filter', role: 'group', 'aria-label': '筛选与分组',
      onclick: event => event.stopPropagation(),
    },
      section('会话状态', Object.entries(statusLabels).map(([id, name]) => option('filter', id, name,
        id === store.statusFilter, () => callbacks.onFilterChange({ statusFilter: id }), null, counts[id]))),
      peerId && section('设备', ['', 'local', 'peer'].map(value => option('device-filter', value, deviceLabel(value),
        value === deviceFilter, () => chooseDevice(value)))),
      section('工作区分组', SIDEBAR_GROUPS.map(({ value, label }) => option('grouping', value, label,
        getSidebarGrouping() === value, () => {
          setSidebarGrouping(value);
          switchView('workspace');
          if (store.filterPopoverOpen) callbacks.onFilterChange({});
        }))),
      section('Agent', options.map(({ host, label }) => {
        const duplicate = peerId && options.some(other => other.host !== host && other.label === label);
        const device = duplicate && sessionDevice({ host }, store.status);
        return option('host-filter', host, label, host === store.hostFilter,
          () => callbacks.onFilterChange({ hostFilter: host }), host && agentIcon(label, 15),
          device ? device.remote ? device.name : '本机' : null);
      })),
      el('button', { id: 'refresh-catalog-btn', class: 'popover-option', type: 'button',
        onclick: () => { callbacks.onClosePopovers?.(); callbacks.onRefresh?.(); } }, refreshIcon(16), '刷新会话目录'));
    if (!previous) {
      filterWrap.append(panel);
      filterButton.setAttribute('aria-controls', panel.id);
      return;
    }
    // Devices and Agents can appear or disappear while the menu is open.
    const focused = previous.contains(document.activeElement) && document.activeElement;
    const scroll = previous.scrollTop;
    const sectionName = list => list.parentElement.getAttribute('aria-label');
    const inner = new Map([...previous.querySelectorAll('.filter-options')].map(list => [sectionName(list), list.scrollTop]));
    previous.replaceWith(panel);
    panel.scrollTop = scroll;
    const lists = panel.querySelectorAll('.filter-options');
    lists.forEach(list => { list.scrollTop = inner.get(sectionName(list)) || 0; });
    if (focused) {
      const key = ['filter', 'deviceFilter', 'grouping', 'hostFilter'].find(name => focused.dataset[name] !== undefined);
      const replaced = peerChanged && focused.dataset.deviceFilter === 'peer';
      const next = !replaced && [...panel.querySelectorAll('button')].find(button =>
        key ? button.dataset[key] === focused.dataset[key] : button.id === focused.id);
      (next || filterButton).focus({ preventScroll: lists.length === inner.size });
    }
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
    actionAnchor = { trigger, key: sessionRowKey(item), point, restoreRow };
    trigger.popoverTargetElement = actions;
    trigger.setAttribute('aria-expanded', 'true');
    const active = Boolean(item.boundKey && item.boundKey === store.activeKey);
    const host = hosts.get(item.host);
    const offline = isOffline(item);
    const ready = enabled(item, offline) && (offline || !active || store.bindingReady) && !store.selectingSession;
    const directory = directories.get(item.groupKey);
    const { workspaceId } = launchTarget(directory, host);
    const action = (icon, title, run) => actionButton(icon, title, run, !ready);
    const items = [
      el('div', { class: 'popover-label' }, agentIcon(host?.label, 16), host?.label || 'Agent'),
      active && !offline ? action(conversationIcon(17), '返回当前会话', () => callbacks.onShowCurrent?.())
        : action(conversationIcon(17), offline ? '查看只读快照' : '打开会话', () => selectItem(item)),
      action(sidePanelIcon(17), '会话详情', () => selectItem(item, 'activity')),
      actionButton(fileTypeIcon('generic', 17), '文件收发箱', () => selectItem(item, 'files'), !ready || offline),
    ];
    if (!offline && workspaceId && workspaceId === item.workspaceId && !store.catalogError) {
      items.push(action(plusIcon(17), '在此目录新建会话', () => {
        if (!isOffline(item) && enabled(item) && canCreate()) callbacks.onCreateSession?.(item.host, workspaceId);
      }));
    }
    if (!ready) items.push(el('div', { class: 'action-limit',
      text: offline ? '设备离线，暂无可查看的快照' : '等待会话连接就绪' }));
    showActions('会话操作', items);
  }

  function findGroupHead(id) {
    return list.find(id)?.node.querySelector('.dir-group-head');
  }

  function hasContents(group) {
    return Boolean(group.items.length || group.children?.length);
  }

  function destination(group) {
    const store = currentStore;
    if (groupDevice(group).offline) return null;
    const target = creationTarget(group, directories, hosts, store.sessions.get(store.activeKey)?.host, store.hostFilter);
    if (target && isRemoteHost(target.host)) {
      const grant = directories.get(group.groupKey).grants.get(target.host);
      if (!hasRemoteWorkspaceAccess(grant, store.status)) return null;
    }
    return target;
  }

  function canCreate() {
    const store = currentStore;
    return store.sseConnected && store.status?.ready !== false &&
      (!store.status?.gateway?.state || gatewayReady(store.status)) &&
      !store.catalogError && !store.selectingSession && !store.updatingWorkspaces && !store.status?.connections?.updating;
  }

  function renderContextActions(store) {
    if (!actionAnchor.group) {
      showActions('侧栏操作', [
        actionButton(startAction.icon(17), startAction.label, () => newButton.click(), newButton.disabled),
        actionButton(searchIcon(17), '搜索会话', () => {
          // A modal opened from a dismissed popover needs a durable return target.
          searchButton.focus({ preventScroll: true });
          toggleSearch(true);
        }),
        actionButton(refreshIcon(17), '刷新会话目录', () => callbacks.onRefresh?.()),
      ]);
      return;
    }

    const current = list.find(actionAnchor.group.id);
    if (!current) return actions.hidePopover();
    const { group } = current.row;
    const trigger = current.node.querySelector('.dir-group-head');
    actionAnchor.trigger = trigger;
    const closed = store.collapsedGroups.has(group.id);
    const target = destination(group);
    const items = [];
    if (target) {
      items.push(actionButton(plusIcon(17), '在此目录新建会话', () => {
        const latest = destination(group);
        if (!canCreate() || !latest) return;
        if (group.host) return callbacks.onCreateSession(latest.host, latest.workspaceId);
        launchGroupId = group.id;
        callbacks.onNewSession(group.groupKey);
      }, !canCreate() || !gatewayReady(store.status)));
    }
    if (hasContents(group)) {
      items.push(actionButton(chevronIcon(17, closed ? '' : 'is-open'),
        closed ? '展开分组' : '收起分组', () => {
          trigger.focus({ preventScroll: true });
          trigger.click();
        }));
    }
    if (!items.length) return actions.hidePopover();
    showActions(group.agent ? 'Agent 操作' : '工作区操作', items);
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
    const trigger = group ? findGroupHead(group.id) : searchButton;
    if (!trigger) return;
    actionAnchor = { trigger, point: contextPoint(event, trigger), group };
    renderContextActions(currentStore);
  }

  rootEl.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || !event.target.matches(
      '.sidebar, .sidebar-top, .sidebar-brand-row, .sidebar-commands, ' +
      '.sidebar-scroll, .sidebar-empty, .sidebar-collection, .sidebar-notices, .sidebar-list, ' +
      '.activity-shortcuts, .sidebar-more-wrap, .sidebar-footer'
    )) return;
    openContextActions(event);
  });

  function renderGroup(group, closed) {
    const device = groupDevice(group);
    const expandable = hasContents(group);
    const toggle = () => {
      const store = currentStore;
      callbacks.onToggleGroup(group.id);
      saveSidebarFolds(store.collapsedGroups);
      visibleGroups = null;
      render(store);
      const head = findGroupHead(group.id);
      reveal(head?.querySelector('.rw-chevron'), closed ? 'rotate(0deg)' : 'rotate(90deg)', true);
      const next = head?.closest('.sidebar-entry')?.nextElementSibling;
      if (next) reveal(next, closed ? 'translateY(-4px)' : 'translateY(4px)', true);
    };
    const awaiting = closed && !device.offline && group.items.some(item => item.awaiting);
    const running = closed && !device.offline && group.items.some(item => item.running);
    const head = el(expandable ? 'button' : 'div', {
      class: 'dir-group-head' + (device.offline ? ' is-offline' : ''),
      title: groupTitle(group, device),
      type: expandable && 'button', 'aria-expanded': expandable && String(!closed),
      oncontextmenu: event => openContextActions(event, group),
      onclick: expandable && toggle,
      onkeydown: event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          openContextActions(event, group);
        } else if (expandable && event.key === (closed ? 'ArrowRight' : 'ArrowLeft')) {
          event.preventDefault();
          toggle();
        }
      },
    },
      el('span', { class: 'dir-icon' }, group.agent ? agentIcon(group.name, 16) : folderIcon(17),
        expandable && chevronIcon(15, closed ? '' : 'is-open')),
      el('span', { class: 'dir-group-name', text: group.name }),
      !group.agent && deviceSuffix(device),
      device.offline && el('span', { class: 'sr-only', text: '离线' }),
      (awaiting || running) && el('span', {
        class: 'status-dot ' + (awaiting ? 'is-warn' : 'is-running'),
        title: awaiting ? '待你处理' : '运行中',
      }),
      el('span', { class: 'dir-group-count', text: group.items.length }));
    const target = destination(group);
    const create = !group.isGeneral && group.groupKey && el('button', {
      type: 'button', class: 'btn-ghost icon-only compact workspace-create',
      disabled: !target || !canCreate(),
      title: target ? '新建会话 · ' + hosts.get(target.host).label : '请先连接 Agent 并授权工作区',
      'aria-label': '在 ' + (device.remote ? device.name + ' / ' : '') + group.name + ' 新建会话',
      onclick: () => {
        const latest = destination(group);
        if (latest && canCreate()) callbacks.onCreateSession(latest.host, latest.workspaceId);
      },
    }, plusIcon(16));
    return el('div', { class: 'dir-group' }, head, create);
  }

  function isOffline(item) {
    return Boolean(directories.get(item.groupKey)?.offline || sessionDevice(item, currentStore.status).offline);
  }

  function enabled(item, offline = isOffline(item)) {
    const store = currentStore;
    if (offline && !matchesBoundSession(item, store.sessions.get(item.boundKey))) return false;
    if (isRemoteHost(item.host) && !hasRemoteWorkspaceAccess(item, store.status, { allowOffline: offline })) return false;
    if (offline) return true;
    const agent = hosts.get(item.host);
    return store.sseConnected && gatewayReady(store.status) && agent?.connected === true &&
      (!item.hostRef || item.hostRef === agent.hostRef);
  }

  function selectItem(item, tab) {
    const offline = isOffline(item);
    if (!enabled(item, offline) || (offline && tab === 'files')) return;
    callbacks.onSelectSession?.(offline ? { ...item, offline: true } : item, tab);
  }

  function rowStatus(item, active, offline) {
    if (offline) return el('span', { class: 'session-readonly-tag', text: '离线' });
    if (item.awaiting) {
      return el('span', { class: 'session-trailing is-awaiting', title: '等待你处理' },
        el('span', { class: 'status-dot is-warn' }), el('span', { class: 'sr-only', text: '待处理' }),
        item.pendingCount > 1 && el('span', { class: 'trailing-count', text: item.pendingCount }));
    }
    if (item.externalRunning) {
      return el('span', { class: 'session-readonly-tag', title: item.externalLabel, text: '外部运行中' });
    }
    if (item.running) {
      const title = item.queueCount > 0 ? '运行中 · 队列 ' + item.queueCount : '运行中';
      return el('span', { class: 'session-trailing is-running', title },
        el('span', { class: 'status-dot is-running' }), el('span', { class: 'sr-only', text: title }));
    }
    if (item.isReadOnly) return el('span', { class: 'session-readonly-tag', text: '只读' });
    const outcome = active && currentStore.sessions.get(item.boundKey)?.rows?.at(-1);
    if (outcome?.kind === 'turn' && ['failed', 'completed'].includes(outcome.status)) {
      const failed = outcome.status === 'failed';
      const title = failed ? '上轮失败' : '已完成';
      return el('span', { class: 'session-trailing ' + (failed ? 'is-failed' : 'is-completed'), title },
        failed ? alertIcon(15) : checkIcon(15), el('span', { class: 'sr-only', text: title }));
    }
    return null;
  }

  function rowTime(item, previous) {
    const time = formatRelativeTime(item.lastActivity);
    if (time && previous?.className === 'session-time') {
      if (previous.textContent !== time) previous.textContent = time;
      if (previous.dataset.time !== String(item.lastActivity)) previous.dataset.time = String(item.lastActivity);
      return previous;
    }
    return time && el('span', { class: 'session-time', text: time, dataset: { time: item.lastActivity } });
  }

  function activeRow(item) {
    if (item.boundKey) return item.boundKey === currentStore.activeKey;
    // Binding may finish before a catalog refresh provides the new boundKey.
    const session = currentStore.sessions.get(currentStore.activeKey);
    return Boolean(session && item.nativeHandle && item.nativeHandle === session.nativeHandle &&
      item.host === session.host && item.hostRef === session.hostRef && item.workspaceId === session.workspaceId);
  }

  function renderSessionRow(initial, search = false) {
    const { host } = initial.item;
    const depth = initial.depth;
    const recent = initial.workspace !== undefined;
    const label = hostLabel(host, currentStore.status);
    const title = el('span', { class: 'session-row-title' });
    const main = el('span', { class: 'session-row-main' });
    const location = recent && el('span', { class: 'session-location' });
    const signals = recent && el('span', { class: 'session-signals' });
    let item, trailing, time, more, draft;
    const row = el(
      'button',
      {
        class: 'session-row', type: 'button', 'data-host': host,
        onclick: () => {
          if (search) toggleSearch(false);
          selectItem(item);
        },
      },
      !search && depth > 0 ? el('span', { class: 'sr-only', text: label })
        : el('span', { class: 'session-agent-slot' }, agentIcon(label, recent ? 30 : 16, { announce: !search, avatar: true })),
      main, location, signals, search && el('span', { class: 'search-host', text: label, title: label })
    );

    // Keep the Agent mark and event listeners. Every action reads the latest
    // binding, including when a catalog response replaces a native handle.
    function update(entry) {
      const next = entry.item;
      if (!next || entry.depth !== depth || next.host !== host || (entry.workspace !== undefined) !== recent ||
          hostLabel(host, currentStore.status) !== label) return false;
      if (more && actionAnchor?.trigger === more && actionAnchor.key !== entry.key) return false;
      if (item && !row.isConnected && row.lastElementChild?.className === 'rw-ripple') return false;
      const active = activeRow(next);
      const device = sessionDevice(next, currentStore.status);
      const offline = device.offline || Boolean(directories.get(next.groupKey)?.offline);
      const disabled = !enabled(next, offline);
      const name = [next.displayTitle, next.displayHint].filter(Boolean).join(' ');
      const path = recent && (device.remote ? device.name : '本机') + ' / ' + entry.workspace;
      if (recent && location.textContent !== path) location.textContent = path;
      const note = offline ? (disabled ? '（离线，暂无快照）' : '（离线，只读快照）') : next.isReadOnly ? '（外部只读）' : '';
      const tooltip = [label + ' · ' + name + note, path, forkOriginLabel(next)]
        .filter(Boolean).join(' · ');
      if (row.getAttribute('title') !== tooltip) row.setAttribute('title', tooltip);
      if (row.classList.contains('is-active') !== active) {
        row.classList.toggle('is-active', active);
        if (active) row.setAttribute('aria-current', 'true');
        else row.removeAttribute('aria-current');
      }
      if (item?.isReadOnly !== next.isReadOnly) row.classList.toggle('is-readonly', next.isReadOnly);
      row.classList.toggle('is-offline', offline);
      if (item?.mode !== next.mode) row.setAttribute('data-mode', next.mode);
      if (row.disabled !== disabled) row.disabled = disabled;
      if (item?.displayTitle !== next.displayTitle) title.textContent = next.displayTitle;
      if (!item || item.displayHint !== next.displayHint || item.hasDraft !== next.hasDraft) {
        main.replaceChildren(title);
        if (next.displayHint) main.append(el('span', { class: 'session-hint', text: next.displayHint }));
        draft?.remove();
        if (next.hasDraft) {
          draft = el('span', {
            class: 'session-draft', role: 'img', title: '有未发送草稿', 'aria-label': '有未发送草稿',
          }, draftIcon(13));
          (signals || main).append(draft);
        }
      }
      if (more && more.getAttribute('aria-label') !== name + ' · 会话操作') more.setAttribute('aria-label', name + ' · 会话操作');
      const status = rowStatus(next, active, offline);
      if (status !== trailing) {
        trailing?.remove();
        if (status) (signals || row).append(status);
        trailing = status;
      }
      const nextTime = recent || !status ? rowTime(next, time) : null;
      if (nextTime !== time) {
        if (time) time.remove();
        if (nextTime) row.append(nextTime);
        time = nextTime;
      }
      item = next;
      return true;
    }

    function openActions(event) {
      event.preventDefault();
      event.stopPropagation();
      const context = event.type !== 'click';
      if (!context && actionAnchor?.trigger === more) return actions.hidePopover();
      if (actionAnchor) actions.hidePopover();
      const restoreRow = context && !more.contains(event.target);
      const point = context ? contextPoint(event, restoreRow ? row : more) : null;
      showRowActions(more, item, currentStore, { point, restoreRow });
      // Closing a filter can rebuild the list. Bind its row key first.
      callbacks.onClosePopovers?.();
    }
    more = !search && el('button', {
      type: 'button', class: 'btn-ghost compact icon-only session-more', title: '会话操作',
      'aria-expanded': 'false', 'aria-controls': actions.id,
      onclick: openActions,
    }, moreIcon(17));
    const element = search ? row : el('div', {
      class: 'session-item', oncontextmenu: openActions,
      onkeydown: event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openActions(event);
      },
    }, row, more);
    update(initial);
    return { element, update };
  }

  const quick = createQuickSettings(callbacks);
  rootEl.append(header, listScrollEl, quick.footer);

  function availableHost(host, info) {
    const row = { host, deviceId: info?.deviceId, offline: info?.offline };
    return matchesDevice(row, currentStore.status, deviceFilter) && !sessionDevice(row, currentStore.status).offline;
  }

  function renderLoadMore(target, store, hostFilter) {
    const focused = target.contains(document.activeElement) && document.activeElement.dataset.pageHost;
    const buttons = [];
    const blocked = !store.sseConnected || !gatewayReady(store.status) || store.catalogRefreshing;
    if (target === searchMore && store.catalogError) {
      buttons.push(el('button', { class: 'btn-ghost sidebar-more-btn', type: 'button',
        text: '重新加载目录', disabled: Boolean(blocked), onclick: callbacks.onRefresh }));
    }
    for (const [host, info] of Object.entries(store.catalog?.hosts || {})) {
      if ((hostFilter && hostFilter !== host) || !availableHost(host, info)) continue;
      const state = store.catalogPages?.get(host);
      const refresh = info?.state === 'error';
      if (!refresh && (!info?.hasMore || !info.next)) continue;
      const disabled = Boolean(blocked || state === 'loading');
      const label = hostLabel(host, store.status);
      const text = refresh ? '重试加载 ' + label + ' 会话'
        : state === 'error' ? '加载失败，重试 ' + label
        : state === 'loading' ? '正在加载 ' + label + ' 会话…' : '加载更多 ' + label + ' 会话';
      const device = peerId && sessionDevice({ host, deviceId: info?.deviceId }, store.status);
      const source = device && (device.remote ? '远端 · ' + device.name : '本机');
      buttons.push(el('button', {
        class: 'btn-ghost sidebar-more-btn', type: 'button', dataset: { pageHost: host },
        'aria-label': source && text + ' · ' + source, 'aria-disabled': String(disabled),
        onclick: () => {
          if (disabled) return;
          if (refresh) callbacks.onRefresh?.();
          else callbacks.onLoadMore?.(host, info.next);
        },
      }, text, source && el('span', { class: 'sidebar-page-device', text: source, title: source })));
    }
    target.replaceChildren(...buttons);
    if (focused) {
      const fallback = target === searchMore ? searchInput : filterButton;
      (buttons.find(button => button.dataset.pageHost === focused) || fallback).focus({ preventScroll: true });
    }
  }

  function renderActivity(store, counts) {
    for (const button of viewButtons) {
      button.setAttribute('aria-pressed', String(view === button.dataset.sidebarView));
    }
    if (store.statusFilter !== 'all') {
      const label = statusLabels[store.statusFilter];
      shortcuts.replaceChildren(el('button', {
        class: 'active-host-filter', type: 'button', 'aria-label': '清除' + label + '筛选',
        onclick: () => callbacks.onFilterChange({ statusFilter: 'all' }),
      }, label + ' ' + counts[store.statusFilter], closeIcon(14)));
      return;
    }
    shortcuts.replaceChildren(...['awaiting', 'running'].filter(id => counts[id]).map(id =>
      el('button', { type: 'button', class: 'btn-ghost compact',
        title: statusLabels[id] + ' ' + counts[id], 'aria-label': statusLabels[id] + ' ' + counts[id],
        onclick: () => callbacks.onFilterChange({ statusFilter: id }) },
      el('span', { class: 'status-dot ' + (id === 'awaiting' ? 'is-warn' : 'is-running') }),
      el('span', { class: 'activity-label', text: statusLabels[id] }), ' ' + counts[id])));
  }

  function renderNotices(store, groups) {
    const items = [];
    if (deviceFilter) {
      const label = deviceLabel(deviceFilter);
      items.push(el('button', {
        class: 'active-host-filter', type: 'button', 'aria-label': '清除 ' + label + ' 设备筛选',
        onclick: () => chooseDevice(''),
      }, el('span', { text: label }), closeIcon(14)));
    }
    if (store.hostFilter) {
      const label = hostLabel(store.hostFilter, store.status);
      items.push(el('button', {
        class: 'active-host-filter', type: 'button', 'aria-label': '清除 ' + label + ' 筛选',
        onclick: () => callbacks.onFilterChange({ hostFilter: '' }),
      }, agentIcon(label, 16), el('span', { text: label }), closeIcon(14)));
    }
    if (store.notice && store.narrowView === 'list') {
      items.push(el('div', {
        class: 'launch-message mobile-notice', role: store.notice.kind === 'error' ? 'alert' : 'status',
      }, el('span', { text: store.notice.text }), noticeButton(store.notice)));
    }
    // Status can reach the client before the catalog refresh. Name each
    // unavailable Agent once, even while the two sources are catching up.
    const offline = new Set();
    const failed = [];
    for (const [host, info] of Object.entries(store.catalog?.hosts || {})) {
      if (!availableHost(host, info)) continue;
      if (info?.state === 'offline') offline.add(hostLabel(host, store.status));
      if (info?.state === 'error') failed.push(hostLabel(host, store.status));
    }
    if (store.sseConnected && (!store.status?.gateway?.state || gatewayReady(store.status))) {
      const agents = store.status?.agents ?? store.status?.hosts;
      for (const [host, agent] of Object.entries(agents || {})) {
        if (!availableHost(host, agent)) continue;
        if (agent?.connected === false && store.catalog?.hosts?.[host]?.state !== 'error') {
          offline.add(hostLabel(host, store.status));
        }
      }
    }
    if (offline.size) items.push(el('div', { class: 'sidebar-notice', role: 'status', text: [...offline].join('、') + ' 离线' }));
    if (failed.length) items.push(el('div', { class: 'sidebar-notice', text: failed.join('、') + ' 目录不可用' }));
    if (store.catalogError) {
      items.push(el('div', { class: 'sidebar-empty', role: 'alert', text: '目录刷新失败' },
        el('button', { type: 'button', class: 'btn-secondary compact', text: '重试', onclick: callbacks.onRefresh })));
    } else if (!store.catalog) {
      items.push(el('div', { class: 'sidebar-empty', text: '正在加载会话目录…' }));
    } else if (!groups.length) {
      const noDirectory = !store.hostFilter && store.status?.connections && !store.catalog.workspaces?.length;
      const message = workbenchHint(store.status) || (store.statusFilter === 'awaiting' ? '暂无待处理会话'
        : store.statusFilter === 'running' ? '当前没有运行中的对话'
        : noDirectory ? '选择工作目录后，会话会显示在这里。' : '暂无会话');
      items.push(el('div', {
        class: 'sidebar-empty' + (waitingForAgent(store.status) ? ' is-setup' : ''), text: message,
      }));
    }
    notices.replaceChildren(...items);
  }

  function reconcileActions(store) {
    if (!actionAnchor) return;
    if (store.filterPopoverOpen || store.newSessionDialogOpen || store.settingsOpen) return actions.hidePopover();
    if (!actionAnchor.key) return renderContextActions(store);
    const current = list.find(actionAnchor.key);
    if (!current || store.selectingSession) return actions.hidePopover();
    showRowActions(current.node.querySelector('.session-more'), current.row.item, store, actionAnchor);
  }

  let controlsVersion;
  let previousNotice;
  let previousNarrowView;
  let previousSelection;
  let locateSelection;
  let restoringSession;

  const sessionIdentity = session => session.nativeHandle ? sessionRowKey(session) : session.key;

  function revealSelection(store, rows, restored) {
    // Startup restores the catalog before its active binding arrives. Only
    // that saved session should inherit the reader's original scroll offset.
    if (restored && !store.bindingReady && !store.activeKey) {
      const saved = store.loadActivePointer?.();
      restoringSession = saved && sessionIdentity(saved);
    }
    if (store.activeKey !== previousSelection) {
      previousSelection = store.activeKey;
      const active = restoringSession && store.sessions.get(store.activeKey);
      const resumed = active && sessionIdentity(active) === restoringSession;
      locateSelection = Boolean(store.activeKey && !restored && !resumed);
      if (locateSelection) pendingScroll = null;
    }
    if (store.bindingReady) restoringSession = null;
    if (!locateSelection || !rows.length) return;
    const index = rows.findIndex(row => row.item && activeRow(row.item));
    if (index < 0) return;
    locateSelection = false;
    reveal(list.reveal(index)?.querySelector('.session-row'), 'none', true);
  }

  let lastMinute;

  function render(store) {
    if (!currentStore) for (const key of loadSidebarFolds()) store.collapsedGroups.add(key);
    currentStore = store;
    const mode = view === 'recent' ? view : getSidebarGrouping();
    const peer = store.status?.lan?.peer?.role === 'controller' ? store.status.lan.peer : null;
    const peerChanged = peerId !== peer?.id;
    if (peerChanged) {
      if (peerId && isRemoteHost(store.hostFilter)) store.hostFilter = '';
      deviceFilter = '';
      peerId = peer?.id;
    }
    const hostEntries = getHostEntries(store.status, store.catalog);
    hosts = new Map(hostEntries.map(host => [host.host, host]));
    const projection = project(store, mode, null, deviceFilter, hostEntries);
    const { groups, counts } = projection;
    directories = projection.directories;
    const pages = JSON.stringify([store.sseConnected, gatewayReady(store.status), store.catalogRefreshing, store.catalogError,
      Object.entries(store.catalog?.hosts || {}).map(([host, info]) =>
        [host, info?.state, info?.hasMore, info?.next, store.catalogPages?.get(host)])]);
    const scope = store.catalog && groups.length && (store.hostFilter || deviceFilter || store.statusFilter !== 'all'
      ? JSON.stringify([mode, store.hostFilter, store.statusFilter, deviceFilter]) : mode);
    if (scope !== scrollScope) {
      saveScroll();
      pendingScroll = null;
    }
    const scroll = scope && scope !== scrollScope ? positions.get(scope) || 0 : null;
    scrollScope = scope;
    const count = store.catalog?.sessions?.length ?? 0;
    catalogDepth = hosts.size === 1 ? count : 0;
    // Removing the last page button can itself clamp the old list. Check
    // for manual movement before changing any of the scroll box's contents.
    const restore = scroll ?? (pendingScroll && count > pendingScroll.count ? waitingForPage()?.position : null);
    const outcome = store.sessions.get(store.activeKey)?.rows?.at(-1);
    const version = JSON.stringify([
      store.sseConnected, gatewayReady(store.status), workbenchHint(store.status), canCreate(), store.bindingReady, store.catalogError,
      outcome?.kind === 'turn' && outcome.status, hostEntries.map(host => [host.host, host.connected, host.hostRef, host.label]),
    ]);
    const controls = JSON.stringify([
      counts, mode, store.filterPopoverOpen, store.statusFilter, store.hostFilter, deviceFilter, peerId, peer?.name,
      hostEntries.map(host => [host.host, host.label, matchesDevice(host, store.status, 'local')]),
    ]);
    if (controlsVersion !== controls) {
      controlsVersion = controls;
      renderFilter(store, hostEntries, counts, peerChanged);
      renderActivity(store, counts);
    }
    if (groups !== visibleGroups || previousNotice !== store.notice || previousNarrowView !== store.narrowView ||
        pages !== pageVersion || version !== listVersion) {
      previousNotice = store.notice;
      previousNarrowView = store.narrowView;
      renderNotices(store, groups);
    }
    if (groups !== visibleGroups || pages !== pageVersion) {
      pageVersion = pages;
      renderLoadMore(pagination, store, store.hostFilter);
    }
    const rows = projection.rows ?? (groups === visibleGroups ? list.rows : flattenGroups(groups, store.collapsedGroups));
    const changed = rows !== list.rows || listVersion !== version;
    visibleGroups = groups;
    listVersion = version;
    list.update(rows, version, restore, view);
    if (restore > 0) {
      const more = Object.entries(store.catalog.hosts ?? {}).some(([host, info]) =>
        (!store.hostFilter || store.hostFilter === host) && availableHost(host, info) && info?.hasMore && info.next);
      pendingScroll = more && list.position + 0.05 < restore ? { position: restore, top: listScrollEl.scrollTop, count } : null;
    }
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== lastMinute) {
      lastMinute = minute;
      if (!changed) {
        for (const node of list.root.querySelectorAll('.session-time')) {
          const time = formatRelativeTime(node.dataset.time);
          if (node.textContent !== time) node.textContent = time;
        }
      }
    }
    if (changed || store.activeKey !== previousSelection) {
      revealSelection(store, rows, scroll != null && positions.has(scope));
    }
    quick.render(store);
    renderNewSessionDialog(store);
    if (changed || store.newSessionDialogOpen || store.filterPopoverOpen || store.settingsOpen) reconcileActions(store);
    renderResults();
  }

  function goBack() {
    if (searchDialog.open) toggleSearch(false);
    else if (actionAnchor) actions.hidePopover();
    else if (quick.trigger.getAttribute('aria-expanded') === 'true') quick.panel.hidePopover();
    else if (launchDialog.open) {
      const picker = launchDialog.querySelector(':popover-open');
      if (picker) picker.hidePopover();
      else if (!launcher.goBack()) callbacks.onClosePopovers();
    } else if (currentStore?.filterPopoverOpen) {
      callbacks.onClosePopovers();
      filterButton.focus({ preventScroll: true });
    } else return false;
    return true;
  }

  window.addEventListener('rw-sidebar-grouping', () => {
    if (!currentStore) return;
    if (view === 'recent') switchView('workspace');
    else render(currentStore);
  });
  return { render, toggleSearch, goBack };
}
