import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { here, root, build, ip, packages, gateway, model, baseURL, provider } from './paths.mjs';

const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2));
const secret = () => randomBytes(32).toString('hex');
const profile = root + '/dsh/profiles/local';
const agent = root + '/agent';
const workspace = root + '/workspace';
const pi = packages + '/pi';
export const installations = ['pi', 'pi2'].map((host, index) => {
  const parts = ['local', 'Ubuntu', host, 'rw-local'];
  const [device, runtime_env, install_instance, host_config] = parts;
  const instance = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const ref = 'pi-rovewire:' + createHash('sha256').update(instance).digest('hex').slice(0, 24);
  return { host, instance, ref, port: index ? 17865 : 17863, data: root + '/' + host + '-data',
    auth: root + '/' + host + '-auth', key: { device, runtime_env, install_instance, host_config } };
});
const piExtension = here + 'pi-local-ext.js';
export const config = root + '/gateway.json';
export const piExtLog = root + '/pi-ext.log';

export function prepare() {
  for (const dir of [profile + '/node_modules', workspace, agent, root + '/sessions', ...installations.map(i => i.data), root + '/pi2-home',
    root + '/pi-home', root + '/dsh-home', root + '/tmp']) mkdirSync(dir, { recursive: true });
  for (const host of ['dsh','pi','pi2']) {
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
  const { port, auth, instance, data } = installations.find(i => i.host === host);
  const dist = pi + '/node_modules/@earendil-works/pi-coding-agent/dist';
  return {
    env: { ...env, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: root + '/sessions',
      ROVEWIRE_PI_LOG: piExtLog },
    args: [pi + '/dist/cli.js','serve','--address',ip + ':' + port,'--token-file',auth,
      '--instance-id',instance,'--data-dir',data,'--agent-dir',agent,'--session-dir',root + '/sessions',
      '--workspaces-json', JSON.stringify([{ id: 'local-pi', title: 'Rovewire', path: workspace, ...grants(identity) }]),
      '--pi-cli',dist + '/cli.js','--pi-package',dist + '/index.js','--provider',provider,'--model',model,
      '--tools','read,bash,grep,find,ls,write,edit','--extensions-json', JSON.stringify([piExtension])]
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
      operations: ['model.select', 'command.invoke', 'extension.invoke', 'attempt.cancel', 'interaction.respond', 'attempt.retry', 'session.archive',
        'session.clone', 'plan.update', 'agent.list', 'job.list'],
    });
  }
  for (const { host } of installations) if (targets[host]) {
    list.push({
      peer: identity,
      host: refs[host],
      workspace: targets[host],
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
    pi_hosts: installations.filter(i => hosts.includes(i.host)).map(i => ({
      ...i.key, connector: { enabled: true, instance_id: i.instance, mode: 'attach', address: ip + ':' + i.port,
        token_file: i.auth, data_dir: i.data, agent_dir: agent, session_dir: root + '/sessions',
        workspaces: { 'local-pi': { root: workspace, ...grants(identity) } } }
    }))
  });
  return { dsh: id, ...Object.fromEntries(hosts.filter(h => h !== 'dsh').map(h => [h, 'local-pi'])) };
}
