import { el } from './dom.js';
import { agentIcon, chevronIcon, folderIcon } from './icons.js';
import { getHostEntries, launchTarget, workspaceChoices } from './state.js';

export function renderSessionLauncher(store, callbacks) {
  const launcher = el('div', { class: 'session-launcher' });
  if (store.catalog?.importScopes && callbacks.onWorkspaces) {
    const controls = el('details', { class: 'workspace-settings' },
      el('summary', { text: '添加目录与导入历史' }));
    const path = el('input', { type:'text', placeholder:'本机文件夹的完整路径', 'aria-label':'工作目录路径' });
    controls.append(path, el('button', {type:'button', class:'btn-secondary', text:'添加或新建目录',
      onclick:()=>{ if(path.value.trim()) callbacks.onWorkspaces({path:path.value.trim(),create:true}); }}));
    for (const [host, scope] of Object.entries(store.catalog.importScopes)) {
      const choice = el('select', {'aria-label':host+' 导入范围'},
        el('option',{value:'all',text:'全部工作区',selected:scope!=='existing'}),
        el('option',{value:'existing',text:'仅已有工作区',selected:scope==='existing'}));
      controls.append(el('div', {class:'workspace-choice'}, el('span',{text:store.catalog.hosts[host]?.label||host}),choice,
        el('button',{type:'button',class:'btn-secondary',text:scope?'更新':'导入',
          onclick:()=>callbacks.onWorkspaces({host,scope:choice.value})})));
    }
    launcher.append(controls);
  }
  if (store.status?.connections && !store.catalogError) {
    store.initialDrafts ??= {};
    for (const host of getHostEntries(store.status,store.catalog).filter(h=>h.connected)) {
      const scoped = store.catalog?.workspaces?.some(w=>w.host===host.host);
      const row = el('div',{class:'agent-start'});
      const input = el('textarea',{'aria-label':'给 '+host.label+' 发送第一条消息',
        placeholder:'输入第一条消息，发送时选择工作目录',rows:2,
        oninput:e=>{store.initialDrafts[host.host]=e.target.value;}});
      input.value=store.initialDrafts[host.host]||'';
      if (!scoped) row.append(input);
      row.append(el('button',{type:'button',class:'btn-secondary',disabled:store.selectingSession,
        text:host.label+(scoped?' · 添加工作目录':' · 选择目录查看会话'),
        onclick:()=>callbacks.onPickWorkspace(host.host)}));
      if (!scoped) row.append(el('button',{type:'button',class:'btn-secondary',disabled:store.selectingSession,
        text:'新建并发送',onclick:()=>callbacks.onPickWorkspace(host.host,input.value)}));
      launcher.append(row);
    }
  }
  const directories = workspaceChoices(store.catalog?.workspaces);
  if (store.status?.connections && !directories.length && launcher.childElementCount) return launcher;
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
