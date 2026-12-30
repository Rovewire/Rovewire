import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import armFlutter from './flutter-windows-arm64.json' with { type: 'json' };
import x64Flutter from './flutter-windows-x64.json' with { type: 'json' };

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

// The staging directory and the ZIP can agree on a stale or profile engine.
// Compare both against the independent Windows Release pin.
export function checkFlutterRuntime(files, arch = 'x64') {
  const flutter = arch === 'arm64' ? armFlutter : x64Flutter;
  for (const name of ['app/flutter_windows.dll', 'app/data/icudtl.dat']) {
    const pin = flutter.files[name];
    assert.ok(pin && files[name], 'Missing Windows runtime input for ' + name);
    assert.deepEqual(files[name], pin, 'Expected Flutter ' + flutter.version + ' Windows ' + arch + ' Release ' + name);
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
