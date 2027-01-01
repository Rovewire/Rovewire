import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, extname } from 'node:path';

export const here = fileURLToPath(new URL('.', import.meta.url));
export const repoRoot = resolve(here, '../..');

export const build = process.env.ROVEWIRE_LOCAL_STATE || resolve(repoRoot, '.local-agents');

function loadLocalProfile(dir) {
  const file = resolve(dir, 'profile.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const profileCfg = loadLocalProfile(build);

export const packages = process.env.ROVEWIRE_ADAPTER_PACKAGES
  || profileCfg.packages
  || resolve(repoRoot, '../Rovewire-Adapter/packages');

export const artifacts = process.env.ROVEWIRE_LOCAL_ARTIFACTS
  || profileCfg.artifacts
  || build;

export const dshBin = process.env.ROVEWIRE_DSH_BIN
  || profileCfg.dshBin
  || (artifacts + '/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js');

export const piDist = packages + '/pi/node_modules/@earendil-works/pi-coding-agent/dist';

// Both runtimes ship their CLI one directory below the package manifest.
// A custom launcher may have no matching package. Omit its version in that case.
export function runtimeVersion(entry, expectedName) {
  try {
    const manifest = resolve(dirname(realpathSync(entry)), '..', 'package.json');
    const { name, version } = JSON.parse(readFileSync(manifest, 'utf8'));
    return name === expectedName && typeof version === 'string' ? version.trim() : '';
  } catch {
    return '';
  }
}

export const gateway = process.env.ROVEWIRE_GATEWAY_BIN
  || profileCfg.gateway
  || (existsSync(resolve(repoRoot, 'target/debug/rovewire-gateway'))
    ? resolve(repoRoot, 'target/debug/rovewire-gateway')
    : artifacts + '/target/debug/rovewire-gateway');

export const root = build + '/state';

export const model = process.env.ROVEWIRE_LOCAL_MODEL || profileCfg.model || 'local-model';
export const provider = process.env.ROVEWIRE_LOCAL_PROVIDER || profileCfg.provider || 'rw-local';
export const baseURL = process.env.ROVEWIRE_LOCAL_BASE_URL || profileCfg.baseURL || 'http://127.0.0.1:8000/v1';
export const imageInput = process.env.ROVEWIRE_LOCAL_IMAGE_INPUT === undefined
  ? profileCfg.imageInput === true
  : process.env.ROVEWIRE_LOCAL_IMAGE_INPUT === '1';
export const ip = '127.0.0.1';

export const runtimeEnvOverrides = {
  ROVEWIRE_LOCAL_STATE: build,
  ROVEWIRE_LOCAL_ARTIFACTS: artifacts,
  ROVEWIRE_ADAPTER_PACKAGES: packages,
  ROVEWIRE_GATEWAY_BIN: gateway,
  ROVEWIRE_DSH_BIN: dshBin,
  ROVEWIRE_LOCAL_PROVIDER: provider,
  ROVEWIRE_LOCAL_MODEL: model,
  ROVEWIRE_LOCAL_BASE_URL: baseURL,
  ROVEWIRE_LOCAL_IMAGE_INPUT: imageInput ? '1' : '0',
};

export const credential = host => artifacts + (host === 'dsh' ? '/dsh.key' : '/pi.key');

export function validatePi(entry) {
  const path = realpathSync(entry);
  const cli = path.endsWith('cli.js');
  const dist = cli ? resolve(dirname(path),'..') : dirname(path);
  const pkg = JSON.parse(readFileSync(resolve(dist,'..','package.json'),'utf8'));
  const versioned = typeof pkg.version==='string' && pkg.version.length<=96 && pkg.version!=='0.0.0' &&
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version);
  if (pkg.name !== '@earendil-works/pi-coding-agent' || !versioned ||
      pkg.bin?.pi !== 'dist/bundle/cli.js' || extname(path) !== '.js' ||
      resolve(dist,cli ? 'bundle/cli.js' : 'index.js') !== path) {
    throw Object.assign(Error('Pi package mismatch'), {code:'invalid_host_binary'});
  }
  return path;
}
