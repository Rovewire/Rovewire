import { el } from './dom.js';
import {
  agentIcon, backIcon, fileTypeIcon, moreIcon, pulseIcon,
  settingsIcon, sidePanelIcon, summaryIcon,
} from './icons.js';
import {
  activeSessionHint, activeSessionTitle, forkOriginLabel, hasPendingInteractions,
  hostLabel, readableName, resolveWorkspaceName, sessionDevice,
} from './state.js';

function workspaceName(session, store, remote) {
  const { workspaceId, host, deviceId, shareId, hostRef } = session;
  if (!workspaceId) return '通用会话';
  const name = resolveWorkspaceName(workspaceId, host, store.catalog?.workspaces);
  const label = readableName(name, workspaceId, deviceId, shareId, hostRef);
  if (!remote) return label || '本地工作区';
  if (label && label !== '远端工作区') return label;
  // During catalog replacement the approved share can still name the workspace.
  const peer = store.status?.lan?.peer;
  const share = peer?.role === 'controller' && peer.id === deviceId && shareId &&
    peer.workspaces?.find(row => row.id === shareId);
  return readableName(share?.name, workspaceId, deviceId, shareId, hostRef) || '远端工作区';
}

function button(label, icon, activate, attrs = {}) {
  return el('button', {
    type: 'button', class: 'btn-ghost icon-only compact', title: label,
    'aria-label': label, onclick: activate, ...attrs,
  }, icon);
}

// The heading and its controls stay mounted across connection and run-state
// updates. The menu is in the browser top layer, including on touch screens.
export function createConversationHeader(callbacks) {
  const mark = el('span', { class: 'chat-agent' });
  const title = el('h1', { class: 'chat-title' });
  const origin = el('span', { class: 'chat-fork-origin sr-only' });
  const hint = el('span', { class: 'session-hint' });
  const device = el('span', { class: 'chat-device' });
  const project = el('span', { class: 'chat-workspace' });
  const divider = () => el('span', { class: 'chat-path-divider', 'aria-hidden': 'true', text: ' / ' });
  const path = el('div', { class: 'chat-path' }, device, divider(), project, divider(),
    el('div', { class: 'chat-path-title' }, title, hint));
  const state = el('span', { class: 'chat-host-status' });
  const indicator = el('div', { class: 'chat-host-indicator', role: 'status' }, state);
  const tools = button('摘要', summaryIcon(19),
    () => callbacks.onToggleDiagnostics?.('activity', 'chat-tools-btn'),
    { id: 'chat-tools-btn', 'aria-controls': 'diagnostics-root' });
  const workPanel = button('打开工作栏', sidePanelIcon(20), callbacks.onToggleWorkPanel,
    { id: 'work-panel-btn', 'aria-controls': 'work-panel-root', 'aria-expanded': 'false' });
  const more = button('会话操作', moreIcon(19), null, {
    id: 'chat-more-btn', popovertarget: 'chat-menu', 'aria-expanded': 'false', 'aria-controls': 'chat-menu',
  });
  const menu = el('div', { id: 'chat-menu', popover: 'auto', role: 'group',
    class: 'popover-panel chat-menu', 'aria-label': '会话操作' });
  function action(label, icon, run, id) {
    const item = el('button', {
      type: 'button', class: 'btn-ghost', id, onclick: () => {
        menu.hidePopover();
        more.focus({ preventScroll: true });
        run?.();
      },
    }, icon, label);
    menu.append(item);
    return item;
  }
  const files = action('文件收发箱', fileTypeIcon('generic', 17),
    () => callbacks.onToggleDiagnostics?.('files', 'chat-more-btn'));
  action('会话诊断', pulseIcon(17), () => callbacks.onMainTab?.('session'));
  action('打开设置', settingsIcon(17), callbacks.onOpenSettings);

  const element = el('header', { class: 'chat-topbar' },
    el('div', { class: 'chat-topbar-left' },
      button('返回会话列表', backIcon(19), callbacks.onBackToList,
        { class: 'btn-ghost icon-only compact mobile-back-btn' }),
      mark, path, origin),
    el('div', { class: 'chat-topbar-right' }, indicator, more, tools, workPanel, menu));

  function positionMenu() {
    const rect = more.getBoundingClientRect();
    menu.style.top = rect.bottom + 5 + 'px';
    menu.style.right = Math.max(8, innerWidth - rect.right) + 'px';
  }
  const sizing = new ResizeObserver(positionMenu);
  menu.addEventListener('beforetoggle', event => {
    const open = event.newState === 'open';
    more.setAttribute('aria-expanded', String(open));
    if (!open) return sizing.disconnect();
    positionMenu();
    sizing.observe(element);
    sizing.observe(document.documentElement);
  });
  menu.addEventListener('keydown', event => {
    const choices = [...menu.querySelectorAll('button:not(:disabled)')];
    const index = choices.indexOf(event.target);
    const count = choices.length;
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: count - 1 }[event.key];
    if (next === undefined || !count) return;
    event.preventDefault();
    choices[(next + count) % count].focus();
  });

  let lastHost;
  let key;
  function update(session, store) {
    if (session.key !== key && key) menu.hidePopover();
    key = session.key;
    const host = readableName(hostLabel(session.host, store.status), session.hostRef, session.deviceId) || 'Agent';
    if (host !== lastHost) {
      lastHost = host;
      mark.replaceChildren(agentIcon(host, 19, { announce: true, avatar: true }));
    }
    const { name, remote, offline } = sessionDevice(session, store.status);
    const label = readableName(activeSessionTitle(session, store), session.key, session.nativeHandle,
      session.sessionId, session.hostRef, session.workspaceId, session.deviceId, session.shareId) || '新会话';
    const directory = workspaceName(session, store, remote);
    const fork = forkOriginLabel(session);
    if (device.textContent !== name) device.textContent = name;
    if (project.textContent !== directory) project.textContent = directory;
    if (title.textContent !== label) title.textContent = label;
    if (origin.textContent !== fork) origin.textContent = fork;
    const disambiguation = activeSessionHint(session, store, label);
    if (hint.textContent !== disambiguation) hint.textContent = disambiguation;
    const fullPath = [name, directory, [label, disambiguation].filter(Boolean).join(' ')].join(' / ');
    if (path.title !== fullPath) path.title = fullPath;
    title.title = [fullPath, host, fork].filter(Boolean).join(' · ');

    const linked = (store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected;
    const waiting = hasPendingInteractions(session);
    const status = offline ? '设备离线' : !store.sseConnected ? '正在重连' : store.selectingSession ? '正在切换' :
      !linked ? '未连接' : store.cancelling.has(key) ? '正在停止' : waiting ? '待处理' : session.running ? '运行中' : '';
    if (state.textContent !== status) state.textContent = status;
    indicator.hidden = !status;
    indicator.title = host + ' · ' + status;
    indicator.dataset.state = offline ? 'offline' : !linked || waiting || !store.sseConnected ? 'waiting' : 'running';
    files.disabled = offline || !store.bindingReady;
    const visible = Boolean(store.diagnosticsOpen && store.diagnosticsTab === 'activity' && !store.settingsOpen);
    tools.classList.toggle('is-active', visible);
    tools.setAttribute('aria-expanded', String(visible));
  }
  function disconnect() {
    sizing.disconnect();
    menu.hidePopover();
  }
  return { element, update, disconnect };
}
