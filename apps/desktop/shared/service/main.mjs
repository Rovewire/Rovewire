import { parseArgs } from 'node:util';
import { productionLayout } from './layout.mjs';
import { connectDesktop } from './desktop-ipc.mjs';

process.umask(0o077);
let desktop;
try {
  const options = Object.fromEntries(['program-root','user-data-root','desktop-pipe','auth-fd']
    .map(name => [name, {type:'string'}]));
  const { values } = parseArgs({options});
  productionLayout(values['program-root'], values['user-data-root']);
  if ('desktop-pipe' in values || 'auth-fd' in values) {
    if (!values['desktop-pipe'] || values['auth-fd'] !== '0') throw Error();
    desktop = await connectDesktop(values['desktop-pipe']);
  }
  const { serve } = await import('./service.mjs');
  await serve({desktop});
} catch {
  desktop?.socket.destroy();
  console.error('Rovewire service bootstrap failed');
  process.exitCode = 1;
}
