import { bundledAgentIds, SESSION_HOST_IDS } from './adapter-catalog.mjs';

// The Adapter producer writes ZIP32 STORE entries with known sizes. Inspect
// the same local headers as the launcher without executing or extracting code.
export function readStoredZipEntries(bytes, { requireDirectory = false } = {}) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  const files = new Map();
  const seen = new Set();
  let pos = 0;
  while (pos + 4 <= bytes.length && bytes.readUInt32LE(pos) === 0x04034b50) {
    if (pos + 30 > bytes.length) throw new Error('Truncated ZIP local file header');
    const flags = bytes.readUInt16LE(pos + 6);
    const method = bytes.readUInt16LE(pos + 8);
    if (flags !== 0 || method !== 0) {
      throw new Error(`Unsupported ZIP entry flags=${flags} method=${method}; expected STORE method 0`);
    }
    const nameLen = bytes.readUInt16LE(pos + 26);
    const extraLen = bytes.readUInt16LE(pos + 28);
    const compressedSize = bytes.readUInt32LE(pos + 18);
    const uncompressedSize = bytes.readUInt32LE(pos + 22);
    if (compressedSize !== uncompressedSize) throw new Error('STORE entry compressed and uncompressed sizes differ');
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const end = dataStart + compressedSize;
    if (dataStart > bytes.length || end > bytes.length) throw new Error('Truncated ZIP entry data');
    const name = bytes.toString('utf8', nameStart, nameStart + nameLen);
    if (name.split('/').some(part => !/^[\w@.-]+$/.test(part) || part.endsWith('.') ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) || seen.has(name.toLowerCase())) {
      throw new Error(`Unsafe or duplicate ZIP entry name: ${name}`);
    }
    seen.add(name.toLowerCase());
    files.set(name, bytes.subarray(dataStart, end));
    pos = end;
  }
  if (requireDirectory && (pos + 4 > bytes.length || bytes.readUInt32LE(pos) !== 0x02014b50)) {
    throw new Error('Missing ZIP central directory');
  }
  return files;
}

export function requireEntry(files, name) {
  const entry = files.get(name);
  if (!entry?.length) throw new Error('Missing ZIP entry ' + name);
  return entry;
}

export function checkCommonRuntime(files, prefix) {
  const pkg = JSON.parse(requireEntry(files, prefix + '/package.json'));
  if (pkg.name !== '@rovewire-labs/common') throw new Error('Unexpected common package');
  // Integration packages include conditional exports. Adapter ZIPs flatten
  // those exports to the runtime paths and omit the declaration files.
  for (const name of ['index', 'contract-data', 'journal', 'server']) {
    const key = name === 'index' ? '.' : './' + name;
    const value = pkg.exports?.[key];
    const file = typeof value === 'string' ? value : value?.default;
    if (file !== './dist/' + name + '.js') {
      throw new Error('Invalid common export ' + key);
    }
    requireEntry(files, prefix + file.slice(1));
  }
}

export function readIntegration(bytes, releaseCatalogText) {
  const entries = readStoredZipEntries(bytes, { requireDirectory: true });
  const meta = JSON.parse(requireEntry(entries, 'integration.json'));
  if (meta.version !== '0.0.1' || meta.host_session_revision !== 3 ||
      meta.discovery_schema !== 1 || meta.catalog_schema !== 1 || meta.launch_contract !== 1 ||
      !/^[0-9a-f]{40}$/.test(meta.commit) || !/^[0-9a-f]{64}$/.test(meta.r3_contract_sha256)) {
    throw new Error('Invalid integration.json metadata');
  }
  const catalogText = requireEntry(entries, 'catalog.json').toString('utf8').replaceAll('\r\n', '\n');
  if (releaseCatalogText !== undefined && catalogText !== releaseCatalogText.replaceAll('\r\n', '\n')) {
    throw new Error('Release catalog.json and integration ZIP catalog.json must be identical');
  }
  const catalog = JSON.parse(catalogText);
  if (catalog.schema_version !== meta.catalog_schema || catalog.protocol_revision !== meta.host_session_revision) {
    throw new Error('Integration catalog schema or protocol revision mismatch');
  }
  const ids = bundledAgentIds(catalog.adapters);
  const rules = new Map();
  for (const id of ids) {
    const name = `discovery/${id}.json`;
    const discovery = requireEntry(entries, name);
    const rule = JSON.parse(discovery);
    if (rule.agent_id !== id || rule.adapter_id !== id || rule.schema_version !== 1) {
      throw new Error('Invalid discovery rule for ' + id);
    }
    rules.set(id, discovery);
  }
  for (const name of entries.keys()) {
    if (name.startsWith('discovery/') && !ids.some(id => name === `discovery/${id}.json`)) {
      throw new Error('Unexpected discovery rule ' + name);
    }
  }
  if (ids.some(id => SESSION_HOST_IDS.includes(id))) checkCommonRuntime(entries, 'common');
  const contractData = requireEntry(entries, 'common/dist/contract-data.js');
  return { meta, catalogText, catalog, rules, contractData };
}
