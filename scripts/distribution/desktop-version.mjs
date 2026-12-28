import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const binaries = ['Rovewire.exe', 'RovewireWindow.exe'];

export function checkDesktopVersions(version, rows) {
  // The numeric VS_FIXEDFILEINFO only carries the base version. Explorer
  // reads all six parts from the two string properties.
  assert.match(version, /^\d+(?:\.\d+){5}$/);
  assert.equal(rows.length, binaries.length, 'Missing desktop executable metadata');
  for (const [index, name] of binaries.entries()) {
    const row = rows[index];
    assert.equal(row.OriginalFilename, name, name + ' OriginalFilename');
    assert.equal(row.ProductName, 'Rovewire', name + ' ProductName');
    assert.equal(row.FileVersion, version, name + ' FileVersion');
    assert.equal(row.ProductVersion, version, name + ' ProductVersion');
  }
}

export function verifyDesktopVersions(version, launcher, window) {
  const metadata = execFileSync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $rows = foreach ($file in ($env:ROVEWIRE_CHECK_FILES | ConvertFrom-Json)) {
      [System.Diagnostics.FileVersionInfo]::GetVersionInfo($file) |
        Select-Object OriginalFilename, ProductName, FileVersion, ProductVersion
    }
    ConvertTo-Json -Compress -InputObject @($rows)
  `], {
    env: { ...process.env, ROVEWIRE_CHECK_FILES: JSON.stringify([resolve(launcher), resolve(window)]) },
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  checkDesktopVersions(version, JSON.parse(metadata));
}
