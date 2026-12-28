import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readdir, readFile, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import test from 'node:test';

// Only inspect descriptors belonging to the test process. Other applications
// and the independent gateway may have unrelated listeners in this namespace.
async function assertNoWebListener(pid) {
  const root = '/proc/' + pid;
  const sockets = new Set();
  for (const fd of await readdir(root + '/fd')) {
    const link = await readlink(root + '/fd/' + fd).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (link?.startsWith('socket:')) sockets.add(link);
  }
  assert.ok(sockets.size > 0, 'expected the profile lock socket');
  for (const family of ['tcp','tcp6']) {
    const rows = await readFile(root + '/net/' + family,'utf8').catch(error => {
      if (family === 'tcp6' && error.code === 'ENOENT') return '';
      throw error;
    });
    for (const row of rows.trim().split('\n').slice(1)) {
      const fields = row.trim().split(/\s+/);
      if (fields[3] === '0A') assert.ok(!sockets.has('socket:[' + fields[9] + ']'));
    }
  }
}

const entry = process.env.ROVEWIRE_HEADLESS_ENTRY;
test('Linux headless gateway owns one profile without a UI and stops independently',
  {skip:process.platform !== 'linux' || !entry, timeout:90000}, async t => {
    const home = await mkdtemp(join(tmpdir(), 'rovewire-headless-'));
    const children = new Set();
    t.after(async () => {
      await Promise.all([...children].map(c => {
        c.child.kill('SIGTERM');
        return c.closed;
      }));
      await rm(home,{recursive:true,force:true});
    });
    const profile = () => mkdtemp(join(home,'profile-'));
    function launch(data) {
      const child = spawn(process.execPath, [entry, '--data', data], {
        stdio:['ignore','pipe','pipe'],
        cwd:home, env:{HOME:home,PATH:process.env.PATH},
      });
      child.stderr.resume();
      const closed = once(child,'close');
      const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
      const read = async () => {
        const line = await lines.next();
        assert.equal(line.done,false);
        const state = JSON.parse(line.value);
        assert.equal(state.ready,true);
        assert.equal(state.gateway,'ready');
        assert.equal(state.service,'ready');
        assert.equal(state.workbench,undefined);
        return state.instance;
      };
      const instance = {child,read,closed};
      children.add(instance);
      void closed.then(()=>children.delete(instance));
      return instance;
    }
    const data = await profile();
    await chmod(data,0o755);
    assert.deepEqual(await launch(data).closed,[1,null]);
    await chmod(data,0o700);
    const first = launch(data);
    const id = await first.read();
    assert.ok(id);
    assert.deepEqual(await launch(data).closed,[1,null]);
    const second = launch(await profile());
    const other = await second.read();
    assert.notEqual(other,id);
    await assertNoWebListener(first.child.pid);
    await assertNoWebListener(second.child.pid);
    first.child.kill('SIGTERM');
    assert.deepEqual(await first.closed,[0,null]);
    second.child.kill('SIGUSR2');
    assert.equal(await second.read(),other);
    const again = launch(data);
    assert.notEqual(await again.read(),id);
    for (const current of [again,second]) {
      current.child.kill('SIGINT');
      assert.deepEqual(await current.closed,[0,null]);
    }
    assert.ok(!(await readdir(data)).includes('workbench'));
  });
