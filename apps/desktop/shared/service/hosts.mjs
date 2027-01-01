import { AdapterUpdates, validVersion } from './adapter-updates.mjs';
import { realpathSync, renameSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicJson as json, runtimeNode } from './layout.mjs';
import {directoryRetries,inventoryDirectories,migrateDirectoryPins,pickedDirectory,restoredDirectory,sameDirectoryPath,validDirectoryPin,workspacePath,
  settings,saveSettings,mounts,scopes,localGrants} from './workspaces.mjs';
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
      'permission.list','permission.select','mode.list','mode.select','reasoning.select','changes.summary','changes.diff'],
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
const agentNames = new Set([
  'dsh','pi','antigravity','codex','claude-code',
  'zcode','kimi-code','opencode','copilot','hermes','minimax-code','cline','kilo','qoder','cursor',
]);
const fence = ({generation,host_ref}) => ({generation,host_ref});
const sameSlot = (a,b) => a.generation===b.generation && a.host_ref===b.host_ref &&
  a.installation_id===b.installation_id;

function sameInstallation(saved,fresh) {
  if (saved.agent_id!==fresh.agent_id || saved.installation_id!==fresh.installation_id) return false;
  const pin=saved.file_identity;
  if (pin && (pin.volume!==fresh.file_identity?.volume || pin.file!==fresh.file_identity?.file)) return false;
  if (saved.entry_path===fresh.entry_path) return true;
  // Older Windows discovery joined npm package and bin names with mixed
  // separators. Keep case and every component, including on WSL shares.
  return !!pin?.volume && !!pin.file && saved.platform==='windows' && fresh.platform==='windows' &&
    typeof saved.entry_path==='string' && typeof fresh.entry_path==='string' &&
    saved.entry_path.replaceAll('/','\\')===fresh.entry_path.replaceAll('/','\\');
}

function pickerRecords(prefs) {
  const rows=prefs.directories??Object.values(prefs.grants??{}).filter(Array.isArray).flat();
  return Array.isArray(rows)?rows:[];
}

// Connections are the commit record. After a process loss the old owner pipes
// are gone. Recreate only committed selections, never replay an unfinished B.
export class ManagedConnections {
  jobs = new Map();
  live = new Map();
  liveRows = new Map();
  pendingReleases = new Map();
  errors = new Map();
  counts = new Map();
  #inventories = new WeakMap();
  directories = [];
  updating = false;
  grantTasks = new Map();
  deferred = new Set();
  applied = new Map();
  restarted = new Set();
  constructor({dir,desktop,command,identity,changed,busy,hub}) {
    Object.assign(this,{dir,desktop,command,identity,changed,hub});
    this.busy=busy??(agent=>{
      const ref=this.live.get(agent)?.host_ref;
      // Unwatched sessions retain their last snapshot indefinitely. Let the
      // owner's drain and the adapter's stop veto decide if work is still live.
      return !!ref && [...hub.sessions.values()].some(s=>s.host===agent && s.hostRef===ref &&
        (s.flight || s.reopening || (s.running && s.controller && !s.controller.signal.aborted)));
    });
    desktop.socket?.once('close',()=>clearTimeout(this.monitor));
    const prefs=settings();
    // Migrate explicit legacy picker grants only, never development roots.
    const identities=new Set(),ids=new Set(),reservedPaths=[],saved=[];
    this.retriedDirectories=new WeakSet();
    this.legacyPins=new WeakSet();
    for(const item of pickerRecords(prefs)){
      if(typeof item?.workspace_id!=='string'||!/^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,255}$/.test(item.workspace_id)||
         typeof item.path!=='string'||!item.path)continue;
      // Validate syntax before reserving IDs. A malformed path must not
      // shadow a valid record. Parsing a saved UNC name never contacts it.
      const win=process.platform==='win32'||/^(?:[\\/]{2}|[a-z]:[\\/])/i.test(item.path);
      try { workspacePath(item.path,win); } catch { continue; }
      const entry=restoredDirectory(item,win);
      if(entry.identity!==undefined){
        if(!validDirectoryPin(entry)||identities.has(entry.identity)||ids.has(entry.workspace_id))continue;
        if(entry.identity!==item.identity)this.legacyPins.add(entry);
        identities.add(entry.identity);
        ids.add(entry.workspace_id);
        reservedPaths.push(entry.path);
      }
      saved.push(entry);
    }
    // An older per-agent copy must never claim an existing ID or adopt a
    // replacement at a pinned path, even when the pinned volume is offline.
    this.directories=saved.filter(entry=>{
      if(entry.identity)return true;
      if(ids.has(entry.workspace_id)||reservedPaths.some(path=>sameDirectoryPath(path,entry.path)))return false;
      ids.add(entry.workspace_id);
      reservedPaths.push(entry.path);
      return true;
    });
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
    const enabled = Object.entries(this.connections).some(([id,c])=>agentNames.has(id)&&c?.enabled===true);
    return {
      adapters:this.updates.snapshot(),
      showOnboarding: !settings().onboarding_completed && !enabled && !this.live.size,
      scanning: !!this.scanning, updating:this.updating,
      directories:this.directories.map(({workspace_id,path,offline})=>({id:workspace_id,path,offline})),
      installations: this.rows.map(r=>{
        const job = this.jobs.get(r.agent_id);
        const active = this.live.get(r.agent_id);
        const selected = this.connections[r.agent_id];
        return {id:r.installation_id, agent:r.agent_id, label:r.label, path:r.display_path,
          version:r.version, ignored:r.ignored, missing:r.presence!=='present',
          selected:selected?.installation_id===r.installation_id,
          ...(this.recovering && selected?.enabled && selected.installation_id===r.installation_id &&
            {restoring:true}),
          enabled:selected?.enabled===true && selected.installation_id===r.installation_id,
          connected:active?.installation_id===r.installation_id && active.state==='connected',
          counts:this.counts.get(r.installation_id),
          error:this.errors.get(r.installation_id),
          ...(job?.id===r.installation_id && {phase:job.controller?.signal.aborted?'cancelling':job.phase,percent:job.percent})};
      }),
    };
  }
  // Overlap the first automatic scan with Gateway startup. No rows are
  // persisted or exposed until the onboarding pane requests its first scan.
  primeOnboarding() {
    if (this.rows.length || this.initialScan || !this.snapshot().showOnboarding) return;
    this.initialScan = this.discover(false).catch(() => undefined);
  }
  async discover(manual) {
    const entries = this.rows.filter(r=>r.manual).map(r=>r.entry_path);
    return this.desktop.invoke(manual?'picker.installation':'discovery.scan',{entries});
  }
  async scan(manual=false) {
    if (this.scanning) throw problem('session_busy');
    this.scanning = true;
    this.changed();
    try {
      const initial = this.initialScan;
      this.initialScan = undefined;
      // A failed prefetch is retried by the ordinary visible action.
      const found = (!manual && initial ? await initial : undefined) ?? await this.discover(manual);
      if (manual && !found.length) throw problem('invalid_host_binary');
      const byId = new Map(this.rows.map(r=>[r.installation_id,r]));
      if (!manual) for (const r of this.rows) r.presence='missing';
      for (const r of found) {
        if (!agentNames.has(r.agent_id)) continue;
        const old = byId.get(r.installation_id);
        if (old && old.agent_id!==r.agent_id) throw problem('invalid_host_binary');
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
      this.initialScan=undefined;
      saveSettings({...settings(),onboarding_completed:true});
      return this.changed();
    }
    const row=this.rows.find(r=>r.installation_id===id);
    if (action==='workspace') return this.workspace(agent);
    if (action==='remove'&&typeof id==='string'&&id) return this.workspace(null,id);
    if (['enable','disable','remove-adapter','rollback'].includes(action)) {
      const name=agentNames.has(id)?id:row?.agent_id;
      const selection=this.connections[name];
      if (!agentNames.has(name) || !selection || (row && row.installation_id!==selection.installation_id))
        throw problem('invalid_request');
      if (this.jobs.has(name) || this.updates.jobs.has(name)) throw problem('session_busy');
      if (action==='rollback') return this.updates.rollback(name);
      const selected=this.rows.find(r=>r.agent_id===name && r.installation_id===selection.installation_id);
      if (action==='enable') {
        if (!selected || selected.ignored) throw problem('invalid_request');
        if (selection.enabled && this.live.has(name)) {
          if (this.live.get(name).state==='draining') await this.recoverExits([name]);
          if (this.live.get(name)?.state!=='connected') throw problem('session_busy');
          return this.refreshDirectories(name);
        }
        return this.switchTo(selected);
      }
      // Missing native installations can still be disabled or forgotten.
      return this.switchTo(selected??{agent_id:name,installation_id:selection.installation_id},
        {disable:true,remove:action==='remove-adapter'});
    }
    if (action==='sync'&&row&&this.live.get(row.agent_id)?.installation_id===id)
      return this.workspace(row.agent_id,null,true);
    if (!row || !agentNames.has(row.agent_id)) throw problem('invalid_request');
    const job=this.jobs.get(row.agent_id);
    if (action==='cancel' || action==='confirm') {
      if (!job?.controller || job.id!==id) throw problem('stale_generation');
      if (action==='cancel' && !job.controller.signal.aborted) {
        if (job.phase==='commit') throw problem('stale_generation');
        job.controller.abort();
        this.changed();
      }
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
    return this.switchTo(row,{offline:action==='offline'});
  }
  async recover() {
    if (this.recovering) return;
    this.recovering=true;
    let scans=Promise.resolve(),manifests=Promise.resolve();
    try {
      this.journal={};
      this.save('switches',this.journal);
      // Retry disconnected volumes once per startup, not once per agent.
      await this.refreshDirectories();
      // Registrations stay ordered. Process recovered inventories separately,
      // one at a time under the same two-start budget as foreground actions.
      for (const [agent,c] of Object.entries(this.connections)) {
        if (!agentNames.has(agent) || c?.enabled!==true) continue;
        // A concurrent update or revocation can finish while this agent is
        // queued. Re-read its selection before using the newly durable state.
        while (this.revoking || this.updates.jobs.has(agent))
          await (this.revoking || this.updates.jobs.get(agent)).promise;
        if (this.desktop.socket?.destroyed) break;
        if (c!==this.connections[agent] ||
            this.live.has(agent) || this.jobs.has(agent)) continue;
        const row=this.rows.find(r=>r.agent_id===agent && r.installation_id===c.installation_id);
        if (!row || row.ignored) continue;
        try { await this.switchTo(row,{recovering:true,deferInventory:true}); }
        catch { continue; }
        const slot=this.live.get(agent);
        if (!slot) continue;
        const current=()=>this.live.get(agent)===slot && !this.desktop.socket?.destroyed && !this.jobs.has(agent);
        // Serialize startup discovery separately from launches and inventory.
        // A foreground open can discover its own host before this reply arrives.
        let discoveryStarted=false;
        if (this.hub) manifests=manifests.then(async()=>{
          discoveryStarted=true;
          const needed=()=>current() && !this.hub.manifests.has(slot.host_ref);
          if (await this.refreshManifest(agent,needed) && current()) this.changed(true);
        });
        scans=scans.then(async()=>{
          if (!current()) return;
          try {
            await this.updates.runLimited(()=>current() && this.inventory(agent));
            // Only a cached or in-flight manifest can predate the native list.
            if (current() && (discoveryStarted || this.hub?.manifests.has(slot.host_ref)))
              this.hub?.invalidateHost?.(slot.host_ref);
          } catch {
            if (current()) this.counts.delete(slot.installation_id);
          }
          if (current()) this.changed();
        });
      }
    } finally {
      // The last registration can precede its first readable catalog. Do not
      // let an intermediate empty page look like a revoked installation.
      try { await Promise.all([scans,manifests]); }
      finally {
        this.recovering=false;
        this.scheduleMonitor();
        this.changed();
      }
    }
  }
  scheduleMonitor() {
    // Owner IPC reports child exits on host.status, without unsolicited events.
    // Use one unreferenced timer and one outstanding probe for the whole service.
    const retryable=d=>d.offline&&d.identity&&!this.retriedDirectories.has(d);
    if (!this.desktop.socket || this.desktop.socket.destroyed || this.recovering || this.monitor ||
        (!this.live.size && !this.pendingReleases.size && !this.directories.some(retryable))) return;
    this.monitor=setTimeout(async()=>{
      try {
        if(this.recovering||this.desktop.socket.destroyed)return;
        await this.recoverExits();
        if(this.desktop.socket.destroyed||this.recovering||this.directoryRefresh||this.updating||
           this.revoking||this.jobs.size||this.grantTasks.size||this.updates.jobs.size)return;
        // A timed-out lookup still owns its slot. Wait for it to settle before
        // spending the one automatic retry for this offline observation.
        const offline=directoryRetries(this.directories.filter(retryable));
        if(offline.length)await this.refreshDirectories(undefined,false,offline).catch(()=>{});
      }
      finally {
        this.monitor=undefined;
        this.scheduleMonitor();
      }
    },15000);
    this.monitor.unref();
  }
  // Control capabilities belong to a specific process. Drain old work before
  // re-registering the committed selections under a replacement owner.
  get ownerBusy() {
    return !!(this.recovering || this.revoking || this.updating || this.directoryRefresh ||
      this.jobs.size || this.grantTasks.size || this.updates.jobs.size);
  }
  resetAfterOwnerExit() {
    clearTimeout(this.monitor);
    this.monitor=undefined;
    for (const agent of this.live.keys()) this.retire(agent);
    this.pendingReleases.clear();
    this.restarted.clear();
    this.changed(true);
  }
  retire(agent) {
    this.live.delete(agent);
    this.liveRows.delete(agent);
    this.applied.delete(agent);
    this.deferred.delete(agent);
  }
  // A scan can replace the catalog row while the owner is releasing the
  // current generation. Rollback must still verify the entry it actually ran.
  rollbackSlot(agent,slot) {
    return {...slot,row:this.liveRows.get(agent)};
  }
  // Refresh only the committed installation. A late reply cannot replace a
  // newer generation or reset discovery for unrelated hosts.
  async refreshManifest(agent,needed=()=>true) {
    const slot=this.live.get(agent);
    if (!this.hub || slot?.state!=='connected' || !needed()) return;
    const ref=slot.host_ref;
    const result=await this.hub.call('host.describe',{},{host_refs:[ref]}).catch(()=>null);
    // A failed read cannot undo a committed restart or mask a switch failure.
    if (!result || this.live.get(agent)!==slot || !needed()) return;
    const manifest=result.hosts.find(h=>h.host_ref===ref);
    if (manifest) this.hub.manifests.set(ref,manifest);
    else this.hub.manifests.delete(ref);
    this.hub.failures=(this.hub.failures??[]).filter(f=>f.host_ref!==ref)
      .concat(result.failures.filter(f=>f.host_ref===ref));
    return true;
  }
  // A read can outlive route withdrawal. Keep the committed generation and
  // its bindings until the owner can resume it, without restarting the host.
  async resumeDrained(agent,slot) {
    const active=this.live.get(agent);
    if (!active || !sameSlot(active,slot)) throw problem('stale_generation');
    if (slot.state==='connected') {
      this.live.set(agent,slot);
      return true;
    }
    if (slot.state!=='draining') throw problem('recovery_required');
    this.live.set(agent,slot);
    let resumed;
    try {
      resumed=await this.command({op:'host.resume',agent_id:agent,...fence(slot)});
    } catch (e) {
      // A lost resume reply can leave the same generation already connected.
      // Re-read its state before deciding whether to send another resume.
      if (['wait_confirmation','release_pending','timeout','gateway_unavailable','disconnected'].includes(e.code))
        return false;
      throw e;
    }
    if (this.live.get(agent)!==slot || !sameSlot(resumed,slot) || resumed.state!=='connected')
      throw problem('stale_generation');
    this.live.set(agent,resumed);
    return true;
  }
  // Release only the generation observed by this owner. The committed
  // selection may still name a different installation.
  queueRelease(agent,slot,old) {
    const active=this.live.get(agent);
    if (active && !sameSlot(active,slot)) throw problem('stale_generation');
    const pending={slot,old};
    this.pendingReleases.set(agent,pending);
    if (active) this.retire(agent);
    return pending;
  }
  async finishRelease(agent,status) {
    const pending=this.pendingReleases.get(agent);
    if (!pending || this.live.has(agent)) throw problem('stale_generation');
    if (status.state!=='stopped') {
      if (pending.waitForStop || !sameSlot(status,pending.slot) ||
          (pending.slot.state==='releasing' && status.state!=='releasing')) throw problem('stale_generation');
      const result=await this.command({op:'host.unregister',agent_id:agent,...fence(pending.slot)});
      if (result.state!=='stopped') throw problem('release_pending');
    }
    this.pendingReleases.delete(agent);
    const id=pending.errorId??pending.slot.installation_id;
    if (this.errors.get(id)==='release_pending') this.errors.delete(id);
    return pending.old;
  }
  async restorePrevious(agent,old) {
    const previous=this.connections[agent];
    const current=this.rows.find(r=>r.agent_id===agent && r.installation_id===old.installation_id);
    const {row}=old;
    if (!previous?.enabled || previous.installation_id!==old.installation_id ||
        previous.generation!==old.generation || !current || current.ignored || !row)
      throw problem('recovery_required');
    const params={agent_id:agent,asset:this.updates.previous(agent,previous.adapter_version)};
    const asset=await this.updates.runLimited(()=>this.desktop.invoke('adapter.verify',params));
    if (asset.adapter_version!==previous.adapter_version) throw problem('invalid_package');
    const attempt={controller:new AbortController()};
    try {
      const restored=await this.updates.runLimited(()=>this.register(row,asset,attempt));
      previous.generation=restored.generation;
    } catch (error) {
      // A successful registration can be followed by a failed grant refresh.
      // Keep its exact fence for cleanup without scheduling a restore loop.
      if (attempt.registered) this.queueRelease(agent,attempt.registered);
      throw error;
    }
    this.save('connections',this.connections);
    this.errors.delete(row.installation_id);
  }
  async recoverExits(agents=[...this.live.keys(),...this.pendingReleases.keys()]) {
    for (const agent of agents) {
      let pending=this.pendingReleases.get(agent);
      const slot=pending?.slot??this.live.get(agent);
      const available=()=>slot && !this.revoking &&
        (pending ? this.pendingReleases.get(agent)===pending : this.live.get(agent)===slot) &&
        !this.jobs.has(agent) && !this.grantTasks.has(agent) && !this.updates.jobs.has(agent);
      if (this.desktop.socket?.destroyed) return;
      if (!available()) continue;
      let status;
      try { status=await this.command({op:'host.status',agent_id:agent}); }
      catch { continue; } // A timeout or a busy pipe does not prove process exit.
      if (!status || !available() ||
          (status.state!=='stopped' && (pending?.waitForStop || !sameSlot(status,slot)))) continue;
      const id=slot.installation_id;
      // An unregister whose reply was lost can still reach the irreversible
      // releasing phase. Only that exact generation may finish its release.
      if (!pending && slot.state==='draining' && status.state==='releasing') {
        pending=this.queueRelease(agent,status,this.rollbackSlot(agent,slot));
        this.changed(true);
      }
      if (pending || (slot.state==='draining' && ['draining','connected'].includes(status.state))) {
        this.jobs.set(agent,{id,phase:pending?'release':'resume'});
        try {
          if (pending) {
            const old=await this.finishRelease(agent,status);
            if (old) await this.restorePrevious(agent,old);
          } else {
            if (!await this.resumeDrained(agent,status)) continue;
            if (['session_busy','wait_confirmation','release_pending','recovery_required',
              'timeout','gateway_unavailable','disconnected'].includes(this.errors.get(id))) this.errors.delete(id);
          }
          await this.refreshManifest(agent);
        } catch {
          if (this.pendingReleases.has(agent)) continue;
          // A failed probe must not trigger repeated validation or retire
          // a newer generation.
          if (!pending && this.live.get(agent)===status) this.retire(agent);
          this.errors.set(pending?.old?.installation_id??id,'recovery_required');
        } finally {
          this.jobs.delete(agent);
        }
        if (this.live.get(agent)?.state==='connected' && this.applied.get(agent)!==this.directories)
          this.reconcile(agent).catch(()=>{});
        this.changed(true);
        continue;
      }
      if (!['stopped','recovery_required'].includes(status.state)) continue;
      const selected=this.connections[agent];
      const current=this.rows.find(r=>r.agent_id===agent && r.installation_id===id);
      const row=this.liveRows.get(agent);
      const restart=selected?.enabled===true && selected.installation_id===id &&
        selected.generation===slot.generation && current && !current.ignored && row &&
        !this.busy(agent) && !this.restarted.has(agent);
      this.retire(agent);
      this.errors.set(id,'recovery_required');
      this.changed(true);
      // One attempt per explicit activation. Never replay a prompt, a turn,
      // a failed grant update or a partially committed installation switch.
      if (!restart) continue;
      this.restarted.add(agent);
      await this.switchTo(row,{recovering:true,exited:slot}).catch(()=>{});
    }
  }
  grants(items=this.directories) {
    return items.filter(d=>d.identity&&!d.offline).map(({workspace_id,path})=>({
      workspace_id,path,read:[this.identity],write:[this.identity],create:[this.identity],
    }));
  }
  requireWorkspace(target) {
    if (target?.workspace_id && !this.grants().some(g=>g.workspace_id===target.workspace_id))
      throw problem('grant_denied');
  }
  async register(row,asset,job) {
    const {agent_id,installation_id}=row;
    if (!agentNames.has(agent_id) || typeof installation_id!=='string' ||
        !/^[a-z0-9-]{1,120}$/.test(installation_id)) throw problem('invalid_request');
    await this.refreshDirectories(agent_id,this.recovering);
    const signal=job?.controller.signal;
    if (signal?.aborted) throw problem('cancelled');
    // The launch permit and workspace refresh can both take time. Check the
    // original selection now, before rotating its token, with no further await
    // between discovery and dispatching host.register.
    const candidate=await this.revalidate(row,signal);
    if (signal?.aborted) throw problem('cancelled');
    const {kind,entry_path,package_root}=candidate;
    const snapshot=this.directories;
    const workspaces=this.grants(snapshot);
    // Compare canonical paths: Windows realpath may expand an 8.3 or differently-cased temp root.
    const hosts=resolve(realpathSync.native(this.dir),'hosts');
    const state_dir=resolve(hosts,installation_id);
    for (const path of [hosts,state_dir]) {
      if (lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink()) throw problem('invalid_request');
      mkdirSync(path,{recursive:true,mode:0o700});
      if (realpathSync.native(path)!==path) throw problem('invalid_request');
    }
    const token_file=resolve(state_dir,'access');
    const temporary=token_file+'.'+randomUUID();
    writeFileSync(temporary,secret(),{flag:'wx',mode:0o600});
    renameSync(temporary,token_file);
    const launch={schema_version:1,agent_id,installation_id,runtime_env:'native',state_dir,token_file,
      installation:{kind,entry_path,...(package_root && {package_root})}, listen:{host:ip,port:0},workspaces};
    if (job) job.touched=true;
    const status=await this.command({op:'host.register',agent_id,node:runtimeNode(),adapter:asset.adapter,launch},signal);
    const waiting=agent_id==='codex' && status.state==='waiting_for_desktop_exit';
    if ((!waiting && (status.state!=='connected' || status.grants_revision!==0)) ||
        status.installation_id!==installation_id ||
        !Number.isSafeInteger(status.generation) || status.generation<1 ||
        typeof status.host_ref!=='string' || !status.host_ref) throw problem('bad_ready');
    // A concurrent grant refresh can still fail after a successful register.
    if (job) job.registered=status;
    if (waiting) throw problem('external_locked');
    this.live.set(agent_id,status);
    this.liveRows.set(agent_id,candidate);
    this.applied.set(agent_id,snapshot);
    this.deferred.delete(agent_id);
    if (snapshot!==this.directories) await this.reconcile(agent_id);
    return this.live.get(agent_id);
  }
  async resolveAdapter(agent,job,{offline,recovering,exited},phase) {
    const {signal}=job.controller;
    const {updates}=this;
    const selected=this.connections[agent];
    const version=exited ? selected.adapter_version : updates.current(agent);
    if (selected && !version) throw problem('invalid_package');
    const repair=!recovering && !exited && updates.needsReceipt(agent);
    const params={agent_id:agent};
    const bundled=async()=>{
      const probe=await updates.runLimited(()=>this.desktop.invoke('adapter.verify',
        {agent_id:agent,bundled:true},{signal}),signal);
      if (signal.aborted) throw problem('cancelled');
      return updates.bundledInstall(agent,probe,params.asset);
    };
    let first,asset,bundle;
    if (!selected && !offline && !recovering) {
      // A background update check may still be waiting for the network.
      // Only a launcher reporting no packaged release can use that offer.
      bundle=await bundled();
      if (bundle) first=bundle;
      else if (updates.keys.length) {
        try { first=await updates.firstInstall(agent); }
        catch (e) { throw problem(e.message==='download_failed'?'download_failed':'invalid_index'); }
      }
    } else if (!offline && !recovering && !exited && updates.canMigrateArchitecture(agent)) {
      bundle=await bundled();
      if (!bundle) throw problem('invalid_package');
      first=bundle;
    } else if (repair) {
      if (!offline) first=await updates.repairReceipt(agent);
    } else {
      const pinned=exited ? updates.previous(agent,version) : updates.selectedAsset(agent);
      if (pinned) params.asset=pinned;
    }
    if (signal.aborted) throw problem('cancelled');
    if (first) params.asset=first.asset;
    if (!offline && !bundle) {
      try {
        asset=await updates.runLimited(()=>this.desktop.invoke('adapter.verify',params,{signal}),signal);
      } catch (e) {
        if (recovering || !['not_installed','invalid_package'].includes(e.code)) throw e;
        // A damaged cache can be repaired locally only at the same pin.
        // Never substitute the frozen ZIP for a newer or historical release.
        if (updates.isBuiltin(agent,version)) bundle=await bundled();
        if (bundle) params.asset=bundle.asset;
        else if (params.asset?.version.split('.').length!==6) throw e;
      }
    }
    if (!asset) {
      if (recovering || (!offline && !params.asset)) throw problem('not_installed');
      if (offline) {
        const picker=repair ? {...params,repair_receipt:true} : params;
        const picked=await this.desktop.invoke('picker.adapter',picker,{signal});
        if (signal.aborted) throw problem('cancelled');
        if (repair) first=await updates.repairReceipt(agent,{offline:true,index:picked?.index});
        else if (picked?.index && !params.asset) first=updates.offlineInstall(agent,picked.index,version);
        if (first) params.asset=first.asset;
      }
      phase(offline||bundle?'offline':'download');
      const install=bundle ? {...params,bundled:true,index_sha256:bundle.index_sha256} : {...params,offline};
      asset=await updates.runLimited(()=>this.desktop.invoke('adapter.install',install,{
        signal,progress:({received,total})=>{
          const percent=Math.floor(received*100/total);
          if (job.percent===percent) return;
          job.percent=percent;
          this.changed();
        },
      }),signal);
    }
    const expected=first?.asset?.version ?? version ?? params.asset?.version ?? updates.builtinVersion;
    if (!asset?.adapter || typeof asset.adapter_version!=='string' ||
        !validVersion.test(asset.adapter_version) || asset.adapter_version!==expected)
      throw problem('invalid_package');
    // A previous uninstall may have left an obsolete receipt on disk.
    if (!selected && !first) first={receipt:{builtin:expected}};
    return {asset,first};
  }
  async revalidate(row,signal) {
    // The caller holds a permit. Queuing a second one here can deadlock two starts.
    const candidates=await this.desktop.invoke('discovery.scan',{entries:[row.entry_path],only:true},{signal});
    const candidate=candidates.find(r=>sameInstallation(row,r));
    if (!candidate) throw problem('invalid_host_binary');
    // Use the freshly qualified package root, never one copied from settings.
    return candidate;
  }
  async switchTo(row,options={}) {
    const {recovering,exited,disable,remove}=options;
    const {agent_id:agent,installation_id:id}=row;
    if (!agentNames.has(agent)) throw problem('invalid_request');
    if (this.revoking || this.jobs.has(agent) || this.updates.jobs.has(agent)) throw problem('session_busy');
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
    let before,old,committed=false;
    try {
      phase('prepare');
      await this.grantTasks.get(agent)?.catch(()=>{});
      check();
      if (this.pendingReleases.has(agent)) {
        old=await this.finishRelease(agent,await send('status'));
        job.touched=!!old;
        check();
      }
      const prepared=disable ? undefined : await this.resolveAdapter(agent,job,options,phase);
      check();
      before=disable && !this.connections[agent]?.enabled && !this.live.has(agent)
        ? {state:'stopped'} : await send('status');
      check();
      if (before.state!=='stopped') {
        const active=this.live.get(agent);
        const selection=this.connections[agent];
        if (recovering && (!exited || before.state!=='recovery_required' || !sameSlot(exited,before)))
          throw problem('stale_generation');
        if ((active && !sameSlot(active,before)) ||
            (!active && (before.installation_id!==selection?.installation_id ||
              before.generation!==selection?.generation)))
          throw problem('stale_generation');
        if (active && ['connected','draining','releasing'].includes(before.state)) old=this.rollbackSlot(agent,before);
        // A stopped slot only needs the launch check. A busy session can
        // wait for confirmation without spending a permit on a stale scan.
        const verifyTarget=()=>this.updates.runLimited(()=>this.revalidate(row,signal),signal);
        const drain=async busyError=>{
          if (this.busy(agent)) throw problem(busyError);
          if (!disable) {
            await verifyTarget();
            check();
            if (this.busy(agent)) throw problem(busyError);
          }
          job.touched=true;
          await send('drain',before);
        };
        phase('drain');
        try {
          await drain('wait_confirmation');
        } catch(e) {
          if (e.code!=='wait_confirmation') throw e;
          if (recovering || disable) throw problem('session_busy');
          check();
          job.decision=Promise.withResolvers();
          phase('wait_confirmation');
          if (!await job.decision.promise) throw problem('cancelled');
          check();
          await drain('session_busy');
        }
        check();
        phase('settle');
        // A confirmed drain can itself wait on the owner. Until unregister,
        // the same generation can still be resumed if the target changed.
        if (job.decision) {
          await verifyTarget();
          check();
        }
        if (this.busy(agent)) throw problem('session_busy');
        phase('release');
        if ((await send('unregister',before)).state!=='stopped') throw problem('release_pending');
        this.retire(agent);
      }
      check();
      if (disable) {
        const next={...this.connections};
        const beforeVersion=next[agent].adapter_version;
        if (remove) delete next[agent];
        else next[agent]={...next[agent],enabled:false};
        phase('commit');
        this.save('connections',next);
        this.connections=next;
        committed=true;
        this.retire(agent);
        this.restarted.delete(agent);
        this.counts.delete(id);
        if (remove) return await this.updates.remove(agent,beforeVersion);
        return;
      }
      phase('start');
      const {asset,first}=prepared;
      const status=await this.updates.runLimited(()=>this.register(row,asset,job),signal);
      check();
      const next={...this.connections,[agent]:{enabled:true,installation_id:id,runtime_env:'native',
        adapter_id:agent,adapter_version:asset.adapter_version,generation:status.generation}};
      phase('commit');
      if (first) this.updates.select(agent,first);
      this.save('connections',next);
      this.connections=next;
      committed=true;
      if (!recovering) this.restarted.delete(agent);
      const fact=this.rows.find(r=>r.installation_id===id);
      Object.assign(fact,{qualification:'qualified',version:status.version,version_source:'adapter'});
      this.save('installations',this.rows);
      if (!options.deferInventory)
        await this.updates.runLimited(()=>this.inventory(agent)).catch(()=>this.counts.delete(id));
    } catch(error) {
      const {registered}=job;
      // Cancelling before commit is not a failed installation. A rollback
      // failure below still takes precedence over a user cancellation.
      if (!committed && signal.aborted) error=problem('cancelled');
      if (job.touched&&!committed) {
        let slot;
        try {
          if (registered) this.queueRelease(agent,registered,old);
          slot=await send('status');
          if (!registered && old && before?.host_ref && sameSlot(slot,before)) {
            if (slot.state==='releasing') {
              this.queueRelease(agent,slot,old);
              throw problem('release_pending');
            }
            await this.resumeDrained(agent,slot);
          } else {
            // A matching installation ID alone cannot identify an unacknowledged start.
            if (registered) await this.finishRelease(agent,slot);
            else if (slot.state!=='stopped') throw problem('stale_generation');
            this.retire(agent);
            if (old) await this.restorePrevious(agent,old);
          }
        } catch (cleanup) {
          const active=this.live.get(agent);
          if (!registered && old && before && active && sameSlot(active,before)) {
            // Keep the committed fence and bindings under observation. Until
            // status confirms the drain, neither resume nor unregister is safe.
            if (!slot || !sameSlot(slot,before) || slot.state==='recovery_required')
              this.live.set(agent,{...active,state:'draining'});
            else this.retire(agent);
          } else if (!registered && old && !active && slot?.state!=='stopped' && !this.pendingReleases.has(agent)) {
            // The previous host already stopped. A missing start reply gives
            // us no replacement fence. Wait for an empty slot before restoring.
            this.pendingReleases.set(agent,{slot:old,old,waitForStop:true});
          }
          const pending=this.pendingReleases.get(agent);
          if (pending && cleanup.code!=='stale_generation') {
            pending.errorId=id;
            error=problem('release_pending');
          } else error=problem('recovery_required');
        }
      }
      if (error.code!=='cancelled') {
        this.errors.set(id,error.code||'failed');
        if (!disable && !registered && (job.phase==='start'||error.code==='invalid_host_binary')) {
          const fact=this.rows.find(r=>r.installation_id===id);
          fact.qualification='failed';
          this.save('installations',this.rows);
        }
      }
      throw error;
    } finally {
      const deferred=committed && options.deferInventory;
      if ((recovering && !deferred) || (job.touched && !committed)) await this.refreshManifest(agent);
      this.jobs.delete(agent);
      if(this.live.get(agent)?.state==='connected' && this.applied.get(agent)!==this.directories)
        this.reconcile(agent).catch(()=>{});
      if (this.errors.get(id)!=='recovery_required') delete this.journal[agent];
      this.save('switches',this.journal);
      this.changed(true);
      this.scheduleMonitor();
    }
  }
  async inventory(agent){
    const slot=this.live.get(agent);
    if (!slot) throw problem('stale_generation');
    const pending=this.#inventories.get(slot);
    if (pending) return pending;
    const scan=this.#readInventory(agent,slot);
    this.#inventories.set(slot,scan);
    try { return await scan; }
    finally { this.#inventories.delete(slot); }
  }
  async #readInventory(agent,slot){
    const {roots}=await this.command({op:'host.inventory',agent_id:agent,...fence(slot)});
    if(!Array.isArray(roots)||roots.some(row=>!Number.isSafeInteger(row?.count)||row.count<0))
      throw problem('bad_ready');
    const entries=await inventoryDirectories(roots,this.directories);
    const current=this.live.get(agent);
    if(!current||!sameSlot(current,slot))throw problem('stale_generation');
    const unique=new Map();
    let sessions=0;
    for(const {pin,count} of entries){
      unique.set(pin.identity,pin);
      sessions+=count;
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
        !sameSlot(next,slot)||this.live.get(agent)!==slot)throw problem('bad_ready');
      this.live.set(agent,next);
      this.hub?.invalidateHost?.(next.host_ref);
      this.applied.set(agent,items);
      this.deferred.delete(agent);
    }catch(e){
      if (this.live.get(agent)!==slot) throw problem('stale_generation');
      if(e.code==='wait_confirmation' && !this.revoking && !this.withdrawsGrant(agent,this.directories)){
        this.deferred.add(agent);
        throw e;
      }
      this.retire(agent);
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
      while(this.live.get(agent)?.state==='connected' && (force||this.applied.get(agent)!==this.directories)){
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
  // Offline is a live observation, never a change to the durable permission.
  // Key observations by object so an older check cannot revive a removed pin.
  async availability(removeId,skipOffline=false,picked,targets=this.directories) {
    const changes=new Map();
    await Promise.all(targets.map(async d=>{
      if((removeId&&d.workspace_id===removeId)||(skipOffline&&d.offline))return;
      let pin;
      try{
        // Only the native picker can confirm a previously unpinned share.
        // The history resolver also checks local junctions before following them.
        const selected=picked&&(picked.path===d.path||(!d.identity&&sameDirectoryPath(d.path,picked.path)));
        pin=selected?picked:await pickedDirectory(d.path,d.identity?undefined:{inventory:[]});
      }catch{ /* Keep the saved identity until this exact directory returns. */ }
      if(!d.identity){
        if(pin)changes.set(d,{...pin,workspace_id:d.workspace_id});
        return;
      }
      const available=pin?.identity===d.identity&&sameDirectoryPath(d.path,pin.path);
      if(available&&d.offline){
        const {workspace_id,path,identity}=d;
        changes.set(d,{workspace_id,path,identity});
      }else if(!available&&!d.offline)changes.set(d,{...d,offline:true});
    }));
    return changes;
  }
  observedDirectories(changes) {
    // Rebase after I/O. Reserve all pinned identities before considering
    // legacy aliases, including pins committed by a concurrent picker.
    if(!changes.size)return [...this.directories];
    const owners=new Map();
    for(const d of this.directories)if(d.identity)owners.set(d.identity,d);
    for(const d of this.directories){
      const pin=changes.get(d);
      if(!d.identity&&pin&&!owners.has(pin.identity)&&sameDirectoryPath(d.path,pin.path))
        owners.set(pin.identity,d);
    }
    const items=[];
    for(const d of this.directories){
      const pin=changes.get(d);
      if(!d.identity&&pin){
        const owner=owners.get(pin.identity);
        if(owner&&owner!==d)continue;
        if(!owner){
          items.push(d); // A redirected legacy path stays offline.
          continue;
        }
      }
      items.push(pin??d);
    }
    return items;
  }
  async refreshDirectories(agent,skipOffline=false,retry) {
    const current=this.directoryRefresh;
    if(current){
      if(retry)return;
      // A registration needs a full check even if a monitor pass is in flight.
      if(!current.retry&&(!current.skipOffline||skipOffline))
        return this.waitForGrants(agent,await current.promise);
      await current.promise.catch(()=>{});
      return this.refreshDirectories(agent,skipOffline);
    }
    const refresh=async()=>{
      const changes=await this.availability(undefined,skipOffline,undefined,retry);
      if(retry&&(this.desktop.socket?.destroyed||this.revoking||this.updating||this.recovering||this.jobs.size))return;
      if(retry)for(const d of retry)this.retriedDirectories.add(d);
      if(!changes.size)return;
      const previous=this.directories,items=this.observedDirectories(changes);
      if(items.length===previous.length&&items.every((d,i)=>d===previous[i]))return;
      const accepted=new Set(items);
      const pins=new Map();
      for(const [d,pin] of changes){
        if((!d.identity||this.legacyPins.has(d))&&accepted.has(pin))pins.set(d.workspace_id,pin);
      }
      if(pins.size){
        // Persist the first verified local identity even if no settings edit
        // follows. Leave missing records and unrelated preferences untouched.
        const prefs=settings();
        let dirty=migrateDirectoryPins(prefs,[...pins.values()]);
        for(const item of pickerRecords(prefs)){
          const pin=pins.get(item?.workspace_id);
          if(!pin||item.identity!==undefined||!sameDirectoryPath(restoredDirectory(item).path,pin.path))continue;
          item.identity=pin.identity;
          dirty=true;
        }
        if(dirty)saveSettings(prefs);
      }
      this.directories=items;
      this.changed(true);
      return this.startGrantUpdates(agent,true);
    };
    // Share the observation and dispatch once. Each caller waits on its own
    // host outside the shared refresh, even when another host started it.
    this.directoryRefresh={retry,skipOffline,promise:refresh()};
    let updates;
    try{updates=await this.directoryRefresh.promise;}
    finally{this.directoryRefresh=undefined;}
    return this.waitForGrants(agent,updates);
  }
  withdrawsGrant(agent,items) {
    const active=new Map(items.filter(d=>!d.offline).map(d=>[d.workspace_id,d.identity]));
    return this.applied.get(agent)?.some(old=>!old.offline&&active.get(old.workspace_id)!==old.identity);
  }
  startGrantUpdates(agent,changed) {
    const updates=new Map();
    for(const h of this.live.keys()){
      if(h!==agent && this.jobs.has(h))continue;
      if(!changed&&agent&&h!==agent)continue;
      const slot=this.live.get(h);
      const withdrawing=this.withdrawsGrant(h,this.directories);
      if(slot.state==='draining'){
        // A drained route still has its old snapshot. Release it before
        // restoring a selection whose access was revoked in the meantime.
        if(withdrawing){
          const old=this.rollbackSlot(h,slot);
          this.pendingReleases.set(h,{slot,old});
          this.retire(h);
        }
        continue;
      }
      if(!withdrawing && h==='pi' && this.busy(h)){
        this.deferred.add(h);
        updates.set(h,null); // Only a caller targeting Pi needs confirmation.
        continue;
      }
      const task=this.reconcile(h,!changed);
      updates.set(h,task);
      if(agent&&agent!==h)task.catch(()=>{}); // failure is published against the affected installation
    }
    return updates;
  }
  async waitForGrants(agent,updates) {
    if(agent){
      // A fresh lookup may see no change while the previous revision is in flight.
      const task=updates ? updates.get(agent) : this.grantTasks.get(agent);
      if(task===null)throw problem('wait_confirmation');
      return task;
    }
    if(!updates)return;
    const failed=(await Promise.allSettled(updates.values())).find(r=>r.status==='rejected');
    if(failed)throw failed.reason;
  }
  async workspace(agent,removeId,sync=false,remote) {
    if (this.revoking || (removeId && (this.jobs.size || this.updating)) ||
        (agent ? this.jobs.has(agent) : this.updating)) throw problem('session_busy');
    if (agent&&this.live.get(agent)?.state!=='connected') throw problem('invalid_request');
    if(agent)this.jobs.set(agent,{id:this.live.get(agent).installation_id,phase:sync?'sync':'workspace'});
    else this.updating=true;
    if (removeId) this.revoking=Promise.withResolvers();
    this.changed();
    try{
      const roots=removeId?[]:sync?await this.inventory(agent):
        [await pickedDirectory(remote ? remote.path : (await this.desktop.invoke('picker.workspace')).path)];
      const changes=await this.availability(removeId,false,sync?undefined:roots[0]);
      // Rebase after the potentially slow inventory/picker and volume checks.
      // No await between reading and persisting concurrent imports.
      remote?.verify();
      const previous=this.directories;
      let items=this.observedDirectories(changes),workspaceId;
      if(removeId){
        if(!items.some(d=>d.workspace_id===removeId))throw problem('invalid_request');
        items=items.filter(d=>d.workspace_id!==removeId);
      }
      for(const pin of roots){
        let entry=items.find(d=>d.identity===pin.identity);
        const existing=items.find(d=>sameDirectoryPath(d.path,pin.path));
        // History cannot replace a pinned directory or revive a stale grant.
        if(sync){
          if(entry&&!entry.offline)workspaceId=entry.workspace_id;
          if(entry||existing||pin.path.startsWith('\\\\'))continue;
        }
        if(remote && existing && existing!==entry) throw problem('workspace_unavailable');
        if(existing&&existing!==entry)items=items.filter(d=>d!==existing);
        // A gateway generation retains its ID-to-root bindings even after
        // withdrawal. Moving the same folder needs a fresh binding too.
        if(entry?.offline&&entry.path!==pin.path){
          items=items.filter(d=>d!==entry);
          entry=undefined;
        }
        if(!entry){
          entry={...pin,workspace_id:randomUUID()};
          items.push(entry);
        }else if(entry.offline)items[items.indexOf(entry)]={...pin,workspace_id:entry.workspace_id};
        workspaceId=entry.workspace_id;
      }
      const changed=items.length!==previous.length||items.some((item,i)=>previous[i]!==item);
      if(changed){
        this.persist(items);
        if(previous.some(d=>!d.offline&&!items.includes(d)))this.changed(true);
      }
      await this.waitForGrants(agent,this.startGrantUpdates(agent,changed));
      return {workspaceId};
    }finally{
      if(agent){
        this.jobs.delete(agent);
        if(!this.deferred.has(agent)&&this.live.has(agent)&&this.applied.get(agent)!==this.directories)this.reconcile(agent).catch(()=>{});
      }else this.updating=false;
      if(removeId){
        this.revoking.resolve();
        this.revoking=undefined;
      }
      this.changed(true);
    }
  }
}
