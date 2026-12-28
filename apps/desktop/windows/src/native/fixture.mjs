// Native test peer. Exercise inherited stdin, real pipe framing, wake and
// descendant lifetime without starting a renderer or requiring a Gateway.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, watch, existsSync } from 'node:fs';
import { connect } from 'node:net';
import { basename, resolve, toNamespacedPath } from 'node:path';
import { runtimeNode } from './layout.mjs';
import assert from 'node:assert/strict';

const arg = key => process.argv[process.argv.indexOf(key) + 1];
const pipe = arg('--desktop-pipe');
const mode = basename(process.cwd());
const node = toNamespacedPath(runtimeNode(arg('--program-root')));
assert.ok(existsSync(node));
if (mode === 'early-exit') process.exit(1);
if (mode === 'wrong-pid') {
  spawn(node, ['-e', 'require("node:net").connect(process.argv[1])', pipe],
    { stdio: 'ignore' });
} else {
  assert.equal(resolve(arg('--user-data-root')), process.cwd());
  assert.ok(existsSync(resolve(arg('--program-root'), 'app','RovewireWindow.exe')));
  const token = readFileSync(Number(arg('--auth-fd')), 'utf8');
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify([process.argv, process.env]).includes(token));
  // Keep a descendant alive independently of the service's stdin.
  const child = spawn(node, [
    '-e', 'require("node:net").createServer().listen(process.argv[1])', pipe + '.descendant'
  ], { stdio: 'ignore' });
  writeFileSync('pid', String(child.pid));
  const socket = connect(pipe);
  function send(frame) {
    const body = Buffer.from(JSON.stringify(frame));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    socket.write(Buffer.concat([size, body]));
  }
  send({ type: 'hello', protocol: 'desktop_ipc_v2', token: mode === 'wrong-token' ? 'bad' : token });
  let pending = Buffer.alloc(0);
  for await (const chunk of socket) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE()) {
      const end = 4 + pending.readUInt32BE();
      const reply = JSON.parse(pending.subarray(4,end));
      pending = pending.subarray(end);
      if (reply.type === 'hello_ack') {
        send({type:'request', id:'ready', method:'service.ready', params:{instance:'f8426ea8-354f-416a-951a-f313bb5ef776',revision:3}});
      } else if (reply.id === 'ready') {
        assert.equal(reply.type, 'result');
        assert.match(reply.result.ticket,/^[0-9a-f]{64}$/);
        assert.notEqual(reply.result.ticket,reply.result.endpoint);
        await new Promise(done => {
          const watcher = watch('.', { signal: AbortSignal.timeout(10000) }, check);
          watcher.once('close', done);
          function check() {
            if (existsSync('woken')) watcher.close();
          }
          check();
        });
        assert.ok(existsSync('woken'));
        if (mode === 'crash') process.exit(12);
        send({type:'request', id:'stop', method:'service.shutdown'});
      } else {
        assert.equal(reply.id, 'stop');
        assert.equal(reply.type, 'result');
        writeFileSync('acked','');
        process.exit(0);
      }
    }
  }
}
