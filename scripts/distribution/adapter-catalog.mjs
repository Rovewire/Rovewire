import ids from './adapter-ids.json' with { type: 'json' };

export const SESSION_HOST_IDS = Object.freeze(ids.session_host);
export const AGENT_IDS = Object.freeze([...ids.legacy, ...SESSION_HOST_IDS]);

// A published desktop pairs with one complete catalog. Individual updates
// can subsequently select a single signed asset from another release.
export function bundledAgentIds(adapters) {
  if (!adapters || typeof adapters !== 'object' || Array.isArray(adapters)) {
    throw new Error('Expected an adapter map');
  }
  for (const id of Object.keys(adapters)) {
    if (!AGENT_IDS.includes(id)) throw new Error('Unknown adapter ' + id);
  }
  const expected = SESSION_HOST_IDS.some(id => Object.hasOwn(adapters, id)) ? AGENT_IDS : ids.legacy;
  for (const id of expected) {
    if (!Object.hasOwn(adapters, id)) throw new Error('Missing required adapter ' + id);
  }
  return [...expected];
}

export function catalogAgentIds(catalog, version, tag = 'v' + version, arch = 'x64') {
  const agents = bundledAgentIds(catalog?.adapters);
  for (const id of agents) {
    const artifacts = catalog.adapters[id]?.artifacts;
    if (!Array.isArray(artifacts) || artifacts.length !== 1) {
      throw new Error('Expected one Windows artifact for ' + id);
    }
    const url = `https://github.com/Rovewire/Rovewire-Adapter/releases/download/${tag}/${id}-windows-${arch}-v${version}.zip`;
    const [artifact] = artifacts;
    if (artifact?.url !== url) throw new Error('Catalog artifact URL mismatch for ' + id);
    if (artifact.os !== 'windows' || artifact.arch !== arch || artifact.runtime_env !== 'native' ||
        artifact.format !== 'zip' || artifact.entry !== 'launch.mjs' ||
        !Number.isSafeInteger(artifact.size_bytes) || artifact.size_bytes < 1 || artifact.size_bytes > 64 * 1024 * 1024 ||
        typeof artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.sha256)) {
      throw new Error('Invalid Windows adapter artifact for ' + id);
    }
  }
  return agents;
}
