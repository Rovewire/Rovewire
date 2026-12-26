import { el, syncChildren } from './dom.js';
import { closeIcon, expandPanelIcon, plusIcon, sidePanelIcon } from './icons.js';
import { present } from './workbench-layout.js';

export function panelButton(label, icon, activate, attrs = {}) {
  return el('button', {
    type: 'button', class: 'btn-ghost icon-only compact', 'aria-label': label, title: label,
    onclick: activate, ...attrs,
  }, icon);
}

// Tool registrations own the content and decide when it is available. Only
// navigation and tab identity live here. Resources never enter URLs or storage.
export function createWorkPanel(root, providers, { onClose, onExpand, onUnavailable }) {
  const tools = new Map();
  const tabs = [];
  let active, visible = false, paused = false, sequence = 0;
  const tabList = el('div', { class: 'work-tabs', role: 'tablist', 'aria-label': '工作栏标签' });
  const menu = el('div', { id: 'work-menu', popover: 'auto', class: 'popover-panel work-menu',
    role: 'group', 'aria-label': '添加工具' });
  const add = panelButton('新建标签页', plusIcon(18), null, {
    id: 'work-add-btn', popovertarget: 'work-menu', 'aria-controls': 'work-menu', 'aria-expanded': 'false',
  });
  const expand = panelButton('展开工作栏', expandPanelIcon(false), onExpand, { id: 'work-expand-btn' });
  const close = panelButton('收起工作栏', sidePanelIcon(20), onClose, {
    id: 'work-close-btn', 'aria-controls': 'work-panel-root', 'aria-expanded': 'true',
  });
  const header = el('header', { class: 'work-header' }, tabList, add, menu, expand, close);
  const body = el('div', { class: 'work-body', id: 'work-body', role: 'tabpanel' });
  root.append(header, body);

  function positionMenu() {
    const box = add.getBoundingClientRect();
    menu.style.top = box.bottom + 6 + 'px';
    menu.style.right = Math.max(8, Math.min(innerWidth - 186, innerWidth - box.right)) + 'px';
  }
  const observer = new ResizeObserver(positionMenu);
  // Tab overflow stays inside the strip. A vertical mouse wheel can reach
  // offscreen tabs without moving the transcript or the file being read.
  function markEdges() {
    const offset = tabList.scrollLeft;
    tabList.classList.toggle('has-left', offset > 1);
    tabList.classList.toggle('has-right', offset + tabList.clientWidth < tabList.scrollWidth - 1);
  }
  const edges = new ResizeObserver(() => {
    if (visible) active?.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    markEdges();
  });
  edges.observe(tabList);
  tabList.addEventListener('scroll', markEdges, { passive: true });
  tabList.addEventListener('wheel', event => {
    if (event.ctrlKey || event.deltaX || !event.deltaY || tabList.scrollWidth <= tabList.clientWidth) return;
    event.preventDefault();
    tabList.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
  }, { passive: false });
  menu.addEventListener('beforetoggle', event => {
    const opened = event.newState === 'open';
    add.setAttribute('aria-expanded', String(opened));
    if (!opened) return observer.disconnect();
    positionMenu();
    observer.observe(root);
    observer.observe(document.documentElement);
  });

  function forget(tool) {
    tool.view?.destroy();
    tools.delete(tool.id);
    for (let i = tabs.length - 1; i >= 0; i--) if (tabs[i].tool === tool) {
      tabs[i].element.remove();
      if (active === tabs[i]) active = undefined;
      tabs.splice(i, 1);
    }
  }

  function refreshMenu() {
    menu.hidePopover();
    menu.replaceChildren(...Array.from(tools.values(), tool => el('button', {
      type: 'button', class: 'btn-ghost', onclick: () => {
        menu.hidePopover();
        open(tool);
        active?.button.focus({ preventScroll: true });
      },
    }, tool.icon(17), tool.label)));
  }

  function discover(store) {
    let changed = false;
    for (const provider of providers) {
      const existing = tools.get(provider.id);
      const scope = provider.resolve(store);
      if (existing && scope?.key === existing.scope.key) continue;
      if (existing) forget(existing);
      if (scope) tools.set(provider.id, { ...provider, scope });
      changed ||= Boolean(existing || scope);
    }
    if (changed) {
      refreshMenu();
      if (!active) body.replaceChildren();
    }
    return tools.size > 0;
  }

  function focusTab(tab) {
    tab.button.focus({ preventScroll: true });
    tab.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Discard every resource before offering a fresh, user-initiated read.
  // An unchanged catalog must not cycle between loading and closing a tool.
  function unavailable(tool, reason) {
    const retry = el('button', { type: 'button', class: 'btn-ghost compact', text: '重试',
      onclick() {
        if (active?.tool !== tool || !visible || paused) return;
        tool.view = undefined;
        focusTab(active);
        select(active);
      },
    });
    const element = el('div', { class: 'work-unavailable' },
      el('span', { role: 'status', text: reason }), retry);
    return { element, select() {}, focus: () => retry.focus({ preventScroll: true }), destroy() { element.remove(); } };
  }

  function select(tab) {
    const tool = tab.tool;
    if (active && active.tool !== tool) active.tool.view?.suspend?.();
    active = tab;
    for (const other of tabs) {
      const selected = other === tab;
      other.button.setAttribute('aria-selected', String(selected));
      other.button.tabIndex = selected ? 0 : -1;
      other.close.tabIndex = selected ? 0 : -1;
    }
    if (!tool.view) {
      tool.view = tool.create(tool.scope, {
        open: resource => open(tool, resource),
        invalidate(reason) {
          if (tools.get(tool.id) !== tool) return;
          const wasActive = active?.tool === tool;
          const focused = root.contains(document.activeElement);
          forget(tool);
          if (reason && wasActive) {
            const replacement = { ...tool };
            replacement.view = unavailable(replacement, reason);
            tools.set(tool.id, replacement);
            open(replacement);
            if (focused) replacement.view.focus();
          }
          refreshMenu();
          if (!active) body.replaceChildren();
          if (!tools.size) onUnavailable();
          else if (!active && visible && !paused) activate();
        },
      });
    }
    if (body.firstElementChild !== tool.view.element) body.replaceChildren(tool.view.element);
    body.setAttribute('aria-labelledby', tab.button.id);
    tool.view.select(tab.resource, tab.state);
    tab.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    markEdges();
  }

  // Recompute only the affected name. Renaming a tab must not replace its
  // button, steal focus, or ask the provider to read a resource again.
  function updateDetails({ tool, label, resource }) {
    if (!tool.tabDetails || resource == null) return;
    const peers = tabs.filter(t => t.tool === tool && t.resource != null && t.label === label);
    const details = peers.length > 1 ? tool.tabDetails(peers.map(t => t.resource)) : [];
    peers.forEach((tab, index) => {
      const text = details[index];
      if (!text) {
        tab.detail?.remove();
        tab.detail = null;
      } else if (!tab.detail) {
        tab.detail = el('bdi', { class: 'work-tab-detail', text });
        tab.button.append(tab.detail);
      } else if (tab.detail.textContent !== text) tab.detail.textContent = text;
    });
  }

  function remove(tab) {
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    const focus = tab.element.contains(document.activeElement);
    tabs.splice(index, 1);
    tab.element.remove();
    updateDetails(tab);
    if (tab === active) {
      tab.tool.view?.suspend?.();
      active = undefined;
      if (!tabs.length) {
        body.replaceChildren();
        onClose();
        return;
      }
      select(tabs[Math.min(index, tabs.length - 1)]);
    }
    if (focus && active) focusTab(active);
    markEdges();
  }

  function open(tool, resource = null) {
    if (tools.get(tool.id) !== tool) return;
    const existing = tabs.find(tab => tab.tool === tool && tab.resource === resource);
    if (existing) {
      if (resource != null && active?.tool === tool && active.resource === null) {
        tabs.splice(tabs.indexOf(active), 1);
        active.element.remove();
      }
      return select(existing);
    }
    const { title, label, icon } = tool.describe(resource);
    const button = el('button', {
      type: 'button', role: 'tab', id: 'work-tab-' + ++sequence, class: 'work-tab-trigger',
      'aria-controls': body.id, 'aria-label': title || label, onclick: () => select(tab),
    }, icon(16), el('bdi', { text: label }));
    const close = panelButton('关闭 ' + (title || label), closeIcon(14), () => remove(tab));
    const element = el('div', { class: 'work-tab', title: title || label, role: 'presentation',
      onauxclick(event) { if (event.button === 1) remove(tab); },
    }, button, close);
    const tab = { tool, resource, label, element, button, close, state: {} };
    // A file chosen from the empty picker fills that tab. Other open paths
    // stay addressable even when several files share the same basename.
    const picker = tabs.findIndex(row => row.tool === tool && row.resource === null);
    if (picker >= 0) tabs[picker] = tab;
    else tabs.push(tab);
    updateDetails(tab);
    syncChildren(tabList, tabs.map(row => row.element));
    select(tab);
  }

  tabList.addEventListener('keydown', event => {
    const index = tabs.findIndex(tab => tab.button === event.target);
    if (index < 0) return;
    if (event.key === 'Delete') {
      event.preventDefault();
      return remove(tabs[index]);
    }
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, End: tabs.length - 1, Home: 0 }[event.key];
    if (next == null) return;
    event.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    select(target);
    focusTab(target);
  });

  function activate() {
    if (active || tabs.length) select(active || tabs[0]);
    else open(tools.values().next().value);
  }

  // Aborting before the SSE subscription is released distinguishes a
  // backgrounded tab from a real authorization failure.
  function pause() {
    if (paused || !visible) return;
    paused = true;
    active?.tool.view?.suspend?.();
  }

  function render({ panel, canSplit }, covered = false) {
    const opening = panel !== 'closed' && tools.size > 0;
    if (opening) {
      const full = panel === 'page' && canSplit;
      if (expand.hidden === canSplit) expand.hidden = !canSplit;
      if (expand.getAttribute('aria-pressed') !== String(full)) {
        expand.setAttribute('aria-pressed', String(full));
        expand.title = full ? '恢复分栏' : '展开工作栏';
        expand.setAttribute('aria-label', expand.title);
        expand.replaceChildren(expandPanelIcon(full));
      }
      if (root.dataset.mode !== panel) root.dataset.mode = panel;
    }
    if (visible !== opening) {
      if (!opening) {
        menu.hidePopover();
        pause();
      }
      visible = opening;
      present(root, visible, root.dataset.mode === 'page' ? '100% 0' : '24px 0');
    }
    if (root.inert !== (covered || !opening)) root.inert = covered || !opening;
    if (visible && !document.hidden && (paused || !active)) {
      paused = false;
      activate();
    }
  }

  function reset() {
    for (const tool of tools.values()) forget(tool);
    body.replaceChildren();
    menu.hidePopover();
    menu.replaceChildren();
    observer.disconnect();
  }

  return {
    discover, render, reset, pause,
    gesturePage: () => active?.tool.view?.gesturePage?.() || root,
    back: () => visible && active?.tool.view?.back?.(),
    focus: () => active && focusTab(active),
    focusSearch: () => active?.tool.view?.focusSearch?.(),
  };
}
