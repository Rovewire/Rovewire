import {homedir} from 'node:os';
import {layout} from './layout.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, lstatSync, readlinkSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, win32, posix } from 'node:path';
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
    const path = windows ? workspacePath(input.path) : input.path;
    if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path) || path.length > 4096) throw invalid();
    // Network grants require the native picker, never a development request.
    if (path.startsWith('\\\\')||path.startsWith('//')) throw invalid();
    if (windows) localCandidate(path);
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
  if(host!=='pi')return [];
  const {loadSessionManager}=await load('pi','pi/discovery');
  const manager=await loadSessionManager(join(piDist,'index.js'));
  return (await manager.listAll(join(root,'sessions'))).map(s=>s.cwd);
}

export const localGrants=(mounts,peer)=>Object.fromEntries(mounts.map(({id,root})=>[id,{root,read:[peer],write:[peer],create:[peer]}]));
export const mounts={};
export const scopes={};
export async function prepareMounts(labels,configFor,identity,preferences=settings(),onUnavailable){
  // A disconnected drive or unavailable plugin should not block unrelated hosts.
  const roots=preferences.roots.map(localHistoryPath).filter(path=>{
    try { return path && statSync(path).isDirectory(); } catch { return false; }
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
        discovered:scope==='all'?[...new Set(await discover(host,config,identity))].map(localHistoryPath).filter(Boolean):[]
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

const windows=process.platform==='win32';
const wslShare=/^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\/i;
const ordinaryPath=input=>input.replaceAll('/','\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'')
  .replace(/^\\\\\?\\UNC\\/i,'\\\\');
const comparablePath=path=>ordinaryPath(path).replace(wslShare,'\\\\wsl.localhost\\$1\\');
const unsafePart=part=>!part || /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part);

// Parse before doing any I/O. In particular, never let path.resolve collapse a
// traversal, a missing share name or a device prefix into an acceptable path.
export function workspacePath(input,win=windows) {
  if(typeof input!=='string'||/[\0-\x1f\x7f]/.test(input)||input.length>4096)throw invalid();
  if(!win){
    if(!posix.isAbsolute(input)||input.startsWith('//'))throw invalid();
    return input;
  }
  let path=ordinaryPath(input).replace(/\\$/,'');
  if(path.startsWith('\\\\')){
    const parts=path.slice(2).split('\\');
    const [server,share]=parts;
    if(parts.length<3||parts.some(unsafePart)||/[\s@]/.test(server)||/^(?:pipe|ipc\$)$/i.test(share))
      throw invalid();
    if(!wslShare.test(path))return path;
    const tail=path.replace(wslShare,'\\');
    if(!/^\\mnt\\[a-z](?:\\|$)/i.test(tail))return path;
    path=tail;
  }
  path=path.replace(/^\\mnt\\([a-z])\\/i,'$1:\\');
  if(!/^[a-z]:\\/i.test(path)||path.slice(3).split('\\').some(unsafePart))throw invalid();
  return path;
}

export function sameDirectoryPath(a,b,win=windows) {
  if(typeof a!=='string'||typeof b!=='string')return false;
  if(!win)return a===b;
  const left=comparablePath(a),right=comparablePath(b);
  // Distro names are case insensitive. Linux filenames need not be.
  if(wslShare.test(left)&&wslShare.test(right)&&left.replace(wslShare,'')!==right.replace(wslShare,''))return false;
  return win32.relative(left,right)==='';
}

const profileKeys=['SystemRoot','ProgramFiles','ProgramFiles(x86)','ProgramData','LOCALAPPDATA',
  'CODEX_HOME','DSH_HOME','CLAUDE_CONFIG_DIR','PI_CODING_AGENT_DIR','ZCODE_STORAGE_DIR','KIMI_CODE_HOME',
  'OPENCODE_CONFIG_DIR','KILO_CONFIG_DIR','COPILOT_HOME','HERMES_HOME','MINIMAX_HOME','MINIMAX_DATA_DIR',
  'CLINE_DIR','CLINE_CONFIG_DIR','QODER_CONFIG_DIR','QODERCN_CONFIG_DIR','CURSOR_CONFIG_DIR'];

function protect(path,{win=windows,home=layout.nativeHome||homedir(),env=process.env}={}) {
  const paths=win?win32:posix;
  const inside=(a,b)=>{
    const rel=win?win32.relative(comparablePath(a),comparablePath(b)):posix.relative(a,b);
    return !paths.isAbsolute(rel)&&!/^\.\.(?:[\\/]|$)/.test(rel);
  };
  const roots=profileKeys.map(key=>env[key]).filter(p=>p&&paths.isAbsolute(p));
  if(paths.isAbsolute(env.ZCODE_DATA_BASE_DIR??''))roots.push(paths.join(env.ZCODE_DATA_BASE_DIR,'.zcode'));
  for(const name of ['opencode','kilo']){
    roots.push(paths.join(home,'.local','share',name),paths.join(home,'.config',name));
    for(const base of [env.XDG_DATA_HOME,env.XDG_CONFIG_HOME])
      if(paths.isAbsolute(base??''))roots.push(paths.join(base,name));
  }
  const tail=path.replace(wslShare,'\\').replaceAll('\\','/');
  if(paths.dirname(path)===path||inside(path,home)||roots.some(root=>inside(root,path)||inside(path,root))||
     /^\/(?:$|home(?:\/[^/]+)?$|(?:root|bin|boot|dev|etc|lib\d*|proc|run|sbin|sys|usr|var|System|Library)(?:\/|$))/i.test(tail)||
     /(?:^|\/)\.(?:codex|claude|dsh|pi|gemini|antigravity|zcode|kimi-code|kimi|opencode|copilot|hermes|minimax(?:-[a-z0-9][a-z0-9._-]{0,63})?|cline|kilo|qoder|qoder-?cn|cursor)(?:\/|$)/i.test(tail))throw invalid();
  return path;
}

function resolvedDirectory(path,real,win) {
  const volume = value=>value.startsWith('\\\\')?win32.parse(comparablePath(value)).root.toLowerCase():'';
  if(win&&volume(path)!==volume(real))throw invalid();
  return real;
}

function pin(path,st) {
  if(!st.isDirectory()||!st.ino)throw invalid();
  // Keep the original distro and drive keys. Two SMB shares can report the
  // same device and file numbers, even on the same server.
  const volume=path.match(wslShare)?.[1].toLowerCase()??
    (path.startsWith('\\\\')?win32.parse(path).root.toLowerCase():'');
  return {path,identity:JSON.stringify([volume,String(st.dev),String(st.ino),String(st.birthtimeNs)])};
}

// A history entry is not an authorization to visit a network share. Inspect
// junctions one component at a time so a local alias cannot bypass that rule.
function localCandidate(path,links=0) {
  if(path.startsWith('\\\\')||links>32)throw invalid();
  const parts=path.slice(3).split('\\');
  let current=path.slice(0,3);
  for(const [i,part] of parts.entries()){
    current=win32.join(current,part);
    if(!lstatSync(current,{throwIfNoEntry:false})?.isSymbolicLink())continue;
    const target=readlinkSync(current);
    const next=win32.resolve(win32.dirname(current),target,...parts.slice(i+1));
    return localCandidate(workspacePath(next,true),links+1);
  }
  return path;
}

function localHistoryPath(input) {
  try {
    const path=workspacePath(input);
    return windows?localCandidate(path):path;
  }catch{return undefined;}
}

export function directory(input,options={}) {
  const {win=windows,resolvePath=realpathSync.native,statPath=statSync,inventory}=options;
  let path=protect(workspacePath(input,win),options);
  if(win&&inventory){
    const match=inventory.find(d=>sameDirectoryPath(d.path,path,true));
    if(match){
      if(match.offline)throw invalid();
      return {path:match.path,identity:match.identity};
    }
    path=localCandidate(path);
  }
  const real=resolvedDirectory(path,protect(workspacePath(resolvePath(path),win),options),win);
  if(inventory&&real.startsWith('\\\\'))throw invalid();
  return pin(real,statPath(real,{bigint:true}));
}

// The OS can keep a disconnected drive lookup pending well beyond a launch.
// Share that lookup until it settles, even if the caller has timed out.
const pendingPaths=new Map();
export async function pickedDirectory(input,options={}) {
  try {
    const {win=windows,resolvePath=realpath,statPath=stat}=options;
    if(!win)return directory(input,options);
    const path=protect(workspacePath(input,win),options);
    let pending=pendingPaths.get(path);
    if(!pending){
      let timer;
      const lookup=Promise.resolve(resolvePath(path)).then(async result=>{
        const real=resolvedDirectory(path,protect(workspacePath(result,win),options),win);
        return pin(real,await statPath(real,{bigint:true}));
      }).finally(()=>{
        pendingPaths.delete(path);
        clearTimeout(timer);
      });
      pending=Promise.race([lookup,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(invalid()),5000);
      })]);
      pendingPaths.set(path,pending);
    }
    return await pending;
  }catch{throw invalid();}
}
