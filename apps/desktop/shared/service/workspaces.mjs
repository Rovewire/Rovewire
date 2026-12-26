import {homedir} from 'node:os';
import {layout} from './layout.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicJson } from './layout.mjs';
import { gateway, packages, piDist, root, settingsFile as registry, development } from './paths.mjs';


const load = (host, module) => import(pathToFileURL(resolve(packages,host,'dist',module+'.js')));
const invalid = () => Object.assign(Error('工作目录不可用，请检查路径和授权范围'), {code:'workspace_unavailable'});
export function settings() {
  if (!existsSync(registry)) {
    const defaults = {schema_version:1, onboarding_completed:false, roots:[], scopes:{}};
    saveSettings(defaults);
    return defaults;
  }
  const value = JSON.parse(readFileSync(registry,'utf8'));
  if ((value.schema_version !== 1 && !(development && value.schema_version === undefined)) ||
      !Array.isArray(value.roots) || !value.scopes || typeof value.scopes !== 'object')
    throw Object.assign(Error(), {code:'invalid_settings'});
  return value;
}
export function updateSettings(input, hosts) {
  const value = settings();
  if (input.path !== undefined) {
    const path = input.path;
    if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path) || path.length > 4096) throw invalid();
    if (!existsSync(path)) {
      if (!input.create || !basename(path)) throw invalid();
      mkdirSync(path);
    }
    const real = realpathSync(path);
    if (dirname(real)===real || !statSync(real).isDirectory()) throw invalid();
    if (!value.roots.includes(real)) value.roots.push(real);
  } else {
    if (!hosts.includes(input.host) || !['existing','all'].includes(input.scope)) throw invalid();
    value.scopes[input.host] = input.scope;
  }
  return value;
}
export function saveSettings(value) {
  atomicJson(registry, {...value, schema_version:1});
}
export function planMounts(executable, roots, installations) {
  const result=JSON.parse(execFileSync(executable,['workspace-plan'],{
    input:JSON.stringify({roots,installations}),encoding:'utf8',windowsHide:true,
    timeout:15000,maxBuffer:4*1024*1024,stdio:['pipe','pipe','pipe']
  }));
  for(const mounts of Object.values(result)){
    // Windows Gateway returns extended-length paths, including UNC shares.
    for (const mount of mounts) mount.root = realpathSync.native(mount.root);
  }
  return result;
}

export async function discover(host, config, identity) {
  if(host==='codex'){
    const {qualify,discover}=await load(host,'index');
    const {discoverRoots}=await load(host,'projects');
    const install=await qualify(discover(config.exe),config.home,config.state,config.verified_writer);
    return discoverRoots({...install,sharedEndpoint:config.shared_endpoint});
  }
  if(host==='claude-code'||host==='antigravity'){
    const {claudeHistory,antigravityHistory}=await load(host,'native-history');
    if(host==='claude-code')return claudeHistory(config.home).map(s=>s.cwd);
    const {qualify}=await load(host,'installation');
    const install=qualify({home:config.home,state:config.state,exe:config.exe,port:17868,
      token_file:join(root,host+'-auth'),host:host+':local',workspaces:localGrants([{id:'local',root:config.workspace}],identity)},host);
    return (await antigravityHistory(install)).map(s=>s.cwd);
  }
  if(host==='dsh')return [];
  const {loadSessionManager}=await load('pi','pi/discovery');
  const manager=await loadSessionManager(join(piDist,'index.js'));
  return (await manager.listAll(join(root,'sessions'))).map(s=>s.cwd);
}

export const localGrants=(mounts,peer)=>Object.fromEntries(mounts.map(({id,root})=>[id,{root,read:[peer],write:[peer],create:[peer]}]));
export const mounts={};
export const scopes={};
export async function prepareMounts(labels,configFor,identity,preferences=settings(),onUnavailable){
  // A disconnected drive or unavailable plugin should not block unrelated hosts.
  const roots=preferences.roots.filter(path=>{
    try { return statSync(path).isDirectory(); } catch { return false; }
  });
  const plan={};
  for(const [host,label] of Object.entries(labels)){
    try {
      const config=configFor(host);
      const scope=preferences.scopes[host]??'existing';
      const item={
        primary:config.workspace,
        primary_id:label.isolated?'local':host==='dsh'?'dsh-local':'local-pi',
        excluded:label.isolated?[config.home,config.state]:[],
        scope,
        discovered:scope==='all'?[...new Set(await discover(host,config,identity))]:[]
      };
      Object.assign(plan,planMounts(gateway,roots,{[host]:item}));
    } catch {
      if(!onUnavailable) throw invalid();
      onUnavailable(host);
    }
  }
  if(!onUnavailable && roots.length!==preferences.roots.length) throw invalid();
  return plan;
}

// Managed desktop directories are shared by every installation. A persisted
// grant must never follow a replaced junction or an unplugged volume.
export function directory(input) {
  if(typeof input!=='string'||/[\0-\x1f]/.test(input)||input.length>4096)throw invalid();
  let path=input;
  if(process.platform==='win32'){
    path=input.replaceAll('/','\\').replace(/^\\\\\?\\UNC\\/i,'\\\\')
      .replace(/^\\\\\?\\(?=[a-z]:\\)/i,'')
      .replace(/^(?:\\\\wsl\.localhost\\[^\\]+)?\\mnt\\([a-z])\\/i,'$1:\\');
    if(!/^(?:[a-z]:\\|\\\\wsl\.localhost\\[^\\]+\\)/i.test(path)||
      path.slice(3).split('\\').some(v=>v==='..'||v==='.'||/[<>:"|?*]|[. ]$/.test(v)))throw invalid();
  }
  if(!isAbsolute(path)||path.startsWith('//'))throw invalid();
  path=realpathSync.native(path);
  if(process.platform==='win32'&&!/^(?:[a-z]:\\|\\\\wsl\.localhost\\[^\\]+\\)/i.test(path))throw invalid();
  const tail=path.replace(/^\\\\wsl\.localhost\\[^\\]+/i,'').replaceAll('\\','/');
  const home=layout.nativeHome||homedir();
  const inside=(a,b)=>{const rel=relative(a,b);return !isAbsolute(rel)&&!/^\.\.(?:[\\/]|$)/.test(rel)};
  const protectedRoots=[process.env.SystemRoot,process.env.ProgramFiles,process.env['ProgramFiles(x86)'],
    process.env.ProgramData,process.env.LOCALAPPDATA,process.env.CODEX_HOME,process.env.DSH_HOME,
    process.env.CLAUDE_CONFIG_DIR,process.env.PI_CODING_AGENT_DIR].filter(Boolean);
  if(dirname(path)===path||inside(path,home)||protectedRoots.some(root=>inside(root,path)||inside(path,root))||
     /^\/(?:$|home(?:\/[^/]+)?$|(?:root|bin|boot|dev|etc|lib\d*|proc|run|sbin|sys|usr|var|System|Library)(?:\/|$))/i.test(tail)||
     /(?:^|\/)\.(?:codex|claude|dsh|pi|gemini|antigravity)(?:\/|$)/i.test(tail))throw invalid();
  const st=statSync(path,{bigint:true});
  if(!st.isDirectory()||!st.ino)throw invalid();
  return {path,identity:directoryIdentity(path,st)};
}

export function directoryIdentity(path,st) {
  const distro=path.match(/^\\\\wsl\.localhost\\([^\\]+)/i)?.[1]?.toLowerCase()??'';
  return JSON.stringify([distro,String(st.dev),String(st.ino),String(st.birthtimeNs)]);
}
