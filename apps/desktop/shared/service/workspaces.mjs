import {homedir} from 'node:os';
import {layout} from './layout.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, lstatSync, readlinkSync } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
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
    if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path) || path.length > (windows ? 32760 : 4096)) throw invalid();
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
  // Managed installations restore only picker grants. Do not visit development roots.
  if(!Object.keys(labels).length)return {};
  // A disconnected drive or unavailable plugin should not block unrelated hosts.
  const roots=await readHistory(preferences.roots,localHistoryPath);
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
        discovered:scope==='all'?await readHistory([...new Set(await discover(host,config,identity))],localHistoryPath):[]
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
const unsafePart=part=>!part || part.length>255 || /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part);

// Parse before doing any I/O. In particular, never let path.resolve collapse a
// traversal, a missing share name or a device prefix into an acceptable path.
export function workspacePath(input,win=windows) {
  if(typeof input!=='string'||/[\0-\x1f\x7f]/.test(input)||input.length>(win ? 32760 : 4096))throw invalid();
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

// Windows can synthesize WSL directory birth times from mutable metadata.
// Keep the volume and file ID, and bind them to the case-sensitive Linux path.
function wslIdentity(path,share,dev,ino) {
  const tail='/'+path.slice(share[0].length).replaceAll('\\','/');
  return JSON.stringify([share[1].toLowerCase(),String(dev),String(ino),tail]);
}

// A malformed pin is neither a legacy picker record nor permission to probe
// a share. Verify its shape and volume before any asynchronous filesystem work.
export function validDirectoryPin({path,identity}) {
  if (typeof identity!=='string') return false;
  let tuple;
  try { tuple=JSON.parse(identity); } catch { return false; }
  if (!Array.isArray(tuple)||tuple.length!==4) return false;
  const [volume,dev,ino,stamp]=tuple;
  const integer=n=>typeof n==='string' && /^(?:0|-?[1-9]\d*)$/.test(n);
  if (!integer(dev)||!integer(ino)||ino==='0') return false;
  const wsl=path.match(wslShare);
  if(wsl)return identity===wslIdentity(path,wsl,dev,ino);
  const share=path.startsWith('\\\\')?win32.parse(path).root.toLowerCase():'';
  return volume===share && integer(stamp);
}

function pin(path,st) {
  if(!st.isDirectory()||!st.ino)throw invalid();
  const share=path.match(wslShare);
  if(share){
    if(st.dev==null)throw invalid();
    return {path,identity:wslIdentity(path,share,st.dev,st.ino)};
  }
  // Two SMB shares can report the same device and file numbers.
  const volume=path.startsWith('\\\\')?win32.parse(path).root.toLowerCase():'';
  return {path,identity:JSON.stringify([volume,String(st.dev),String(st.ino),String(st.birthtimeNs)])};
}

export function restoredDirectory(item,win=windows) {
  let {path,identity}=item;
  try{
    path=workspacePath(path,win);
    const share=win&&path.match(wslShare);
    if(share&&typeof identity==='string'){
      // Upgrade only the old tuple, using its saved IDs, never the current
      // occupant's. The usual path and pin check must still succeed before use.
      const old=JSON.parse(identity);
      if(Array.isArray(old)&&old.length===4&&old[0]===share[1].toLowerCase()&&
         old.slice(1).every(n=>typeof n==='string'&&/^-?\d+$/.test(n)))
        identity=wslIdentity(path,share,old[1],old[2]);
    }
  }catch{ /* An invalid saved binding stays offline. */ }
  return {...item,path,identity,offline:true};
}

// Rewrite only confirmed records that still match the original saved binding.
// Other preferences and unavailable grants must survive a concurrent edit.
export function migrateDirectoryPins(prefs,verified,win=windows) {
  const pins=new Map(verified.map(d=>[d.workspace_id,d]));
  let changed=false;
  for(const item of prefs.directories??Object.values(prefs.grants??{}).flat()){
    const current=pins.get(item?.workspace_id);
    if(!current||current.offline||!item.identity||item.identity===current.identity)continue;
    const saved=restoredDirectory(item,win);
    if(saved.identity!==current.identity||!sameDirectoryPath(saved.path,current.path,win))continue;
    item.identity=current.identity;
    changed=true;
  }
  return changed;
}

// Inspect junctions one component at a time. Restart from the drive root on
// each link so a local history entry cannot cause a lookup on an unknown share.
function* components(path) {
  for(let links=0;links<=32;links++){
    if(path.startsWith('\\\\'))throw invalid();
    const parts=path.slice(3).split('\\');
    let current=path.slice(0,3),target;
    for(const [i,part] of parts.entries()){
      current=win32.join(current,part);
      target=yield current;
      if(target===undefined)continue;
      path=workspacePath(win32.resolve(win32.dirname(current),target,...parts.slice(i+1)),true);
      break;
    }
    if(target===undefined)return path;
  }
  throw invalid();
}

// The development settings API also accepts paths that have yet to be created.
function localCandidate(path) {
  const walk=components(path);
  let step=walk.next();
  while(!step.done){
    const link=lstatSync(step.value,{throwIfNoEntry:false})?.isSymbolicLink();
    step=walk.next(link?readlinkSync(step.value):undefined);
  }
  return step.value;
}

async function localHistoryCandidate(path,check,{lstatPath=lstat,readlinkPath=readlink}={}) {
  const walk=components(path);
  let step=walk.next();
  while(!step.done){
    const link=(await lstatPath(step.value)).isSymbolicLink();
    check();
    step=walk.next(link?await readlinkPath(step.value):undefined);
    if(link)check();
  }
  return step.value;
}

function inventoryGrant(path,inventory) {
  const match=inventory.find(d=>sameDirectoryPath(d.path,path,true));
  if(match){
    if(match.offline||!match.identity)throw invalid();
    return {path:match.path,identity:match.identity};
  }
  if(path.startsWith('\\\\'))throw invalid();
}

export function directory(input,options={}) {
  const {win=windows,resolvePath=realpathSync.native,statPath=statSync,inventory}=options;
  let path=protect(workspacePath(input,win),options);
  if(win&&inventory){
    const grant=inventoryGrant(path,inventory);
    if(grant)return grant;
    path=localCandidate(path);
  }
  const real=resolvedDirectory(path,protect(workspacePath(resolvePath(path),win),options),win);
  if(inventory&&real.startsWith('\\\\'))throw invalid();
  return pin(real,statPath(real,{bigint:true}));
}

// Timeouts cannot cancel native filesystem requests. Keep their slots and
// shared promises until the OS returns, but discard expired work still in line.
const lookupTimeout=5000,lookupLimit=3;
const pendingPaths=new Map(),grantsWaiting=new Set(),historyWaiting=new Set();
let running=0,readingHistory=0;
function dispatch() {
  while(running<lookupLimit){
    const history=!grantsWaiting.size;
    if(history&&(readingHistory>=lookupLimit-1||!historyWaiting.size))return;
    const queue=history?historyWaiting:grantsWaiting;
    const next=queue.values().next().value;
    queue.delete(next);
    running++;
    if(history)readingHistory++;
    next().finally(()=>{
      running--;
      if(history)readingHistory--;
      dispatch();
    });
  }
}
function boundedLookup(path,source,lookup,batch) {
  const key=source?source+'\0'+path:path;
  if(pendingPaths.has(key))return pendingPaths.get(key);
  const queue=source?historyWaiting:grantsWaiting;
  const {promise,resolve,reject}=Promise.withResolvers();
  pendingPaths.set(key,promise);
  let expired=false;
  const check=()=>{if(expired||batch?.done)throw invalid();};
  const run=async()=>{
    try{
      check();
      resolve(await lookup(check));
    }
    catch{reject(invalid());}
    finally{
      clearTimeout(timer);
      pendingPaths.delete(key);
    }
  };
  const timer=setTimeout(()=>{
    expired=true;
    if(queue.delete(run))pendingPaths.delete(key);
    reject(invalid());
  },lookupTimeout);
  queue.add(run);
  dispatch();
  return promise;
}

// Only spend automatic retries on work that can start immediately. A drive
// that is still tying up a worker must not consume another grant's retry.
export function directoryRetries(offline) {
  const free=lookupLimit-running;
  if(!free)return [];
  return offline.filter(d=>!pendingPaths.has(d.path)).slice(0,free);
}

export async function pickedDirectory(input,options={}) {
  const {win=windows,resolvePath=realpath,statPath=stat,inventory}=options;
  const path=protect(workspacePath(input,win),options);
  if(win&&inventory){
    const grant=inventoryGrant(path,inventory);
    if(grant)return grant;
  }
  // A simultaneous explicit pick cannot bypass the history junction walk.
  return boundedLookup(path,inventory?'history':'',async check=>{
    const candidate=win&&inventory?await localHistoryCandidate(path,check,options):path;
    const result=await resolvePath(candidate);
    check();
    const real=resolvedDirectory(candidate,protect(workspacePath(result,win),options),win);
    if(inventory&&real.startsWith('\\\\'))throw invalid();
    return pin(real,await statPath(real,{bigint:true}));
  },options.batch);
}

function localHistoryPath(input,batch) {
  const path=workspacePath(input);
  return boundedLookup(path,'mount',async check=>{
    const candidate=windows?await localHistoryCandidate(path,check):path;
    if((await stat(candidate)).isDirectory())return candidate;
  },batch);
}

// Give the entire history a single deadline. Only two readers advance the
// cursor, leaving room for a picker even if both mapped drives stop responding.
async function readHistory(items,read) {
  if(!items.length)return [];
  const results=[],batch={done:false};
  let next=0,timer;
  async function worker(){
    while(!batch.done&&next<items.length){
      const i=next++;
      try{
        const result=await read(items[i],batch);
        if(!batch.done&&result)results[i]=result;
      }catch{ /* Offline and protected folders are never offered. */ }
    }
  }
  try{
    const deadline=new Promise(resolve=>{
      timer=setTimeout(()=>{batch.done=true;resolve();},lookupTimeout);
    });
    await Promise.race([deadline,Promise.all([worker(),worker()])]);
  }finally{
    batch.done=true;
    clearTimeout(timer);
  }
  return results.filter(Boolean);
}

export function inventoryDirectories(roots,inventory,options={}) {
  return readHistory(roots,async({path,count},batch)=>({
    pin:await pickedDirectory(path,{...options,inventory,batch}),count,
  }));
}
