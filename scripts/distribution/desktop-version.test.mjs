import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDesktopVersions, checkFlutterRuntime } from './desktop-version.mjs';
import flutter from './flutter-windows-x64.json' with { type: 'json' };

test('the Windows engine and ICU must both match the pinned release', () => {
  const files = structuredClone(flutter.files);
  checkFlutterRuntime(files);
  for (const name of ['app/flutter_windows.dll', 'app/data/icudtl.dat']) {
    const pin = files[name];
    assert.match(pin.sha256, /^[a-f0-9]{64}$/);
    assert(pin.bytes > 0);
    const stale = (pin.sha256[0] === '0' ? '1' : '0') + pin.sha256.slice(1);
    for (const changed of [undefined, {...pin, bytes: pin.bytes - 1}, {...pin, sha256: stale}]) {
      assert.throws(() => checkFlutterRuntime({...files, [name]: changed}),
        error => error.message.includes(name));
    }
  }
});

const version = '0.0.2.26.1228.10';
const rows = ['Rovewire.exe', 'RovewireWindow.exe'].map(OriginalFilename => ({
  OriginalFilename, ProductName: 'Rovewire', FileVersion: version, ProductVersion: version,
}));

test('launcher and window must both identify the same six-part build', () => {
  checkDesktopVersions(version, rows);
  assert.throws(() => checkDesktopVersions('0.0.2', rows));
  assert.throws(() => checkDesktopVersions(version, rows.slice(0, 1)), /Missing/);
  assert.throws(() => checkDesktopVersions(version, rows.toReversed()), /OriginalFilename/);
});

for (const [index, row] of rows.entries()) {
  test(row.OriginalFilename + ' rejects stale or missing resource strings', () => {
    for (const field of ['FileVersion', 'ProductVersion']) {
      for (const value of ['0.0.1.26.1225.2', '0.0.2.26.1228.1', '', undefined]) {
        const actual = rows.with(index, { ...row, [field]: value });
        assert.throws(() => checkDesktopVersions(version, actual), new RegExp(field));
      }
    }
    const other = rows.with(index, { ...row, ProductName: 'Sample' });
    assert.throws(() => checkDesktopVersions(version, other), /ProductName/);
  });
}
