import { uiModule } from './layout.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { link, mkdir, open, unlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
const { attachmentKind, checkAttachments: validateAttachments } = await uiModule('attachments');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw Object.assign(Error(message), { code: 'invalid_request' }); };

export async function deliver(transport, meta, bytes) {
  if (typeof meta.name !== 'string' || !meta.name || meta.sha256 !== digest(bytes)) fail('文件校验失败');
  if (bytes.length > 8 * 1024 * 1024) fail('单文件超过上限');
  const { upload_id, offset } = await transport.transfer('begin', {
    name: meta.name, transfer_id: meta.transfer_id, bytes: String(bytes.length),
    sha256: meta.sha256, ...attachmentKind(bytes),
  });
  for (let n = Number(offset); n < bytes.length;) {
    const block = bytes.subarray(n, n + 32768);
    const reply = await transport.transfer('write', { upload_id, offset: String(n),
      data: block.toString('base64'), chunk_sha256: digest(block) });
    n += block.length;
    if (Number(reply.next_offset) !== n) fail('文件进度不一致');
  }
  return transport.transfer('finish', { upload_id });
}

export async function checkAttachments(transport, entry, ids) {
  if (!Array.isArray(ids) || ids.length > 8 || ids.some(id => typeof id !== 'string' || !id)
    || new Set(ids).size !== ids.length) fail('每轮最多 8 个不同附件');
  const items = [];
  // Validate the entire immutable selection before granting any session access.
  for (const id of ids) {
    const item = await transport.transfer('finish', { upload_id: id });
    if (item.resource_id !== id) fail('附件标识不一致');
    items.push(item);
  }
  validateAttachments(entry, items);
  return items;
}

// Forward only locally delivered files explicitly selected for a remote turn.
// The other device receives bytes, never a usable local storage reference.
export async function readDelivery(transport, id) {
  const meta = await transport.transfer('finish', { upload_id:id });
  const size = Number(meta.bytes);
  if (meta.resource_id !== id || !Number.isSafeInteger(size) || size < 0 || size > 8 * 1024 * 1024) fail('附件信息无效');
  const bytes = Buffer.alloc(size);
  for (let n = 0; n < size;) {
    const part = await transport.transfer('read', {resource_id:id,expected_sha256:meta.sha256,
      offset:String(n),max_bytes:262144});
    const block = Buffer.from(part.data,'base64');
    if (!block.length || n + block.length > size || n + block.length !== Number(part.next_offset)) fail('附件进度不一致');
    block.copy(bytes,n);
    n += block.length;
  }
  if (digest(bytes) !== meta.sha256) fail('文件校验失败');
  return {name:meta.name,sha256:meta.sha256,data:bytes.toString('base64')};
}

export async function grantAttachments(transport, entry, ids) {
  const items = await checkAttachments(transport, entry, ids);
  const parts = [];
  for (const item of items) {
    const resource_id = item.resource_id;
    const grant = await transport.transfer('grant', { ...entry.target, resource_id });
    if (['sha256', 'bytes', 'kind', 'media_type'].some(field => grant[field] !== item[field])) {
      fail('附件授权与送达信息不一致');
    }
    parts.push({ id: `file-${parts.length}`, type: grant.kind, resource_id });
  }
  // Pi accepts text, then images, then files. Preserve order within each group.
  return parts.sort((a, b) => Number(b.type === 'image') - Number(a.type === 'image'));
}

export function saveName(original, index) {
  let name = original.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, '_').replace(/[ .]+$/u, '') || 'file';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || name.startsWith('.')) name = '_' + name;
  const suffix = index ? ' (' + index + ')' : '';
  const ext = name.match(/\.[^.]{1,16}$/u)?.[0] || '';
  let stem = name.slice(0, name.length - ext.length);
  while (Buffer.byteLength(stem + suffix + ext) > 255) stem = Array.from(stem).slice(0, -1).join('');
  return stem + suffix + ext;
}

export async function saveCopy(transport, id) {
  const meta = await transport.transfer('finish', { upload_id: id });
  const dir = join(homedir(), 'Downloads');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) fail('另存目录无效');
  const tmp = join(dir, '.' + randomUUID());
  const out = await open(tmp, 'wx', 0o600);
  try {
    const hash = createHash('sha256');
    let n = 0;
    try {
      while (n < Number(meta.bytes)) {
        const part = await transport.transfer('read', { resource_id: id, expected_sha256: meta.sha256,
          offset: String(n), max_bytes: 262144 });
        const data = Buffer.from(part.data, 'base64');
        if (!data.length || n + data.length !== Number(part.next_offset)) fail('读取进度不一致');
        hash.update(data);
        await out.writeFile(data);
        n += data.length;
      }
      await out.sync();
    } finally { await out.close(); }
    if (n !== Number(meta.bytes) || hash.digest('hex') !== meta.sha256) fail('另存校验失败');
    for (let i = 0; i < 1000; i++) {
      const name = saveName(meta.name, i);
      try {
        await link(tmp, join(dir, name));
        return { name, directory: dir, bytes: n, sha256: meta.sha256 };
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    fail('重名副本过多');
  } finally { await unlink(tmp); }
}
