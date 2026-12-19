param([ValidateSet('start','status','stop','verify','verify-pi','verify-dsh')][string]$Action = 'start')
$ErrorActionPreference = 'Stop'
$address = 'http://127.0.0.1:17860/'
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

if ($Action -ne 'start') {
    & $wsl @arguments $Action
    if ($LASTEXITCODE -eq 3) { Write-Host 'Rovewire is not running.' }
    exit $LASTEXITCODE
}

& $wsl @arguments status | Out-Null
$worker = $null
if ($LASTEXITCODE -eq 3) {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        try { $client.Connect('127.0.0.1',17860) } catch [Net.Sockets.SocketException] {}
        if ($client.Connected) { throw 'Port 17860 is occupied. No existing Rovewire owner.' }
    } finally { $client.Dispose() }
    $worker = Start-Process -FilePath $wsl -ArgumentList ($arguments + 'serve') -WindowStyle Hidden -PassThru
}
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
    $local = & $wsl @arguments status
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        $localState = $local | ConvertFrom-Json
        $remote = $null
        try { $remote = Invoke-RestMethod -Uri ($address + 'status') -TimeoutSec 2 -MaximumRedirection 0 } catch {}
        if ($remote -and $remote.instance -eq $localState.instance -and $remote.ready) {
            Write-Host "Rovewire $address PID $($localState.pid)"
            Start-Process -FilePath $address -WindowStyle Normal
            exit 0
        }
    }
    if ($worker -and $worker.HasExited -and $code -eq 3) {
        throw "Local service exited ($($worker.ExitCode)). Check port 17860 and the WSL build."
    }
    [void][Threading.Tasks.Task]::Delay(300).Wait()
} while ($timer.Elapsed.TotalSeconds -lt 95)
throw 'No matching service on Windows 127.0.0.1:17860. Check start.bat status and WSL localhost forwarding.'
