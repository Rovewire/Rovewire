// The service enforces these ceilings against the delivered bytes. File
// names and MIME types supplied by a picker carry no authority.
const fileLimit = 8 * 1024 * 1024;
const batchLimit = 16 * 1024 * 1024;
const images = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function attachmentKind(bytes) {
  const header = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
  let type;
  if (header.startsWith('\x89PNG\r\n\x1a\n')) type = 'image/png';
  else if (header.startsWith('\xff\xd8\xff')) type = 'image/jpeg';
  else if (/^GIF8[79]a/.test(header)) type = 'image/gif';
  else if (/^RIFF[\s\S]{4}WEBP/.test(header)) type = 'image/webp';
  return type ? {kind:'image', media_type:type} : {kind:'file', media_type:'application/octet-stream'};
}

export function attachmentPolicy(manifest) {
  const submit = manifest?.operations?.['message.submit'];
  const types = manifest?.content;
  const limit = manifest?.limits?.transfer_bytes;
  if (!submit?.enabled || !Array.isArray(submit.modes) || !submit.modes.includes('start') ||
      !Array.isArray(types) || !Number.isSafeInteger(limit) || limit <= 0) return null;
  const images = types.includes('image'), files = types.includes('file');
  return images || files ? {images,files,fileBytes:Math.min(fileLimit,limit)} : null;
}

function reject(code = 'unsupported_semantics') {
  throw Object.assign(Error(code), {code});
}

export function validateAttachments(session, items) {
  if (!items.length) return;
  const policy = session?.attachmentPolicy;
  if (!policy || session.mode === 'read' || session.running) reject();
  if (items.length > 8) reject('invalid_request');
  let total = 0;
  for (const item of items) {
    const bytes = Number(item?.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0 ||
        (typeof item?.bytes !== 'number' && item?.bytes !== String(bytes))) reject('invalid_request');
    total += bytes;
    if (bytes > policy.fileBytes || bytes > fileLimit || total > batchLimit) reject('payload_too_large');
    if (item.kind === 'image' && images.has(item.media_type)) {
      if (session.imageInputDisabled || !policy.images) reject();
    } else if (item.kind === 'file' && item.media_type === 'application/octet-stream') {
      if (!policy.files) reject();
    } else reject('invalid_request');
  }
}
