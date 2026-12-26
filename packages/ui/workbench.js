import { sameScope } from './session-refresh.js';
import { hasContext } from './context-view.js';
import { createWorkbenchLayout, present } from './workbench-layout.js';
import { bindBackGesture, createLayerHistory } from './workbench-navigation.js';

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
export function createWorkbench({ root, store, settings, conversation, sidebar, diagnostics,
  render, closeMenus, dismissTransient, visibility, updateTasks, followLink, leaveSelection }) {
  const chat = root.querySelector('#conversation-root');
  const settingsRoot = root.querySelector('#settings-root');
  const inspector = root.querySelector('#diagnostics-root');
  let overlay = false;
  let manual = false;
  let contextTab = 'activity';
  let page = null;
  let trigger;
  let returnFromSettings;
  let afterBack;
  const layout = createWorkbenchLayout(root, refreshLayout, closeDiagnostics);
  const nav = createLayerHistory({ capture, restore, followLink, dismissTransient });
  const active = () => store.sessions.get(store.activeKey);

  function capture() {
    return {
      view: store.narrowView, tab: store.mainTab, settings: store.settingsOpen, detail: settings.page,
      page, overlay, manual, contextTab,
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
    // A narrow screen or an explicitly closed rail has no use for polling.
    // Leave live task discovery independent of transcript and plan length.
    updateTasks({ visible: Boolean(session && !store.settingsOpen && !page &&
      (overlay || (layout.current.dockable && (manual || layout.automatic)))) });
    const { compact, context } = layout.update({
      session: Boolean(session), view: store.narrowView, settings: store.settingsOpen, page,
      useful: hasContext(session, store.backgroundTasks), overlay, manual,
    });
    if (compact && returningToList) queueMicrotask(focusList);
    const hasRail = context !== 'closed' && !store.settingsOpen && !page;
    store.diagnosticsOpen = Boolean(page || hasRail);
    store.diagnosticsTab = page || contextTab;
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
    contextTab = screen.contextTab;
    render();
    if (store.settingsOpen && !page && settings.page !== screen.detail) settings.navigate(screen.detail);
    if (wasSettings && !store.settingsOpen) focusBack(returnFromSettings);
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
    if (!page && !afterBack) layout.preferContext(false);
    if (overlay && nav.back('context')) return;
    overlay = false;
    manual = false;
    page = null;
    contextTab = 'activity';
    refreshLayout();
    nav.replace();
    focusBack(document.getElementById(trigger || 'chat-tools-btn'));
    const next = afterBack;
    afterBack = null;
    next?.();
  }

  function selectMainTab(tab) {
    if (tab === 'chat' && nav.back('inspection')) return;
    if (overlay && nav.entry?.layer === 'context') {
      afterBack = () => selectMainTab(tab);
      closeDiagnostics();
      return;
    }
    closeMenus();
    store.mainTab = tab;
    store.narrowView = 'conversation';
    render();
    if (tab === 'chat') nav.replace();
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
    if (store.settingsOpen || !active()) {
      page = tab;
      refreshLayout();
      nav.enter('inspector');
    } else {
      contextTab = tab;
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
    else {
      contextTab = tab;
      manual = true;
    }
    refreshLayout();
    nav.replace();
  }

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

  function revealList() {
    if (!layout.current.compact) layout.collapse(false);
    else if (store.narrowView !== 'list') showList();
  }

  function back() {
    if (dismissTransient()) return true;
    if (page) closeDiagnostics();
    else if (store.settingsOpen) backSettings({ exit: !layout.current.compact });
    else if (overlay) closeDiagnostics();
    else if (store.mainTab !== 'chat' && active()) selectMainTab('chat');
    else if (store.narrowView !== 'list' && conversation.collapseInteraction?.()) return true;
    else if (layout.current.compact && store.narrowView === 'conversation') showList();
    else return false;
    return true;
  }

  function locate(target) {
    if (overlay) {
      afterBack = deferContextLocation(store, target, locate);
      closeDiagnostics();
      return;
    }
    if (target.tab) return selectMainTab(target.tab);
    if (store.mainTab !== 'chat') {
      if (nav.entry?.layer === 'inspection') afterBack = deferContextLocation(store, target, locate);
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
    contextTab = 'activity';
    store.settingsOpen = false;
    store.diagnosticsOpen = false;
  }

  function gesturePage() {
    if (!layout.current.compact || document.querySelector('dialog[open], :popover-open') ||
        store.modelPopoverOpen || store.permissionsPopoverOpen || store.sendPopoverOpen) return;
    if (page) return inspector;
    if (store.settingsOpen) return settings.page ? settingsRoot.querySelector('.settings-detail-pane') : settingsRoot;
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
    onSelectTab, showList, revealList, locate, resetPanels, onSettingsNavigate: () => nav.enter('detail'),
    toggleSidebar: collapseSidebar,
    get compact() { return layout.current.compact; },
    get fromList() { return nav.entry?.screen.view === 'list'; },
    link: nav.link, replace: nav.replace,
  };
}
