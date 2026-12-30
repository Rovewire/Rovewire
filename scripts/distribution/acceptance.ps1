#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Zip,
    [Parameter(Mandatory)][string]$Evidence
)
$ErrorActionPreference = 'Stop'
$Zip = (Resolve-Path -LiteralPath $Zip).ProviderPath
$Evidence = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Evidence)
$sha = (Get-FileHash -LiteralPath $Zip).Hash.ToLowerInvariant()
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin -or $env:PROCESSOR_ARCHITECTURE -notin 'AMD64','ARM64') { throw 'Run without elevation on Windows x64 or ARM64' }
if (Get-Process -Name Rovewire,rovewire-gateway -ErrorAction Ignore) { throw 'Exit existing instances first' }
if ((Get-Content -Raw -LiteralPath (Join-Path (Split-Path $Zip) SHA256SUMS)).Trim() -cne "$sha  $([IO.Path]::GetFileName($Zip))") {
    throw 'Archive checksum mismatch'
}
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) Rovewire
$config = "$data\config\settings.json"
if (Test-Path -LiteralPath $data) { throw 'Run only on a fresh, disposable Windows account' }
function Read-JsonFile($Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -AsHashtable }
$run = Join-Path ([IO.Path]::GetTempPath()) ('Rovewire-P1-'+[guid]::NewGuid())
$first = "$run\Rovewire 测试"
$second = "$run\Reinstalled"
[IO.Directory]::CreateDirectory("$run\empty") | Out-Null
New-Item -ItemType Directory -Path $Evidence | Out-Null
$events = "$Evidence\observations.jsonl"
function Record-Observation($Name, $Value) {
    $row = @{time=[datetime]::UtcNow; name=$Name; value=$Value} | ConvertTo-Json -Depth 8 -Compress
    Add-Content -LiteralPath $events -Value $row
    Write-Host $row
}
function Assert-Case($Condition, $Message) { if (!$Condition) { throw $Message } }
function Wait-Condition($Check, $Description) {
    $limit = [Diagnostics.Stopwatch]::StartNew()
    do {
        $result = & $Check
        if ($result) { return $result }
        if ($limit.Elapsed.TotalSeconds -gt 45) { throw "Timed out waiting for $Description" }
        if ($script:owner -and $script:owner.WaitForExit(100)) { throw 'Launcher exited' }
    } while ($true)
}
function Get-Inventory($Directory) {
    Get-ChildItem -LiteralPath $Directory -Recurse -Force | Sort-Object FullName | ForEach-Object {
        $hash = if (!$_.PSIsContainer) { (Get-FileHash -LiteralPath $_.FullName).Hash }
        "$($_.FullName.Substring($Directory.Length)) $($_.LastWriteTimeUtc.Ticks) $hash"
    }
}
function Get-Owned($Name, $Directory) {
    Get-Process -Name $Name -ErrorAction Ignore | Where-Object { $_.Path -like "$Directory\*" }
}
function Start-Desktop($Directory) {
    $info = [Diagnostics.ProcessStartInfo]::new("$Directory\Rovewire.exe")
    $info.UseShellExecute = $false
    $info.WorkingDirectory = "$run\empty"
    $info.Environment.Clear()
    foreach ($key in 'SystemRoot','WINDIR','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','SystemDrive','ComSpec') {
        $info.Environment[$key] = [Environment]::GetEnvironmentVariable($key)
    }
    $info.Environment['PATH'] = "$run\empty"
    [Diagnostics.Process]::Start($info)
}
function Assert-NoBrowserListener($Case) {
    $owned = @($Case.node.Id,$Case.window.Id,$Case.desktop.Id)
    $bound = @(Get-NetTCPConnection -State Listen -ErrorAction Stop |
        Where-Object { $_.OwningProcess -in $owned })
    Assert-Case (!$bound.Count) 'The desktop instance exposed a TCP listener'
}
function Start-Case($Directory, $Label, $Count=1, [switch]$Missing) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $log = "$data\logs\service.log"
    $offset = if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).Length } else { 0 }
    $expected = if ($Missing) { 'gateway gateway_missing' } else { 'gateway ready' }
    $launched = @(1..$Count | ForEach-Object { Start-Desktop $Directory })
    $script:owner = $null
    $window = Wait-Condition {
        if (!($launched | Where-Object { !$_.HasExited })) { throw 'Launcher exited before readiness' }
        $visible = @(Get-Owned RovewireWindow $Directory | Where-Object MainWindowHandle -NE 0)
        if ($visible.Count -eq 1) { return $visible[0] }
    } 'first native window'
    $visibleMs = $timer.ElapsedMilliseconds
    $script:owner = $window
    $null = Wait-Condition {
        if ($window.HasExited) { throw 'Window closed before gateway settled' }
        if (!(Test-Path -LiteralPath $log)) { return }
        $stream = [IO.File]::Open($log,'Open','Read','ReadWrite,Delete')
        try {
            if ($stream.Length -lt $offset) { throw 'Service log truncated during test' }
            $stream.Position = $offset
            $reader = [IO.StreamReader]::new($stream)
            try { $reader.ReadToEnd().Contains($expected) } finally { $reader.Dispose() }
        } finally { $stream.Dispose() }
    } $expected
    $null = Wait-Condition { @($launched | Where-Object { !$_.HasExited }).Count -eq 1 } 'single owner'
    $primary = @($launched | Where-Object { !$_.HasExited })
    $gateways = @(Get-Owned rovewire-gateway $Directory)
    $nodes = @(Get-Owned node $Directory)
    Assert-Case ($primary.Count -eq 1 -and $nodes.Count -eq 1 -and
        @(Get-Owned RovewireWindow $Directory).Count -eq 1 -and $window.Responding) 'Service identity mismatch'
    foreach ($p in $launched) {
        if ($p.Id -ne $primary[0].Id) { Assert-Case ($p.WaitForExit(5000) -and !$p.ExitCode) 'Secondary failed' }
    }
    foreach ($p in $nodes+$gateways+@($window)) { $null = $p.Handle }
    $case = @{desktop=$primary[0]; window=$window; gateway=$gateways; dir=$Directory; node=$nodes[0]}
    Assert-NoBrowserListener $case
    Record-Observation $Label @{launcher=$case.desktop.Id; node=$case.node.Id; window=$window.Id
        gateways=@($gateways | ForEach-Object Id); visibleMs=$visibleMs; checkedMs=$timer.ElapsedMilliseconds}
    if ($Missing) {
        Assert-Case (!$gateways.Count) 'Missing Gateway did not degrade'
    } else {
        $roles = @(Get-CimInstance Win32_Process -Filter "Name='rovewire-gateway.exe'" |
            Where-Object { $_.ProcessId -in $gateways.Id })
        $bridge = @($roles | Where-Object CommandLine -Match '\sbridge\s')
        $owner = @($roles | Where-Object CommandLine -Match '\sstart\s')
        Assert-Case ($gateways.Count -eq 2 -and $owner.Count -eq 1 -and $bridge.Count -eq 1 -and
            $bridge[0].ParentProcessId -eq $case.node.Id -and $owner[0].ParentProcessId -eq $bridge[0].ProcessId -and
            (Read-JsonFile "$data\gateway\gateway.lock").pid -eq $owner[0].ProcessId) 'Gateway identity mismatch'
        $case.owner = $owner[0].ProcessId
    }
    return $case
}
function Stop-Case($Case,[switch]$Crash) {
    if ($Crash) { $Case.desktop.Kill() }
    else { Assert-Case ($Case.window.CloseMainWindow()) 'Window did not accept close' }
    foreach ($p in @($Case.desktop,$Case.node,$Case.window)+$Case.gateway) {
        Assert-Case ($p.WaitForExit(20000)) "Process $($p.Id) survived exit"
    }
    if (!$Crash) {
        Assert-Case (!$Case.desktop.ExitCode -and !$Case.window.ExitCode -and !$Case.node.ExitCode) 'Abnormal exit'
    }
    Assert-Case (!(Get-Owned @('Rovewire','RovewireWindow','node','rovewire-gateway') $Case.dir)) 'Orphan process'
    Record-Observation 'exit' @{crash=[bool]$Crash; remaining=0}
}

Record-Observation 'environment' @{sha256=$sha; os=[Environment]::OSVersion.VersionString; elevated=$admin; path="$run\empty"
    directory=$first; physicalOffline='NOT RUN'; cleanMachine='NOT RUN'}
try {
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip,$first)
    $build = Read-JsonFile "$first\resources\build.json"
    $client = (Get-Item -LiteralPath "$first\app\RovewireWindow.exe").VersionInfo
    Assert-Case ($build.development_override -eq $false -and $build.version -ceq $client.ProductVersion -and
        !(Test-Path -LiteralPath "$first\web")) 'Unexpected desktop release layout'
    [void][IO.Directory]::CreateDirectory("$data\workbench")
    $prefs = [IO.File]::Open("$data\workbench\rw-preferences-v1.json",'CreateNew','Write','None')
    try { $prefs.Write([Text.Encoding]::UTF8.GetBytes('{"closeBehavior":"exit"}')) } finally { $prefs.Dispose() }
    Record-Observation 'build' @{revision=$build.git_sha; adapter=$build.adapter_sha; node=$build.node_version}
    $acl = Get-Acl -LiteralPath $first
    $locked = Get-Acl -LiteralPath $first
    $locked.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $identity.User,'Write,Delete,DeleteSubdirectoriesAndFiles','ContainerInherit,ObjectInherit','None','Deny'))
    try {
        Set-Acl -LiteralPath $first -AclObject $locked
        try { [IO.File]::WriteAllText("$first\probe",''); throw 'ACL allowed creation' }
        catch [UnauthorizedAccessException] {}
        try { [IO.File]::OpenWrite("$first\app\data\app.so").Dispose(); throw 'ACL allowed writing' }
        catch [UnauthorizedAccessException] {}
        $before = @(Get-Inventory $first)
        $before | Set-Content "$Evidence\before.txt"
        $cold = Start-Case $first 'concurrent cold' 9
        $warm = [Diagnostics.Stopwatch]::StartNew()
        $wake = Start-Desktop $first
        Assert-Case ($wake.WaitForExit(5000) -and !$wake.ExitCode) 'Wake process failed'
        Assert-Case (!$cold.window.HasExited -and !$cold.node.HasExited -and !$cold.gateway[0].HasExited -and
            !$cold.gateway[1].HasExited -and @(Get-Owned node $first).Count -eq 1 -and
            @(Get-Owned RovewireWindow $first).Count -eq 1 -and @(Get-Owned rovewire-gateway $first).Count -eq 2 -and
            (Read-JsonFile "$data\gateway\gateway.lock").pid -eq $cold.owner) 'Wake lost service'
        Assert-NoBrowserListener $cold
        Record-Observation 'warm wake' @{elapsedMs=$warm.ElapsedMilliseconds; wake=$wake.Id; window=$cold.window.Id}
        Stop-Case $cold
        $after = @(Get-Inventory $first)
        $after | Set-Content "$Evidence\after.txt"
        Assert-Case (!(Compare-Object $before $after)) 'Modified application tree'
        Record-Observation 'ACL denied create/write' @{entries=$before.Count; changes=0}
    } finally { Set-Acl -LiteralPath $first -AclObject $acl }

    $saved = (Get-FileHash $config).Hash
    $stamp = (Get-Item $config).LastWriteTimeUtc.Ticks
    [IO.File]::Delete("$first\runtime\rovewire-gateway.exe")
    $degraded = Start-Case $first 'missing Gateway' -Missing
    Stop-Case $degraded
    Assert-Case ((Resolve-Path -LiteralPath $first).ProviderPath -eq $first -and
        (Split-Path $first) -eq $run -and !(Get-ChildItem -LiteralPath $first -Recurse -Attributes ReparsePoint)) 'Unsafe test directory'
    Remove-Item -LiteralPath $first -Recurse -Force
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip,$second)
    $tcp = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,17860)
    $udp = [Net.Sockets.UdpClient]::new()
    try {
        $tcp.ExclusiveAddressUse = $true
        $tcp.Start()
        $udp.ExclusiveAddressUse = $true
        $udp.Client.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback,17864))
        $busy = Start-Case $second 'occupied 17860/TCP and 17864/UDP'
        $ports = @(Get-NetUDPEndpoint -OwningProcess $busy.owner |
            Where-Object LocalAddress -eq '127.0.0.1' | ForEach-Object LocalPort)
        Assert-Case ($ports.Count -and
            $ports -notcontains 17864 -and !$tcp.Pending() -and !$udp.Available) 'Port isolation failed'
        Record-Observation 'fallback' @{gatewayUdp=$ports; tcpPending=$tcp.Pending(); udpBytes=$udp.Available}
        $previousStart = $busy.desktop.StartTime
        Stop-Case $busy -Crash
    } finally { $tcp.Stop(); $udp.Dispose() }

    $restart = Start-Case $second 'post-crash restart'
    Assert-Case ($restart.desktop.StartTime -gt $previousStart -and !(Test-Path -LiteralPath $first) -and
        (Get-FileHash $config).Hash -eq $saved -and (Get-Item $config).LastWriteTimeUtc.Ticks -eq $stamp -and
        (Read-JsonFile $config).schema_version -eq 1) 'Settings were replaced or lost'
    Record-Observation 'settings preserved' @{sha256=$saved; modifiedUtcTicks=$stamp; directory=$second}
    Stop-Case $restart
} finally {
    foreach ($dir in $first,$second) {
        foreach ($p in Get-Owned Rovewire $dir) { $p.Kill(); $p.WaitForExit(10000) | Out-Null }
    }
}
