import { el, reveal } from './dom.js';
import { agentIcon, rovewireMark } from './icons.js';

const remedies = {
  download_failed:'下载失败，请检查网络或导入官方离线包。',
  invalid_package:'安装包校验失败，请重新下载对应的官方 ZIP。',
  invalid_host_binary:'无法识别这个安装，请重新扫描或选择正确的程序文件。',
  incompatible_kernel:'版本不兼容，请更新 Agent 后重新扫描。',
  authentication_required:'请在本机 Agent 中登录后重试。',
  credentials_required:'请检查 Agent 的服务商配置后重试。',
  incompatible_store:'暂时无法安全读取已有会话，请检查版本和数据目录。',
  recovery_required:'连接需要恢复，请退出并重新打开 Rovewire。',
  session_busy:'仍有任务运行，请等任务结束后重试。',
  not_installed:'未找到适配器，请重新连接或导入离线包。',
  gateway_unavailable:'本机网关已断开，请重启 Rovewire。',
};
const remedy = code => remedies[code] || '连接失败，请检查安装版本和登录状态后重试。';
const phaseLabel = {
  prepare:'正在检查安装', offline:'正在校验离线包', download:'正在下载', drain:'正在检查任务',
  wait_confirmation:'有任务正在运行，结束后可继续切换。', settle:'正在等待任务结束',
  release:'正在断开原连接', start:'正在连接', commit:'正在保存连接', workspace:'请选择工作目录',
};

export class AgentConnectionStore {
  constructor(transport, refresh) {
    this.transport = transport;
    this.refresh = refresh;
  }
  update(data) {
    this.data = data;
    this.render?.();
  }
  async act(action, id) {
    this.error = '';
    try {
      const {connections} = await this.transport.connections(action,id);
      this.update(connections);
      if (['connect','offline'].includes(action)) await this.refresh();
      return true;
    } catch (e) {
      if (e.code!=='cancelled' && !this.data?.installations.some(r=>r.id===id && r.error))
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
    model.render=()=>{ if (this.dialog.open) this.render(); };
  }
  sync(status) {
    if (!status?.ready || !status.connections) return;
    if (this.instance===status.instance) return;
    this.instance=status.instance;
    this.model.update(status.connections);
    if (status.connections.showOnboarding) this.open(true);
  }
  open(welcome=false) {
    this.welcome=welcome;
    this.model.error='';
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    reveal(this.dialog,'translateY(8px)');
    void this.model.act('scan');
  }
  async close() {
    if (this.welcome && this.model.data.showOnboarding && !await this.model.act('later')) return;
    this.dialog.close();
  }
  render() {
    const {data,error}=this.model;
    if (!data) return;
    const active=document.activeElement?.dataset.focus;
    const scroll=this.dialog.querySelector('.agent-list')?.scrollTop || 0;
    const button=(text,action,id,disabled=false,cls='btn-ghost')=>el('button',{
      type:'button',class:cls,disabled,text,dataset:{focus:action+(id||'')},
      onclick:async()=>{
        if (action==='close') return this.close();
        const ok=await this.model.act(action,id);
        if (ok && ['connect','offline'].includes(action) && this.welcome) this.dialog.close();
      },
    });
    const list=el('div',{class:'agent-list','aria-live':'polite'});
    const rows=[...data.installations].sort((a,b)=>Number(a.ignored)-Number(b.ignored)||a.label.localeCompare(b.label));
    if (!rows.length) list.append(el('p',{class:'agent-empty',text:data.scanning?'正在查找本机安装…':'未发现支持的安装。可手动选择程序或软件包入口。'}));
    for (const r of rows) {
      const busy=rows.some(x=>x.agent===r.agent && x.phase);
      const status=r.phase?phaseLabel[r.phase]+(r.phase==='download'?' '+(r.percent||0)+'%':'')
        :r.ignored?'已忽略':r.missing?'未找到安装，请重新扫描':r.connected?'已连接':'';
      const actions=el('div',{class:'agent-actions'});
      if (r.phase) {
        if (r.phase==='wait_confirmation') actions.append(button('继续切换','confirm',r.id));
        if (r.phase!=='workspace') actions.append(button('取消','cancel',r.id));
      } else if (r.ignored) actions.append(button('恢复','restore',r.id,busy));
      else if (!r.connected) {
        if (!r.missing) actions.append(button('离线导入','offline',r.id,busy));
        actions.append(button('忽略','ignore',r.id,busy));
      }
      list.append(el('div',{class:'agent-row'},
        el('button',{class:'agent-choice',type:'button',disabled:r.ignored||r.missing||r.connected||busy,
          dataset:{focus:'connect'+r.id},onclick:async()=>{
            if (await this.model.act('connect',r.id) && this.welcome) this.dialog.close();
          }},
          agentIcon(r.label,28),
          el('span',{class:'agent-copy'},el('strong',{text:r.label+(r.version?'  '+r.version:'')}),
            el('span',{class:'agent-path',title:r.path,text:r.path}),
            status && el('span',{class:r.connected?'agent-ok':'agent-state',text:status}),
            r.error && !r.phase && el('span',{class:'agent-error',text:remedy(r.error)}))),
        actions));
    }
    this.dialog.replaceChildren(
      el('div',{class:'agent-heading'},rovewireMark(38),el('div',{},
        el('h1',{id:'connections-title',text:this.welcome?'连接本机 Agent':'Agent 与连接'}),
        el('p',{text:'选择一个安装位置即可连接。同一种 Agent 只保留一个连接。'}))),
      el('div',{class:'agent-tools'},button(data.scanning?'扫描中…':'重新扫描','scan',null,data.scanning),
        button('手动添加','add',null,data.scanning,'btn-secondary')),
      list,
      el('div',{class:'agent-footer'},el('span',{role:'status',class:'agent-error',text:error||''}),
        button(this.welcome&&data.showOnboarding?'稍后配置':'完成','close')));
    list.scrollTop=scroll;
    if (active) [...this.dialog.querySelectorAll('button')].find(b=>b.dataset.focus===active)?.focus({preventScroll:true});
  }
}
