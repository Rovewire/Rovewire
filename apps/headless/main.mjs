import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { productionLayout } from './service/layout.mjs';

process.umask(0o077);
const lock = createServer(socket => socket.destroy());
let service;
try {
  const {values: {data}} = parseArgs({options: {data: {type: 'string'}}});
  if (process.platform !== 'linux' || !data || !isAbsolute(data)) throw Error();
  const root = await realpath(data);
  const info = await lstat(data);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw Error('Private data directory required');
  }

  // A Linux abstract socket releases ownership on exit, including a crash.
  // It carries no commands, authentication material or application data.
  const identity = createHash('sha256').update(info.dev + ':' + info.ino).digest('hex');
  lock.listen('\0rovewire-headless-' + identity);
  await once(lock, 'listening');
  lock.unref();

  productionLayout(import.meta.dirname, root);
  const { serve } = await import('./service/service.mjs');
  service = await serve({headless:true});
  const status = () => process.stdout.write(JSON.stringify(service.status()) + '\n');
  process.on('SIGUSR2', status);
  await service.initialized;
  const state = service.status();
  if (state.service !== 'stopping') {
    status();
    if (!state.ready) {
      process.exitCode = 1;
      await service.stop();
    }
  }
} catch (error) {
  process.exitCode = 1;
  console.error(error.code === 'EADDRINUSE' ? 'Data directory in use' :
    'Headless startup failed. Use --data with an absolute path to a private directory (0700).');
  await service?.stop();
}
