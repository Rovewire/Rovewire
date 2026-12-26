import './test-ui.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { SessionHub, renderHistoryRecords } from '../../apps/desktop/shared/service/session-hub.mjs';
import { createStore, getHostEntries, workspaceChoices, launchTarget, reconcileCancelNotice } from '../../packages/ui/state.js';
import { buildTimelineSegments } from '../../packages/ui/timeline-model.js';
import { sendModes } from '../../packages/ui/session-stream.js';

test('durable outcomes render once with authentication guidance only for the matching assistant gap', () => {
  const gap = {kind:'gap.recorded',entity_id:'turn',cursor:'11',payload:{code:'authentication',path:'/assistant',
    disposition:'not_recorded',required:false,recoverable:true}};
  const outcome = (status,cursor='12') => ({kind:'turn.changed',cursor,payload:{turn_id:'turn',status}});
  const project = (...records) => buildTimelineSegments(renderHistoryRecords(records));
  const failure = project(gap,outcome('failed'));
  assert.equal(failure.segments.length,1);
  assert.equal(failure.diagnosticsGaps.length,1);
  assert.match(failure.segments[0].text,/登录或更新凭据/);
  assert.equal(project(gap).segments.length,0);
  assert.equal(project(outcome('running'),outcome('completed','13')).segments.length,0);
  for (const previous of [{...gap,entity_id:'other'},{...gap,cursor:'9'},
    {...gap,payload:{...gap.payload,path:'/tool'}},{...gap,payload:{...gap.payload,code:'other'}}]) {
    assert.match(project(previous,outcome('failed')).segments[0].text,/执行失败/);
  }
  const interrupted = project(outcome('interrupted'),outcome('interrupted','13'));
  assert.equal(interrupted.segments.length,1);
  assert.match(interrupted.segments[0].text,/已中断/);
  assert.match(project(gap,outcome('unknown')).segments[0].text,/结果未确认/);
});

test('provider eligibility guidance is scoped to a single failed turn and remains separate from sign-in', () => {
  const payload = {code:'provider_ineligible',path:'/assistant',disposition:'not_recorded',required:false,recoverable:false};
  const gap = {kind:'gap.recorded',entity_id:'turn',cursor:'41',payload};
  const failed = {kind:'turn.changed',cursor:'42',payload:{turn_id:'turn',status:'failed'}};
  const project = (...records) => buildTimelineSegments(renderHistoryRecords(records));
  for (const ids of [{},{turn_id:'turn',attempt_id:'attempt'}]) {
    const result = project({...gap,...ids},{...failed,...ids});
    assert.equal(result.segments.length,1);
    assert.equal(result.diagnosticsGaps.length,1);
    assert.equal(result.segments[0].status,'failed');
    assert.match(result.segments[0].text,/账号或所在地区.*暂不支持/);
    assert.doesNotMatch(result.segments[0].text,/认证失败|登录|宿主|provider_ineligible/);
  }
  for (const status of ['completed','interrupted','unknown']) {
    const result = project(gap,{...failed,payload:{turn_id:'turn',status}});
    assert.ok(result.segments.every(item => !item.text.includes('所在地区')));
  }
  const retry = project(gap,failed,{...failed,cursor:'43'});
  assert.equal(retry.segments.length,1);
  assert.match(retry.segments[0].text,/执行失败/);
});

test('incomplete or mismatched assistant gaps leave generic failure guidance intact', () => {
  const payload = {code:'provider_ineligible',path:'/assistant',disposition:'not_recorded',required:false,recoverable:false};
  const gap = {kind:'gap.recorded',entity_id:'turn',cursor:'41',attempt_id:'attempt',payload};
  const failed = {kind:'turn.changed',cursor:'42',attempt_id:'attempt',payload:{turn_id:'turn',status:'failed'}};
  for (const change of [
    {entity_id:'other'}, {turn_id:'other'}, {cursor:'40'}, {attempt_id:'other'}, {attempt_id:undefined},
    {payload:{...payload,required:true}}, {payload:{...payload,recoverable:true}},
    {payload:{...payload,path:'/tool'}}, {payload:{...payload,disposition:'restricted'}},
    {payload:{...payload,code:'authentication'}}, {payload:{...payload,code:'another_error'}},
  ]) {
    const result = buildTimelineSegments(renderHistoryRecords([{...gap,...change},failed]));
    assert.equal(result.segments.length,1);
    assert.match(result.segments[0].text,/执行失败/);
  }
});

test('cancellation waits for a new committed outcome for its binding, view and matching turn or attempt', () => {
  const cancelTarget = {key:'key',viewId:'view',cut:'7',turnId:'turn',attemptId:'attempt'};
  const pending = {kind:'warn',text:'pending',cancelTarget};
  const row = {kind:'turn',cursor:'8',turnId:'turn',status:'interrupted'};
  const snapshot = {key:'key',viewId:'view',rows:[row]};
  for (const update of [{key:'other'},{viewId:'new'},{rows:[],running:false},{rows:[{...row,turnId:'other'}]},
    {rows:[{...row,attemptId:'other'}]},{rows:[{...row,cursor:'7'}]},{rows:[{...row,status:'running'}]}]) {
    assert.equal(reconcileCancelNotice(pending,{...snapshot,...update}),pending);
  }
  for (const status of ['failed','interrupted','unknown']) {
    assert.equal(reconcileCancelNotice(pending,{...snapshot,rows:[{...row,status}]}),null);
  }
  const done = reconcileCancelNotice(pending,{...snapshot,rows:[{...row,status:'completed'}]});
  assert.match(done.text,/已结束/);
  const anotherNotice = {kind:'info',text:'other'};
  assert.equal(reconcileCancelNotice(anotherNotice,snapshot),anotherNotice);
});

test('isolated CLI launch profiles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rw-installations-'));
  const before = process.env;
  const packages = join(dir,'packages');
  const root = join(dir,'state');
  const claude = join(dir,'claude.json'), antigravity = join(dir,'antigravity.json');
  process.env = {
    ROVEWIRE_LOCAL_STATE:dir, ROVEWIRE_ADAPTER_PACKAGES:packages,
    ROVEWIRE_CLAUDE_CODE_INSTALLATION:claude, ROVEWIRE_ANTIGRAVITY_INSTALLATION:antigravity,
    PATH:before.PATH, SystemRoot:before.SystemRoot,
  };
  t.after(async () => {
    process.env = before;
    await rm(dir, { recursive:true, force:true });
  });
  await import('./development.mjs');
  const { cliLabels, takeClaudeEnvironment } = await import('../../apps/desktop/shared/service/cli-hosts.mjs');
  const { labels, configure, credentials, hostSpec, stopHost, controlGrants, config } = await import('../../apps/desktop/shared/service/hosts.mjs');
  const settings = {
    ANTHROPIC_BASE_URL:'https://example.invalid', ANTHROPIC_MODEL:'model-marker',
    ANTHROPIC_API_KEY:'key-marker', ANTHROPIC_AUTH_TOKEN:'token-marker',
    CLAUDE_CODE_GIT_BASH_PATH:join(dir,'Git Bash','bin','bash.exe'),
  };
  const hosts = ['claude-code','antigravity'];
  const profiles = {};
  await mkdir(root);
  for (const host of hosts) {
    const installation = {exe:process.execPath};
    for (const field of ['home','state','workspace']) {
      installation[field] = join(dir,host,field);
      await mkdir(installation[field], {recursive:true});
    }
    profiles[host] = installation;
    await writeFile(host === 'claude-code' ? claude : antigravity, JSON.stringify(installation));
    await mkdir(join(packages,host,'dist'), {recursive:true});
    await writeFile(join(packages,host,'dist','cli.js'), 'throw Error("Profile inspection cannot launch a CLI")');
  }
  await t.test('opt-in is explicit and ambient provider values are removed before launching children', () => {
    assert.deepEqual(cliLabels({}),{});
    assert.deepEqual(Object.keys(cliLabels({ROVEWIRE_CLAUDE_CODE_INSTALLATION:claude})),['claude-code']);
    assert.deepEqual(Object.keys(cliLabels({ROVEWIRE_ANTIGRAVITY_INSTALLATION:antigravity})),['antigravity']);
    const disabled = {...settings,GEMINI_API_KEY:'ambient-key',CLAUDE_CONFIG_DIR:join(dir,'personal')};
    assert.deepEqual(takeClaudeEnvironment(disabled),{});
    assert.deepEqual(disabled,{});
    const environment = {...settings,GEMINI_API_KEY:'ambient-key',CLAUDE_CONFIG_DIR:join(dir,'personal'),
      ROVEWIRE_CLAUDE_CODE_INSTALLATION:claude,OTHER:'unrelated'};
    assert.deepEqual(takeClaudeEnvironment(environment),settings);
    assert.deepEqual(environment,{ROVEWIRE_CLAUDE_CODE_INSTALLATION:claude,OTHER:'unrelated'});
  });
  await t.test('only running CLI hosts receive shutdown via their parent channel', () => {
    const events = [];
    const child = {exitCode:null,signalCode:null,connected:true,
      disconnect:() => events.push('disconnect'),kill:signal => events.push(signal)};
    for (const host of hosts) stopHost(labels[host],child);
    assert.deepEqual(events,['disconnect','disconnect']);
    stopHost(labels.antigravity,{...child,exitCode:0});
    stopHost(labels.antigravity,{...child,signalCode:'SIGINT'});
    assert.equal(events.length,2);
    stopHost(labels.antigravity,{...child,connected:false});
    stopHost({ipc:true},child);
    assert.deepEqual(events.slice(2),['SIGTERM','SIGTERM']);
  });
  await t.test('each launch has its own profile, workspace authority, token and child environment', async () => {
    const targets = configure('peer',hosts);
    const data = JSON.parse(await readFile(config,'utf8'));
    const refs = Object.fromEntries(hosts.map(h => [h,labels[h].ref]));
    assert.deepEqual(Object.keys(data.session_hosts),['claude-code:local','antigravity:local']);
    assert.deepEqual(JSON.parse(controlGrants('peer',refs,targets)),hosts.map(h => ({
      peer:'peer',host:refs[h],workspace:'local',operations:['attempt.cancel'],
    })));
    for (const [index, host] of hosts.entries()) {
      const {args, env, cwd, stdio} = hostSpec(host,'peer',{...settings,UNRELATED:'not-forwarded',GEMINI_API_KEY:'ambient-key'});
      assert.equal(args[0],join(packages,host,'dist','cli.js'));
      const json = await readFile(args[1],'utf8');
      assert.doesNotMatch(json + JSON.stringify(data) + JSON.stringify(args),/key-marker|token-marker|model-marker|Git Bash|ambient-key/);
      const profile = JSON.parse(json);
      assert.deepEqual(stdio,['ignore','ignore','pipe','ipc']);
      assert.equal(profile.host,host+':local');
      assert.equal(profile.exe,process.execPath);
      assert.equal(profile.port,17867+index);
      assert.equal(resolve(profile.token_file),join(root,host+'-auth'));
      assert.equal(cwd,profiles[host].workspace);
      assert.deepEqual(profile.workspaces,{local:{root:cwd, read:['peer'],write:['peer'],create:['peer']}});
      assert.deepEqual(data.session_hosts[profile.host],{
        address:'127.0.0.1:'+profile.port, token_file:profile.token_file,
        workspaces:{local:['peer']}, creation_grants:{local:['peer']},
      });
      assert.equal(credentials(host),null);
      assert.equal(env.HOME,profiles[host].home);
      assert.equal(env.USERPROFILE,env.HOME);
      assert.equal(env.CLAUDE_CONFIG_DIR,host === 'claude-code' ? join(env.HOME,'.claude') : undefined);
      assert.equal(env.UNRELATED,undefined);
      assert.equal(env.RW_LOCAL_AUTH,undefined);
      assert.equal(env.GEMINI_API_KEY,undefined);
      for (const [key, value] of Object.entries(settings)) {
        assert.equal(env[key],host === 'claude-code' ? value : undefined);
      }
    }
  });
  await t.test('isolated registrations coexist without changing existing gateway routes', async () => {
    const native = join(dir,'native.json');
    await writeFile(native,JSON.stringify(profiles.antigravity));
    process.env.ROVEWIRE_CODEX_INSTALLATION = native;
    for (const name of ['dsh','pi']) await mkdir(join(packages,name));
    const mixed = await import('../../apps/desktop/shared/service/hosts.mjs?mixed');
    const existing = process.platform === 'win32' ? [] : ['dsh','pi','pi2'];
    if (existing.length) await writeFile(join(root,'workspace-id'),'local-dsh');
    const targets = mixed.configure('peer',[...existing,'codex',...hosts]);
    const gateways = JSON.parse(await readFile(config,'utf8'));
    assert.equal(gateways.session_hosts['codex:local'].address,'127.0.0.1:17866');
    assert.equal(gateways.session_hosts['claude-code:local'].address,'127.0.0.1:17867');
    assert.equal(gateways.session_hosts['antigravity:local'].address,'127.0.0.1:17868');
    assert.equal(targets.codex,'local');
    const codex = mixed.hostSpec('codex','peer',settings);
    assert.equal(codex.env.CODEX_HOME,profiles.antigravity.home);
    assert.equal(codex.env.ANTHROPIC_API_KEY,undefined);
    if (existing.length) {
      assert.equal(targets.dsh,'local-dsh');
      assert.equal(targets.pi,'local-pi');
      assert.equal(targets.pi2,'local-pi');
      assert.equal(gateways.pi_hosts.length,2);
      assert.equal(gateways.dsh_host.address,'127.0.0.1:17862');
    }
  });
  await t.test('a bad profile cannot fall back to a personal environment or disable the other CLI', async () => {
    const valid = profiles['claude-code'];
    for (const patch of [{exe:'cli'}, {state:valid.home}, {workspace:dir}, {home:valid.exe}]) {
      await writeFile(claude,JSON.stringify({...valid,...patch}));
      assert.throws(() => hostSpec('claude-code','peer'),{code:'invalid_installation'});
    }
    await writeFile(claude,'{');
    assert.throws(() => hostSpec('claude-code','peer'),{code:'invalid_installation'});
    assert.equal(hostSpec('antigravity','peer').env.HOME,profiles.antigravity.home);
    configure('peer',['antigravity']);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(config,'utf8')).session_hosts),['antigravity:local']);
  });
});

test('independent R3 installations keep like-named workspaces distinct and only offer supported actions', async () => {
  const hosts = ['claude-code','antigravity'];
  const labels = {'claude-code':{label:'Claude Code',cli:true},antigravity:{label:'Antigravity',cli:true}};
  const refs = Object.fromEntries(hosts.map(h => [h,h+':local']));
  const state = Object.fromEntries(hosts.map(h => [h,{status:'connected',credentials:null}]));
  const operations = {'session.create':{enabled:true},'message.submit':{enabled:true,modes:['start'],placements:[]},
    'model.select':{enabled:false,scopes:[]},'attempt.cancel':{enabled:true}};
  const manifests = hosts.map(h => ({host_ref:refs[h],profile_epoch:'1',content:['text'],operations}));
  const hub = new SessionHub({refs,labels,state,getTargets:() => ({'claude-code':'local',antigravity:'local'}),
    call:async (op,target,body,id,match) => {
      if (op === 'host.describe') return {hosts:manifests,failures:[]};
      if (op === 'catalog.list') return {workspaces:[{workspace_id:'local',label:'Project'}],sessions:[]};
      if (op === 'history.page') return {records:[],cut:'0',view_id:'v'};
      if (op === 'state.read') return {state:'busy',profile_epoch:'1',capabilities:manifests[0],
        controls:{turn_id:'turn',active_attempt_id:'attempt',can_cancel:true},pending_interactions_summary:{count:0}};
      assert.equal(op,'attempt.cancel');
      assert.deepEqual(target,{binding_id:'binding',session_id:'session'});
      assert.deepEqual(match,{turn_id:'turn',attempt_id:'attempt',profile_epoch:'1'});
      return {receipt:{state:'accepted'}};
    }});
  const catalog = await hub.catalog();
  const entries = getHostEntries(hub.statusPayload(),catalog);
  assert.deepEqual(entries.map(e => e.label),['Claude Code','Antigravity']);
  assert.ok(entries.every(e => e.credentials === null));
  const choices = workspaceChoices(catalog.workspaces);
  assert.equal(choices.length,2);
  assert.equal(launchTarget(choices[0],entries[0]).workspaceId,'local');
  assert.equal(launchTarget(choices[0],entries[1]).workspaceId,undefined);
  const e = hub.register({host_ref:refs['claude-code'],workspace_id:'local'},
    {mode:'continue',binding_id:'binding',session_id:'session',manifest:manifests[0],session:{}});
  await hub.syncSession(e);
  const snapshot = hub.snapshot(e);
  assert.equal(snapshot.attachmentPolicy,null);
  assert.deepEqual(sendModes(snapshot),[]);
  assert.deepEqual(sendModes({...snapshot,running:false,controls:{can_submit:true}}),['start']);
  assert.equal(snapshot.capabilities.commands,false);
  assert.equal(snapshot.capabilities.files,false);
  await hub.cancelTurn(e.key,{attemptId:snapshot.activeAttemptId,requestId:'request'});
});

test('native sessions rebind by installation and handle without promoting read-only access', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const storage = new Map();
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    setItem:(k,v) => storage.set(k,v), getItem:k => storage.get(k),
  }});
  t.after(() => {
    if (old) Object.defineProperty(globalThis,'localStorage',old);
    else delete globalThis.localStorage;
  });
  const refs = {'claude-code':'claude-code:local',antigravity:'antigravity:local'};
  const manifests = Object.values(refs).map(host_ref => ({host_ref, profile_epoch:'3', content:['text'],
    operations:{'session.create':{enabled:true},'session.bind':{enabled:true},'model.select':{enabled:false,scopes:[]},
      'message.submit':{enabled:true,modes:['start'],placements:[]}}}));
  const hub = new SessionHub({refs,state:{gateway:'connected'},call:async (op,target,body,id,match) => {
    const hostRef = target.host_ref ?? target.binding_id;
    const manifest = manifests.find(m => m.host_ref === hostRef);
    const read = hostRef === refs.antigravity;
    const entry = {workspace_id:'local',native_handle:'same-handle',read_only:read,title:'Previous session',
      occupancy:read ? 'external_locked' : 'detached_idle',pending_interactions_summary:{count:0}};
    if (op === 'host.describe') return {hosts:manifests,failures:[]};
    if (op === 'catalog.list') return {workspaces:[{workspace_id:'local',label:'Project'}],sessions:[entry]};
    if (op === 'history.page') return {records:[],cut:'0',view_id:'v'};
    if (op === 'state.read') return {state:'idle',profile_epoch:'3',capabilities:manifest,
      controls:{can_submit:!read},pending_interactions_summary:{count:0}};
    assert.equal(op,'session.bind');
    assert.deepEqual(body,{native_handle:'same-handle',mode:read ? 'read' : 'continue'});
    assert.deepEqual(match,{profile_epoch:'3'});
    return {binding_id:hostRef,session_id:'session',manifest,session:entry,persisted:true,mode:body.mode};
  }});
  const store = createStore();
  store.catalog = await hub.catalog();
  assert.equal(store.catalog.sessions.length,2);
  for (const item of store.catalog.sessions) {
    const bound = await hub.bindSession(item);
    store.saveActivePointer(bound);
    const pointer = store.loadActivePointer();
    const restored = store.restoreBinding(pointer);
    assert.equal(restored.mode,item.mode);
    assert.equal((await hub.bindSession(restored)).hostRef,refs[item.host]);
    assert.equal(store.restoreBinding({...pointer,hostRef:'another-installation'}),null);
    assert.equal(store.restoreBinding({...pointer,workspaceId:'another-workspace'}),null);
    assert.equal(store.restoreBinding({...pointer,nativeHandle:'removed'}),null);
    store.catalog.hosts[item.host].hasMore = true;
    assert.equal(store.restoreBinding({...pointer,nativeHandle:'later-page'}).mode,'read');
    store.catalog.hosts[item.host].hasMore = false;
    assert.equal(store.restoreBinding({...pointer,mode:undefined}).mode,'read');
    assert.equal(store.restoreBinding({...pointer,mode:'read'}).mode,'read');
    item.mode = 'read';
    assert.equal(store.restoreBinding({...pointer,mode:'continue'}).mode,'read');
  }
});

test('provider failures keep technical codes in diagnostics and offer a model switch only on the matching turn',()=>{
  for(const code of ['provider_timeout','authentication_required','model_unavailable','rate_limited',
    'context_length_exceeded','provider_denied','provider_unavailable']){
    const gap={kind:'gap.recorded',entity_id:'t',cursor:'99',payload:{
      path:'/provider',disposition:'not_recorded',recoverable:true,required:false,code,reason:'private'}};
    const failed={kind:'turn.changed',cursor:'100',payload:{turn_id:'t',status:'failed'}};
    const project=(a,b)=>buildTimelineSegments(renderHistoryRecords([a,b])).segments[0];
    const segment=project(gap,failed);
    assert.equal(segment.switchModel,true);
    assert.equal(buildTimelineSegments(renderHistoryRecords([gap,failed])).diagnosticsGaps[0].code,code);
    assert.ok(!segment.text.includes(code));
    assert.match(segment.text, /超时|登录|模型|请求频率|账号权限|上下文/);
    assert.doesNotMatch(segment.text,/private|本轮执行失败|宿主/);
    assert.equal(project({...gap,entity_id:'other'},failed).switchModel,undefined);
    assert.equal(project({...gap,cursor:'98'},failed).switchModel,undefined);
  }
});
