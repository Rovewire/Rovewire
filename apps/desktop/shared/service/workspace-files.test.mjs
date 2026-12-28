import test from 'node:test';
import assert from 'node:assert/strict';
import {
  linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import { readWorkspaceFiles } from './workspace-files.mjs';

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'rw-files-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const dir = path => mkdirSync(join(root, path), { recursive: true });
  const write = (path, data = path) => writeFileSync(join(root, path), data);
  dir('');
  const read = (input, options) => readWorkspaceFiles({ root, verify() {}, ...options }, input);
  return { root, base, dir, write, read };
}

const list = (path = '') => ({ action: 'list', path });
const search = query => ({ action: 'search', query });
const preview = path => ({ action: 'preview', path });
const paths = result => result.entries.map(entry => entry.path);
const denied = { code: 'grant_denied' };

test('long Unicode paths survive listing, pagination, open and preview', { timeout: 30000 }, async t => {
  const { dir, write, read } = fixture(t);
  const part = '工作区资料'.repeat(13);
  const folder = Array(13).fill(part).join('/');
  const path = folder + '/海边.txt';
  dir(folder);
  write(path, '长路径预览');
  assert.ok(Buffer.byteLength(path) > 1024);
  assert.deepEqual(paths(await read(list(folder))), [path]);
  assert.equal((await read(preview(path))).content, '长路径预览');
  const deep = Array(38).fill('层').join('/');
  dir(deep);
  write(deep + '/end.txt', 'nested');
  assert.equal((await read(preview(deep + '/end.txt'))).content, 'nested');
  if (process.platform === 'win32') {
    const name = '长'.repeat(120) + '.md';
    write(folder + '/' + name, 'windows');
    assert.equal((await read(preview(folder + '/' + name))).content,'windows');
  }
  const results = [];
  for (let i=0; i<106; i++) write(folder + '/page-' + i + '.txt');
  let cursor;
  do {
    const page = await read({...list(folder), cursor});
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 512 * 1024);
    results.push(...paths(page));
    cursor = page.next;
  } while (cursor);
  assert.equal(results.length, process.platform === 'win32' ? 108 : 107);
  assert.equal(new Set(results).size, results.length);
});

test('lists directories before files and searches relative paths, never file contents', async t => {
  const { dir, write, read } = fixture(t);
  dir('中文 项目');
  dir('.github/workflows');
  write('中文 项目/入口.ts', '只搜索文件名');
  write('.github/workflows/check.yml');
  for (const name of ['README.md', 'vite.config.ts', 'tsconfig.json', 'auth.ts', 'env.d.ts', '.gitignore']) write(name);
  const result = await read(list());
  assert.deepEqual(result.entries.map(entry => entry.kind), ['directory', 'directory', ...Array(6).fill('file')]);
  assert.deepEqual((await read(list('中文 项目'))).entries, [{ path: '中文 项目/入口.ts', kind: 'file' }]);
  assert.deepEqual(paths(await read(search('中文 项目/入'))), ['中文 项目/入口.ts']);
  assert.deepEqual(paths(await read(search('只搜索文件名'))), []);
  assert.deepEqual(paths(await read(search('GitHub/work'))), ['.github/workflows', '.github/workflows/check.yml']);
  assert.equal((await read(preview('中文 项目/入口.ts'))).content, '只搜索文件名');
});

test('limits listing pages, results and search depth without emitting absolute paths', async t => {
  const { dir, write, read } = fixture(t);
  dir('test');
  for (let i = 0; i < 105; i++) write('test/item' + i);
  // Exercise the count and depth limits independently of volume latency.
  t.mock.method(performance, 'now', () => 0);
  const first = await read(list('test'));
  assert.equal(first.entries.length, 100);
  assert.equal(typeof first.next, 'string');
  const second = await read({ ...list('test'), cursor: first.next });
  assert.equal(second.next, undefined);
  assert.deepEqual([...paths(first), ...paths(second)], Array.from({ length: 105 }, (_, i) => 'test/item' + i));
  const results = await read(search('item'));
  assert.equal(results.entries.length, 100);
  assert.equal(results.partial, true);
  const deep = 'd/'.repeat(12);
  dir(deep);
  write(deep + 'hidden.txt');
  assert.deepEqual(await read(search('hidden')), { entries: [], partial: true });
});

test('a page invalidated by a deletion cannot skip the next file or mix directory snapshots', async t => {
  const { root, dir, write, read } = fixture(t);
  t.mock.method(performance, 'now', () => 0);
  dir('folder');
  for (let i = 0; i <= 100; i++) write('folder/item' + i);
  const first = await read(list('folder'));
  assert.equal(first.entries.length, 100);
  assert.match(first.next, /^100\.[\w-]{43}$/);
  const next = { ...list('folder'), cursor: first.next };
  // Editing content alone does not move the listing boundary.
  write('folder/item1', 'updated');
  assert.deepEqual(paths(await read(next)), ['folder/item100']);
  renameSync(join(root, 'folder/item0'), join(root, 'moved'));
  await assert.rejects(read(next), { code: 'stale_cursor' });
  const fresh = await read(list('folder'));
  assert.equal(fresh.next, undefined);
  assert.deepEqual(paths(fresh), Array.from({ length: 100 }, (_, i) => 'folder/item' + (i + 1)));
  // Replacing one name restores the count, not the original ordering.
  write('folder/item101');
  await assert.rejects(read(next), { code: 'stale_cursor' });
  const updated = await read(list('folder'));
  assert.deepEqual(paths(await read({ ...next, cursor: updated.next })), ['folder/item101']);
  await assert.rejects(read({ ...next, cursor: '100' }), { code: 'stale_cursor' });
});

test('a slow listing can continue at the first unchecked entry and a timed out search is marked partial', async t => {
  const { write, read } = fixture(t);
  const all = Array.from({ length: 12 }, (_, i) => 'item' + i);
  for (const path of all) write(path);
  let now = 0, checks = 0;
  const clock = t.mock.method(performance, 'now', () => now);
  const first = await read(list(), { verify() { if (++checks === 5) now += 10000; } });
  assert.ok(first.next && first.entries.length > 0 && first.entries.length < all.length);
  const last = await read({ ...list(), cursor: first.next });
  assert.deepEqual([...paths(first), ...paths(last)], all);
  clock.mock.mockImplementation(() => now += 10000);
  assert.deepEqual(await read(search('item')), { entries: [], partial: true });
});

test('rejects malformed, ambiguous, Windows device, stream and traversal paths before lookup', async t => {
  const { read, root } = fixture(t);
  for (const path of ['', '.', '..', 'a//b', 'a/./b', 'a/../b', '/etc/passwd', 'ab\\cd', 'C:/a',
    'C:foo', '\\\\?\\C:\\t', '\\\\.\\pipe', '\\\\host\\share', 'test.txt:stream', 'a\0b', 'a\nb', 'a\u202eb',
    'aux.txt', 'nul', 'LPT1.dat', 'com².md', 'conin$', 'a. ', 'app/.', 'x/', 't'.repeat(256), 'a/'.repeat(128) + 'z']) {
    await assert.rejects(read(preview(path)), { code: 'invalid_request' });
  }
  for (const input of [null, [], { action: 'constructor' }, { ...list(), root }, { ...list(), cursor: 100 },
    { ...list(), cursor: '0000' }, { ...list(), cursor: '2100' }, { ...list(), cursor: '100.bad' },
    { ...list(), cursor: '2100.' + 'a'.repeat(43) }, { ...search('a'), path: 'b' },
    { ...preview('file'), cursor: '100' }, search('   '), search('a\nb'), search('x'.repeat(257))]) {
    await assert.rejects(read(input), { code: 'invalid_request' });
  }
  await assert.rejects(read(preview('missing.ts')), error => error.code === 'not_found' && !error.message.includes(root));
  await assert.rejects(read(list(), { root: './relative' }), denied);
  await assert.rejects(read(list(), { verify: undefined }), denied);
});

test('private names and internal directories cannot be reached via search or direct paths', async t => {
  const { dir, write, read } = fixture(t);
  for (const path of ['.git', '.ssh', '.vscode', '.config', '.codex', 'node_modules']) {
    dir(path);
    write(path + '/info');
    await assert.rejects(read(preview(path + '/info')), denied);
    await assert.rejects(read(list(path)), denied);
  }
  for (const path of ['.env', '.ENV.local', 'token.json', 'secrets.yaml', '.npmrc', 'app.env.production',
    'login.key', 'dev.pem.bak', 'id_ed25519', 'auth.json', 'service-account.json', 'local.settings.json',
    'credentials.json', 'user.db', 'keystore.p12']) {
    write(path);
    await assert.rejects(read(preview(path)), denied);
  }
  assert.deepEqual(await read(list()), { entries: [] });
  assert.deepEqual(await read(search('info')), { entries: [] });
  write('renamed.txt', '-----BEGIN PRIVATE KEY-----\nfixture');
  await assert.rejects(read(preview('renamed.txt')), denied);
});

test('rejects direct grants into private stores and protects explicit secrets in otherwise ordinary files', async t => {
  const { root, dir, write, read } = fixture(t);
  for (const path of ['.git/refs', '.ssh']) {
    dir(path);
    await assert.rejects(read(list(), { root: join(root, path) }), denied);
  }
  dir('src/auth');
  write('src/auth/index.ts', 'export type Config = { apiKey: string }');
  assert.equal((await read(preview('src/auth/index.ts'))).kind, 'text');
  write('config.json', '{"language":"zh"}');
  assert.equal((await read(preview('config.json'))).kind, 'text');
  for (const line of ['EXAMPLE_API_KEY=fixture', '{"clientSecret":"fixture"}', '  access_token: "fixture"']) {
    write('config.json', line);
    await assert.rejects(read(preview('config.json')), denied);
  }
});

test('service data is excluded only inside the granted root and on a component boundary', async t => {
  const { dir, root, base, write, read } = fixture(t);
  dir('services/data');
  dir('services/data-old');
  write('services/data/private.txt');
  write('services/data-old/public.txt');
  const options = { excludedRoots: [base, join(root, 'services/data')] };
  assert.deepEqual(paths(await read(list('services'), options)), ['services/data-old']);
  assert.deepEqual(paths(await read(search('.txt'), options)), ['services/data-old/public.txt']);
  await assert.rejects(read(preview('services/data/private.txt'), options), denied);
  await assert.rejects(read(list(), { excludedRoots: [root] }), denied);
  assert.equal((await read(preview('services/data-old/public.txt'), options)).kind, 'text');
});

test('hard-linked regular files are hidden, including the original name', async t => {
  const { root, write, read } = fixture(t);
  write('first.md');
  try {
    linkSync(join(root, 'first.md'), join(root, 'second.md'));
  } catch (error) {
    if (error.code === 'ENOTSUP') return t.skip('hard links unavailable on this test volume');
    throw error;
  }
  await assert.rejects(read(preview('first.md')), denied);
  await assert.rejects(read(preview('second.md')), denied);
  assert.deepEqual(await read(list()), { entries: [] });
  assert.deepEqual(await read(search('.md')), { entries: [] });
});

test('links and junctions are rejected at every component including the authorized root', async t => {
  const { base, root, write, read } = fixture(t);
  const outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'note.md'), 'unavailable');
  write('inside.md');
  try {
    symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'ENOTSUP', 'EINVAL', 'EISDIR'].includes(error.code)) {
      return t.skip('junctions unavailable on this test volume');
    }
    throw error;
  }
  await assert.rejects(read(list('linked')), denied);
  await assert.rejects(read(preview('linked/note.md')), denied);
  await assert.rejects(read(list(), { root: join(root, 'linked') }), denied);
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'inside.md'), join(root, 'alias.md'));
    await assert.rejects(read(preview('alias.md')), denied);
  }
  assert.deepEqual(paths(await read(list())), ['inside.md']);
  assert.deepEqual(paths(await read(search('note'))), []);
});

test('stops on revoke or abort during traversal and rechecks authority at the return boundary', async t => {
  const { read, write } = fixture(t);
  for (let i = 0; i < 76; i++) write('test' + i);
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(read(search('nothing'), {
    signal: controller.signal,
    verify() { if (++count === 5) controller.abort(); },
  }), { code: 'cancelled' });
  await assert.rejects(read(list(), { signal: controller.signal }), { code: 'cancelled' });
  const small = fixture(t);
  small.write('test0');
  for (const request of [list(), search('test'), preview('test0')]) {
    let expected = 0, checks = 0;
    await small.read(request, { verify() { expected++; } });
    assert.ok(expected > 1);
    await assert.rejects(small.read(request, { verify() {
      if (++checks === expected) throw Error('private detail');
    } }), { ...denied, message: 'grant_denied' });
  }
});

test('file actions authorize the opened directory before descending into a path', async t => {
  const { read, write, dir } = fixture(t);
  dir('src');
  write('src/example.txt');
  for (const request of [list('src'), search('example'), preview('src/example.txt')]) {
    let opened = 0;
    await assert.rejects(read(request, { verify(stat) {
      if (!stat) return;
      if (stat.isDirectory() && stat.ino) opened++;
      return false;
    } }), denied);
    assert.equal(opened, 1);
  }
});

test('a replaced root or file invalidates the opened handle before returning data', async t => {
  for (const target of ['root', 'file']) {
    const { read, root, base, write } = fixture(t);
    write('note.md');
    let checks = 0, attempted = false;
    await assert.rejects(read(preview('note.md'), { verify() {
      if (++checks !== (target === 'root' ? 2 : 4)) return;
      attempted = true;
      const original = target === 'root' ? root : join(root, 'note.md');
      renameSync(original, join(base, 'original'));
      if (target === 'root') mkdirSync(root);
      write('note.md', 'replacement');
    } }), denied);
    assert.equal(attempted, true);
  }
});

test('text is plain UTF-8 with bounded, codepoint-safe previews; binary and oversized bytes are withheld', async t => {
  const { read, write } = fixture(t);
  for (const [name, content] of [['empty', ''], ['a.html', '<script>1</script>'], ['a.svg', '<svg/>']]) {
    write(name, content);
    assert.deepEqual(await read(preview(name)),
      { path: name, size: Buffer.byteLength(content), kind: 'text', mime: 'text/plain', content });
  }
  const prefix = 'a'.repeat(128 * 1024 - 1);
  write('text.ts', prefix + '中文');
  const text = await read(preview('text.ts'));
  assert.equal(text.truncated, true);
  assert.equal(text.content, prefix);
  for (const data of [Buffer.from([0, 1]), Buffer.from([0xff, 0x80]), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    write('binary.png', data);
    assert.deepEqual(await read(preview('binary.png')),
      { path: 'binary.png', kind: data.length > 2 ? 'large' : 'binary', size: data.length });
  }
});

function png(width, height, animated = false) {
  function chunk(name, data) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(name, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    ...(animated ? [chunk('acTL', Buffer.from('0000000200000000', 'hex'))] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, 0]))), chunk('IEND', Buffer.alloc(0))]);
}

test('only dimension-bounded static image data is returned as base64, independent of the suffix', async t => {
  const { read, write } = fixture(t);
  const jpeg = Buffer.from('ffd8ffdb004300' + '01'.repeat(64) + 'ffc0000b080001000101011100' +
    'ffc400260001' + '00'.repeat(16) + '1001' + '00'.repeat(16) + 'ffda0008010100003f003fffd9', 'hex');
  const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
  for (const [mime, data] of [['image/png', png(1, 1)], ['image/jpeg', jpeg], ['image/webp', webp]]) {
    write('photo.txt', data);
    assert.deepEqual(await read(preview('photo.txt')),
      { path: 'photo.txt', size: data.length, kind: 'image', mime, content: data.toString('base64') });
  }
  const animated = Buffer.from(webp);
  animated.write('ANIM', 12);
  const malformed = png(1, 1);
  malformed[31] ^= 1;
  for (const data of [malformed, png(10000, 1), png(5000, 5000), png(1, 1, true), animated,
    jpeg.subarray(0, -3), webp.subarray(0, -4), Buffer.from('GIF89a\x01\x00')]) {
    write('bad.png', data);
    assert.deepEqual(await read(preview('bad.png')), { path: 'bad.png', size: data.length, kind: 'binary' });
  }
});
