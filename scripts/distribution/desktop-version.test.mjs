import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDesktopVersions } from './desktop-version.mjs';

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
