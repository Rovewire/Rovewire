// Shared by browser preflight and the local service. Byte counts are decoded sizes.
const MIB = 1024 * 1024;
const FILE_BYTES = 8 * MIB;
const TOTAL_BYTES = 16 * MIB;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const IMAGE_INPUT_DISABLED = '当前模型未启用图片输入，请移除图片或切换模型';

export function attachmentAccept(session) {
  const policy = session?.attachmentPolicy;
  return policy?.images && !policy.files && !session.imageInputDisabled ? IMAGE_TYPES.join(',') : '';
}

const labels = { file: '文件', image: '图片', video: '视频', audio: '音频' };
const textFile = /\.(?:txt|md|json|csv|log|ts|js|css|py|toml|ya?ml)$/i;

// The display kind never changes the verified wire kind. In particular,
// R3 sends a movie as a file, even when the client can play a local copy.
export function attachmentDetails(item, inbox = []) {
  const wire = item?.type || item?.kind;
  const base = Object.hasOwn(labels, wire) ? wire : 'file';
  const state = item?.availability;
  if (state && state !== 'available') {
    const detail = state === 'restricted' ? '内容受限' : state === 'not_recorded' ? '未记录' : '暂不可用';
    return { type: base, name: labels[base], detail, unavailable: true };
  }
  const id = item?.resourceId ?? item?.resource_id;
  const resourceId = Object.hasOwn(labels, wire) && typeof id === 'string' && id && state === 'available'
    ? id : undefined;
  const local = resourceId && inbox.find(f => f.resource_id === resourceId && f.kind === base &&
    (!f.availability || f.availability === 'available') && (!item.sha256 || item.sha256 === f.sha256) &&
    (item.bytes == null || Number(f.bytes) === Number(item.bytes)));
  const value = local || item || {};
  const rawName = value.name ?? value.filename;
  const name = typeof rawName === 'string'
    ? rawName.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, '').trim() : '';
  const mime = String(value.mediaType ?? value.media_type ?? value.mimeType ?? '').toLowerCase().split(';')[0];
  let type = base;
  if (base === 'file') {
    if (IMAGE_TYPES.includes(mime) || /\.(?:png|jpe?g|webp|gif)$/i.test(name)) type = 'image';
    else if (mime.startsWith('video/') || /\.(?:mp4|m4v|webm|mov|mkv|avi|ogv)$/i.test(name)) type = 'video';
    else if (mime.startsWith('audio/') || /\.(?:mp3|m4a|ogg|wav|flac|aac|opus)$/i.test(name)) type = 'audio';
  }
  const bytes = /^\d+$/.test(value.bytes) && Number.isSafeInteger(Number(value.bytes)) ? Number(value.bytes) : null;
  const format = (type === 'video' || type === 'audio') && base === 'file' ? labels[type] + '文件' : labels[type];
  const detail = [name ? format : '', bytes == null ? '' : size(bytes)].filter(Boolean).join(' · ');
  return { type, name: name || format, detail, bytes, size: bytes == null ? '' : size(bytes), resourceId, sha256: value.sha256,
    preview: type === 'file' ? (textFile.test(name) ? 'text' : null) : type };
}

// Local uploads live only in this tab. A transport may implement
// readMedia({session, item, signal}) -> Promise<Blob>
// for explicitly available history resources. Message URLs are never fetched.
export function createMediaReader(transport) {
  const uploads = new Map();
  const pending = new Map();
  const waiting = [];
  let reading = 0;
  let total = 0;

  function clear() {
    for (const job of pending.values()) job.controller.abort();
    pending.clear();
    uploads.clear();
    total = 0;
  }

  function remember(meta, bytes) {
    const id = meta.resource_id;
    if (!id || bytes.byteLength > FILE_BYTES) return;
    total -= uploads.get(id)?.blob.size || 0;
    uploads.delete(id);
    const blob = new Blob([bytes], { type: meta.media_type });
    uploads.set(id, { blob, sha256: meta.sha256 });
    total += blob.size;
    while (uploads.size > 8 || total > TOTAL_BYTES) {
      const first = uploads.keys().next().value;
      total -= uploads.get(first).blob.size;
      uploads.delete(first);
    }
  }

  function local(item) {
    const saved = uploads.get(item.resourceId);
    return saved && item.sha256 && item.sha256 === saved.sha256 ? saved.blob : null;
  }

  function canRead(session, item) {
    if (!item?.resourceId || item.unavailable || item.bytes > FILE_BYTES) return false;
    return Boolean(local(item)) || (typeof transport.readMedia === 'function' &&
      transport.canReadMedia?.(session, item) === true);
  }

  function canPreview(session, item) {
    if (!item?.preview || !canRead(session, item)) return false;
    return item.preview === 'image' || item.preview === 'text' || transport.mediaPlayback === true;
  }

  async function load(session, item, signal) {
    if (!canRead(session, item)) reject('当前附件暂不可用');
    signal.throwIfAborted();
    const blob = local(item) || await transport.readMedia({ session, item, signal });
    signal.throwIfAborted();
    if (!(blob instanceof Blob) || blob.size > FILE_BYTES || (item.bytes != null && item.bytes !== blob.size)) {
      reject('附件大小不匹配或超过预览上限');
    }
    if (item.sha256) {
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const actual = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      if (actual !== item.sha256) reject('附件校验失败');
    }
    signal.throwIfAborted();
    return blob;
  }

  // The Gateway link is shared with live events and turn controls. Coalesce
  // matching visible tiles and leave capacity for interactive operations.
  function pump() {
    while (reading < 3 && waiting.length) {
      const job = waiting.shift();
      reading++;
      load(job.session, job.item, job.controller.signal).then(job.resolve, job.reject).finally(() => {
        reading--;
        pump();
      });
    }
  }

  async function read(session, item, signal) {
    signal.throwIfAborted();
    if (!canRead(session, item)) reject('当前附件暂不可用');
    const key = JSON.stringify([session.key, session.viewId, session.epoch, session.mode,
      session.bindingId, session.sessionId, item.resourceId, item.sha256, item.bytes]);
    let job = pending.get(key);
    if (!job) {
      job = { session, item, controller: new AbortController(), users: 0 };
      job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
      pending.set(key, job);
      waiting.push(job);
      pump();
    }
    job.users++;
    const release = () => {
      if (--job.users) return;
      if (pending.get(key) === job) pending.delete(key);
      job.controller.abort();
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      const blob = await job.promise;
      signal.throwIfAborted();
      return blob;
    } finally {
      signal.removeEventListener('abort', release);
      if (!signal.aborted) release();
    }
  }

  // A desktop transport may expose native operations on a bound resource.
  // Never pass paths or commands from assistant text to a shell.
  function fileActions(session, item) {
    if (!item?.resourceId || item.unavailable) return [];
    const ref = { sessionKey: session.key, viewId: session.viewId, resourceId: item.resourceId };
    return [['openWith', '打开方式…'], ['showInFolder', '在文件夹中显示']]
      .filter(([op]) => typeof transport[op] === 'function' && transport.canFileAction?.(op, ref) === true)
      .map(([op, label]) => ({ label, run: () => {
        if (!transport.canFileAction(op, ref)) reject('文件操作已不可用');
        return transport[op](ref);
      } }));
  }

  return { remember, clear, canRead, canPreview, read, fileActions };
}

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

export function size(bytes) {
  if (bytes >= MIB) return `${+(bytes / MIB).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${+(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export class AttachmentError extends Error {}

// Only local validation supplies display copy. Native file and transport
// errors can contain a private path or a browser-specific exception.
export function attachmentProblem(error, step) {
  if (error instanceof AttachmentError) return error.message;
  if (step === 'save') return '未能另存文件，请检查保存位置是否可用。';
  if (step === 'upload') return '未能添加文件，请在连接恢复后重新选择。';
  return '无法读取所选文件，请确认文件仍可访问。';
}

function reject(message, code = 'unsupported_semantics') {
  throw Object.assign(new AttachmentError(message), { code });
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
