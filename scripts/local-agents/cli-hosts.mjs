import { accessSync, constants, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { packages, root } from './paths.mjs';

const installations = {
  'claude-code': { label: 'Claude Code', variable: 'ROVEWIRE_CLAUDE_CODE_INSTALLATION', port: 17867 },
  antigravity: { label: 'Antigravity', variable: 'ROVEWIRE_ANTIGRAVITY_INSTALLATION', port: 17868 },
};
const claudeKeys = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_GIT_BASH_PATH',
];

export function cliLabels(env = process.env) {
  return Object.fromEntries(Object.entries(installations)
    .filter(([, spec]) => env[spec.variable])
    .map(([host, spec]) => [host, {
      label: spec.label, ref: host + ':local', ports: [spec.port], isolated: true, cli: true,
    }]));
}

// Extract settings before any Gateway or adapter process can inherit them.
export function takeClaudeEnvironment(env = process.env) {
  const settings = {};
  // The native launcher inherits the operator environment. Neither a personal
  // profile directory nor a provider key should reach the Gateway.
  delete env.CLAUDE_CONFIG_DIR;
  delete env.GEMINI_API_KEY;
  for (const key of claudeKeys) {
    if (env.ROVEWIRE_CLAUDE_CODE_INSTALLATION && env[key]) settings[key] = env[key];
    delete env[key];
  }
  return settings;
}

function contains(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

export function cliConfig(host) {
  return installationPaths(process.env[installations[host].variable]);
}

function installationPaths(path) {
  try {
    const input = JSON.parse(readFileSync(resolve(path), 'utf8'));
    const [home, state, workspace, exe] = ['home', 'state', 'workspace', 'exe'].map(key => {
      if (!isAbsolute(input[key])) throw Error();
      const resolved = realpathSync(input[key]);
      const info = statSync(resolved);
      if (key === 'exe' ? !info.isFile() : !info.isDirectory()) throw Error();
      return resolved;
    });
    const dirs = [home, state, workspace];
    if (dirs.some((a, i) => dirs.some((b, j) => i !== j && contains(a, b)))) throw Error();
    accessSync(exe, constants.X_OK);
    return { home, state, workspace, exe };
  } catch {
    throw Object.assign(Error('Check the isolated CLI installation'), { code: 'invalid_installation' });
  }
}

export function cliHostSpec(host, identity, claudeEnvironment, workspaces, importHistory) {
  const { variable, port } = installations[host];
  const { home, state, workspace, exe } = installationPaths(process.env[variable]);
  const entry = resolve(packages, host, 'dist/cli.js');
  if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    throw Object.assign(Error('Build the matching CLI adapter'), { code: 'adapter_unavailable' });
  }
  const file = join(root, host + '-installation.json');
  writeFileSync(file, JSON.stringify({
    home, state, exe, token_file: root + '/' + host + '-auth', port, host: host + ':local',
    workspaces: workspaces ?? { local: { root: workspace, read: [identity], write: [identity], create: [identity] } },
  }), { mode: 0o600 });
  const env = {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH,
    TMPDIR: state, TEMP: state, TMP: state,
  };
  if (process.platform === 'win32') Object.assign(env, {
    SystemRoot: process.env.SystemRoot, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'),
  });
  if (importHistory) env.ROVEWIRE_IMPORT_HISTORY = '1';
  if (host === 'claude-code') {
    env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    for (const key of claudeKeys) if (claudeEnvironment?.[key]) env[key] = claudeEnvironment[key];
  }
  return { args: [entry, file], env, cwd: workspace, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] };
}
