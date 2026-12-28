import { access, copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { unpack } from '../../scripts/local-agents/integration.mjs';
import { modeSchema } from '../desktop/shared/service/request-validation.mjs';

const { values } = parseArgs({options: {
  integration: {type:'string'}, gateway: {type:'string'}, out: {type:'string'},
}});
if (process.platform !== 'linux' || !values.integration || !values.gateway || !values.out) {
  throw Error('On Linux, specify --integration ZIP --gateway EXECUTABLE --out NEW_DIRECTORY');
}
const source = resolve(import.meta.dirname, '../desktop/shared/service');
const out = resolve(values.out);
const service = join(out,'service');
await access(values.gateway, constants.X_OK);
await mkdir(out);
await mkdir(join(out,'runtime'));
await unpack(resolve(values.integration),service);
await writeFile(join(service,'mode-requests.json'), JSON.stringify(modeSchema()), {flag:'wx'});
for (const name of await readdir(source)) {
  if (name.endsWith('.mjs') && !name.endsWith('.test.mjs') &&
      !['main.mjs','web-assets.mjs'].includes(name)) {
    await copyFile(join(source,name),join(service,name),constants.COPYFILE_EXCL);
  }
}
await copyFile(values.gateway, join(out,'runtime/rovewire-gateway'),constants.COPYFILE_EXCL);
await copyFile(join(import.meta.dirname,'main.mjs'),join(out,'main.mjs'),constants.COPYFILE_EXCL);
