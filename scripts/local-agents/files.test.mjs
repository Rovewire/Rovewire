import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkAttachments, deliver, grantAttachments, saveCopy, saveName } from '../../apps/desktop/shared/service/files.mjs';

test('delivery classifies verified bytes and keeps the original name across chunk boundaries', async () => {
  for (const picture of [true, false]) {
    const bytes = Buffer.alloc(32769);
    if (picture) bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const meta = { name: picture ? 'screen.bin' : 'text.png', kind: picture ? 'file' : 'image',
      transfer_id: 'test', sha256: createHash('sha256').update(bytes).digest('hex') };
    let manifest;
    const writes = [];
    const transport = { async transfer(op, body) {
      if (op === 'begin') {
        manifest = body;
        return { upload_id: 'id', offset: '0' };
      }
      assert.equal(body.upload_id, 'id');
      if (op === 'finish') return { ...manifest, resource_id: 'id' };
      assert.equal(op, 'write');
      const chunk = Buffer.from(body.data, 'base64');
      writes.push(chunk.length);
      return { next_offset: String(Number(body.offset) + chunk.length) };
    }};
    const delivered = await deliver(transport, meta, bytes);
    assert.deepEqual(writes, [32768, 1]);
    assert.equal(delivered.name, meta.name);
    assert.equal(delivered.kind, picture ? 'image' : 'file');
    assert.equal(delivered.media_type, picture ? 'image/png' : 'application/octet-stream');
  }
});

test('session grants use verified metadata, preserve image order and reject invalid batches before grants', async () => {
  const target = { session_id: 's', binding_id: 'b' };
  const entry = { target, attachmentPolicy: { images: true, files: true, fileBytes: 65536 } };
  const grants = [];
  let mismatch = false;
  const transport = { async transfer(op, body) {
    const id = body.upload_id ?? body.resource_id;
    const item = { sha256: id, bytes: '32768', ...(id === 'doc'
      ? { kind: 'file', media_type: 'application/octet-stream' }
      : { kind: 'image', media_type: 'image/jpeg' }) };
    if (op === 'finish') return { ...item, resource_id: id };
    assert.equal(op, 'grant');
    assert.deepEqual(body, { ...target, resource_id: id });
    grants.push(id);
    return mismatch ? { ...item, sha256: 'changed' } : item;
  }};
  const imageOnly = { ...entry, attachmentPolicy: { ...entry.attachmentPolicy, files: false } };
  await assert.rejects(grantAttachments(transport, imageOnly, ['a', 'b', 'doc']), {code:'unsupported_semantics'});
  await assert.rejects(grantAttachments(transport, entry, ['a', 'a']), /不同附件/);
  await assert.rejects(grantAttachments(transport, entry, [{ id: 'a' }]), /不同附件/);
  assert.deepEqual(grants, []);
  const parts = await grantAttachments(transport, entry, ['doc', 'a', 'b']);
  assert.deepEqual(parts.map(p => [p.type, p.resource_id]), [['image', 'a'], ['image', 'b'], ['file', 'doc']]);
  assert.deepEqual(grants, ['doc', 'a', 'b']);
  mismatch = true;
  await assert.rejects(grantAttachments(transport, entry, ['doc']), /授权/);
});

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

test('attachment grants require support, matching resources and an aggregate budget', async () => {
  const api = {transfer:async (_,x) => ({resource_id:x.upload_id, bytes:'8388608',
    kind:'file', media_type:'application/octet-stream'})};
  const profile = {attachmentPolicy:{files:true, fileBytes:8388608}};
  await checkAttachments(api, profile, ['a']);
  await checkAttachments(api,profile,['a','b']);
  await assert.rejects(checkAttachments(api,profile,['a','b','c']));
  await assert.rejects(checkAttachments(api,{attachmentPolicy:null},['a']));
  await assert.rejects(checkAttachments({transfer:async () => ({resource_id:'other',bytes:'1'})},profile,['a']));
});
