import { el, reveal } from './dom.js';
import { agentIcon, folderIcon, rovewireMark } from './icons.js';

export function syncButton(row, run, disabled=false) {
  const c=row.counts;
  return el('button',{type:'button',class:'btn-ghost sync-folders',disabled,
    dataset:{focus:'sync'+row.id},onclick:()=>run('sync',row.id),
    title:'导入这些工作区，允许已连接的 Agent 读写。再次同步会保留已导入的目录。'},
    el('span',{class:'sync-label'},folderIcon(15),'同步工作区'),
    el('small',{text:c?c.workspaces+' 个工作区 · '+c.sessions+' 个会话':'暂时无法统计'}));
}

const remedies = {
  external_locked:'这段对话正在其他应用中运行，请等任务结束后再试。',
  backpressure:'工作台正忙，请稍后重试。',
  timeout:'Agent 暂时没有响应，请检查连接状态。',
  auth_timeout:'登录超时，请在本机 Agent 中重新登录。',
  permission_denied:'无法访问，请检查程序和数据目录的权限。',
  unauthorized:'授权无效，请重新登录 Agent 后重试。',
  grant_denied:'当前会话或目录没有所需权限，请重新授权工作区后重试。',
  provider_denied:'提供商拒绝访问，请检查账号权限或切换模型。',
  provider_timeout:'提供商响应超时，请重试或切换模型。',
  provider_unavailable:'模型提供商暂时不可用，请检查服务配置或切换模型。',
  model_unavailable:'当前模型不可用，请切换到可用模型。',
  context_length_exceeded:'上下文超出模型限制，请压缩对话或切换到支持更长上下文的模型。',
  rate_limited:'提供商限制了请求频率，请稍后重试或切换模型。',
  bad_ready:'Agent 启动未完成，请检查安装版本。',
  spawn_failed:'无法启动 Agent，请检查安装路径和执行权限。',
  adapter_failed:'适配器未能启动，请检查安装并重新连接。',
  disconnected:'连接已断开，请等待连接恢复。',
  outcome_unknown:'暂时无法确认操作结果，请先查看当前进度。',
  execution_failed:'执行失败，请检查模型配置与访问权限。',
  store_busy:'会话正在使用中，请稍后重试。',
  workspace_unavailable:'目录不可用，请选择有访问权限的项目目录。',
  workspace_unregistered:'请在 Agent 中打开此目录后重试。',
  no_agents:'请先连接 Agent。',
  inventory_unavailable:'未能读取工作区，请检查 Agent 状态后重试。',
  download_failed:'下载失败，请检查网络或导入官方离线包。',
  installation_io:'无法写入适配器，请检查磁盘空间和目录权限。',
  no_file_selected:'未选择文件，请选择官方适配器 ZIP。',
  picker_required:'未选择文件，请重新选择适配器 ZIP。',
  invalid_index:'无法验证兼容的适配器版本，请重试或导入官方离线包。',
  invalid_package:'安装包校验失败，文件可能已损坏或与当前版本不匹配。请下载对应版本的官方 ZIP。',
  invalid_host_binary:'无法识别这个安装，请重新扫描或选择正确的程序文件。',
  incompatible_kernel:'版本不兼容，请更新 Agent 后重新扫描。',
  authentication_required:'请在本机 Agent 中登录后重试。',
  credentials_required:'请检查 Agent 的服务商配置后重试。',
  incompatible_store:'暂时无法安全读取已有会话，请检查版本和数据目录。',
  recovery_required:'连接需要恢复，请退出并重新打开 Rovewire。',
  release_pending:'原连接尚未完全断开，请在状态刷新后再试。',
  stale_generation:'所选安装已更改，请重新选择。',
  stale_binding:'会话连接已失效，请重新打开会话。',
  stale_revision:'会话已更新，请查看最新内容。',
  stale_cursor:'内容已更新，请重新打开查看。',
  session_busy:'Agent 正忙，请稍后重试。',
  session_required:'正在连接本机服务，请稍候。',
  unsupported_capability:'当前 Agent 不支持此操作。',
  unsupported_semantics:'当前 Agent 不支持此选项。',
  not_found:'未找到对应内容，请重新选择。',
  payload_too_large:'内容过大，请分次提交。',
  invalid_settings:'设置无效，请检查后重试。',
  invalid_request:'无法处理本次操作，请检查所选内容。',
  http_error:'暂时无法连接本机服务，请检查连接状态。',
  cancelled:'操作已取消。',
  wait_confirmation:'有任务正在运行，结束后可以继续。',
  not_installed:'未找到适配器，请重新连接或导入离线包。',
  gateway_unavailable:'本机服务不可用，请重新打开 Rovewire。',
  gateway_missing:'本机服务缺少必要文件，请重新安装 Rovewire。',
  incompatible_gateway:'本机服务版本不兼容，请更新 Rovewire。',
};

// Only the local service's known explanations refine these codes. Other
// messages can contain raw provider output, paths or credentials. Diagnostics
// can still inspect the transport error's original code and response.
const explanations = [
  ['session_busy', '正在应用工作区设置', '正在应用工作区设置，请稍候。'],
  ['workspace_unavailable', '工作区导入失败', '工作区导入失败，请检查目录权限。'],
  ['workspace_unavailable', '工作目录不可用，请检查路径和授权范围', '工作目录不可用，请检查路径和授权范围。'],
  ['workspace_unavailable', '无法应用工作区设置，请检查目录和插件状态', '无法应用工作区设置，请检查目录和插件状态。'],
];

export function hostProblem(code, reason = '') {
  const detail = explanations.find(([key, source, local]) => key === code && (reason === source || reason === local));
  if (detail) return detail[2];
  return typeof code === 'string' && Object.hasOwn(remedies, code) ? remedies[code] : '无法完成操作，请稍后重试。';
}
const remedy = code => hostProblem(code);

// Legacy pickers only accept a ZIP. Only describe signed imports on services
// that report installation selections and have release verification configured.
function offlineIndexHint(row, updates) {
  if (updates?.configured !== true || typeof row?.selected !== 'boolean' || typeof row.enabled !== 'boolean' ||
      row.connected || row.missing || row.ignored) return '';
  return '首次离线安装非内置适配器或修复缺失的安装记录时，请将同版官方签名索引 index.json 与 ZIP 放在同一目录。';
}

function installationProblem(code, hint, reason) {
  if (hint && (code === 'invalid_index' || code === 'invalid_package')) {
    const issue = code === 'invalid_index' ? '适配器索引校验失败。' : '安装包校验失败，请核对文件和版本。';
    return issue + hint;
  }
  return hostProblem(code, reason);
}

const phaseLabel = {
  sync:'正在同步工作区', prepare:'正在检查安装', offline:'正在校验离线包', download:'正在下载', drain:'正在检查任务',
  wait_confirmation:'有任务正在运行，结束后可继续切换。', settle:'正在等待任务结束',
  release:'正在断开原连接', start:'正在连接', commit:'正在保存连接', workspace:'请选择工作目录',
};

const adapterLabels = { enable: '启用', disable: '停用', rollback: '回滚', 'remove-adapter': '移除适配器' };

// Older services list discovered installations and packages, but do not
// report a selection. One agent may have several installations on disk.
function adapterSelection(data, agent) {
  if (typeof agent !== 'string' || !agent || !Array.isArray(data?.installations)) return;
  const rows = data.installations.filter(row => row.agent === agent);
  const selected = rows.filter(row => row.selected === true);
  const row = selected[0];
  if (selected.length !== 1 || typeof row.id !== 'string' || !row.id || typeof row.enabled !== 'boolean') return;
  const adapters = data.adapters;
  const adapter = Array.isArray(adapters?.rows) ? adapters.rows.find(item => item.id === agent) : undefined;
  const actions = [];
  if (row.enabled) actions.push('disable');
  else if (!row.connected && !row.ignored && !row.missing) actions.push('enable');
  if (adapter) {
    if (adapter.current && typeof adapter.rollback === 'string' && adapter.rollback.trim() &&
        adapter.rollback !== adapter.current) actions.push('rollback');
    actions.push('remove-adapter');
  }
  const busy = Boolean(data.scanning || data.updating || adapters?.checking ||
    adapter?.percent != null || rows.some(item => item.phase));
  const identity = JSON.stringify([row.id, row.path, row.version, row.enabled, row.connected,
    adapter?.current, adapter?.active, adapter?.rollback]);
  return { row, adapter, actions, busy, identity };
}

export function adapterKeywords(data, updates) {
  const actions = new Set();
  if (!Array.isArray(data?.installations)) return '';
  for (const row of data.installations) {
    if (!row.selected) continue;
    for (const action of adapterSelection(data, row.agent)?.actions || []) {
      if (updates === (action === 'rollback' || action === 'remove-adapter')) actions.add(adapterLabels[action]);
    }
  }
  return [...actions].join(' ');
}

function removalResult({ cache, removed }) {
  if (cache === 'unsupported') return '已移除适配器。当前启动器不支持清理缓存。';
  const count = Number.isSafeInteger(removed) && removed > 0 ? '，已清理 ' + removed + ' 个缓存包' : '';
  return '已移除适配器' + count + '。' + (cache === 'retained' ? '部分缓存已保留。' : '');
}

export class AgentConnectionStore {
  constructor(transport, refresh) {
    this.transport = transport;
    this.refresh = refresh;
    this.pendingAdapters = new Map();
    this.snapshotRevision = 0;
  }
  update(data, instance = this.instance) {
    this.info = '';
    if (instance !== this.instance) {
      this.error = '';
      this.removal = null;
      this.pendingAdapters.clear();
    }
    // A status read or connections.changed event can replace the selected
    // installation and its rollback version while a discovery POST is in
    // flight. Its response is a full snapshot, not just a list of updates.
    this.snapshotRevision++;
    this.instance = instance;
    this.data = data;
    this.render?.();
  }
  get sessionReady() { return this.transport.sessionReady !== false; }
  async act(action, id) {
    if (!this.sessionReady) return false;
    // File pickers and scans can outlive the local service that started
    // them. Do not apply old paths or close a newer onboarding dialog.
    const instance = this.instance;
    const lifecycle = Object.hasOwn(adapterLabels, action);
    const discovery = action === 'scan' || action === 'check-updates';
    const revision = this.snapshotRevision;
    let target = id;
    if (lifecycle) {
      const selected = adapterSelection(this.data, id);
      if (!selected?.actions.includes(action) || selected.busy || this.pendingAdapters.has(id)) return false;
      // The service compares this installation ID against the active
      // selection before changing it. An agent ID alone can be retargeted.
      target = selected.row.id;
      this.pendingAdapters.set(id, action);
    }
    const request = this.latestRequest = {};
    this.error = '';
    this.info = '';
    this.removal = null;
    if (lifecycle) this.render?.();
    try {
      const result = await this.transport.connections(action, target);
      if (instance !== this.instance || (discovery && revision !== this.snapshotRevision)) return false;
      if (action === 'remove-adapter') this.removal = { id, text: removalResult(result) };
      if (action !== 'later' || revision === this.snapshotRevision) this.update(result.connections);
      if (lifecycle || ['connect','offline','sync','workspace','remove'].includes(action)) await this.refresh();
      return instance === this.instance;
    } catch (e) {
      // A scan emits progress and final snapshots even when the HTTP request
      // fails. Those snapshots invalidate stale data, not the latest error.
      if (instance !== this.instance || action === 'later' || (discovery && request !== this.latestRequest)) return false;
      // Enable and disable take an agent name from the view, but the service
      // publishes their errors against the selected installation.
      const rowId = action === 'enable' || action === 'disable' ? target : id;
      const row = this.data?.installations?.find(r => r.id === rowId);
      const shown = e.code && row?.error === e.code && !row.phase;
      if (action === 'sync' && e.code === 'wait_confirmation' && !shown && request === this.latestRequest) {
        this.info = '工作区已保存，当前任务结束后会自动同步。';
      } else if (e.code !== 'cancelled' && !shown) {
        const hint = action === 'offline' && offlineIndexHint(row, this.data?.adapters);
        this.error = (action === 'scan' ? '未能扫描本机安装。' : '') + installationProblem(e.code, hint, e.message);
      }
      this.render?.();
      return false;
    } finally {
      if (lifecycle && instance === this.instance) {
        this.pendingAdapters.delete(id);
        this.render?.();
      }
    }
  }
}

export class AgentConnectionsView {
  constructor(model) {
    this.model=model;
    this.dialog=el('dialog',{class:'agent-dialog','aria-labelledby':'connections-title',
      oncancel:event=>{event.preventDefault();this.close();}});
    document.body.append(this.dialog);
    model.render=()=>{
      if (this.confirmation && !this.confirmation.valid()) this.confirmation.dismiss();
      if (this.dialog.open) this.render();
      if (this.panel) this.render(this.panel, this.panelUpdates);
    };
  }
  get sessionReady() { return this.model.sessionReady !== false; }

  sync(status) {
    const wasOffline = this.dialogOffline;
    this.dialogOffline = !this.sessionReady || !status?.ready || !status.connections;
    if (this.dialogOffline) {
      this.confirmation?.dismiss();
      if (this.sessionReady && status?.ready && !status.connections && this.statusData) {
        // A replacement gateway without a manager must not inherit a picker.
        if (this.dialog.open) this.dialog.close();
        this.statusData = null;
        this.model.update(null, status.instance ?? null);
      } else if (!wasOffline && this.dialog.open) this.render();
      return;
    }
    const starting = !this.statusData || this.instance !== status.instance;
    if (!starting && !wasOffline && this.statusData === status.connections) return;
    if (starting && this.dialog.open) this.dialog.close();
    this.instance = status.instance;
    this.statusData = status.connections;
    if (starting || wasOffline || this.model.data !== status.connections)
      this.model.update(status.connections, status.instance ?? null);
    if (starting && status.connections.showOnboarding) this.open(true);
  }

  // Settings and the first-run dialog share actions, progress and errors. Only
  // the active page subscribes to changes or asks the service to rescan.
  mountSettings(panel, updates, offline) {
    const blocked = offline ? '连接已断开，恢复后可继续管理。' : this.sessionReady ? '' : remedies.session_required;
    const entering=this.panel!==panel || this.panelUpdates!==updates;
    if (!entering && this.blockReason===blocked) return;
    if (entering || blocked) this.confirmation?.dismiss();
    this.panel=panel;
    this.panelUpdates=updates;
    this.blockReason = blocked;
    if (entering) this.model.error='';
    this.render(panel,updates);
    const data=this.model.data;
    if (blocked || !data || this.dialog.open) return;
    if (!updates && !data.scanning) void this.model.act('scan');
    const adapters=data.adapters;
    if (updates && Array.isArray(adapters?.rows) && adapters.configured!==false && !adapters.checking &&
        !adapters.rows.some(row=>row.percent!=null)) void this.model.act('check-updates');
  }

  unmountSettings(panel) {
    if (this.panel===panel) {
      this.panel=null;
      this.confirmation?.dismiss();
    }
  }

  adapterButton(selection, action) {
    if (!selection?.actions.includes(action)) return;
    const { row, adapter } = selection;
    const agent = row.agent;
    const label = adapterLabels[action];
    const name = row.label || agent;
    const panel = this.panel;
    const instance = this.model.instance;
    const pending = () => this.model.pendingAdapters?.has(agent);
    // A scan, another window or a service restart can change what this
    // button would affect. Never carry a confirmation to the new selection.
    const valid = () => {
      const current = adapterSelection(this.model.data, agent);
      return this.panel === panel && !this.blockReason && this.sessionReady && instance === this.model.instance &&
        current?.actions.includes(action) && !current.busy && !pending() &&
        current.identity === selection.identity;
    };
    // Closing the dialog restores focus synchronously. Check the target
    // again after that handoff, immediately before submitting the action.
    const run = () => valid() && this.model.act(action, agent);
    return el('button', {
      type: 'button', class: action === 'enable' ? 'btn-secondary' : 'btn-ghost',
      text: label, disabled: selection.busy || pending(), dataset: { focus: action + agent },
      'aria-label': label + ' · ' + name, 'aria-haspopup': action === 'enable' ? null : 'dialog',
      title: action === 'rollback' ? '回滚到 ' + adapter.rollback : null,
      onclick: event => {
        if (!panel?.contains(event.currentTarget) || this.confirmation) return;
        if (action === 'enable') return run();
        if (!valid()) return;
        const description = action === 'rollback'
          ? '将适配器从 ' + adapter.current + ' 回滚到 ' + adapter.rollback + '。下次连接时生效，当前会话继续使用原版本。'
          : action === 'disable'
            ? '将断开此 Agent 并停止自动连接。保留适配器、工作区授权和会话，可随时重新启用。'
            : '将断开此 Agent，移除适配器选择和回滚记录，并尝试清理已验证的缓存包。保留 Agent 程序、工作区授权和会话。';
        this.confirmAdapter({ action, name, row, description, valid, run });
      },
    });
  }

  confirmAdapter({ action, name, row, description, valid, run }) {
    const dismiss = () => {
      if (this.confirmation?.dismiss !== dismiss) return;
      this.confirmation = null;
      if (dialog.open) dialog.close();
      dialog.remove();
      const buttons = this.panel?.querySelectorAll('button') || [];
      [...buttons].find(b => b.dataset.focus === action + row.agent)?.focus({ preventScroll: true });
    };
    const cancel = el('button', { type: 'button', class: 'btn-ghost', autofocus: true, text: '取消', onclick: dismiss });
    const confirm = el('button', {
      type: 'button', class: action === 'rollback' ? 'btn-primary' : 'btn-secondary is-danger-text',
      text: '确认' + adapterLabels[action],
      onclick: () => {
        if (!dialog.open) return dismiss();
        dismiss();
        void run();
      },
    });
    const dialog = el('dialog', {
      class: 'agent-dialog adapter-confirm', 'aria-labelledby': 'adapter-confirm-title',
      'aria-describedby': 'adapter-confirm-note', onclose: dismiss,
      oncancel: event => { event.preventDefault(); dismiss(); },
    }, el('h2', { id: 'adapter-confirm-title', text: name + ' · ' + adapterLabels[action] }),
    row.path && el('bdi', { class: 'agent-path', text: row.path }),
    el('p', { id: 'adapter-confirm-note', text: description }),
    el('div', { class: 'agent-actions' }, cancel, confirm));
    this.confirmation = { valid, dismiss };
    document.body.append(dialog);
    dialog.showModal();
    reveal(dialog, 'translateY(6px)');
  }

  open(welcome=false,settings=false) {
    this.dismissal = null;
    this.settings=settings;
    this.welcome=welcome;
    this.model.error='';
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    reveal(this.dialog,'translateY(8px)');
    if (this.dialogOffline || !this.sessionReady) return;
    if (!settings) void this.model.act('scan');
    else void this.model.act('check-updates');
  }
  async close() {
    if (!this.dialog.open) return;
    // Leaving setup is a local action. A second dismissal, a disconnection or
    // a failed preference write must never trap the user behind this dialog.
    if (!this.welcome || !this.model.data?.showOnboarding || this.dialogOffline || this.dismissal) {
      this.dialog.close();
      return;
    }
    const decision = this.dismissal = { pending: true };
    this.render();
    const saved = await this.model.act('later');
    if (!this.dialog.open || this.dismissal !== decision) return;
    if (saved) return this.dialog.close();
    decision.pending = false;
    this.render();
  }
  render(target=this.dialog,settings=this.settings) {
    const {data,error}=this.model;
    const standalone=target===this.dialog;
    if (!data) {
      if (!standalone) target.replaceChildren(el('p',{class:'agent-state',role:'status',
        text:this.blockReason || '正在读取安装信息…'}));
      return;
    }
    const welcome=standalone && this.welcome;
    const active=target.contains(document.activeElement) && document.activeElement?.dataset.focus;
    const scroll=target.querySelector('.agent-list')?.scrollTop || 0;
    const button=(text,action,id,disabled=false,cls='btn-ghost')=>el('button',{
      type:'button',class:cls,disabled,text,dataset:{focus:action+(id||'')},
      onclick:async()=>{
        if (action==='close') return this.close();
        const ok=await this.model.act(action,id);
        if (ok && action==='workspace' && welcome) this.dialog.close();
      },
    });
    const list=el('div',{class:'agent-list','aria-live':'polite'});
    const updates=Array.isArray(data.adapters?.rows) ? data.adapters : null;
    const updating=updates?.rows.some(a=>a.percent!=null) || Boolean(this.model.pendingAdapters?.size);
    const pending = id => this.model.pendingAdapters?.get(id);
    const all=updates?.rows.some(a=>a.available) &&
      button('全部更新','update','all',updating||updates.checking,'btn-secondary');
    const update=a=>a?.percent!=null?el('span',{class:'agent-state',
      text:pending(a.id) === 'rollback' ? '正在验证版本…' : '正在更新 '+a.percent+'%'})
      :a?.available&&button(a.error?'重试':'更新至 '+a.latest,'update',a.id,
        updates.checking || Boolean(pending(a.id)), 'btn-secondary');
    const result=a=>a?.error?el('span',{class:'agent-error',text:remedy(a.error)})
      :a?.active&&a.active!==a.current&&el('span',{class:'agent-ok',text:settings?'下次连接生效':'已安装 '+a.current+'，下次连接生效'});
    const message=el('span',{role:error?'alert':'status',class:!error && this.model.info?'agent-state':'agent-error',
      text:error || this.model.info || ''});
    const installations=Array.isArray(data.installations) ? data.installations : [];
    let tools;
    if (settings && updates) {
      const names=new Map(installations.map(row=>[row.agent,row.label]));
      if (!updates.rows.length) list.append(el('p',{class:'agent-empty',
        text:updates.checking?'正在检查更新…':'当前没有可用的适配器。'}));
      for (const a of updates.rows) {
        const name=a.label || names.get(a.id) || a.id;
        const selection = standalone ? undefined : adapterSelection(data, a.id);
        const action = pending(a.id);
        const version = a.current ? '已安装 ' + a.current : '未安装';
        const status = action ? '正在' + adapterLabels[action] + '…'
          : selection && !selection.row.enabled ? '已停用' : '';
        const removed = !selection && this.model.removal?.id === a.id && this.model.removal.text;
        const actions = el('div', { class: 'agent-actions', role: 'group', 'aria-label': name },
          update(a), this.adapterButton(selection, 'rollback'), this.adapterButton(selection, 'remove-adapter'));
        list.append(el('div', { class: 'agent-row' },
          el('div', { class: 'agent-choice' }, agentIcon(name, 28),
            el('div', { class: 'agent-copy' }, el('strong', { text: name }),
              el('span', { class: 'agent-state', text: [version, status,
                a.active && a.active !== a.current && '运行中 ' + a.active,
                (a.available || !a.current && a.latest) && '可用 ' + a.latest].filter(Boolean).join(' · ') }),
              a.notes && el('span', { class: 'agent-path', text: a.notes }), result(a),
              removed && el('span', { class: 'agent-state', role: 'status', text: removed }))),
          actions));
      }
      tools=el('div',{class:'agent-tools'},
        updates.builtin&&el('span',{role:'status',class:'agent-state',
          text:updates.invalid?'索引校验失败':updates.offline?'无法下载更新索引':'当前使用内置清单'}),
        updates.configured!==false&&button(updates.checking?'正在检查…':updates.builtin?'重试':'检查更新','check-updates',null,updates.checking||updating),all);
    } else {
      const label=row=>row.label || row.agent || row.id || 'Agent';
      const rows=[...installations].sort((a,b)=>Number(!!a.ignored)-Number(!!b.ignored)||label(a).localeCompare(label(b)));
      const busyAgents=new Set(rows.filter(row=>row.phase).map(row=>row.agent));
      const adapters=new Map(updates?.rows.map(row=>[row.id,row]));
      if (!rows.length) list.append(el('p',{class:'agent-empty',text:data.scanning?'正在查找本机安装…':'未发现支持的安装。可手动选择程序或软件包入口。'}));
      for (const r of rows) {
        const selection = !standalone && r.selected ? adapterSelection(data, r.agent) : undefined;
        const action = pending(r.agent);
        const busy = busyAgents.has(r.agent) || Boolean(action);
        const status=r.phase==='start'&&r.agent==='dsh'?'正在启动 DSH 并加载插件，首次可能需要约 30 秒…'
          :r.phase?(phaseLabel[r.phase]||'处理中')+(r.phase==='download'?' '+(r.percent||0)+'%':'')
          :action && r.selected ? '正在' + adapterLabels[action] + '…'
          :r.ignored?'已忽略':r.missing?'未找到安装，请重新扫描':
            selection && !r.enabled && !r.connected ? '已停用' : '';
        const actions=el('div',{class:'agent-actions',role:'group','aria-label':label(r)});
        const adapter=adapters.get(r.agent);
        const indexHint = offlineIndexHint(r, updates);
        if (r.connected && !busy && (adapter?.available||adapter?.percent!=null)) actions.append(update(adapter));
        if (r.phase) {
          if (r.phase==='wait_confirmation') actions.append(button('继续切换','confirm',r.id));
          if (!['workspace','sync'].includes(r.phase)) actions.append(button('取消','cancel',r.id));
        } else if (r.ignored) actions.append(button('恢复','restore',r.id,busy));
        else if (r.connected) actions.append(syncButton(r,async(action,id)=>{
          if(await this.model.act(action,id)&&welcome)this.dialog.close();
        },busy));
        else {
          if (!r.missing) {
            const offline = button('离线导入', 'offline', r.id, busy);
            if (indexHint) {
              offline.title = indexHint;
              offline.setAttribute('aria-description', indexHint);
            }
            actions.append(
              this.adapterButton(selection, 'enable') || button('连接', 'connect', r.id, busy, 'btn-secondary'), offline);
          }
          actions.append(button('忽略','ignore',r.id,busy));
        }
        if (!r.phase && selection?.actions.includes('disable')) actions.append(this.adapterButton(selection, 'disable'));
        const identity = el('span', { class: 'agent-identity' },
          el('strong', { text: label(r) }),
          r.version && el('span', { class: 'agent-version', text: r.version }),
          r.connected && !status && el('span', { class: 'agent-connected', text: '已连接' }));
        const entry=el('div',{class:'agent-choice'},agentIcon(label(r),28),
          el('span',{class:'agent-copy'},identity,
            el('span',{class:'agent-path',title:r.path,text:r.path}),
            status && el('span',{class:'agent-state',text:status}),
            r.connected && (!r.error || r.phase || r.error !== adapter?.error) && result(adapter),
            r.error && !r.phase && el('span',{class:'agent-error',text:installationProblem(r.error, indexHint)})));
        list.append(el('div',{class:'agent-row'},entry,actions));
      }
      tools=el('div',{class:'agent-tools'},standalone && all,
        rows.some(r=>r.connected)&&button('添加工作区','workspace',null,data.updating),
        button(data.scanning?'扫描中…':'重新扫描','scan',null,data.scanning),
        button('手动添加','add',null,data.scanning,'btn-secondary'));
    }
    if (standalone) {
      const title=settings?'适配器更新':welcome?'连接本机 Agent':'Agent 与连接';
      const note=settings?'更新后将在下次连接时生效，当前会话可继续使用。'
        :'连接后可同步工作区，或只添加一个文件夹。已连接的 Agent 可读写导入的目录。';
      const setup = welcome && data.showOnboarding;
      const saving = this.dismissal?.pending;
      const later = this.dialogOffline || this.dismissal ? '仅本次关闭' : '稍后配置';
      const close = button(setup ? later : '完成', 'close');
      if (this.dialogOffline) {
        message.textContent = setup ? '连接暂不可用。下次启动时可能再次提示配置。' : '连接已断开，恢复后可继续管理。';
      } else if (saving) {
        message.className = 'agent-state';
        message.textContent = '正在保存偏好，可直接关闭。';
      } else if (setup && this.dismissal && !error) {
        message.setAttribute('role', 'alert');
        message.textContent = '未能保存偏好。下次启动时可能再次提示配置。';
      }
      target.replaceChildren(
        el('div',{class:'agent-heading'},rovewireMark(38),el('div',{},
          el('h1',{id:'connections-title',text:title}),el('p',{text:note}))),
        tools,list,el('div',{class:'agent-footer'},message,close));
      if (saving || this.dialogOffline) {
        for (const control of target.querySelectorAll('button')) control.disabled = control !== close;
      }
    } else {
      if (this.blockReason) message.textContent = this.blockReason;
      target.replaceChildren(tools,message,list);
      if (this.blockReason) for (const control of target.querySelectorAll('button')) control.disabled=true;
    }
    list.scrollTop=scroll;
    if (active) [...target.querySelectorAll('button')].find(b=>b.dataset.focus===active)?.focus({preventScroll:true});
  }
}
