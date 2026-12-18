import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const here = fileURLToPath(new URL('.', import.meta.url));
export const packages = resolve(here, '../../../Rovewire-Adapter/packages');
export const build = resolve(here, '../../../../../.temp/local-agents-04-fix');
export const root = build + '/state';
export const gateway = build + '/target/debug/rovewire-gateway';
export const model = 'deepseek-v4.1-flash-1214';
export const provider = 'rw-local';
export const baseURL = 'https://d1api.xin/v1';
export const ip = '127.0.0.1';

export const credential = host => build + (host === 'dsh' ? '/dsh.key' : '/pi.key');
