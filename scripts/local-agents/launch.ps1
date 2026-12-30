param([ValidateSet('build','build-controller','start','status','stop','verify','verify-pi','verify-dsh')][string]$Action = 'start', [switch]$Native, [string]$AdapterIntegration)
$ErrorActionPreference = 'Stop'
if ($AdapterIntegration) { $env:ROVEWIRE_ADAPTER_INTEGRATION = $AdapterIntegration }
$build = $Action -in @('build','build-controller')
if ($Native -and $build) {
    Push-Location (Join-Path $PSScriptRoot '..\..\apps\web')
    try {
        & flutter.bat --no-version-check pub get --enforce-lockfile
        if ($LASTEXITCODE) { throw 'Flutter dependencies unavailable.' }
        $target = @()
        if ($Action -eq 'build-controller') {
            $target = @('--target=lib/controller.dart', '--output=build/controller')
        }
        & flutter.bat --no-version-check build web --release --no-pub --no-web-resources-cdn @target
        exit $LASTEXITCODE
    } finally { Pop-Location }
}
if ($Native) {
    if (-not $env:ROVEWIRE_LOCAL_STATE -or -not $env:ROVEWIRE_GATEWAY_BIN) {
        throw 'Native mode requires explicit state and Windows Gateway.'
    }
    if ($env:ROVEWIRE_LOCAL_STATE.StartsWith('\') -or
        [IO.Path]::GetExtension($env:ROVEWIRE_GATEWAY_BIN) -ne '.exe') {
        throw 'Use local Windows storage and an R3 Windows Gateway executable.'
    }
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $service = Join-Path $PSScriptRoot 'service.mjs'
    if ($Action -eq 'start') {
        & $node $service serve
    } elseif ($Action -in @('status','stop')) {
        & $node $service $Action
    } else { throw 'Use the local workbench for explicit native verification.' }
    exit $LASTEXITCODE
}
$distro = if ($env:ROVEWIRE_WSL_DISTRO) { $env:ROVEWIRE_WSL_DISTRO } else { 'Ubuntu' }
$script = $env:ROVEWIRE_WSL_SCRIPT
if (-not $script) {
    $here = $PSScriptRoot
    if ($here -match '^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.+)$') {
        $distro = $Matches[1]
        $script = '/' + ($Matches[2] -replace '\\', '/') + '/run.sh'
    } else {
        throw 'Cannot derive WSL path for scripts/local-agents/run.sh. Run from the WSL share or set ROVEWIRE_WSL_SCRIPT.'
    }
}
$arguments = @('-d',$distro,'--exec','/bin/bash',$script)
$wsl = "$env:SystemRoot\System32\wsl.exe"

if ($build) {
    $entry = $script -replace '/[^/]+$', '/../../start.sh'
    & $wsl -d $distro --exec /bin/bash $entry $Action
    exit $LASTEXITCODE
}
if ($Action -ne 'start') {
    & $wsl @arguments $Action
    if ($LASTEXITCODE -eq 3) { Write-Host 'Rovewire is not running.' }
    exit $LASTEXITCODE
}

& $wsl @arguments status | Out-Null
$worker = $null
if ($LASTEXITCODE -eq 3) {
    $serve = $arguments + 'serve'
    if ($AdapterIntegration) { $serve += @('--adapter-integration', ('"' + $AdapterIntegration + '"')) }
    $worker = Start-Process -FilePath $wsl -ArgumentList $serve -WindowStyle Hidden -PassThru
}
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
    $local = & $wsl @arguments status
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        $localState = $local | ConvertFrom-Json
        $address = $localState.workbench.url
        $remote = $null
        try { $remote = Invoke-RestMethod -Uri ($address + 'status') -TimeoutSec 2 -MaximumRedirection 0 } catch {}
        if ($remote -and $remote.instance -eq $localState.instance -and $remote.workbench.state -eq 'ready') {
            Write-Host "Rovewire $address PID $($localState.pid)"
            exit 0
        }
    }
    if ($worker -and $worker.HasExited -and $code -eq 3) {
        throw "Local service exited ($($worker.ExitCode)). Check port 17860 and the WSL build."
    }
    [void][Threading.Tasks.Task]::Delay(300).Wait()
} while ($timer.Elapsed.TotalSeconds -lt 95)
throw 'No matching service on Windows 127.0.0.1:17860. Check start.bat status and WSL localhost forwarding.'
