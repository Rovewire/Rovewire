import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// One layout per process. Only the development entry supplies a source layout.
export const layout = {};
export const uiModule = name => import(pathToFileURL(join(layout.uiPackageDir, name + '.js')));

export function atomicJson(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2), {flag:'wx', mode:0o600});
  renameSync(temp, file);
}

function contains(parent, path) {
  const part = relative(parent, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

function createDataRoot(program, data) {
  // Resolve existing ancestors before creating anything, including via junctions.
  let ancestor = resolve(data);
  while (!existsSync(ancestor)) {
    if (dirname(ancestor) === ancestor) throw Error('Invalid data directory');
    ancestor = dirname(ancestor);
  }
  const root = resolve(realpathSync(ancestor), relative(ancestor, data));
  if (contains(program, root) || contains(root, program)) throw Error('Overlapping roots');
  for (const name of ['config','gateway','logs','tmp','home']) {
    const dir = join(root, name);
    mkdirSync(dir, {recursive:true, mode:0o700});
    if (lstatSync(dir).isSymbolicLink()) throw Error('Invalid data directory');
  }
  const log = lstatSync(join(root,'logs/service.log'), {throwIfNoEntry:false});
  if (log && (!log.isFile() || log.nlink !== 1)) throw Error('Invalid log destination');
  return root;
}

export function productionLayout(program, data) {
  if (!isAbsolute(program) || !isAbsolute(data)) throw Error('Absolute roots required');
  const programRoot = realpathSync(program);
  const root = createDataRoot(programRoot, data);
  const webAppDir = join(programRoot, 'web');
  const gatewayDir = join(root, 'gateway');
  const tmp = join(root,'tmp');
  process.chdir(root);
  for (const key of Object.keys(process.env)) {
    if (/^(ROVEWIRE_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)) delete process.env[key];
  }
  layout.nativeHome = process.env.USERPROFILE || process.env.HOME;
  Object.assign(process.env, {TMPDIR:tmp, TMP:tmp, TEMP:tmp, HOME:join(root,'home'),
    USERPROFILE:join(root,'home'), ROVEWIRE_GATEWAY_DATA_DIR:gatewayDir});
  Object.assign(layout, {
    programRoot, root, webAppDir, gatewayDir, uiPackageDir:join(webAppDir,'packages/ui'),
    common:join(programRoot,'service/common'),
    gateway:join(programRoot,'runtime',process.platform === 'win32' ? 'rovewire-gateway.exe' : 'rovewire-gateway'),
    settingsFile:join(root,'config/settings.json'),
  });
}
