import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { saveCopy, saveName } from './files.mjs';

test('save preserves the original when possible and confines hostile names', () => {
  const long = '报告'.repeat(36) + '😀.txt';
  assert.equal(saveName(long, 0), long);
  for (const n of ['../a', '..\\a', '/etc/passwd', 'C:\\tmp\\file', 'nul.txt', '..', '报告'.repeat(300)]) {
    const safe = saveName(n, 1);
    assert.doesNotMatch(safe, /[\\/:]|^\.|^nul\b/i);
    assert.ok(Buffer.byteLength(safe) <= 255);
  }
});

test('read failure, corruption and a collision leave only verified downloads', async t => {
  const home = await mkdtemp(join(tmpdir(), 'download-'));
  const dir = join(home, 'Downloads');
  const oldHome = process.env.HOME, oldProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldProfile;
    await rm(home, { recursive: true });
  });
  await mkdir(dir);
  const original = join(dir, 'same.dat');
  await writeFile(original, 'existing');
  const sha256 = createHash('sha256').update('abc').digest('hex');
  let data;
  const transport = { async transfer(op) {
    if (op === 'finish') return { bytes:'3', name:'same.dat', sha256 };
    if (!data) throw new Error('disconnected');
    return { next_offset:'3', data:Buffer.from(data).toString('base64') };
  }};
  await assert.rejects(saveCopy(transport,'id'), /disconnected/);
  data = 'xyz';
  await assert.rejects(saveCopy(transport,'id'), /校验失败/);
  assert.deepEqual(await readdir(dir), ['same.dat']);
  data = 'abc';
  const copy = await saveCopy(transport,'id');
  assert.equal(copy.name, 'same (1).dat');
  assert.equal(await readFile(join(dir, copy.name), 'utf8'), data);
  assert.equal(await readFile(original, 'utf8'), 'existing');
  assert.equal((await readdir(dir)).length, 2);
});

import { checkAttachments } from './files.mjs';
test('attachment grants require support, matching resources and an aggregate budget', async () => {
  const api = {transfer:async (_,x) => ({resource_id:x.upload_id, bytes:'8388608'})};
  const profile = {content:['file']};
  await checkAttachments(api, profile, ['a']);
  await checkAttachments(api,profile,['a','b']);
  await assert.rejects(checkAttachments(api,profile,['a','b','c']));
  await assert.rejects(checkAttachments(api,{content:['text']},['a']));
  await assert.rejects(checkAttachments({transfer:async () => ({resource_id:'other',bytes:'1'})},profile,['a']));
});
