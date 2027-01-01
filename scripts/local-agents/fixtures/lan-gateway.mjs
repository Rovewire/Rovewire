// Local synthetic connector. Use the same framed RPC, projection and native
// window code as a packaged host, without starting a model or an agent.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openOwner} from '../../../apps/desktop/shared/service/desktop-ipc.mjs';
import {createGatewayScheduler} from '../../../apps/desktop/shared/service/gateway-scheduler.mjs';
import {sessionReply, sessionRevision} from '../../../apps/desktop/shared/service/request-validation.mjs';
import {SessionHub} from '../../../apps/desktop/shared/service/session-hub.mjs';

const host = 'fixture:local';
export const gateway = process.env.ROVEWIRE_GATEWAY_BIN;
const common = process.env.ROVEWIRE_COMMON;
export const integration = {timeout:90000,
  skip:(!gateway || !common) && 'Set ROVEWIRE_GATEWAY_BIN and ROVEWIRE_COMMON for a loopback R4 host'};

function connector(api, count) {
  const profile = api.manifest({host,adapter:'1',version:'1',content:['text'],
    enabled:[...api.reads,'message.submit'],features:{'message.submit':api.lanes()}});
  const rows = Array.from({length:count},(_,i)=>'line '+(i+1));
  const project = text => typeof text==='object' ? [text] : [api.record(text,'message.committed',text,{message_id:text,role:'assistant',
    blocks:[{block_id:'b',kind:'text',order:'0',revision:'1',availability:'available',text,truncated:false}]})];
  const fixture = {
    rows, writes:0, calls:0, overflows:0, approvals:0,
    startTurn() {
      fixture.live?.close();
      fixture.live = new api.TurnWindow('attempt-1','turn-1');
    },
    tool({withdrawn=false}={}) {
      const live = new api.TurnWindow('preview','preview');
      live.tool('call','read','start','running',{arguments:'private-arguments'});
      const result = withdrawn ?
        {arguments_state:'restricted',output_state:'restricted'} : {output:'private-output'};
      live.tool('call','read','end','completed',result);
      rows.push(api.record('tool','tool.execution','call',live.baseline().blocks[0]));
      live.close();
    },
    async exchange(peer, input, signal) {
      assert.equal(input.revision,3);
      assert.equal(input.projection,undefined);
      const x = api.exchange(input);
      await fixture.before?.(x);
      fixture.calls++;
      const live = fixture.live;
      const item = api.entry('native','w','Synthetic conversation',false,'detached_idle');
      const summary = api.summary(fixture.pending ? [{kind:'approval'}] : []);
      const reply = await api.respond(x,async()=>{
        if (fixture.deleted && api.registry[x.op].target==='B') throw new api.Rejection('stale_binding');
        switch (x.op) {
          case 'host.describe': return {hosts:[profile],failures:[]};
          case 'catalog.list': return {workspaces:[{workspace_id:'w',label:'Demo'}],sessions:fixture.deleted?[]:[item],has_more:false};
          case 'session.bind': return {session_id:'native',binding_id:'local',mode:x.body.mode,
            session:{...item,read_only:x.body.mode==='read'},manifest:profile,head:String(rows.length),
            view_id:'local',persisted:true,receipt:api.receipt(x)};
          case 'state.read': return api.status(profile,String(rows.length),live?'managed_active':'detached_idle',
            x.route.mode==='continue',{pending_interactions_summary:summary},live?{turn_id:live.turn,active_attempt_id:live.attempt}:{});
          case 'history.page':
          case 'sync.pull': return api.historyPage(x,rows,project,()=>1,{signal});
          case 'live.baseline': return live?.baseline(summary) ?? api.idle();
          case 'live.pull':
            if (!live) return {rebaseline_required:true,reason:'turn_ended'};
            await live.wait(x.body,signal);
            const page = live.pull(x.body);
            if (page.reason==='ring_overflow') fixture.overflows++;
            return page;
          case 'message.submit':
            fixture.writes++;
            fixture.startTurn();
            return {receipt:api.receipt(x,'accepted',{client_message_id:x.body.client_message_id})};
          case 'interaction.respond': fixture.approvals++; throw new api.Rejection('grant_denied');
          default: throw new Error('Unexpected operation '+x.op);
        }
      });
      if (!x.route?.import && !api.validReply(reply)) {
        fixture.invalid = x.op;
        throw Error('Invalid private fixture response');
      }
      return reply;
    },
    async close() { fixture.live?.close(); },
  };
  return fixture;
}

export async function startHost(t,count) {
  const load = name => import(pathToFileURL(join(common,'dist',name+'.js')));
  const api = await load('index');
  const {serve} = await load('server');
  const dir = mkdtempSync(join(tmpdir(),'rw-lan-r4-'));
  const env = {...process.env,ROVEWIRE_GATEWAY_DATA_DIR:dir,ROVEWIRE_BRIDGE_TAGGED:'1'};
  const token = randomBytes(32).toString('hex');
  let owner,link,hub,scheduler,server;
  t.after(async()=>{
    try {
      hub?.close();
      scheduler?.close();
      await link?.close();
      await owner?.close();
      await server?.shutdown();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  const config = join(dir,'gateway.json');
  const identity = execFileSync(gateway,['bridge','--config',config,'--print-identity'],
    {cwd:dir,env,encoding:'utf8'}).trim();
  const {adapter:native,handle} = typeof count==='function'
    ? await count({api,dir,host,identity}) : {adapter:connector(api,count),handle:'native'};
  server = serve(native,token,0);
  t.after(()=>assert.equal(native.invalid,undefined));
  await once(server,'listening');
  writeFileSync(join(dir,'fixture.auth'),token,{mode:0o600,flag:'wx'});
  writeFileSync(config,JSON.stringify({allowed_peers:[identity],database:join(dir,'core.db'),
    bind_addr:'127.0.0.1:0',relay:false,session_hosts:{[host]:{
      address:'127.0.0.1:'+server.address().port,token_file:'fixture.auth',workspaces:{w:[identity]},creation_grants:{},
    }}}),{flag:'wx'});
  owner = await openOwner(gateway,config,dir,env,()=>{});
  link = new api.GatewayTransport({gatewayCommand:gateway,gatewayArgs:['bridge','--config',config,'--attach-only'],
    cwd:dir,identity,env});
  async function connect() {
    const hello = await link.connect();
    assert.equal(hello.revision,'1');
    assert.deepEqual(hello.capabilities,['host_session_v1_r3','host_session_v1_r4']);
    assert.equal(sessionRevision(hello,api),4);
  }
  await connect();
  const stats = new Map();
  const sources = new Map([['history.page','gateway'],['sync.pull','gateway'],
    ['live.baseline','connector'],['live.pull','connector']]);
  scheduler = createGatewayScheduler(async (op,target,body,request_id,if_match)=>{
    const request = {op,target,body,request_id,...(if_match && {if_match})};
    const reply = sessionReply(request,await link.hostExchange(request),4);
    stats.set(op,(stats.get(op) ?? 0)+1);
    if (sources.has(op)) assert.deepEqual(reply.projection,{version:1,source:sources.get(op),...target});
    return reply.result;
  });
  hub = new SessionHub({call:scheduler.call,runShared:scheduler.runShared,refs:{fixture:host},
    state:{ready:true,gateway:{state:'ready',protocol_revision:4},fixture:{status:'connected'}}});
  await hub.describe();
  assert.ok(hub.manifests.has(host));
  return {hub,dir,native,handle,scheduler,stats,connect,link};
}
