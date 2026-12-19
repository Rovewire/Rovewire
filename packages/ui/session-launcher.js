import { el } from './dom.js';
import { agentIcon, chevronIcon, folderIcon } from './icons.js';
import { getHostEntries, launchTarget, workspaceChoices } from './state.js';

export function renderSessionLauncher(store, callbacks) {
  const launcher = el('div', { class: 'session-launcher' });
  const directories = workspaceChoices(store.catalog?.workspaces);
  if (store.catalogError || !directories.length) {
    const loading = !store.catalog && !store.catalogError;
    const message = store.catalogError ? '无法获取工作目录' : loading ? '正在加载工作目录…' : '尚未发现工作目录';
    launcher.append(el('div', { class: 'launch-message', role: 'status' },
      message,
      !loading && el('button', { type: 'button', class: 'btn-secondary', text: '重新加载', onclick: callbacks.onRefresh })
    ));
    return launcher;
  }

  const hosts = getHostEntries(store.status, store.catalog);
  const current = directories.find((dir) => dir.key === store.newWorkspaceKey);
  const list = el('div', { class: 'launch-hosts' });
  const select = el('select', {
    'aria-label': '工作目录',
    disabled: store.selectingSession,
    onchange: () => {
      store.newWorkspaceKey = select.value;
      showHosts(directories.find((dir) => dir.key === select.value));
    },
  });
  if (!current) {
    select.append(el('option', { value: '', disabled: true, selected: true, text: '请重新选择工作目录' }));
  }
  for (const dir of directories) {
    select.append(el('option', { value: dir.key, text: dir.label, selected: dir === current }));
  }

  function showHosts(directory) {
    select.title = directory?.fullPath || directory?.label || '';
    list.replaceChildren(...hosts.map((host) => {
      const { workspaceId, reason } = launchTarget(directory, host);
      const hint = reason || host.catalogModel || (host.credentials !== null && store.status?.model) || '已连接';
      return el('button', {
        class: 'launch-host',
        type: 'button',
        'data-host': host.host,
        title: hint,
        disabled: !workspaceId || store.selectingSession,
        onclick: () => callbacks.onCreateSession(host.host, workspaceId),
      },
      agentIcon(host.label || host.host, 23),
      el('span', { class: 'launch-details' },
        el('strong', { text: host.label }),
        el('span', { text: hint })
      ),
      workspaceId && chevronIcon(17));
    }));
    if (!hosts.length) list.append(el('div', { class: 'launch-message', text: '尚未发现可用的 Agent' }));
  }

  launcher.append(
    el('label', { class: 'launch-folder' }, folderIcon(18), select, chevronIcon(16)),
    list
  );
  showHosts(current);
  return launcher;
}
