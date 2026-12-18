import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const here = fileURLToPath(new URL('.', import.meta.url));
export const repoRoot = resolve(here, '../..');
export const webAppDir = resolve(repoRoot, 'apps/web');
export const uiPackageDir = resolve(repoRoot, 'packages/ui');

const siblingPackages = resolve(here, '../../../Rovewire-Adapter/packages');
const pairedPackages = resolve(here, '../../../../local-agents-04-fix/Rovewire-Adapter/packages');
export const packages = process.env.ROVEWIRE_ADAPTER_PACKAGES
  || (existsSync(siblingPackages) ? siblingPackages : pairedPackages);

// Read-only reuse of verified 04-fix Gateway binary, DSH runtime, and credentials
export const artifacts = resolve(here, '../../../../../.temp/local-agents-04-fix');
export const dshBin = artifacts + '/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js';
export const gateway = artifacts + '/target/debug/rovewire-gateway';

// Isolated runtime state for local-agents-final (never mutates .temp/local-agents-04-fix)
export const build = resolve(here, '../../../../../.temp/local-agents-final');
export const root = build + '/state';

export const model = 'deepseek-v4.1-flash-1214';
export const provider = 'rw-local';
export const baseURL = 'https://d1api.xin/v1';
export const ip = '127.0.0.1';

export const credential = host => artifacts + (host === 'dsh' ? '/dsh.key' : '/pi.key');
