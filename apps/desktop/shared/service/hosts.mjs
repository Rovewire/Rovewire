import { AdapterUpdates } from './adapter-updates.mjs';
import { realpathSync, statSync, renameSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicJson as json } from './layout.mjs';
import {directory,settings,saveSettings,mounts,scopes,localGrants} from './workspaces.mjs';
import { cliHostSpec, cliLabels, cliConfig } from './cli-hosts.mjs';
import { development, common, gatewayDir, here, root, dshBin, piDist, ip, packages, gateway, model, baseURL, provider, imageInput, runtimeEnvOverrides, validatePi, credential } from './paths.mjs';

const secret = () => randomBytes(32).toString('hex');
const profile = root + '/dsh/profiles/local';
const agent = root + '/agent';
const workspace = root + '/workspace';
const pi = development && resolve(packages,'pi');
const installations = ['pi', 'pi2'].map((host, index) => {
  const parts = ['local', 'Ubuntu', host, 'rw-local'];
  const [device, runtime_env, install_instance, host_config] = parts;
  const instance = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const ref = 'pi-rovewire:' + createHash('sha256').update(instance).digest('hex').slice(0, 24);
  return { host, instance, ref, port: index ? 17865 : 17863, data: root + '/' + host + '-data',
    auth: root + '/' + host + '-auth', key: { device, runtime_env, install_instance, host_config } };
});
const native = development && process.env.ROVEWIRE_CODEX_INSTALLATION;
const nativeConfig = native && JSON.parse(readFileSync(resolve(native),'utf8'));
const localModel = { provider, model, imageInput };
const localHosts = development && process.platform !== 'win32';
export const labels = {
  ...(localHosts && existsSync(resolve(packages,'dsh')) && {
    dsh:{label:'DSH', ref:'dsh:local', ports:[17861,17862], ipc:true, nativeUrl:'http://127.0.0.1:17861/', localModel},
  }),
  ...(localHosts && existsSync(pi) && Object.fromEntries(installations.map(i => [i.host, {label:i.host === 'pi' ? 'Pi' : 'Pi 2',ref:i.ref,ports:[i.port], localModel}]))),
  ...(native && {codex:{label:'Codex',ref:'codex:local',ports:[17866],isolated:true,runningEnterMode:'steer'}}),
  ...(development && cliLabels()),
};
export const configFor = host => labels[host].cli ? cliConfig(host) : labels[host].isolated ? nativeConfig : {workspace};
export const credentials = host => labels[host].isolated ? null : existsSync(credential(host));
export async function bridge() {
  const api = await import(pathToFileURL(resolve(common, 'dist/index.js')));
  if (api.hello?.revision !== 3 || !api.GatewayTransport || !api.validRequest)
    throw Object.assign(Error(), {code:'invalid_common'});
  return api;
}
const piExtension = development && resolve(here,'pi-local-ext.js');
export const config = gatewayDir + '/gateway.json';
export const piExtLog = root + '/pi-ext.log';

export function prepare() {
  if (!Object.keys(labels).length) return identityForBridge();
  for (const dir of [profile + '/node_modules', workspace, agent, root + '/sessions', ...installations.map(i => i.data), root + '/pi2-home',
    root + '/pi-home', root + '/dsh-home', root + '/tmp']) mkdirSync(dir, { recursive: true });
  for (const host of Object.keys(labels)) {
    const file = root + '/' + host + '-auth';
    if (!existsSync(file)) writeFileSync(file, secret(), { flag: 'wx' });
  }
  const sampleFile = workspace + '/workspace-demo.txt';
  if (!existsSync(sampleFile)) {
    writeFileSync(sampleFile, [
      'Rovewire Stage 2 Local Workspace Reference Demo',
      'TOKEN: RW-DEMO-FILE-20261218',
      'Purpose: Verify @ workspace file discovery and real file content reading on DSH and Pi.',
    ].join('\n') + '\n');
  }
  const models = modelProfiles(localModel, baseURL);
  if (labels.pi) json(agent + '/models.json', models.pi);
  if (!labels.dsh) return identityForBridge();
  const plugin = 'dsh-rovewire-local-status';
  const link = profile + '/node_modules/' + plugin;
  const pluginTarget = packages + '/dsh/scripts/local-status';
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (!stat) {
    symlinkSync(pluginTarget, link);
  } else if (stat.isSymbolicLink() && readlinkSync(link) !== pluginTarget) {
    unlinkSync(link);
    symlinkSync(pluginTarget, link);
  }
  if (!existsSync(profile + '/package.json')) json(profile + '/package.json', { name: 'rw-local-profile', private: true,
    dependencies: { [plugin]: 'file:' + link },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',plugin] } } });
  json(profile + '/cordis.patch.yml', models.dsh);
  return identityForBridge();
}

export function modelProfiles({ provider, model, imageInput }, baseURL) {
  const input = imageInput === true ? ['text', 'image'] : ['text'];
  const dsh = [
    { id: 'agent-default-model', config: { provider, model } },
    { id: 'session-title-llm', disabled: true },
    { id: 'llm-pi-ai', config: { providers: { [provider]: {
      displayName: 'Rovewire', apiKeyEnv: 'RW_LOCAL_AUTH', api: 'openai-completions', baseURL,
      models: [{ id: model, name: model, input, contextWindow: 128000 }]
    } } } }
  ];
  const pi = { providers: { [provider]: {
    baseUrl: baseURL, api: 'openai-completions', apiKey: '$RW_LOCAL_AUTH',
    models: [{ id: model, name: model, reasoning: false, input, contextWindow: 128000,
      maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
  } } };
  return { dsh, pi };
}
async function identityForBridge() {
  try {
    const {stdout} = await promisify(execFile)(gateway, ['bridge','--config',config,'--print-identity'],
      {encoding:'utf8', windowsHide:true, timeout:10000, cwd:gatewayDir});
    if (!stdout.trim()) throw Error();
    return stdout.trim();
  } catch {
    throw Object.assign(Error('Gateway identity unavailable'), {code:'gateway_identity_failed'});
  }
}

export function stopHost(label, child) {
  if (child.exitCode !== null || child.signalCode) return;
  // Closing IPC gives the CLI host time to settle its writer before the kill deadline.
  if (label.cli && child.connected) child.disconnect();
  else child.kill('SIGTERM');
}

export function hostSpec(host, identity, claudeEnvironment) {
  if (labels[host].cli) return cliHostSpec(host, identity, claudeEnvironment, mounts[host] && localGrants(mounts[host],identity), !!scopes[host]);
  if (labels[host].isolated) {
    const {home, state, workspace:folder, exe, verified_writer, known} = nativeConfig;
    const token_file = root + '/codex-auth';
    const file = root + '/codex-installation.json';
    if (![home,state,folder].every(v => typeof v === 'string' && v && existsSync(v))) {
      throw Object.assign(Error('Check isolated installation paths'), {code:'invalid_host_binary'});
    }
    json(file,{home,state,exe,verified_writer,known,token_file,port:17866,host:labels[host].ref,
      shared_endpoint:nativeConfig.shared_endpoint,register_projects:nativeConfig.register_projects,
      workspaces:localGrants(mounts[host]??[{id:"local",root:folder}],identity)});
    const env = {HOME:home, USERPROFILE:home, CODEX_HOME:home, TMPDIR:root+'/tmp', TEMP:root+'/tmp', TMP:root+'/tmp',
      PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, LOCALAPPDATA:process.env.LOCALAPPDATA};
    return {args:[resolve(packages,'codex/dist/cli.js'),file], env};
  }
  const env = { ...runtimeEnvOverrides, HOME: root + '/' + host + '-home', TMPDIR: root + '/tmp', RW_HOST: host,
    RW_LOCAL_AUTH: secret(), NODE_OPTIONS: '--import=' + here + 'provider.mjs' };
  if (host === 'dsh') return {
    env: { ...env, DSH_HOME: root + '/dsh', DSH_TELEMETRY_DISABLED: '1', ROVEWIRE_LOCAL_ROOT: root, ROVEWIRE_LOCAL_WORKSPACES: JSON.stringify(mounts[host].map(m=>m.root)), ROVEWIRE_DSH_IMPORT: scopes[host]==='all'?'1':'0' },
    args: ['--expose-internals', dshBin,
      '--profile','local','--host',ip,'--port','17861','--no-open']
  };
  const { port, auth, instance, data } = installations.find(i => i.host === host);
  return {
    env: { ...env, RW_PI_DISPATCHER:'1', PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: root + '/sessions',
      ROVEWIRE_PI_LOG: piExtLog },
    args: [pi + '/dist/cli.js','serve','--address',ip + ':' + port,'--token-file',auth,
      '--instance-id',instance,'--data-dir',data,'--agent-dir',agent,'--session-dir',root + '/sessions',
      '--workspaces-json', JSON.stringify((mounts[host]??[{id:"local-pi",root:workspace}]).map(({id,root:path})=>({id,title:path.split('/').pop(),path,...grants(identity)}))),
      '--pi-cli',validatePi(piDist + '/bundle/cli.js'),'--pi-package',validatePi(piDist + '/index.js'),'--provider',provider,'--model',model,
      '--tools','read,bash,grep,find,ls,write,edit','--extensions-json', JSON.stringify([piExtension])]
  };
}
function grants(peer) { return { read_peers: [peer], continue_peers: [peer], create_peers: [peer] }; }

export function controlGrants(identity, refs, targets) {
  const list = Object.keys(refs).filter(h => targets[h]).flatMap(h => (mounts[h]??[{id:targets[h]}]).map(({id}) => ({
    peer:identity, host:refs[h], workspace:id,
    operations:labels[h]?.cli ? ['attempt.cancel'] : ['model.list','model.select','input.candidates','command.invoke','extension.invoke','attempt.cancel',
      'interaction.claim','interaction.read','interaction.respond','attempt.retry','queue.update','session.release',
      'permission.list','permission.select','reasoning.select','changes.summary','changes.diff'],
  })));
  return JSON.stringify(list);
}

export function configure(identity, hosts) {
  if(hosts.includes('dsh')){
    const entries=existsSync(root+'/dsh-mounts.json')?JSON.parse(readFileSync(root+'/dsh-mounts.json','utf8')):
      [{id:readFileSync(root+'/workspace-id','utf8').trim(),path:workspace}];
    mounts.dsh=entries.map(({id,path})=>({id,root:path,group:mounts.dsh?.find(m=>m.root===path)?.group}));
  }
  const id=hosts.includes('dsh')?mounts.dsh[0].id:undefined;
  const peers=h=>Object.fromEntries((mounts[h]??[{id:"local"}]).map(m=>[m.id,[identity]]));
  const isolated = hosts.filter(h => labels[h]?.isolated);
  json(config, { allowed_peers: [identity], bind_addr: ip + ':0', relay: false, database: gatewayDir + '/core-r3.sqlite',
    session_hosts: Object.fromEntries(isolated.map(h => [labels[h].ref, {
      address:ip+':'+labels[h].ports[0], token_file:root+'/'+h+'-auth',
      workspaces:peers(h), creation_grants:peers(h),
    }])),
    workspaces: id ? mounts.dsh.map(({id,root})=>({id,root,peers:[identity]})) : [],
    dsh_host: id ? { address: ip + ':17862', token_file: root + '/dsh-auth', creation_grants: peers('dsh') } : undefined,
    pi_hosts: installations.filter(i => hosts.includes(i.host)).map(i => ({
      ...i.key, connector: { enabled: true, instance_id: i.instance, mode: 'attach', address: ip + ':' + i.port,
        token_file: i.auth, data_dir: i.data, agent_dir: agent, session_dir: root + '/sessions',
        workspaces: Object.fromEntries((mounts[i.host]??[{id:"local-pi",root:workspace}]).map(({id,root})=>[id,{root,...grants(identity)}])) }
    }))
  });
  return { dsh:id, ...Object.fromEntries(isolated.map(h => [h, 'local'])),
    ...Object.fromEntries(hosts.filter(h => installations.some(i => i.host === h)).map(h => [h, 'local-pi'])) };
}

const problem = code => Object.assign(Error(code),{code});
const agentNames = new Set(['dsh','pi','antigravity','codex','claude-code']);
const fence = ({generation,host_ref}) => ({generation,host_ref});

// Connections are the commit record. After a process loss the old owner pipes
// are gone. Recreate only committed selections, never replay an unfinished B.
export class ManagedConnections {
  jobs = new Map();
  live = new Map();
  errors = new Map();
  counts = new Map();
  directories = [];
  updating = false;
  grantTasks = new Map();
  deferred = new Set();
  applied = new Map();
  constructor({dir,desktop,command,identity,changed,busy}) {
    Object.assign(this,{dir,desktop,command,identity,changed,busy});
    const prefs=settings();
    // Migrate explicit legacy picker grants only, never development roots.
    const saved=prefs.directories??Object.values(prefs.grants??{}).flat();
    for(const item of saved){
      try{
        const pin=directory(item.path);
        if(item.identity&&item.identity!==pin.identity)throw problem('workspace_unavailable');
        if(!this.directories.some(d=>d.identity===pin.identity))
          this.directories.push({...pin,workspace_id:item.workspace_id});
      }catch{
        if(item.identity)this.directories.push({...item,offline:true});
      }
    }
    this.rows = this.read('installations',[]);
    this.connections = this.read('connections',{});
    this.updates=new AdapterUpdates(this,agentNames);
    this.journal = this.read('switches',{});
    if (!existsSync(resolve(dir,'config/connections.json'))) this.save('connections',this.connections);
  }
  read(name,fallback) {
    const file = resolve(this.dir,'config',name+'.json');
    if (!existsSync(file)) return fallback;
    const value = JSON.parse(readFileSync(file,'utf8'));
    if (value.schema_version !== 1 || !value[name]) throw problem('invalid_settings');
    return value[name];
  }
  save(name,value) {
    json(resolve(this.dir,'config',name+'.json'),{schema_version:1,[name]:value});
  }
  snapshot() {
    const enabled = Object.values(this.connections).some(c=>c.enabled);
    return {
      adapters:this.updates.snapshot(),
      showOnboarding: !settings().onboarding_completed && !enabled && !this.live.size,
      scanning: !!this.scanning, updating:this.updating,
      directories:this.directories.map(({workspace_id,path,offline})=>({id:workspace_id,path,offline})),
      installations: this.rows.map(r=>{
        const job = this.jobs.get(r.agent_id);
        const active = this.live.get(r.agent_id);
        return {id:r.installation_id, agent:r.agent_id, label:r.label, path:r.display_path,
          version:r.version, ignored:r.ignored, missing:r.presence!=='present',
          connected:active?.installation_id===r.installation_id && active.state==='connected',
          counts:this.counts.get(r.installation_id),
          error:this.errors.get(r.installation_id),
          ...(job?.id===r.installation_id && {phase:job.phase,percent:job.percent})};
      }),
    };
  }
  async scan(manual=false) {
    if (this.scanning) throw problem('session_busy');
    this.scanning = true;
    this.changed();
    try {
      const entries = this.rows.filter(r=>r.manual).map(r=>r.entry_path);
      const found = await this.desktop.invoke(manual?'picker.installation':'discovery.scan',{entries});
      if (manual && !found.length) throw problem('invalid_host_binary');
      const byId = new Map(this.rows.map(r=>[r.installation_id,r]));
      if (!manual) for (const r of this.rows) r.presence='missing';
      for (const r of found) {
        const old = byId.get(r.installation_id);
        if (old) Object.assign(r,{ignored:old.ignored,ignored_at:old.ignored_at,
          manual:old.manual||r.manual,qualification:old.qualification,
          version:r.version??old.version,version_source:r.version? r.version_source:old.version_source});
        byId.set(r.installation_id,r);
      }
      this.rows = [...byId.values()];
      this.save('installations',this.rows);
    } finally { this.scanning=false; this.changed(); }
  }
  async action({action,id,agent}) {
    if (action==='check-updates') return this.updates.refresh();
    if (action==='update') return this.updates.install(id);
    if (action==='scan'||action==='add') return this.scan(action==='add');
    if (action==='later') {
      saveSettings({...settings(),onboarding_completed:true});
      return this.changed();
    }
    const row=this.rows.find(r=>r.installation_id===id);
    if (action==='workspace') return this.workspace(agent);
    if (action==='remove'&&typeof id==='string'&&id) return this.workspace(null,id);
    if (action==='sync'&&row&&this.live.get(row.agent_id)?.installation_id===id)
      return this.workspace(row.agent_id,null,true);
    if (!row || !agentNames.has(row.agent_id)) throw problem('invalid_request');
    const job=this.jobs.get(row.agent_id);
    if (action==='cancel' || action==='confirm') {
      if (job?.id!==id || ['workspace','sync'].includes(job.phase)) throw problem('stale_generation');
      if (action==='cancel') job.controller.abort();
      job.decision?.resolve(action==='confirm');
      return;
    }
    if (job) throw problem('session_busy');
    if (action==='ignore'||action==='restore') {
      if (this.live.get(row.agent_id)?.installation_id===id) throw problem('session_busy');
      row.ignored=action==='ignore';
      row.ignored_at=row.ignored?new Date().toISOString():null;
      this.save('installations',this.rows);
      this.changed();
      return;
    }
    if (!['connect','offline'].includes(action)||row.ignored) throw problem('invalid_request');
    return this.switchTo(row,action==='offline');
  }
  async recover() {
    this.journal={};
    this.save('switches',this.journal);
    await Promise.all(Object.entries(this.connections).map(async ([agent,c])=>{
      if (!c.enabled) return;
      const row=this.rows.find(r=>r.agent_id===agent && r.installation_id===c.installation_id);
      if (row) await this.switchTo(row,false,true).catch(()=>{});
    }));
  }
  grants(items=this.directories) {
    return items.filter(d=>!d.offline).map(({workspace_id,path})=>({
      workspace_id,path,read:[this.identity],write:[this.identity],create:[this.identity],
    }));
  }
  async register(row,asset) {
    const {agent_id,installation_id,kind,entry_path,package_root}=row;
    if (!/^[a-z0-9-]{1,120}$/.test(installation_id)) throw problem('invalid_request');
    const state_dir=resolve(this.dir,'hosts',installation_id);
    mkdirSync(state_dir,{recursive:true,mode:0o700});
    // Compare canonical paths: Windows realpath may expand an 8.3 or differently-cased temp root.
    const canonical_state=realpathSync.native(state_dir);
    const canonical_expected=resolve(realpathSync.native(this.dir),'hosts',installation_id);
    if (canonical_state!==canonical_expected) throw problem('invalid_request');
    const token_file=resolve(state_dir,'access');
    const temporary=token_file+'.'+randomUUID();
    writeFileSync(temporary,secret(),{flag:'wx',mode:0o600});
    renameSync(temporary,token_file);
    const snapshot=this.directories;
    const workspaces=this.grants(snapshot);
    for(const d of this.directories)if(!d.offline&&directory(d.path).identity!==d.identity)throw problem('workspace_unavailable');
    const launch={schema_version:1,agent_id,installation_id,runtime_env:'native',state_dir,token_file,
      installation:{kind,entry_path,...(package_root && {package_root})}, listen:{host:ip,port:0},workspaces};
    const status=await this.command({op:'host.register',agent_id,node:process.execPath,adapter:asset.adapter,launch});
    if (status.state==='waiting_for_desktop_exit') throw problem('external_locked');
    if (status.state!=='connected'||status.installation_id!==installation_id) throw problem('bad_ready');
    this.live.set(agent_id,status);
    this.applied.set(agent_id,snapshot);
    this.deferred.delete(agent_id);
    if (snapshot!==this.directories) await this.reconcile(agent_id);
    return this.live.get(agent_id);
  }
  async switchTo(row,offline,recovering=false) {
    const {agent_id:agent,installation_id:id}=row;
    if (this.revoking||this.jobs.has(agent)) throw problem('session_busy');
    const job={id,controller:new AbortController()};
    const {signal}=job.controller;
    const check=()=>{if(signal.aborted) throw problem('cancelled')};
    const phase=name=>{
      job.phase=name;
      this.journal[agent]={from:this.connections[agent]?.installation_id,to:id,phase:name};
      this.save('switches',this.journal);
      this.changed();
    };
    this.jobs.set(agent,job);
    this.errors.delete(id);
    const send=(op,slot)=>this.command({op:'host.'+op,agent_id:agent,...(slot&&fence(slot))});
    const assetChoice=this.updates.installed.get(agent);
    const params={agent_id:agent,...(assetChoice && {asset:assetChoice})};
    let first;
    const selectLatest=async()=>{
      try { first=await this.updates.firstInstall(agent); }
      catch (e) { throw problem(e.message==='download_failed'?'download_failed':'invalid_index'); }
      check();
      params.asset=first.asset;
    };
    let before, touched=false, committed=false;
    try {
      phase('prepare');
      await this.grantTasks.get(agent)?.catch(()=>{});
      check();
      let asset;
      if (!offline && !recovering && !this.connections[agent] && this.updates.keys.length) {
        // Select before checking the cache. A bundled adapter need never start.
        await selectLatest();
      }
      if (!offline) {
        try { asset=await this.desktop.invoke('adapter.verify',params,{signal}); }
        catch (e) { if (recovering||(assetChoice&&!first)||!['not_installed','invalid_package'].includes(e.code)) throw e; }
      }
      if (!asset) {
        if (!offline && !params.asset) {
          await selectLatest();
        }
        if (offline) await this.desktop.invoke('picker.adapter',params, {signal});
        phase(offline?'offline':'download');
        asset=await this.desktop.invoke('adapter.install',{...params,offline},{signal,progress:({received,total})=>{
          job.percent=Math.floor(received*100/total);
          this.changed();
        }});
      }
      check();
      if (first && asset.adapter_version!==first.asset.version) throw problem('invalid_package');
      const candidates=await this.desktop.invoke('discovery.scan',{entries:[row.entry_path],only:true},{signal});
      if (!candidates.some(r=>r.installation_id===id && r.entry_path===row.entry_path)) throw problem('invalid_host_binary');
      before=await send('status');
      check();
      if (before.state!=='stopped') {
        phase('drain');
        touched=true;
        try {
          if (this.busy(agent)) throw problem('wait_confirmation');
          await send('drain',before);
        } catch(e) {
          if (e.code!=='wait_confirmation') throw e;
          check();
          job.decision=Promise.withResolvers();
          phase('wait_confirmation');
          if (!await job.decision.promise) throw problem('cancelled');
          check();
          if (this.busy(agent)) throw problem('session_busy');
          await send('drain',before);
        }
        check();
        phase('settle');
        if (this.busy(agent)) throw problem('session_busy');
        phase('release');
        await send('unregister',before);
        this.live.delete(agent);
      }
      check();
      phase('start');
      touched=true;
      const status=await this.register(row,asset);
      check();
      const next={...this.connections,[agent]:{enabled:true,installation_id:id,runtime_env:'native',
        adapter_id:agent,adapter_version:asset.adapter_version,generation:status.generation}};
      phase('commit');
      if (first) {
        this.save('update-'+agent,first.receipt);
        this.updates.installed.set(agent,first.asset);
      }
      this.save('connections',next);
      this.connections=next;
      committed=true;
      const fact=this.rows.find(r=>r.installation_id===id);
      Object.assign(fact,{qualification:'qualified',version:status.version,version_source:'adapter'});
      this.save('installations',this.rows);
      await this.inventory(agent).catch(()=>this.counts.delete(id));
    } catch(error) {
      if (touched&&!committed) {
        try {
          const slot=await send('status');
          const old=before.state!=='stopped' && this.rows.find(r=>r.installation_id===before.installation_id);
          if (old && slot.host_ref===before.host_ref) {
            if (slot.state==='draining') this.live.set(agent,await send('resume',slot));
            else if (slot.state!=='connected') throw problem('recovery_required');
          } else {
            if (slot.state!=='stopped') await send('unregister',slot);
            this.live.delete(agent);
            if (old) {
              const previous=this.connections[agent];
              const asset=await this.desktop.invoke('adapter.verify',{agent_id:agent,
                asset:this.updates.previous(agent,previous.adapter_version)});
              const restored=await this.register(old,asset);
              this.connections[agent].generation=restored.generation;
              this.save('connections',this.connections);
            }
          }
        } catch {
          this.live.delete(agent);
          error=problem('recovery_required');
        }
      }
      if (error.code!=='cancelled') {
        this.errors.set(id,error.code||'failed');
        if (job.phase==='start'||error.code==='invalid_host_binary') {
          const fact=this.rows.find(r=>r.installation_id===id);
          fact.qualification='failed';
          this.save('installations',this.rows);
        }
      }
      throw error;
    } finally {
      this.jobs.delete(agent);
      if(this.live.has(agent) && this.applied.get(agent)!==this.directories)
        this.reconcile(agent).catch(()=>{});
      if (this.errors.get(id)!=='recovery_required') delete this.journal[agent];
      this.save('switches',this.journal);
      this.changed(true);
    }
  }
  async inventory(agent){
    const slot=this.live.get(agent);
    const {roots}=await this.command({op:'host.inventory',agent_id:agent,...fence(slot)});
    const unique=new Map();
    let sessions=0;
    for(const {path,count} of roots){
      if(!Number.isSafeInteger(count)||count<0)throw problem('bad_ready');
      try{
        const pin=directory(path);
        unique.set(pin.identity,pin);
        sessions+=count;
      }catch{ /* Offline and protected folders are never offered. */ }
    }
    this.counts.set(slot.installation_id,{workspaces:unique.size,sessions});
    return [...unique.values()];
  }
  async applyGrants(agent,items){
    const slot=this.live.get(agent);
    const revision=slot.grants_revision+1;
    try{
      const next=await this.command({op:'host.update_grants',agent_id:agent,...fence(slot),
        expected_grants_revision:revision-1,grants_revision:revision,workspaces:this.grants(items)});
      if(next.state!=='connected'||next.grants_revision!==revision||
        next.generation!==slot.generation||next.host_ref!==slot.host_ref)throw problem('bad_ready');
      this.live.set(agent,next);
      this.applied.set(agent,items);
      this.deferred.delete(agent);
    }catch(e){
      if(e.code==='wait_confirmation' && !this.revoking){
        this.deferred.add(agent);
        throw e;
      }
      this.live.delete(agent);
      this.errors.set(slot.installation_id,'recovery_required');
      throw e;
    }
  }
  resumeGrants(agent){
    if(this.deferred.has(agent) && !this.jobs.has(agent) && !this.busy(agent) && this.live.has(agent))
      this.reconcile(agent).catch(()=>{});
  }
  // A grant revision belongs to one live generation. Coalesce additions made
  // during an in-flight update, always reading the latest durable directory set.
  reconcile(agent,force=false){
    const current=this.grantTasks.get(agent);
    if(current)return current;
    const task=(async()=>{
      while(this.live.has(agent) && (force||this.applied.get(agent)!==this.directories)){
        force=false;
        await this.applyGrants(agent,this.directories);
      }
    })().finally(()=>{
      this.grantTasks.delete(agent);
      this.changed(true);
    });
    this.grantTasks.set(agent,task);
    return task;
  }
  persist(items){
    const prefs=settings();
    delete prefs.grants;
    prefs.directories=items.map(({workspace_id,path,identity})=>({workspace_id,path,identity}));
    saveSettings(prefs);
    this.directories=items;
  }
  async workspace(agent,removeId,sync=false) {
    if (this.revoking || (removeId && (this.jobs.size || this.updating)) ||
        (agent ? this.jobs.has(agent) : this.updating)) throw problem('session_busy');
    if (agent&&!this.live.has(agent)) throw problem('invalid_request');
    if(agent)this.jobs.set(agent,{id:this.live.get(agent).installation_id,phase:sync?'sync':'workspace'});
    else this.updating=true;
    this.revoking=!!removeId;
    this.changed();
    try{
      const roots=removeId?[]:sync?await this.inventory(agent):
        [directory((await this.desktop.invoke('picker.workspace')).path)];
      // Rebase after the potentially slow inventory/picker. No await between
      // reading and persisting, so concurrent imports cannot lose directories.
      const previous=this.directories;
      let items=previous.slice(),workspaceId;
      if(removeId){
        items=items.filter(d=>d.workspace_id!==removeId);
        if(items.length===previous.length)throw problem('invalid_request');
      }
      for(const pin of roots){
        let entry=items.find(d=>d.identity===pin.identity);
        if(!entry){
          entry={...pin,workspace_id:randomUUID()};
          items.push(entry);
        }else if(entry.offline)items[items.indexOf(entry)]={...pin,workspace_id:entry.workspace_id};
        workspaceId=entry.workspace_id;
      }
      for(const d of items)if(!d.offline&&directory(d.path).identity!==d.identity)throw problem('workspace_unavailable');
      const changed=items.length!==previous.length||items.some((item,i)=>previous[i]!==item);
      if(changed){
        this.persist(items);
        if(removeId)this.changed(true);
      }
      const required=[];
      for(const h of this.live.keys()){
        if(h!==agent && this.jobs.has(h))continue;
        if(!changed&&agent&&h!==agent)continue;
        if(!removeId && h==='pi' && this.busy(h)){
          this.deferred.add(h);
          if(h===agent)required.push(Promise.reject(problem('wait_confirmation')));
          continue;
        }
        const task=this.reconcile(h,!changed);
        if(!agent||agent===h)required.push(task);
        else task.catch(()=>{}); // failure is published against the affected installation
      }
      const failed=(await Promise.allSettled(required)).find(r=>r.status==='rejected');
      if(failed)throw failed.reason;
      return {workspaceId};
    }finally{
      if(agent){
        this.jobs.delete(agent);
        if(!this.deferred.has(agent)&&this.live.has(agent)&&this.applied.get(agent)!==this.directories)this.reconcile(agent).catch(()=>{});
      }else this.updating=false;
      if(removeId)this.revoking=false;
      this.changed(true);
    }
  }
}
