import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { waitFor } from '../../apps/desktop/shared/service/wait-for.mjs';
import { mkdirSync, lstatSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { layout } from '../../apps/desktop/shared/service/layout.mjs';
import { here, root, build } from './paths.mjs';
import './development.mjs';

process.umask(0o077);
const control = process.platform === 'win32' ? '\\\\.\\pipe\\rovewire-agents-r3' : root + '/control.sock';
const action = process.argv[2];
if (action === 'serve') {
  // The launcher holds the exclusive flock for the lifetime of this process.
  mkdirSync(root, { recursive: true });
  if (process.platform !== "win32" && lstatSync(control, { throwIfNoEntry: false })?.isSocket()) unlinkSync(control);
}
function readStatus() {
  return new Promise((resolve) => {
    const socket = net.connect(control, () => socket.write('status'));
    let data = '';
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', () => resolve(null));
    socket.on('close', () => {
      try { resolve(JSON.parse(data)); } catch { resolve(null); }
    });
  });
}

async function ensureStarted() {
  let worker, current;
  await waitFor(async () => {
    current = await readStatus();
    if (current) return current.workbench?.state === 'ready';
    // A stopping owner can close its socket before releasing the lock.
    // Re-contend only after flock reports contention. A concurrent winner
    // still holds the same lock for its entire lifetime.
    if (!worker || worker.exitCode === 75) {
      worker = spawn('/bin/bash', [here + 'run.sh', 'serve'], {
        detached: true, stdio: 'ignore',
      });
      worker.unref();
      return false;
    }
    return worker.exitCode !== null || worker.signalCode !== null;
  }, 95000);
  if (!current?.workbench) {
    console.error('Rovewire startup failed', current?.gateway ?? 'check port 17860', './start.sh status');
    process.exitCode = 1;
    return;
  }
  console.error(current.workbench.url);
  console.log(current.instance);
}

if (action === 'start') {
  await ensureStarted();
} else if (action === 'serve') {
  if (process.env.ROVEWIRE_ADAPTER_INTEGRATION) {
    const { unpack } = await import('./integration.mjs');
    const destination = mkdtempSync(resolve(build,'integration-'));
    process.once('exit', () => rmSync(destination,{force:true,recursive:true}));
    await unpack(process.env.ROVEWIRE_ADAPTER_INTEGRATION, destination);
    layout.common = resolve(destination, 'common');
  }
  const { serve } = await import('../../apps/desktop/shared/service/service.mjs');
  const {loadAssets,workbenchAsset} = await import('../../apps/desktop/shared/service/web-assets.mjs');
  loadAssets();
  await serve({control, site:workbenchAsset, verifyHost:async (...args) => (await import('./verify.mjs')).verify(...args)});
} else {
  const client = net.connect(control, () => client.write(action || 'status'));
  client.on('error', () => process.exit(3));
  let data = '';
  client.on('data', (chunk) => { data += chunk; });
  client.on('end', () => {
    console.log(data);
    const result = JSON.parse(data);
    if (action?.startsWith('disable-') && result[action.slice(8)]?.status !== 'disabled') process.exitCode = 6;
    if (!result.workbench && action !== 'stop') process.exitCode = 4;
    if (action?.startsWith('verify') && (!result.attempted || !result.attempted.every((h) => result[h].proof?.verified))) process.exitCode = 5;
  });
}
