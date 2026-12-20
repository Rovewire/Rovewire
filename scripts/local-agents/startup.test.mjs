// Run exclusively with the fixed local stack stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { here, ip, credential } from './paths.mjs';

test('UDP collision leaves diagnostics available without reporting ready or missing credentials', async () => {
  const invoke = action => spawnSync('../../start.sh', [action], { cwd: here, encoding: 'utf8', timeout: 30000 });
  assert.equal(invoke('status').status, 3);
  const port = createSocket('udp4');
  port.bind(17864, ip);
  await once(port, 'listening');
  try {
    const start = invoke('--no-open');
    assert.equal(start.status, 1);
    assert.match(start.stderr, /port_busy_17864/);
    const result = invoke('status');
    console.log(start.stderr, result.stdout);
    assert.equal(result.status, 4);
    const row = JSON.parse(result.stdout);
    assert.equal(row.ready, false);
    assert.equal(row.gateway, 'port_busy_17864');
    for (const h of ['pi', 'pi2', 'dsh']) {
      assert.equal(row[h].credentials, existsSync(credential(h)));
      assert.equal(row[h].status, 'not_started');
      assert.equal(row[h].pid, undefined);
    }
  } finally {
    port.close();
    assert.equal(invoke('stop').status, 0);
  }
});

test('a draining owner can release the lock without publishing another status', async () => {
  const invoke = action => spawnSync('../../start.sh', [action], { cwd: here, encoding: 'utf8', timeout: 30000 });
  assert.equal(invoke('status').status, 3);
  const port = createSocket('udp4');
  port.bind(17864, ip);
  await once(port, 'listening');
  try {
    // Force only the first serve attempt to return flock's contention code.
    // The retry must reach the real diagnostic endpoint, without a live host.
    const script = `
      import child from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = child.spawn;
      let attempts = 0;
      child.spawn = (...args) => {
        console.log('serve attempt', ++attempts);
        if (attempts === 1) return spawn('/bin/bash', ['-c', 'exit 75']);
        return spawn(...args);
      };
      syncBuiltinESMExports();
      process.argv[2] = 'start';
      await import('./service.mjs');
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
      { cwd: here, encoding: 'utf8', timeout: 30000 });
    console.log(result.stdout, result.stderr);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /serve attempt 2/);
    assert.match(result.stderr, /port_busy_17864/);
  } finally {
    port.close();
    assert.equal(invoke('stop').status, 0);
  }
});
