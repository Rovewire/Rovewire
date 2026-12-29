// Only preloaded by the isolated desktop startup integration test. Keep
// handles from this service's own spawns, never resolve a process by name.
import { subscribe } from 'node:diagnostics_channel';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

const executable = realpathSync(join(process.cwd(),'runtime',
  process.platform === 'win32' ? 'rovewire-gateway.exe' : 'rovewire-gateway'));
const children = new Map();
let failFirst = new URL(import.meta.url).searchParams.has('first');
subscribe('child_process', ({process:child}) => {
  child.once('spawn', () => {
    const role = child.spawnargs.includes('--owned') ? 'owner'
      : child.spawnargs.includes('--attach-only') ? 'bridge' : null;
    if (!role || realpathSync(child.spawnfile) !== executable) return;
    children.set(role,child);
    if (failFirst && role==='bridge') {
      failFirst=false;
      if (!child.kill('SIGKILL')) throw Error('Unable to simulate startup failure');
    }
  });
});
process.on('message', role => {
  if (role==='inventory') {
    const active={};
    for (const [name,child] of children)
      if (child.exitCode===null && child.signalCode===null && !child.killed) active[name]=child.pid;
    process.send(active);
    return;
  }
  const child = children.get(role);
  if (!child || child.exitCode !== null || child.signalCode !== null || child.killed)
    throw Error('No owned gateway for this test');
  child.once('exit', () => process.send({role,pid:child.pid}));
  if (!child.kill('SIGKILL')) throw Error('Unable to stop test child');
});
process.channel.unref();
