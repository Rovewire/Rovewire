#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PortableZip,
    [Parameter(Mandatory)][ValidatePattern('^[0-9]{1,6}(\.[0-9]{1,6}){5}$')][string]$ReleaseVersion,
    [Parameter(Mandatory)][string]$OutDir,
    [Parameter(Mandatory)][string]$Integration,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
    [Parameter(Mandatory)][string]$Dumpbin,
    [Parameter(Mandatory)][string]$CompilerDir,
    [string]$TestRoot,
    [switch]$TestUpgradeChain,
    [switch]$DevelopmentOverride
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows' }
$root = (Resolve-Path "$PSScriptRoot\..\..\..\..").ProviderPath
$tools = "$root\scripts\distribution"
$pub = "$root\apps\desktop\shared\update-public-keys\adapter-index-public.pem"
$PortableZip = (Resolve-Path -LiteralPath $PortableZip).ProviderPath
$Integration = (Resolve-Path -LiteralPath $Integration).ProviderPath
$compiler = (Resolve-Path -LiteralPath "$CompilerDir\ISCC.exe").ProviderPath
$OutDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
if ((Test-Path -LiteralPath $OutDir) -and (Get-ChildItem -LiteralPath $OutDir -Force)) {
    throw 'Use an empty installer output directory'
}
if (($DevelopmentOverride -or $TestUpgradeChain) -and !$TestRoot) { throw 'Test builds require an isolated test root' }
if ((& $compiler --version) -cne '7.1.1' -or $LASTEXITCODE) { throw 'Use the pinned Inno Setup 7.1.1 compiler' }
$defines = @("--define=BrandDir=$root\assets\brand\kit\02-Icon-sizes")
$product = 'Rovewire'
$arch = node -p 'process.arch'
if ($arch -cnotin 'x64','arm64') { throw 'Unsupported Windows architecture' }
$target = if ($arch -eq 'arm64') { 'arm64' } else { 'amd64' }
$defines += "--define=TargetArch=$arch"
$installerBase = "Rovewire-$ReleaseVersion-windows-$target-setup"
if ($TestRoot) {
    $TestRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TestRoot)
    if ($TestRoot -notmatch '^[A-Za-z]:\\' -or $TestRoot -match '[{}";]' -or (Test-Path -LiteralPath $TestRoot) -or
        [IO.Path]::GetFileName($TestRoot) -cnotmatch '^rovewire-qa-([a-f0-9]{32})$') {
        throw 'TestRoot must be a fresh local rovewire-qa-<GUID N> directory'
    }
    $id = $Matches[1]
    $defines += @("--define=TestRoot=$TestRoot", "--define=TestId=$id")
    $installerBase = 'Rovewire-Test-Setup'
    $product = "Rovewire Installer Test $id"
}

# Keep the verified archive open without write or delete sharing until staging
# finishes. No unverified directory or wildcard from the checkout is packaged.
$stage = Join-Path ([IO.Path]::GetTempPath()) ('rovewire-stage-' + [guid]::NewGuid())
$payload = Join-Path $stage 'payload'
$archive = [IO.File]::OpenRead($PortableZip)
try {
    node "$tools\verify-adapter-pairing.mjs" --adapter-version $ReleaseVersion --integration $Integration
    if ($LASTEXITCODE) { throw 'Release version or adapter mismatch' }
    $options = @('--zip', $PortableZip, '--integration', $Integration, '--git', $Commit, '--dumpbin', $Dumpbin)
    if ($DevelopmentOverride) { $options += '--development' }
    node "$tools\verify-package.mjs" @options
    if ($LASTEXITCODE) { throw 'Payload verification failed' }
    node "$tools\verify-portable-trusted-keys.mjs" --zip $PortableZip --public-key $pub
    if ($LASTEXITCODE) { throw 'Trusted update key verification failed' }
    [IO.Compression.ZipFile]::ExtractToDirectory($PortableZip, $payload)
    foreach ($name in 'Rovewire.exe','app\RovewireWindow.exe') {
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $payload $name))
        if ($info.ProductVersion -cne $ReleaseVersion -or $info.FileVersion -cne $ReleaseVersion) {
            throw "$name version does not match the paired release"
        }
    }
    if ($TestUpgradeChain) { . "$tools\installer-fixtures.ps1" }
    $builds = [ordered]@{}
    if ($TestUpgradeChain) {
        $builds['Rovewire-Test-Previous-1'] = '0.0.0.25.1230.2'
        $builds['Rovewire-Test-Previous-2'] = '0.0.0.25.1230.10'
    }
    $builds[$installerBase] = $ReleaseVersion
    foreach ($item in $builds.GetEnumerator()) {
        $base = $item.Key
        $version = $item.Value
        $source = $payload
        if ($TestUpgradeChain -and $base -ne $installerBase) {
            $source = Join-Path $stage $base
            [IO.Compression.ZipFile]::ExtractToDirectory($PortableZip, $source)
            Set-TestRevision $source $base
        }
        $manifest = (Get-FileHash -LiteralPath "$source\resources\build.json" -Algorithm SHA256).Hash.ToLowerInvariant()
        $bytes = (Get-ChildItem -LiteralPath $source -Recurse -Force -File | Measure-Object Length -Sum).Sum
        $bundle = @("--define=Payload=$source","--define=ManifestHash=$manifest","--define=PayloadBytes=$bytes")
        & $compiler --quiet --no-ide-signtools "--output-dir=$OutDir" "--output-filename=$base" "--define=ReleaseVersion=$version" @defines @bundle "$PSScriptRoot\Rovewire.iss"
        if ($LASTEXITCODE) { throw 'Installer compilation failed' }
        $exe = Join-Path $OutDir "$base.exe"
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
        if ($info.ProductName.TrimEnd() -cne $product -or $info.ProductVersion.TrimEnd() -cne $version) {
            throw 'Unexpected installer identity'
        }
        Get-FileHash -LiteralPath $exe -Algorithm SHA256
    }
    if (@(Get-ChildItem -LiteralPath $OutDir -Force).Count -ne $builds.Count) { throw 'Unexpected additional output' }
} finally {
    $archive.Dispose()
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
