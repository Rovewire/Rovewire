import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { here, root, build, ip, packages, gateway, model, baseURL, provider } from './paths.mjs';

const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2));
const secret = () => randomBytes(32).toString('hex');
const profile = root + '/dsh/profiles/local';
const agent = root + '/agent';
const workspace = root + '/workspace';
const pi = packages + '/pi';
const instance = 'rw-local-pi';
const piExtension = here + 'pi-local-ext.js';
export const config = root + '/gateway.json';
export const piExtLog = root + '/pi-ext.log';

export function prepare() {
  for (const dir of [profile + '/node_modules', workspace, agent, root + '/sessions', root + '/pdata',
    root + '/pi-home', root + '/dsh-home', root + '/tmp']) mkdirSync(dir, { recursive: true });
  for (const host of ['dsh','pi']) {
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
  json(profile + '/cordis.patch.yml', [
    { id: 'agent-default-model', config: { provider, model } },
    { id: 'session-title-llm', disabled: true },
    { id: 'llm-pi-ai', config: { providers: { [provider]: {
      displayName: 'Rovewire', apiKeyEnv: 'RW_LOCAL_AUTH', api: 'openai-completions', baseURL,
      models: [{ id: model, name: model, contextWindow: 128000 }]
    } } } }
  ]);
  json(agent + '/models.json', { providers: { [provider]: {
    baseUrl: baseURL, api: 'openai-completions', apiKey: '$RW_LOCAL_AUTH',
    models: [{ id: model, name: model, reasoning: false, input: ['text'], contextWindow: 128000,
      maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
  } } });
  return execFileSync(gateway, ['bridge','--config',config,'--print-identity'], { encoding: 'utf8' }).trim();
}

export function hostSpec(host, identity) {
  const env = { HOME: root + '/' + host + '-home', TMPDIR: root + '/tmp', RW_HOST: host,
    RW_LOCAL_AUTH: secret(), NODE_OPTIONS: '--import=' + here + 'provider.mjs' };
  if (host === 'dsh') return {
    env: { ...env, DSH_HOME: root + '/dsh', DSH_TELEMETRY_DISABLED: '1', ROVEWIRE_LOCAL_ROOT: root },
    args: ['--expose-internals',build + '/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
      '--profile','local','--host',ip,'--port','17861','--no-open']
  };
  const dist = pi + '/node_modules/@earendil-works/pi-coding-agent/dist';
  return {
    env: { ...env, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: root + '/sessions',
      ROVEWIRE_PI_LOG: piExtLog },
    args: [pi + '/dist/cli.js','serve','--address',ip + ':17863','--token-file',root + '/pi-auth',
      '--instance-id',instance,'--data-dir',root + '/pdata','--agent-dir',agent,'--session-dir',root + '/sessions',
      '--workspaces-json', JSON.stringify([{ id: 'local-pi', title: 'Rovewire', path: workspace, ...grants(identity) }]),
      '--pi-cli',dist + '/cli.js','--pi-package',dist + '/index.js','--provider',provider,'--model',model,
      '--tools','read,bash,grep,find,ls','--extensions-json', JSON.stringify([piExtension])]
  };
}
function grants(peer) { return { read_peers: [peer], continue_peers: [peer], create_peers: [peer] }; }

export function controlGrants(identity, refs, targets) {
  const list = [];
  if (targets.dsh) {
    list.push({
      peer: identity,
      host: refs.dsh,
      workspace: targets.dsh,
      operations: ['attempt.cancel', 'interaction.respond', 'attempt.retry', 'session.archive',
        'session.clone', 'plan.update', 'agent.list', 'job.list'],
    });
  }
  if (targets.pi) {
    list.push({
      peer: identity,
      host: refs.pi,
      workspace: targets.pi,
      operations: ['interaction.respond', 'extension.invoke'],
    });
  }
  return JSON.stringify(list);
}

export function configure(identity, hosts) {
  const id = hosts.includes('dsh') ? readFileSync(root + '/workspace-id','utf8').trim() : undefined;
  json(config, { allowed_peers: [identity], bind_addr: ip + ':17864', relay: false, database: root + '/core.sqlite',
    workspaces: id ? [{ id, root: workspace, peers: [identity] }] : [],
    dsh_host: id ? { address: ip + ':17862', token_file: root + '/dsh-auth', creation_grants: { [id]: [identity] } } : undefined,
    pi_host: hosts.includes('pi') ? { enabled: true, instance_id: instance, mode: 'attach', address: ip + ':17863',
      token_file: root + '/pi-auth', data_dir: root + '/pdata', agent_dir: agent, session_dir: root + '/sessions',
      workspaces: { 'local-pi': { root: workspace, ...grants(identity) } } } : undefined
  });
  return { dsh: id, pi: hosts.includes('pi') ? 'local-pi' : undefined };
}
