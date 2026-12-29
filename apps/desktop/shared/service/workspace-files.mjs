import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { crc32 } from 'node:zlib';

const PAGE = 100;
const MAX_LIST = 2048;
const MAX_SEARCH = 4096;
const MAX_TEXT = 128 * 1024;
const MAX_FILE = 2 * 1024 * 1024;
// Limit open ancestors independently of path length. Windows counts UTF-16
// units. POSIX filesystem calls here use encoded bytes.
const maxComponents = 128;
const fitsPath = path => windows ? path.length <= 32760 : Buffer.byteLength(path) < 4096;
const options = { bigint: true };
const windows = process.platform === 'win32';
const order = new Intl.Collator('zh-Hans', { numeric: true });
const cursorKey = randomBytes(32);

function fail(code = 'grant_denied') {
  throw Object.assign(Error(code), { code });
}

const invalid = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd<>:"\\|?*]/u;
const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
const privateDirectory = /^(?:\.(?:git|hg|svn|ssh|aws|gnupg|kube|docker|azure|password-store)|node_modules)$/i;
const projectDot = /^\.(?:github|gitlab|changeset|gitignore|gitmodules|gitattributes|editorconfig|dockerignore|npmignore|prettierignore|eslintignore|(?:prettier|eslint|stylelint)rc(?:\.(?:json|ya?ml|[mc]?js))?)$/i;
const privateName = /^(?:appdata|node_modules|__pycache__|system volume information|\$recycle\.bin|authorized_keys|known_hosts|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|kubeconfig|netrc|npmrc|nuget\.config|gradle\.properties|wp-config\.php|launchsettings\.json|settings\.xml|appsettings\.development\.json)(?:[.~]|$)/i;
const secret = /(?:^|[._ -])(?:secrets?|credentials?|api[-_]?keys?|access[-_]?keys?|private[-_]?keys?|service[-_]?accounts?|client[-_]?secrets?|keystores?|passwords?|passwd|(?:auth|access|refresh)[-_]?tokens?)(?:[._ ~-]|$)/i;
const privateExt = /\.(?:env|key|pem|p8|p12|pfx|pub|der|crt|cer|jks|pkcs\d+|ppk|kdbx?|keychain|gpg|ovpn|tfvars|tfstate|sqlite3?|db)(?:[.~]|$)/i;
const keyBlock = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE|SECRET) KEY(?: BLOCK)?-----/;
const assignment = /(?:^|[{,])[ \t]*["']?(?:[A-Z0-9]+_)*(?:API[_-]?KEY|ACCESS[_-]?KEY|ACCESS[_-]?TOKEN|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|TOKEN|PASSWORD|SECRET)["']?[ \t]*(?:=[ \t]*\S|:[ \t]*["'][^"'\s])/im;

function validName(name) {
  return name && !invalid.test(name) && !/[ .]$/.test(name) && !device.test(name) &&
    (windows ? name.length : Buffer.byteLength(name)) <= 255 && !(windows && /~\d+(?:\.|$)/.test(name));
}

function permitted(name, directory) {
  if ((name.startsWith('.') && !projectDot.test(name)) || privateName.test(name) ||
      privateExt.test(name) || secret.test(name)) return false;
  // Keep ordinary source names such as auth.ts and env.d.ts visible.
  if (directory && /^auth$/i.test(name)) return true;
  return !/(?:^|[._-])(?:local|auth|tokens?|keys?|cookies?|env)(?:[._-]|$)/i.test(name) ||
    /\.(?:[cm]?[jt]sx?|rs|go|py|md)$/i.test(name);
}

function validate(input) {
  const fields = { list: ['action', 'path', 'cursor'], search: ['action', 'query'], preview: ['action', 'path'] };
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.action !== 'string' || !Object.hasOwn(fields, input.action) ||
      Object.keys(input).some(key => !fields[input.action].includes(key))) fail('invalid_request');
  const { action, query, path, cursor } = input;
  if (action === 'search') {
    if (typeof query !== 'string' || !query.trim() || query.length > 256 || invalid.test(query) ||
        query.startsWith('/') || query.split('/').includes('..')) fail('invalid_request');
    return [];
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d{0,3}(?:\.[\w-]{43})?$/.test(cursor) ||
      Number.parseInt(cursor, 10) >= MAX_LIST)) fail('invalid_request');
  if (path === '' && action === 'list') return [];
  if (typeof path !== 'string' || !fitsPath(path)) fail('invalid_request');
  const parts = path.split('/');
  if (parts.length > maxComponents || !parts.every(validName)) fail('invalid_request');
  if (!parts.every((name, i) => permitted(name, action === 'list' || i < parts.length - 1))) fail();
  return parts;
}

function inside(parent, path) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function matches(stat, original, directory) {
  // Windows can report a different birthtime after reading a WSL share.
  // The open handle pins the volume + inode throughout the operation.
  if (stat.dev !== original.dev || !stat.ino || stat.ino !== original.ino ||
      ((!windows || stat.dev) && stat.birthtimeNs !== original.birthtimeNs)) return false;
  if (directory) return stat.isDirectory();
  return stat.isFile() && stat.nlink === 1n && stat.size === original.size &&
    stat.ctimeNs === original.ctimeNs && stat.mtimeNs === original.mtimeNs;
}

// Keep ancestors open throughout the operation. On Linux, resolve the next
// component relative to the pinned descriptor, not a mutable path prefix.
// Other platforms also verify the opened identity and canonical path twice.
async function withHandle(parent, name, directory, use) {
  const full = parent ? join(parent.full, name) : name;
  const lookup = parent ? join(parent.anchor, name) : name;
  const stat = await lstat(lookup, options);
  if (!matches(stat, stat, directory) || parent && stat.dev !== parent.stat.dev ||
      await realpath(lookup) !== full) fail();
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    constants.O_NOCTTY | (directory ? constants.O_DIRECTORY : 0);
  const file = await open(lookup, flags);
  try {
    const anchor = process.platform === 'linux' ? '/proc/self/fd/' + file.fd : full;
    async function confirm() {
      const opened = await file.stat(options);
      if (!matches(opened, stat, directory) ||
          !matches(await lstat(full, options), stat, directory) ||
          await realpath(full) !== full || (anchor !== full && await realpath(anchor) !== full)) fail();
      return opened;
    }
    const opened = await confirm();
    const result = await use({ full, anchor, stat: opened, file });
    await confirm();
    return result;
  } finally {
    await file.close();
  }
}

async function inspect(dir, name) {
  const item = join(dir.anchor, name);
  try {
    const stat = await lstat(item, options);
    if (!stat.ino || stat.dev !== dir.stat.dev || stat.isSymbolicLink() ||
        windows && await realpath(item) !== join(dir.full, name)) return;
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile() && stat.nlink === 1n) return 'file';
  } catch {
    // A vanished or unreadable entry must not expose its path.
  }
}

// The offset counts sorted candidates, including entries skipped by inspect.
// Check that exact prefix so a changed page cannot silently skip a file.
// The process-local key keeps filenames and directory identities opaque.
function listCursor(dir, prefix, candidates, offset) {
  const stamp = createHmac('sha256', cursorKey);
  stamp.update([dir.stat.dev, dir.stat.ino, prefix, offset].join('\0') + '\0');
  for (let i = 0; i < offset; i++) {
    const item = candidates[i];
    stamp.update(item.kind + '\0' + item.name + '\0');
  }
  return offset + '.' + stamp.digest('base64url');
}

async function browse(dir, input, { check, excluded }) {
  const search = input.action === 'search';
  const query = search ? input.query.trim().normalize().toLowerCase() : '';
  const limit = search ? MAX_SEARCH : MAX_LIST;
  const baseDepth = input.path ? input.path.split('/').length : 0;
  // Repeated deep prefixes must not exhaust the response frame. Search
  // has its own depth bound and never accepts a caller-supplied prefix.
  const pageSize = search ? PAGE : Math.min(PAGE,
    Math.floor((384 * 1024) / (Buffer.byteLength(input.path ?? '') + 1024)));
  // A WSL share can take several round trips per component. Keep every
  // identity check but allow a small number of siblings to make progress.
  const shared = windows && dir.full.startsWith('\\\\');
  const deadline = performance.now() + (shared ? 4500 : search ? 1500 : 3000);
  const entries = [];
  let visited = 0, found = 0, partial = false, next;
  const compare = (a, b) => a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) :
    order.compare(a.path, b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

  async function scan(current, prefix, depth, output, lanes) {
    // Sort candidate names first. Only check identities for the visible
    // page, and let slow volumes continue from the last inspected name.
    const candidates = [], children = [];
    check();
    for await (const item of await opendir(current.anchor)) {
      if (visited >= limit || performance.now() >= deadline) { partial = true; break; }
      if (visited++ % 64 === 0) check();
      const name = item.name;
      const directory = item.isDirectory();
      if ((!directory && !item.isFile()) || !validName(name) || !permitted(name, directory)) continue;
      const path = prefix ? prefix + '/' + name : name;
      if (!fitsPath(join(current.full, name)) || depth + baseDepth >= maxComponents) { partial = true; continue; }
      const match = !search || path.normalize().toLowerCase().includes(query);
      if ((!match && !directory) || excluded(join(current.full, name))) continue;
      candidates.push({ name, path, kind: directory ? 'directory' : 'file', match });
    }
    candidates.sort(compare);
    const start = Number.parseInt(input.cursor ?? '0', 10);
    if (start && (start > candidates.length || input.cursor !== listCursor(current, prefix, candidates, start))) {
      fail('stale_cursor');
    }
    let offset = start;
    while (offset < candidates.length) {
      if (found === pageSize || ((search || offset > start) && performance.now() >= deadline)) {
        if (search) partial = true;
        else next = listCursor(current, prefix, candidates, offset);
        return;
      }
      if ((offset - start) % 32 === 0) check();
      const batch = candidates.slice(offset, offset + Math.min(8, pageSize - found));
      const kinds = await Promise.all(batch.map(row => row.match ? inspect(current, row.name) : row.kind));
      offset += batch.length;
      for (const [i, kind] of kinds.entries()) {
        const row = batch[i];
        if (kind !== row.kind) continue;
        if (row.match) {
          if (found === pageSize) { partial = true; return; }
          output.push({ path: row.path, kind });
          found++;
        }
        if (search && kind === 'directory') children.push(row);
      }
    }
    for (let i = 0; i < children.length; i += lanes) {
      if (depth >= 10 || found === pageSize || visited >= limit || performance.now() >= deadline) {
        partial = true;
        break;
      }
      check();
      const batch = children.slice(i, i + lanes);
      // Split a fixed budget, never multiplying the number of readers at
      // deeper levels. Hold the parent handle until every child is finished.
      const results = await Promise.allSettled(batch.map(async child => {
        const rows = [];
        await withHandle(current, child.name, true, childDir =>
          scan(childDir, child.path, depth + 1, rows, Math.floor(lanes / batch.length)));
        return rows;
      }));
      for (const result of results) {
        if (result.status === 'fulfilled') output.push(...result.value);
        else if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(result.reason?.code)) partial = true;
        else throw result.reason;
      }
    }
  }
  await scan(dir, input.path ?? '', 0, entries, shared ? 4 : 1);
  if (search) entries.sort(compare);
  return { entries, ...(next && { next }), ...(partial && { partial: true }) };
}

function fits(width, height) {
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16_000_000;
}

function staticPng(bytes) {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('latin1', 12, 16) !== 'IHDR' ||
      !fits(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return false;
  let data = false;
  for (let p = 8, chunks = 0; p + 12 <= bytes.length && chunks++ < 2048;) {
    const end = p + 8 + bytes.readUInt32BE(p);
    if (end + 4 > bytes.length || crc32(bytes.subarray(p + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString('latin1', p + 4, p + 8);
    if (type === 'IEND') return data && end === p + 8 && end + 4 === bytes.length;
    if (['acTL', 'fcTL', 'fdAT'].includes(type) || (p > 8 && type === 'IHDR')) return false;
    if (type === 'IDAT' && end > p + 8) data = true;
    p = end + 4;
  }
  return false;
}

function staticJpeg(bytes) {
  if (bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let frame = false;
  for (let p = 2, segments = 0; p + 4 < bytes.length && segments++ < 512;) {
    if (bytes[p++] !== 0xff) return false;
    while (bytes[p] === 0xff) p++;
    if (p + 3 > bytes.length) return false;
    const type = bytes[p++];
    const size = bytes.readUInt16BE(p);
    if (size < 2 || p + size > bytes.length - 2) return false;
    if ([0xc0, 0xc1, 0xc2].includes(type)) {
      if (frame || size < 11 || !fits(bytes.readUInt16BE(p + 5), bytes.readUInt16BE(p + 3))) return false;
      frame = true;
    } else if (type === 0xda) return frame && size >= 8 && p + size < bytes.length - 2;
    p += size;
  }
  return false;
}

function staticWebp(bytes) {
  if (bytes.length < 25 || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let canvas, frame;
  for (let p = 12, chunks = 0; p < bytes.length;) {
    if (++chunks > 128) return false;
    if (p + 8 > bytes.length) return false;
    const type = bytes.toString('latin1', p, p + 4);
    const size = bytes.readUInt32LE(p + 4);
    p += 8;
    if (p + size > bytes.length || type === 'ANIM' || type === 'ANMF') return false;
    if (type === 'VP8X') {
      if (p !== 20 || size !== 10 || bytes[p] & 2) return false;
      canvas = [bytes.readUIntLE(p + 4, 3) + 1, bytes.readUIntLE(p + 7, 3) + 1];
    }
    if (type === 'VP8L' || type === 'VP8 ') {
      if (frame) return false;
      if (type === 'VP8L') {
        if (size <= 5 || bytes[p] !== 0x2f) return false;
        const bits = bytes.readUInt32LE(p + 1);
        frame = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
      } else {
        if (size <= 10 || bytes.readUIntBE(p + 3, 3) !== 0x9d012a) return false;
        frame = [bytes.readUInt16LE(p + 6) & 0x3fff, bytes.readUInt16LE(p + 8) & 0x3fff];
      }
    }
    p += size + size % 2;
    if (p > bytes.length) return false;
  }
  return frame && fits(...frame) && (!canvas || canvas[0] === frame[0] && canvas[1] === frame[1]);
}

function imageType(bytes) {
  if (bytes.length < 12) return;
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && staticPng(bytes)) return 'image/png';
  if (bytes.readUInt16BE() === 0xffd8 && staticJpeg(bytes)) return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.toString('latin1', 8, 12) === 'WEBP' && staticWebp(bytes)) return 'image/webp';
}

async function preview({ file, stat }, path, check) {
  const size = Number(stat.size);
  if (!Number.isSafeInteger(size) || size < 0) fail('payload_too_large');
  if (size > MAX_FILE) return { kind: 'large', path, size };
  const bytes = Buffer.alloc(size);
  for (let n = 0; n < size;) {
    check();
    const { bytesRead } = await file.read(bytes, n, Math.min(size - n, 256 * 1024), n);
    if (!bytesRead) fail();
    n += bytesRead;
  }
  const mime = imageType(bytes);
  if (mime) return { path, size, kind: 'image', mime, content: bytes.toString('base64') };
  const binary = { kind: 'binary', path, size };
  const truncated = size > MAX_TEXT;
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true })
      .decode(bytes.subarray(0, MAX_TEXT), { stream: truncated });
  } catch { return binary; }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) return binary;
  if (keyBlock.test(content) || assignment.test(content)) fail();
  return { kind: 'text', path, size, content, mime: 'text/plain', ...(truncated && { truncated }) };
}

// The caller supplies an authorized canonical directory. No identity or
// filesystem root may come from the browser's request body.
export async function readWorkspaceFiles({ root, signal, verify, excludedRoots = [] }, input) {
  function check(openedRoot) {
    if (signal?.aborted) fail('cancelled');
    try { if (verify(openedRoot) === false) fail(); } catch { fail(); }
    if (signal?.aborted) fail('cancelled');
  }
  check();
  const parts = validate(input);
  if (typeof root !== 'string' || !isAbsolute(root) || root !== resolve(root) || root === dirname(root) ||
      root.split(sep).some(name => privateDirectory.test(name)) ||
      windows && !/^(?:[a-z]:\\|\\\\wsl\.localhost\\[^\\]+\\)/i.test(root) ||
      !Array.isArray(excludedRoots) || excludedRoots.some(path => typeof path !== 'string' || !isAbsolute(path))) fail();
  const blocked = excludedRoots.filter(path => inside(root, path));
  const excluded = path => blocked.some(parent => inside(parent, path));
  const target = join(root, ...parts);
  if (!fitsPath(target)) fail('path_too_long');
  if (excluded(target)) fail();

  function descend(dir, at) {
    // Bind the actual opened root to the grant before accessing any child.
    check(at === 0 ? dir.stat : undefined);
    if (at === parts.length) {
      return input.action === 'preview' ? preview(dir, input.path, check) : browse(dir, input, { check, excluded });
    }
    const directory = at + 1 < parts.length || input.action === 'list';
    return withHandle(dir, parts[at], directory, next => descend(next, at + 1));
  }

  try {
    const result = await withHandle(null, root, true, dir => descend(dir, 0));
    check();
    return result;
  } catch (error) {
    // Never propagate fs error messages: they contain local absolute paths.
    if (error.code === 'ENAMETOOLONG') fail('path_too_long');
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') fail('not_found');
    if (['cancelled', 'payload_too_large', 'stale_cursor'].includes(error.code)) fail(error.code);
    fail();
  }
}
