#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Integration,
    [Parameter(Mandatory)][string]$NodeExe,
    [Parameter(Mandatory)][string]$NodeLicense,
    [Parameter(Mandatory)][string]$OutDir,
    [string]$Dumpbin,
    [switch]$DevelopmentOverride
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..\..\..\..").ProviderPath
$tools = "$root\scripts\distribution"
$Integration = (Resolve-Path -LiteralPath $Integration).ProviderPath
$NodeExe = (Resolve-Path -LiteralPath $NodeExe).ProviderPath
$NodeLicense = (Resolve-Path -LiteralPath $NodeLicense).ProviderPath
$OutDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -cnotin 'x64','arm64') { throw 'Unsupported Windows architecture' }
$zip = "$OutDir\Rovewire-windows-$arch.zip"
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath "$OutDir\SHA256SUMS")) {
    throw 'Use a fresh output directory'
}
if (!$Dumpbin) {
    $Dumpbin = (Get-Command dumpbin.exe -ErrorAction SilentlyContinue).Source
    if (!$Dumpbin) {
        $Dumpbin = Get-ChildItem "C:\Program Files*\Microsoft Visual Studio\*\*\VC\Tools\MSVC\*\bin\Host$arch\$arch\dumpbin.exe" |
            Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
}
if (!$Dumpbin) { throw 'Supply -Dumpbin from the MSVC toolchain' }

function Assert-InputFile($Path, $Size, $Digest) {
    if ((Get-Item -LiteralPath $Path).Length -ne $Size -or
        (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Digest) {
        throw "Length or SHA-256 mismatch for $Path"
    }
}
$node = Get-Content -Raw "$tools\node-windows-$arch.json" | ConvertFrom-Json
$shared = "$root\apps\desktop\shared"
if ($arch -eq 'arm64') { $shared += '\launcher\rules\arm64' }
$lock = Get-Content -Raw "$shared\adapter-assets.lock.json" | ConvertFrom-Json
Assert-InputFile $NodeExe $node.bytes $node.sha256
Assert-InputFile $NodeLicense $node.license_bytes $node.license_sha256
Assert-InputFile $Integration $lock.bytes $lock.sha256
& $NodeExe "$tools\verify-adapter-pairing.mjs" --integration $Integration
if ($LASTEXITCODE) { throw 'Integration ZIP, catalog and frozen discovery rules must be paired before packaging' }

$oldFlags = $env:CARGO_ENCODED_RUSTFLAGS
Push-Location -LiteralPath $root
try {
    # WSL worktree .git pointers use Linux absolute paths.
    function Read-Repository {
        if ($root -match '^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.+)$') {
            wsl.exe -d $Matches[1] --cd ('/' + $Matches[2].Replace('\','/')) -- git @args
        } else { git @args }
        if ($LASTEXITCODE) { throw 'Cannot read Git provenance' }
    }
    $revision = Read-Repository rev-parse HEAD
    if (!$DevelopmentOverride -and (Read-Repository status --porcelain)) { throw 'Release requires a clean worktree' }
    Push-Location -LiteralPath "$root\apps\desktop"
    try {
        flutter --no-version-check pub get --offline --enforce-lockfile
        if ($LASTEXITCODE) { throw 'Cache the locked Flutter dependencies before packaging' }
        flutter --no-version-check build windows --release --no-pub --target=windows/main.dart
        if ($LASTEXITCODE) { throw 'Flutter Windows build failed' }
    } finally { Pop-Location }
    $target = if ($env:CARGO_TARGET_DIR) { [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR, $root) } else { "$root\target" }
    $msvc = if ($arch -eq 'arm64') { '+stable-aarch64-pc-windows-msvc' } else { '+stable-x86_64-pc-windows-msvc' }
    # Do not require the Visual C++ Redistributable on the target PC.
    $env:CARGO_ENCODED_RUSTFLAGS = '-Ctarget-feature=+crt-static' + [char]31 + '-Clink-arg=/Brepro'
    cargo $msvc build --manifest-path apps/desktop/windows/Cargo.toml --target-dir $target --release --locked
    if ($LASTEXITCODE) { throw 'Launcher build failed' }
    cargo $msvc build -p rovewire-gateway --bin rovewire-gateway --target-dir $target --release --locked
    if ($LASTEXITCODE) { throw 'Gateway build failed' }

    [IO.Directory]::CreateDirectory($OutDir) | Out-Null
    $stage = "$target\stage-$([guid]::NewGuid())"
    $common = @('--integration', $Integration, '--git', $revision)
    if ($DevelopmentOverride) { $common += '--development' }
    & $NodeExe "$tools\verify-package.mjs" @common --assemble $stage --bin "$target\release" --license $NodeLicense
    if ($LASTEXITCODE) { throw 'Staging failed' }
    # Fix entry order and DOS timestamps, including directory entries.
    $archive = [IO.Compression.ZipFile]::Open($zip, 'Create')
    try {
        [string[]]$paths = [IO.Directory]::GetFileSystemEntries($stage, '*', 'AllDirectories')
        [Array]::Sort($paths, [StringComparer]::Ordinal)
        foreach ($path in $paths) {
            $name = [IO.Path]::GetRelativePath($stage, $path).Replace('\', '/')
            $directory = [IO.Directory]::Exists($path)
            if ($directory) { $name += '/' }
            $entry = $archive.CreateEntry($name, 'Optimal')
            $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
            if (!$directory) {
                $source = [IO.File]::OpenRead($path)
                try {
                    $destination = $entry.Open()
                    try { $source.CopyTo($destination) } finally { $destination.Dispose() }
                } finally { $source.Dispose() }
            }
        }
    } finally { $archive.Dispose() }
    & $NodeExe "$tools\verify-package.mjs" @common --zip $zip --dumpbin $Dumpbin
    if ($LASTEXITCODE) { throw 'ZIP verification failed' }
    $sum = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$OutDir\SHA256SUMS", "$sum  $([IO.Path]::GetFileName($zip))" + [char]10)
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $oldFlags
    Pop-Location
}
