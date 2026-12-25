import { el, reveal } from './dom.js';
import { agentIcon, rovewireMark } from './icons.js';

export function syncButton(row, run, disabled=false) {
  const c=row.counts;
  return el('button',{type:'button',class:'btn-ghost sync-folders',disabled,
    dataset:{focus:'sync'+row.id},onclick:()=>run('sync',row.id),
    title:'导入这些工作区，允许已连接的 Agent 读写。再次同步会保留已导入的目录。'},
    el('span',{text:'同步工作区'}),
    el('small',{text:c?c.workspaces+' 个工作区 · '+c.sessions+' 个会话':'暂时无法统计'}));
}

const remedies = {
  external_locked:'目标对话被外部应用占用，请在占用解除后重试，或从会话中分叉。',
  timeout:'等待宿主响应超时，请检查本机 Agent 后重试。',
  auth_timeout:'登录验证超时，请在本机 Agent 确认登录后重试。',
  permission_denied:'访问被拒绝，请检查程序和数据目录的权限后重试。',
  unauthorized:'授权无效，请重新登录 Agent 后重试。',
  grant_denied:'当前会话或目录没有所需权限，请重新授权工作区后重试。',
  provider_denied:'提供商拒绝访问，请检查账号权限或切换模型。',
  provider_timeout:'提供商响应超时，请重试或切换模型。',
  provider_unavailable:'模型提供商暂时不可用，请检查服务配置或切换模型。',
  model_unavailable:'当前模型不可用，请切换到可用模型。',
  context_length_exceeded:'上下文超出模型限制，请压缩对话或切换到支持更长上下文的模型。',
  rate_limited:'提供商限制了请求频率，请稍后重试或切换模型。',
  bad_ready:'宿主未完成启动检查，请确认安装版本后重试。',
  spawn_failed:'无法启动宿主，请检查安装路径和执行权限后重试。',
  adapter_failed:'适配器未能启动，请检查安装并重新连接。',
  disconnected:'宿主连接已断开，请重新连接后重试。',
  outcome_unknown:'宿主尚未确认结果，请先刷新会话核对进度，避免重复操作。',
  execution_failed:'宿主执行失败，请检查模型配置与访问权限后重试。',
  store_busy:'会话库正在使用中，请稍后重试。',
  workspace_unavailable:'请选择可访问的项目目录，避开主目录、系统目录和 Agent 配置。',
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
  session_busy:'此 Agent 正在处理其他任务，请稍后重试。',
  wait_confirmation:'此 Agent 正在运行，结束后将继续同步工作区。',
  not_installed:'未找到适配器，请重新连接或导入离线包。',
  gateway_unavailable:'本机网关已断开，请重启 Rovewire。',
};
export function hostProblem(code, reason='') {
  const known=Object.hasOwn(remedies,code) && remedies[code];
  const detail=reason && reason!==code && !/^(?:Host exchange failed|HTTP \d+|[a-z_]+)$/.test(reason) ? reason : '';
  const message=detail && known && !known.includes(detail) ? detail+' · '+known
    : known || detail || '宿主未给出详细原因，请检查安装版本和登录状态后重试。';
  return /^[a-z0-9_-]{1,60}$/i.test(code||'') ? message+'（'+code+'）' : message;
}
const remedy = code => hostProblem(code);
const phaseLabel = {
  sync:'正在同步工作区', prepare:'正在检查安装', offline:'正在校验离线包', download:'正在下载', drain:'正在检查任务',
  wait_confirmation:'有任务正在运行，结束后可继续切换。', settle:'正在等待任务结束',
  release:'正在断开原连接', start:'正在连接', commit:'正在保存连接', workspace:'请选择工作目录',
};

export class AgentConnectionStore {
  constructor(transport, refresh) {
    this.transport = transport;
    this.refresh = refresh;
  }
  update(data, instance = this.instance) {
    if (instance !== this.instance) this.error = '';
    this.instance = instance;
    this.data = data;
    this.render?.();
  }
  async act(action, id) {
    // File pickers and scans can outlive the local service that started
    // them. Do not apply old paths or close a newer onboarding dialog.
    const instance = this.instance;
    this.error = '';
    try {
      const {connections} = await this.transport.connections(action,id);
      if (instance !== this.instance) return false;
      this.update(connections);
      if (['connect','offline','sync','workspace','remove'].includes(action)) await this.refresh();
      return instance === this.instance;
    } catch (e) {
      if (instance !== this.instance) return false;
      if (e.code!=='cancelled' && !this.data?.installations?.some(r=>r.id===id && r.error))
        this.error=remedy(e.code);
      this.render?.();
      return false;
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
      if (this.dialog.open) this.render();
      if (this.panel) this.render(this.panel, this.panelUpdates);
    };
  }
  sync(status) {
    if (!status?.ready || !status.connections) return;
    const starting=!this.statusData || this.instance!==status.instance;
    if (!starting && this.statusData===status.connections) return;
    this.instance=status.instance;
    this.statusData=status.connections;
    if (starting || this.model.data!==status.connections) this.model.update(status.connections, status.instance ?? null);
    if (starting && status.connections.showOnboarding) this.open(true);
  }

  // Settings and the first-run dialog share actions, progress and errors. Only
  // the active page subscribes to changes or asks the service to rescan.
  mountSettings(panel, updates, offline) {
    const entering=this.panel!==panel || this.panelUpdates!==updates;
    if (!entering && this.offline===offline) return;
    this.panel=panel;
    this.panelUpdates=updates;
    this.offline=offline;
    if (entering) this.model.error='';
    this.render(panel,updates);
    const data=this.model.data;
    if (offline || !data || this.dialog.open) return;
    if (!updates && !data.scanning) void this.model.act('scan');
    const adapters=data.adapters;
    if (updates && Array.isArray(adapters?.rows) && adapters.configured!==false && !adapters.checking &&
        !adapters.rows.some(row=>row.percent!=null)) void this.model.act('check-updates');
  }

  unmountSettings(panel) {
    if (this.panel===panel) this.panel=null;
  }

  open(welcome=false,settings=false) {
    this.settings=settings;
    this.welcome=welcome;
    this.model.error='';
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    reveal(this.dialog,'translateY(8px)');
    if (!settings) void this.model.act('scan');
    else void this.model.act('check-updates');
  }
  async close() {
    if (this.welcome && this.model.data.showOnboarding && !await this.model.act('later')) return;
    this.dialog.close();
  }
  render(target=this.dialog,settings=this.settings) {
    const {data,error}=this.model;
    const standalone=target===this.dialog;
    if (!data) {
      if (!standalone) target.replaceChildren(el('p',{class:'agent-state',role:'status',
        text:this.offline?'等待连接恢复。':'正在读取安装信息…'}));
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
    const updating=updates?.rows.some(a=>a.percent!=null);
    const all=updates?.rows.some(a=>a.available) &&
      button('全部更新','update','all',updating||updates.checking,'btn-secondary');
    const update=a=>a?.percent!=null?el('span',{class:'agent-state',text:'正在更新 '+a.percent+'%'})
      :a?.available&&button(a.error?'重试':'有新版本 '+a.latest,'update',a.id,updates.checking,'btn-secondary');
    const result=a=>a?.error?el('span',{class:'agent-error',text:remedy(a.error)})
      :a?.active&&a.active!==a.current&&el('span',{class:'agent-ok',text:settings?'下次连接生效':'已安装 '+a.current+'，下次连接生效'});
    const message=el('span',{role:'status',class:'agent-error',text:error||''});
    const installations=Array.isArray(data.installations) ? data.installations : [];
    let tools;
    if (settings && updates) {
      const names=new Map(installations.map(row=>[row.agent,row.label]));
      if (!updates.rows.length) list.append(el('p',{class:'agent-empty',
        text:updates.checking?'正在检查更新…':'当前没有可用的适配器。'}));
      for (const a of updates.rows) {
        const name=a.label || names.get(a.id) || a.id;
        const version=a.current?'已安装 '+a.current:'未安装';
        list.append(el('div',{class:'agent-row'},
          el('div',{class:'agent-choice'},agentIcon(name,28),
            el('div',{class:'agent-copy'},el('strong',{text:name}),
              el('span',{class:'agent-state',text:version+(a.active&&a.active!==a.current?' · 运行中 '+a.active:'')+
                (a.available||!a.current&&a.latest?' · 可用 '+a.latest:'')}),
              a.notes&&el('span',{class:'agent-path',text:a.notes}),result(a))),
          update(a)));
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
        const busy=busyAgents.has(r.agent);
        const status=r.phase==='start'&&r.agent==='dsh'?'正在启动 DSH 并加载插件，首次可能需要约 30 秒…'
          :r.phase?(phaseLabel[r.phase]||'处理中')+(r.phase==='download'?' '+(r.percent||0)+'%':'')
          :r.ignored?'已忽略':r.missing?'未找到安装，请重新扫描':r.connected?'已连接':'';
        const actions=el('div',{class:'agent-actions',role:'group','aria-label':label(r)});
        const adapter=adapters.get(r.agent);
        if (r.connected && !busy && (adapter?.available||adapter?.percent!=null)) actions.append(update(adapter));
        if (r.phase) {
          if (r.phase==='wait_confirmation') actions.append(button('继续切换','confirm',r.id));
          if (!['workspace','sync'].includes(r.phase)) actions.append(button('取消','cancel',r.id));
        } else if (r.ignored) actions.append(button('恢复','restore',r.id,busy));
        else if (r.connected) actions.append(syncButton(r,async(action,id)=>{
          if(await this.model.act(action,id)&&welcome)this.dialog.close();
        },busy));
        else {
          if (!r.missing) actions.append(
            button('连接','connect',r.id,busy,'btn-secondary'),
            button('离线导入','offline',r.id,busy));
          actions.append(button('忽略','ignore',r.id,busy));
        }
        const entry=el('div',{class:'agent-choice'},agentIcon(label(r),28),
          el('span',{class:'agent-copy'},el('strong',{text:label(r)+(r.version?'  '+r.version:'')}),
            el('span',{class:'agent-path',title:r.path,text:r.path}),
            status && el('span',{class:r.connected?'agent-ok':'agent-state',text:status}),
            r.connected && result(adapter),
            r.error && !r.phase && el('span',{class:'agent-error',text:remedy(r.error)})));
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
      target.replaceChildren(
        el('div',{class:'agent-heading'},rovewireMark(38),el('div',{},
          el('h1',{id:'connections-title',text:title}),el('p',{text:note}))),
        tools,list,el('div',{class:'agent-footer'},message,
          button(welcome&&data.showOnboarding?'稍后配置':'完成','close')));
    } else {
      if (this.offline) message.textContent='连接已断开，恢复后可继续管理。';
      target.replaceChildren(tools,message,list);
      if (this.offline) for (const control of target.querySelectorAll('button')) control.disabled=true;
    }
    list.scrollTop=scroll;
    if (active) [...target.querySelectorAll('button')].find(b=>b.dataset.focus===active)?.focus({preventScroll:true});
  }
}
