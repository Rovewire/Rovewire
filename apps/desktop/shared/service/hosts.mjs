import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicJson as json } from './layout.mjs';
import {mounts,scopes,localGrants} from './workspaces.mjs';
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
