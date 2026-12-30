import assert from 'node:assert/strict';
import { join } from 'node:path';

export function windowsTarget(arch = process.arch) {
  assert.ok(['x64', 'arm64'].includes(arch), 'Unsupported Windows architecture');
  const arm = arch === 'arm64';
  const suffix = arm ? '-arm64' : '';
  const rules = 'launcher/rules' + (arm ? '/arm64' : '');
  return {
    arch, machine: arm ? 0xaa64 : 0x8664,
    index: 'index' + suffix + '.json', catalog: 'catalog' + suffix + '.json',
    integration: 'rovewire-integration' + suffix + '-v',
    rules, lock: join(arm ? rules : '', 'adapter-assets.lock.json'),
  };
}
