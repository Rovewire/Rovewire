#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$Zip,
    [Parameter(Mandatory)][ValidatePattern('^[0-9]{1,6}(\.[0-9]{1,6}){5}$')][string]$ReleaseVersion
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# This check writes to the runner account's real Windows folders and HKCU.
# Local and self-hosted testing must use the isolated verify-installer.ps1.
if (!$IsWindows -or ![Environment]::Is64BitProcess -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cnotin 'X64','ARM64' -or $env:GITHUB_RUN_ID -notmatch '^[1-9][0-9]*$' -or
    $env:RUNNER_TEMP -notmatch '^[A-Za-z]:\\' -or !$env:GITHUB_WORKSPACE -or
    $PSCommandPath -ne (Join-Path $env:GITHUB_WORKSPACE 'scripts\distribution\verify-release-install.ps1')) {
    throw 'Production installation checks require a fresh GitHub-hosted Windows x64 or ARM64 runner'
}
. "$PSScriptRoot\installer-checks.ps1"

$temp = (Get-Item -LiteralPath $env:RUNNER_TEMP).FullName.TrimEnd('\')
$setup = Get-Item -LiteralPath $Installer
$payload = Get-Item -LiteralPath $Zip
foreach ($file in $setup,$payload) {
    if ($file.PSIsContainer -or !$file.FullName.StartsWith("$temp\", [StringComparison]::OrdinalIgnoreCase) -or
        ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($file.Directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Expected regular release inputs in the runner temporary directory'
    }
}
$target = if ($env:RUNNER_ARCH -eq 'ARM64') { 'arm64' } else { 'amd64' }
$info = $setup.VersionInfo
if ($setup.Name -cne "Rovewire-$ReleaseVersion-windows-$target-setup.exe" -or
    @(Get-ChildItem -LiteralPath $setup.DirectoryName -Force).Count -ne 1 -or
    $info.ProductName.TrimEnd() -cne 'Rovewire' -or $info.ProductVersion.TrimEnd() -cne $ReleaseVersion -or
    $info.FileVersion.TrimEnd() -cne $ReleaseVersion -or $info.OriginalFilename -eq 'Rovewire.exe') {
    throw 'Expected only the production installer for the paired release'
}

$local = [Environment]::GetFolderPath('LocalApplicationData')
$program = Join-Path $local 'Programs\Rovewire'
$maintenance = Join-Path $local 'Rovewire.Setup'
$data = Join-Path $local 'Rovewire'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory','DoNotVerify')) 'Rovewire.lnk'
$start = Join-Path ([Environment]::GetFolderPath('Programs','DoNotVerify')) 'Rovewire.lnk'
$subkey = 'Microsoft\Windows\CurrentVersion\Uninstall\Rovewire.Desktop_is1'
$key = "HKCU:\Software\$subkey"
$locations = @(
    $key, "HKLM:\Software\$subkey", "HKCU:\Software\WOW6432Node\$subkey", "HKLM:\Software\WOW6432Node\$subkey",
    $program, $start, $desktop,
    (Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory','DoNotVerify')) 'Rovewire.lnk'),
    (Join-Path ([Environment]::GetFolderPath('CommonPrograms','DoNotVerify')) 'Rovewire.lnk')
)
foreach ($path in $locations + @($data,$maintenance)) {
    if (Test-Path -LiteralPath $path) { throw "Refusing to use an existing Rovewire location $path" }
}
if (Get-Process -Name Rovewire -ErrorAction SilentlyContinue) { throw 'Rovewire is already running' }

# Use the exact published EXE without overriding its default folder or tasks.
$digest = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash
Invoke-InstallerCheck -Exe $setup.FullName -Log "$temp\rovewire-release-install.log"
$entry = Get-ItemProperty -LiteralPath $key
$uninstaller = Join-Path $maintenance 'unins000.exe'
if ($entry.UninstallString.Trim('"') -ne $uninstaller -or ![IO.File]::Exists($uninstaller) -or
    ((Get-Item -LiteralPath $uninstaller).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Invalid production uninstaller registration'
}
$config = Join-Path $data 'config'
$marker = Join-Path $config 'release-check.txt'
$token = [guid]::NewGuid().ToString('N')
try {
    if ($entry.DisplayName -cne 'Rovewire' -or $entry.DisplayVersion -cne $ReleaseVersion -or
        $entry.InstallLocation.TrimEnd('\') -ne $program) {
        throw 'Wrong installed application, version or default install location'
    }
    $files = @(Get-VerifiedPayloadFiles -Program $program -Zip $payload.FullName -Exact -ReleaseVersion $ReleaseVersion)
    foreach ($link in $desktop,$start) { Test-InstallerShortcut -Path $link -Program $program }
    if ((Test-Path -LiteralPath $data) -or (Get-Process -Name Rovewire -ErrorAction SilentlyContinue)) {
        throw 'Silent setup unexpectedly launched the application or created user data'
    }
    Write-Host "PASS - production installer, default location, registration, shortcuts and $($files.Count) payload files"

    # A real settings subdirectory exercises the silent uninstall keep policy.
    New-Item -ItemType Directory -Path $config | Out-Null
    [IO.File]::WriteAllText($marker, $token)

    # Repair the installed release with the same verified installer. Keep this
    # separate from the simulated older builds and their QA-only fault flags.
    if ($files -cnotcontains 'service/main.mjs' -or $files -cnotcontains 'resources/adapters/index.json' -or
        (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash -cne $digest) {
        throw 'Expected the verified service, bundled adapter index and unchanged release installer'
    }
    [IO.File]::WriteAllText((Join-Path $program 'service\main.mjs'),'// repair fixture')
    [IO.File]::Delete((Join-Path $program 'resources\adapters\index.json'))
    Invoke-InstallerCheck -Exe $setup.FullName -Log "$temp\rovewire-release-repair.log"
    $repaired = Get-ItemProperty -LiteralPath $key
    if ($repaired.InstallLocation.TrimEnd('\') -ne $program -or $repaired.DisplayVersion -cne $ReleaseVersion -or
        $repaired.UninstallString.Trim('"') -ne $uninstaller -or [IO.File]::ReadAllText($marker) -cne $token -or
        (Get-Process -Name Rovewire -ErrorAction SilentlyContinue)) {
        throw 'Release repair changed the installation identity or user data, or started the app'
    }
    Get-VerifiedPayloadFiles -Program $program -Zip $payload.FullName -Exact -ReleaseVersion $ReleaseVersion | Out-Null
    foreach ($link in $desktop,$start) { Test-InstallerShortcut -Path $link -Program $program }
    Write-Host 'PASS - the same release repaired a changed service and a missing offline index while retaining user data'

    # The hosted account was empty at entry. Force an ordinary close rather
    # than minimizing to the notification area on this disposable profile.
    $prefs = Join-Path $data 'workbench'
    [IO.Directory]::CreateDirectory($prefs) | Out-Null
    [IO.File]::WriteAllText("$prefs\rw-preferences-v1.json",'{"closeBehavior":"exit"}')
    $info = [Diagnostics.ProcessStartInfo]::new("$program\Rovewire.exe")
    $info.UseShellExecute = $false
    $info.WorkingDirectory = $temp
    $info.Environment['PATH'] = "$env:SystemRoot\System32"
    $owner = [Diagnostics.Process]::Start($info)
    try {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        do {
            if ($owner.WaitForExit(200)) { throw "Launcher exited during startup ($($owner.ExitCode))" }
            if ($clock.Elapsed.TotalSeconds -gt 90) { throw 'Timed out waiting for installed window and Gateway' }
            $window = @(Get-Process -Name RovewireWindow -ErrorAction Ignore |
                Where-Object { $_.Path -eq "$program\app\RovewireWindow.exe" -and $_.MainWindowHandle -ne 0 })
            $ready = $window.Count -eq 1 -and $window[0].Responding -and
                (Test-Path "$data\logs\service.log") -and
                (Select-String -LiteralPath "$data\logs\service.log" -SimpleMatch 'gateway ready' -Quiet)
        } until ($ready)
        $nodes = @(Get-Process -Name node -ErrorAction Ignore | Where-Object Path -EQ "$program\runtime\node.exe")
        $gateways = @(Get-Process -Name rovewire-gateway -ErrorAction Ignore |
            Where-Object Path -EQ "$program\runtime\rovewire-gateway.exe")
        if ($nodes.Count -ne 1 -or $gateways.Count -ne 2) { throw 'Unexpected installed runtime processes' }
        foreach ($process in $window + $nodes + $gateways) { $null = $process.Handle }
        if (!$window[0].CloseMainWindow()) { throw 'The installed window could not close' }
        foreach ($process in @($owner) + $window + $nodes + $gateways) {
            if (!$process.WaitForExit(30000)) { throw "Process $($process.Id) survived exit" }
        }
        if ($owner.ExitCode -or $window[0].ExitCode -or $nodes[0].ExitCode) { throw 'Abnormal desktop exit' }
        Write-Host "PASS - installed $target launcher, responsive Flutter window, bundled Node, Gateway and shutdown"
    } finally {
        if (!$owner.HasExited) { $owner.Kill($true); $owner.WaitForExit(10000) | Out-Null }
    }
} finally {
    Invoke-InstallerCheck -Exe $uninstaller -Log "$temp\rovewire-release-uninstall.log"
}

foreach ($path in $locations) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left behind $path" }
}
if ((Test-Path -LiteralPath $maintenance) -and @(Get-ChildItem -LiteralPath $maintenance -Force).Count) {
    throw 'Uninstall left behind maintenance files'
}
if ([IO.File]::ReadAllText($marker) -cne $token) { throw 'Silent uninstall lost or changed user data' }
# The application's new settings remain on this disposable hosted VM.
[IO.File]::Delete($marker)
if ((Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash -cne $digest) {
    throw 'Production installer changed during verification'
}
Write-Host 'PASS - silent uninstall kept user data and removed the application, shortcuts and registration'
