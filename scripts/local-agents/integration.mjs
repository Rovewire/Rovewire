import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readIntegrationRuntime } from '../distribution/common-runtime.mjs';
import { AGENT_IDS, SESSION_HOST_IDS, bundledAgentIds } from '../distribution/adapter-catalog.mjs';
import x64Lock from '../../apps/desktop/shared/adapter-assets.lock.json' with { type: 'json' };

const defaultLock = process.arch === 'arm64' && process.platform === 'win32'
  ? JSON.parse(readFileSync(new URL('../../apps/desktop/shared/launcher/rules/arm64/adapter-assets.lock.json', import.meta.url)))
  : x64Lock;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Only decode the pinned archive, whose local headers include both sizes.
// Hash and unpack the same buffer. No external unzip or executable hooks.
export async function unpack(zip, destination, lock = defaultLock) {
  if (Number(process.versions.node.split('.')[0]) !== lock.node_major) throw Error('Expected Node 24');
  if (statSync(zip).size !== lock.bytes) throw Error('Integration length mismatch');
  const bytes = readFileSync(zip);
  if (bytes.length !== lock.bytes || hash(bytes) !== lock.sha256) throw Error('Integration SHA-256 mismatch');
  const files = new Map();
  let pos = 0;
  while (bytes.readUInt32LE(pos) === 0x04034b50) {
    const nameEnd = pos + 30 + bytes.readUInt16LE(pos + 26);
    const name = bytes.toString('utf8', pos + 30, nameEnd);
    const start = nameEnd + bytes.readUInt16LE(pos + 28);
    const end = start + bytes.readUInt32LE(pos + 18);
    const size = bytes.readUInt32LE(pos + 22);
    if (bytes.readUInt16LE(pos + 6) || bytes.readUInt16LE(pos + 8) !== 0 ||
        (!/^((?:integration|catalog)\.json|(?:common|licenses)\/(?:dist\/)?[\w.-]+)$/.test(name) &&
          !AGENT_IDS.some(id => name === 'discovery/' + id + '.json')) ||
        name.includes('..') || files.has(name)) throw Error('Unexpected ZIP entry');
    const content = bytes.subarray(start, end);
    if (content.length !== size) throw Error('Truncated integration');
    files.set(name, content);
    pos = end;
  }
  const meta = JSON.parse(files.get('integration.json'));
  if (meta.catalog_schema !== 1 || meta.discovery_schema !== 1 || meta.launch_contract !== 1 ||
      meta.commit !== lock.commit || meta.version !== '0.0.1' ||
      meta.host_session_revision !== lock.host_session_revision ||
      meta.r3_contract_sha256 !== lock.r3_contract_sha256) throw Error('Integration metadata mismatch');
  const expected = bundledAgentIds(JSON.parse(files.get('catalog.json')).adapters);
  if (expected.some(id => !files.has('discovery/' + id + '.json')) ||
      [...files.keys()].filter(name => name.startsWith('discovery/')).length !== expected.length)
    throw Error('Discovery rules do not match the adapter catalog');
  readIntegrationRuntime(files, expected);
  for (const [name, data] of files) {
    const file = join(destination, name);
    mkdirSync(dirname(file), { recursive:true });
    writeFileSync(file, data, {flag:'wx'});
  }
  const api = await import(pathToFileURL(join(destination,'common/dist/index.js')));
  if (api.hello.revision !== lock.host_session_revision ||
      hash(JSON.stringify([api.registry, api.requests, api.responses])) !== lock.r3_contract_sha256 ||
      typeof api.GatewayTransport !== 'function' || typeof api.validRequest !== 'function')
    throw Error('Integrated R3 contract mismatch');
  if (expected.some(id => SESSION_HOST_IDS.includes(id))) {
    const module = name => import(pathToFileURL(join(destination, 'common/dist', name + '.js')));
    if (typeof (await module('journal')).Journal !== 'function' || typeof (await module('server')).serve !== 'function')
      throw Error('Missing session host services');
  }
}

if (import.meta.main) {
  const {values} = parseArgs({options:{'adapter-integration':{type:'string'}, out:{type:'string'}}});
  await unpack(values['adapter-integration'], resolve(values.out));
}
