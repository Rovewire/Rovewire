// Shared by browser preflight and the local service. Byte counts are decoded sizes.
const MIB = 1024 * 1024;
const FILE_BYTES = 8 * MIB;
const TOTAL_BYTES = 16 * MIB;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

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

export function attachmentPolicy(profile) {
  const features = Array.isArray(profile?.features) ? profile.features : [];
  const writable = name => features.find(f => f.name === name && f.directions?.includes('write'));
  const image = writable('content.image');
  const file = writable('content.file');
  const submit = writable('message.submit');
  if (!submit || (!image && !file)) return null;
  const limit = (value, fallback) => value == null ? fallback
    : Number.isSafeInteger(value) && value >= 0 ? Math.min(value, fallback) : 0;
  const imageLimit = image?.limits?.image_bytes ?? image?.limits?.inline_image_bytes
    ?? (profile.host_ref === 'dsh:local' ? 32768 : TOTAL_BYTES);
  return {
    images: Boolean(image),
    files: Boolean(file),
    imageBytes: limit(imageLimit, TOTAL_BYTES),
    imageCount: limit(image?.limits?.image_count, 8),
    fileBytes: limit(profile.limits?.file_bytes, FILE_BYTES),
    startOnly: submit.modes?.includes('start') === true,
  };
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
  const policy = session?.attachmentPolicy;
  if (!policy || session.mode === 'read') reject('此会话不支持附件，请移除附件后再发送');
  if (session.running && policy.startOnly) reject('追加消息只支持文本，请等待本轮结束或移除附件');
  if (items.length > 8) reject('每轮最多 8 个附件，请减少选择', 'invalid_request');
  let total = 0, images = 0, imageBytes = 0;
  for (const item of items) {
    const bytes = Number(item?.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0) reject('附件信息无效，请重新选择', 'invalid_request');
    if (bytes > policy.fileBytes) reject(`单个附件不能超过 ${size(policy.fileBytes)}，请选择更小的文件`, 'payload_too_large');
    total += bytes;
    if (item.kind === 'image' && IMAGE_TYPES.includes(item.media_type)) {
      if (!policy.images) reject('此会话不支持图片，请移除图片');
      images++;
      imageBytes += bytes;
    } else if (item.kind === 'file' && item.media_type === 'application/octet-stream') {
      if (!policy.files) reject('此会话仅支持 PNG、JPEG、GIF 和 WebP 图片，请移除其他文件');
    } else {
      reject('附件类型无效，请重新选择', 'invalid_request');
    }
  }
  if (images > policy.imageCount) reject(`每轮最多 ${policy.imageCount} 张图片，请减少选择`, 'payload_too_large');
  if (imageBytes > policy.imageBytes) reject(`图片合计超过 ${size(policy.imageBytes)}，请压缩或减少图片`, 'payload_too_large');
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
