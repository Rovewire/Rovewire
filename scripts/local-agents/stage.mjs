import './development.mjs';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { repoRoot } from './paths.mjs';
import { unpack } from './integration.mjs';
import { modeSchema } from '../../apps/desktop/shared/service/request-validation.mjs';

// Stage into a fresh directory. Executables are supplied by the caller.
export async function stage(program, integration) {
  mkdirSync(program);
  for (const name of ['runtime','resources']) mkdirSync(join(program,name));
  const service = join(program,'service');
  cpSync(resolve(repoRoot,'apps/desktop/shared/service'), service, {recursive:true, filter: file => !file.endsWith('.test.mjs')});
  writeFileSync(join(service,'mode-requests.json'), JSON.stringify(modeSchema()), {flag:'wx'});
  if (integration) await unpack(integration, service);
}

if (import.meta.main) {
  const {values} = parseArgs({options:{'adapter-integration':{type:'string'}, out:{type:'string'}}});
  if (!values['adapter-integration']) throw Error('Provide --adapter-integration');
  await stage(resolve(values.out), values['adapter-integration']);
}
