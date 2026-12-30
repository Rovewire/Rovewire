import armNode from './node-windows-arm64.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

// Only reviewed Windows binaries are eligible for packaging. A discovery rule
// selects a runtime but cannot supply an executable URL or a digest.
const legacy = {
  "version": "24.17.0",
  "bytes": 92299080,
  "sha256": "c6335d08331c23d68b9f2b18adb102002d76ef150b47248e954c507e0d033664",
  "license_bytes": 156926,
  "license_sha256": "4573185d56580da2b890ba34a85a409257640f1c5632eade4300137266194d18"
};

const node2424 = {
  "version": "24.24.0",
  "bytes": 91081032,
  "sha256": "48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e",
  "license_bytes": 157609,
  "license_sha256": "0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b"
};

// Each supported Adapter generation supplies a complete set of overrides.
const nodeRange = '^24.22.3 || >=26.13.1';
const harness03 = { '0.3.0-rc.4': nodeRange, '0.3.0-rc.5': nodeRange };
const harness04 = { ...harness03, '0.4.0-rc.1': nodeRange };

export function runtimeForDsh(rule, arch = 'x64') {
  const platform = rule.platforms?.[0];
  const engines = platform?.identity?.engines;
  assert.equal(rule.agent_id, 'dsh', 'Unexpected DSH discovery identity');
  assert.equal(platform?.os, 'windows', 'Unexpected DSH platform');
  assert.equal(platform.arch, arch, 'Unexpected DSH architecture');
  assert.equal(platform.identity?.package, '@deepseek-ai/dsh', 'Unexpected DSH package');
  assert.equal(engines?.node, '>=24.9.0', 'Unexpected legacy DSH engine');
  const overrides = engines.node_by_version;
  if (arch === 'arm64') {
    assert.ok(isDeepStrictEqual(overrides, harness04), 'Unsupported ARM64 kernel profile');
    return armNode;
  }
  if (overrides === undefined) return legacy;
  assert.ok(isDeepStrictEqual(overrides, harness03) || isDeepStrictEqual(overrides, harness04),
    'Unreviewed DSH engine override');
  return node2424;
}
