// Shared by browser preflight and the local service. Byte counts are decoded sizes.
const MIB = 1024 * 1024;
const FILE_BYTES = 8 * MIB;
const TOTAL_BYTES = 16 * MIB;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const IMAGE_INPUT_DISABLED = '当前模型未启用图片输入，请移除图片或切换模型';

export function attachmentKind(bytes) {
  // A file picker may supply an empty MIME type or infer one from the extension.
  // The Gateway still decodes each candidate before passing it to the host.
  const starts = (...prefix) => prefix.every((b, i) => bytes[i] === b);
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  let type;
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) type = 'image/png';
  else if (starts(255, 216, 255)) type = 'image/jpeg';
  else if (/^GIF8[79]a/.test(header)) type = 'image/gif';
  else if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') type = 'image/webp';
  return type ? { kind: 'image', media_type: type } : { kind: 'file', media_type: 'application/octet-stream' };
}

export function attachmentPolicy(manifest) {
  const submit = manifest?.operations?.['message.submit'];
  const types = manifest?.content;
  const transferBytes = manifest?.limits?.transfer_bytes;
  if (!submit?.enabled || !submit.modes.includes('start') || !Array.isArray(types) ||
      !Number.isSafeInteger(transferBytes) || transferBytes <= 0) return null;
  const images = types.includes('image'), files = types.includes('file');
  if (!images && !files) return null;
  return { images, files, fileBytes: Math.min(transferBytes, FILE_BYTES) };
}

function size(bytes) {
  if (bytes && bytes % MIB === 0) return `${bytes / MIB} MiB`;
  if (bytes && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} B`;
}

function reject(message, code = 'unsupported_semantics') {
  throw Object.assign(Error(message), { code });
}

export function checkAttachments(session, items) {
  if (!items.length) return;
  if (session?.imageInputDisabled && items.some(item => item?.kind === 'image')) reject(IMAGE_INPUT_DISABLED);
  const policy = session?.attachmentPolicy;
  if (!policy || session.mode === 'read') reject('此会话不支持附件，请移除附件后再发送');
  if (session.running) reject('追加消息只支持文本，请等待本轮结束或移除附件');
  if (items.length > 8) reject('每轮最多 8 个附件，请减少选择', 'invalid_request');
  let total = 0;
  for (const item of items) {
    const bytes = Number(item?.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0) reject('附件信息无效，请重新选择', 'invalid_request');
    if (bytes > policy.fileBytes) reject(`单个附件不能超过 ${size(policy.fileBytes)}，请选择更小的文件`, 'payload_too_large');
    total += bytes;
    if (item.kind === 'image' && IMAGE_TYPES.includes(item.media_type)) {
      if (!policy.images) reject('此会话不支持图片，请移除图片');
    } else if (item.kind === 'file' && item.media_type === 'application/octet-stream') {
      if (!policy.files) reject('此会话仅支持 PNG、JPEG、GIF 和 WebP 图片，请移除其他文件');
    } else {
      reject('附件类型无效，请重新选择', 'invalid_request');
    }
  }
  if (total > TOTAL_BYTES) reject('附件合计超过 16 MiB，请减少选择', 'payload_too_large');
}

export async function preflightFiles(files, session, selected = []) {
  if (files.some(file => file.size > FILE_BYTES)) reject('单文件不能超过 8 MiB', 'payload_too_large');
  if (!session) return;
  if (files.length + selected.length > 8) reject('每轮最多 8 个附件，请减少选择', 'invalid_request');
  const incoming = await Promise.all(files.map(async file => ({
    ...attachmentKind(new Uint8Array(await file.slice(0, 12).arrayBuffer())), bytes: file.size,
  })));
  checkAttachments(session, [...selected, ...incoming]);
}
