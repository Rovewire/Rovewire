import { sameScope } from './session-refresh.js';
import { hasContext } from './context-view.js';
import { createWorkbenchLayout, present } from './workbench-layout.js';
import { bindBackGesture, createLayerHistory } from './workbench-navigation.js';
import { createWorkPanel } from './work-panel.js';

// The queue confirmation and session controls share the same dock. Only
// the pending stack contains requests, and focusing it must not start an IME.
export function focusDockTarget(chat, target) {
  let node;
  if (target === 'interaction') {
    node = [...chat.querySelectorAll('.interactions-stack [data-interaction-id]')].find(card => !card.inert)
      ?? chat.querySelector('#pending-interactions-btn');
    if (node?.disabled) node = node.closest('.session-ownership');
  } else if (target === 'queue') node = chat.querySelector('#queue-panel');
  if (!node) return;
  if (node.tagName !== 'BUTTON') node.tabIndex = -1;
  node.focus({ preventScroll: true });
  node.scrollIntoView({ block: 'nearest' });
}

// Closing a context overlay or inspection tab can wait for popstate. A
// replacement summary must never receive a click on the old file index.
export function deferContextLocation(store, target, locate) {
  const session = store.sessions.get(store.activeKey);
  const key = target.fileIndex != null ? store.activeKey + ':' + target.seq : null;
  const summary = key && store.changesCache.get(key);
  return () => {
    const current = store.sessions.get(store.activeKey);
    if (!current || !sameScope(session, current)) return;
    if (key && (!summary || summary !== store.changesCache.get(key))) return;
    locate(target);
  };
}

// Layout decisions and browser navigation share the mounted views. The
// session controller still owns binding, recovery and link authorization.
export function createWorkbench({ root, store, settings, conversation, sidebar, diagnostics, providers = [],
  render, closeMenus, dismissTransient, visibility, updateTasks, followLink, leaveSelection }) {
  const chat = root.querySelector('#conversation-root');
  const settingsRoot = root.querySelector('#settings-root');
  const inspector = root.querySelector('#diagnostics-root');
  let overlay = false;
  let manual = false;
  let work = false;
  let expanded = false;
  let floating = false;
  let closingWork = false;
  let page = null;
  let trigger;
  let returnFromSettings;
  let afterBack;
  const layout = createWorkbenchLayout(root, refreshLayout, closeDiagnostics);
  const workPanel = providers.length && createWorkPanel(root.querySelector('#work-panel-root'), providers, {
    onClose: closeWork, onExpand: toggleExpanded, onUnavailable: closeWork,
  });
  const nav = createLayerHistory({ capture, restore, followLink, dismissTransient: dismissTop });
  const active = () => store.sessions.get(store.activeKey);

  function capture() {
    return {
      view: store.narrowView, tab: store.mainTab, settings: store.settingsOpen, detail: settings.page,
      page, overlay, manual, work, expanded,
    };
  }

  // The sidebar renders after layout and may replace or unmount the selected
  // row. Restore focus only if navigation left it in the outgoing pane.
  function focusList() {
    const list = root.querySelector('#sidebar-root');
    if (!layout.current.compact || list.inert) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body && !focused.closest('[inert], [hidden]')) return;
    const target = list.querySelector('.session-row[aria-current="true"]:not([disabled])')
      || list.querySelector('#new-session-btn:not([disabled])') || list.querySelector('#search-btn');
    target?.focus({ preventScroll: true });
  }

  function sync() {
    const returningToList = root.dataset.view === 'conversation' && store.narrowView === 'list';
    const session = active();
    if (!session) overlay = manual = false;
    const available = Boolean(workPanel && workPanel.discover(store));
    if (!available) work = expanded = floating = false;
    root.toggleAttribute('data-work-enabled', available);
    // A narrow screen or an explicitly closed rail has no use for polling.
    // Leave live task discovery independent of transcript and plan length.
    updateTasks({ visible: Boolean(session && !store.settingsOpen && !page &&
      (work ? floating && layout.current.panel !== 'page'
        : overlay || (layout.current.dockable && (manual || layout.automatic)))) });
    const next = layout.update({
      session: Boolean(session), view: store.narrowView, settings: store.settingsOpen, page,
      useful: hasContext(session, store.backgroundTasks), overlay, manual, work, expanded, floating,
    });
    const { compact, context } = next;
    if (workPanel) workPanel.render(next, Boolean(page || store.settingsOpen));
    if (compact && returningToList) queueMicrotask(focusList);
    const hasRail = context !== 'closed' && !store.settingsOpen && !page;
    store.diagnosticsOpen = Boolean(page || hasRail);
    store.diagnosticsTab = page || 'activity';
    present(settingsRoot, store.settingsOpen, compact ? '100% 0' : '16px 0');
    settingsRoot.toggleAttribute('inert', !store.settingsOpen || Boolean(page));
    const toggle = chat.querySelector('#chat-tools-btn');
    if (toggle && toggle.getAttribute('aria-expanded') !== String(hasRail)) {
      toggle.setAttribute('aria-expanded', String(hasRail));
    }
    toggle?.classList.toggle('is-active', hasRail);
  }

  function refreshLayout() {
    sync();
    visibility();
    diagnostics.render(store);
  }

  function focusBack(target) {
    if (target?.isConnected && !target.closest('[inert], [hidden]')) target.focus({ preventScroll: true });
    if (document.activeElement !== target) {
      const fallback = store.settingsOpen ? '.settings-back' :
        layout.current.compact && store.narrowView === 'list' ? '#new-session-btn' : '#chat-tools-btn';
      root.querySelector(fallback)?.focus({ preventScroll: true });
    }
  }

  function restore(screen) {
    const wasSettings = store.settingsOpen;
    const wasWork = work;
    const wasInspector = Boolean(page || overlay);
    const wasInspection = store.mainTab !== 'chat';
    // A same-URL traversal (e.g. inspection to chat) supersedes a pending
    // session selection just like navigating to a different session link.
    leaveSelection();
    closeMenus();
    store.narrowView = screen.view;
    store.mainTab = screen.tab;
    store.settingsOpen = screen.settings;
    page = screen.page;
    overlay = screen.overlay;
    manual = Boolean(screen.manual);
    work = Boolean(screen.work);
    expanded = Boolean(screen.expanded);
    floating = closingWork = false;
    render();
    if (store.settingsOpen && !page && settings.page !== screen.detail) settings.navigate(screen.detail);
    if (wasSettings && !store.settingsOpen) focusBack(returnFromSettings);
    else if (wasWork && !work) focusWorkTrigger();
    else if (!wasWork && work) workPanel.focus();
    else if (wasInspector && !page && !overlay) focusBack(document.getElementById(trigger));
    else if (wasInspection && store.mainTab === 'chat') focusBack(document.getElementById('chat-more-btn'));
    store.saveActivePointer(active());
    const next = afterBack;
    afterBack = null;
    next?.();
  }

  function openSettings(opener = document.activeElement, detail) {
    if (store.settingsOpen) return;
    // Pointer activation does not focus buttons on every platform.
    returnFromSettings = opener === document.body ? null : opener;
    closeMenus();
    store.settingsOpen = true;
    page = null;
    render();
    nav.enter('settings');
    if (detail) {
      settings.navigate(detail);
      if (settings.page) nav.enter('detail');
    }
  }

  function backSettings({ exit = false } = {}) {
    if (settings.page && !exit) {
      if (!nav.back('detail')) settings.back();
      return;
    }
    if (nav.back('settings') || nav.back('detail', 2)) return;
    store.settingsOpen = false;
    page = null;
    render();
    nav.replace();
    focusBack(returnFromSettings);
  }

  function closeDiagnostics() {
    if (page && nav.back('inspector')) return;
    if (!page && work) return closeFloating(true);
    if (!page && !afterBack) layout.preferContext(false);
    if (overlay && nav.back('context')) return;
    overlay = false;
    manual = false;
    page = null;
    refreshLayout();
    nav.replace();
    focusBack(document.getElementById(trigger || 'chat-tools-btn'));
    const next = afterBack;
    afterBack = null;
    next?.();
  }

  function selectMainTab(tab) {
    if (!work && tab === 'chat' && nav.back('inspection')) return;
    if (overlay && nav.entry?.layer === 'context') {
      afterBack = () => selectMainTab(tab);
      closeDiagnostics();
      return;
    }
    closeMenus();
    store.mainTab = tab;
    store.narrowView = 'conversation';
    render();
    // The two surfaces are siblings. Keep a single history entry while
    // both are visible so closing either cannot resurrect the other.
    if (work) nav.replace('work');
    else if (tab === 'chat') nav.replace();
    else nav.enter('inspection');
    focusBack(document.getElementById(tab === 'chat' ? 'chat-more-btn' : 'main-tab-' + tab));
  }

  function toggleDiagnostics(tab, source) {
    if (store.diagnosticsOpen && !page && tab === 'activity') return closeDiagnostics();
    showDetails(tab, source);
  }

  function showDetails(tab, source = 'chat-tools-btn') {
    if (!store.settingsOpen && active() && (tab === 'overview' || tab === 'session')) return selectMainTab(tab);
    closeMenus();
    trigger = source;
    if (store.settingsOpen || !active() || tab === 'files') {
      page = tab;
      refreshLayout();
      nav.enter('inspector');
    } else if (work) {
      floating = true;
      refreshLayout();
    } else {
      manual = true;
      overlay = !layout.current.dockable;
      if (layout.current.context !== 'docked') layout.preferContext(true);
      refreshLayout();
      if (overlay) nav.enter('context');
      else nav.replace();
    }
  }

  function onSelectTab(tab) {
    if (page) page = tab;
    refreshLayout();
    nav.replace();
  }

  function closeFloating(focus = false) {
    floating = false;
    refreshLayout();
    if (focus) focusBack(chat.querySelector('#chat-tools-btn'));
  }

  // A transient summary never owns the file panel's place in history.
  function dismissTop() {
    if (dismissTransient()) return true;
    if (!work || closingWork || store.settingsOpen || page) return false;
    if (layout.current.context === 'floating') {
      closeFloating(true);
      return true;
    }
    if (layout.current.panel === 'docked' && store.mainTab !== 'chat' && nav.entry?.layer === 'work') {
      selectMainTab('chat');
      return true;
    }
    if (workPanel.back()) return true;
    if (expanded && layout.current.canSplit) {
      toggleExpanded();
      return true;
    }
    if (store.mainTab !== 'chat') {
      closeWork();
      return true;
    }
    return false;
  }

  function focusWorkTrigger() {
    const trigger = layout.current.context === 'docked' ?
      inspector.querySelector('#summary-work-btn') : chat.querySelector('#work-panel-btn');
    focusBack(trigger);
  }

  function toggleWork() {
    if (work) return closeWork();
    if (!workPanel || !active() || !workPanel.discover(store)) return;
    closeMenus();
    floating = layout.current.context === 'docked';
    work = true;
    expanded = false;
    refreshLayout();
    if (nav.entry?.layer === 'inspection') nav.replace();
    else nav.enter('work');
    workPanel.focus();
  }

  function toggleExpanded() {
    if (!work || !layout.current.canSplit) return;
    expanded = !expanded;
    floating = false;
    refreshLayout();
    nav.replace();
  }

  function closeWork() {
    if (!work || closingWork) return;
    closingWork = true;
    if (store.mainTab === 'chat' && nav.back('work')) return;
    work = expanded = floating = closingWork = false;
    refreshLayout();
    nav.replace(store.mainTab === 'chat' ? undefined : 'inspection');
    focusWorkTrigger();
  }

  document.addEventListener('pointerdown', event => {
    if (layout.current.context === 'floating' && !store.settingsOpen && !page &&
        !event.target.closest('#chat-tools-btn, #diagnostics-root')) closeFloating();
  }, true);

  function showList() {
    if (store.mainTab !== 'chat') return selectMainTab('chat');
    if (nav.entry?.fromList && nav.back('')) return;
    leaveSelection();
    store.narrowView = 'list';
    overlay = false;
    render();
    nav.replace();
    store.saveActivePointer(active());
  }

  function showCurrent() {
    // Returning to the active chat is navigation within the same session.
    // Reuse the inspection history and keep open workspace tabs intact.
    if (store.mainTab !== 'chat') return selectMainTab('chat');
    closeMenus();
    store.narrowView = 'conversation';
    render();
    if (layout.current.compact && nav.entry?.screen.view === 'list') nav.link(location.href, true, true);
    else nav.replace();
    store.saveActivePointer(active());
  }

  function revealList() {
    if (!layout.current.compact) layout.collapse(false);
    else if (store.narrowView !== 'list') showList();
  }

  function back() {
    if (dismissTop()) return true;
    if (page) closeDiagnostics();
    else if (store.settingsOpen) backSettings({ exit: !layout.current.compact });
    else if (work) closeWork();
    else if (overlay) closeDiagnostics();
    else if (store.mainTab !== 'chat' && active()) selectMainTab('chat');
    else if (manual && layout.current.context === 'docked') closeDiagnostics();
    else if (store.narrowView !== 'list' && conversation.collapseInteraction?.()) return true;
    else if (layout.current.context === 'docked') closeDiagnostics();
    else if (layout.current.compact && store.narrowView === 'conversation') showList();
    else return false;
    return true;
  }

  function locate(target) {
    if (page || (overlay && !work)) {
      afterBack = deferContextLocation(store, target, locate);
      closeDiagnostics();
      return;
    }
    if (work && floating) closeFloating();
    if (target.tab) return selectMainTab(target.tab);
    if (store.mainTab !== 'chat') {
      if (!work && nav.entry?.layer === 'inspection') afterBack = deferContextLocation(store, target, locate);
      selectMainTab('chat');
      if (store.mainTab !== 'chat') return;
    }
    if (target.dock) {
      if (target.dock === 'interaction' && conversation.focusInteraction?.()) return;
      if (target.dock === 'queue') conversation.collapseInteraction?.();
      focusDockTarget(chat, target.dock);
    } else if (!conversation.locateEvent(target)) {
      conversation.scrollToBottom();
    }
  }

  function resetPanels() {
    afterBack = null;
    overlay = false;
    manual = false;
    page = null;
    work = expanded = floating = closingWork = false;
    if (workPanel) workPanel.reset();
    store.settingsOpen = false;
    store.diagnosticsOpen = false;
  }

  function gesturePage() {
    if (!layout.current.compact || document.querySelector('dialog[open], :popover-open') ||
        store.modelPopoverOpen || store.permissionsPopoverOpen || store.sendPopoverOpen) return;
    if (page) return inspector;
    if (store.settingsOpen) return settings.page ? settingsRoot.querySelector('.settings-detail-pane') : settingsRoot;
    if (work) return workPanel.gesturePage();
    if (overlay) return inspector;
    if (store.mainTab !== 'chat') return root.querySelector('#conversation-inspection');
    if (store.narrowView === 'conversation') {
      const subpage = chat.querySelector('.empty-stage:has(.launch-start[hidden])');
      return subpage || root.querySelector('.workbench-stage');
    }
  }
  bindBackGesture(root, gesturePage, back);

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') {
      if (back()) event.preventDefault();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === ',') {
      event.preventDefault();
      openSettings();
    } else if (key === 'k' && !page) {
      event.preventDefault();
      closeMenus();
      if (store.settingsOpen) settings.focusSearch();
      else if (work) workPanel.focusSearch();
      else sidebar.toggleSearch(true);
    } else if (key === 'b' && !layout.current.compact && !store.settingsOpen && !page && !overlay) {
      event.preventDefault();
      collapseSidebar();
    }
  });

  function collapseSidebar() {
    closeMenus();
    layout.collapse();
  }

  return {
    sync, back, openSettings, backSettings, selectMainTab, closeDiagnostics, toggleDiagnostics, showDetails,
    onSelectTab, showList, showCurrent, revealList, locate, resetPanels, onSettingsNavigate: () => nav.enter('detail'),
    toggleSidebar: collapseSidebar, toggleWork,
    pauseTools: () => workPanel && workPanel.pause(),
    get compact() { return layout.current.compact; },
    get fromList() { return nav.entry?.screen.view === 'list'; },
    link: nav.link, replace: nav.replace,
  };
}
