#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Zip,
    [Parameter(Mandatory)][string]$Evidence,
    [string]$Edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
)
$ErrorActionPreference = 'Stop'
$Zip = (Resolve-Path -LiteralPath $Zip).ProviderPath
$Evidence = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Evidence)
$sha = (Get-FileHash -LiteralPath $Zip).Hash.ToLowerInvariant()
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Run without elevation on Windows x64' }
if (Get-Process -Name Rovewire,rovewire-gateway -ErrorAction Ignore) { throw 'Exit existing instances first' }
if (!(Test-Path -LiteralPath $Edge)) { throw 'Provide the path of Microsoft Edge' }
if ((Get-Content -Raw -LiteralPath (Join-Path (Split-Path $Zip) SHA256SUMS)).Trim() -cne "$sha  $([IO.Path]::GetFileName($Zip))") {
    throw 'Archive checksum mismatch'
}
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) Rovewire
$config = "$data\config\settings.json"
$registry = "$data\gateway\adapters.json"
function Read-JsonFile($Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -AsHashtable }
if ((Test-Path $registry) -and (Read-JsonFile $registry).adapters.Count) { throw 'Requires empty registry' }
if ((Test-Path $config) -and (Read-JsonFile $config).roots.Count) { throw 'Use an empty test profile' }
$run = Join-Path ([IO.Path]::GetTempPath()) ('Rovewire-P1-'+[guid]::NewGuid())
$first = "$run\Rovewire 测试 (0.0.1)"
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
function Read-Status($Origin) {
    $response = Invoke-WebRequest "$Origin/status" -NoProxy -TimeoutSec 3
    $script:auth = @{Origin=$Origin; 'X-Rovewire-Session'=$response.Headers['X-Rovewire-Session'][0]}
    $response.Content | ConvertFrom-Json -AsHashtable
}
function Send-Request($Path, $Body) {
    Invoke-RestMethod "$($script:auth.Origin)/api/$Path" -Method Post -NoProxy -TimeoutSec 15 -Headers $script:auth -ContentType 'application/json' -Body ($Body | ConvertTo-Json)
}
function Start-Case($Directory, $Label, $Count=1, [switch]$Missing) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $launched = @(1..$Count | ForEach-Object { Start-Desktop $Directory })
    $listener = Wait-Condition {
        if (!($launched | Where-Object { !$_.HasExited })) { throw 'Launcher exited before readiness' }
        foreach ($child in Get-Owned node $Directory) {
            foreach ($line in netstat.exe -ano -p TCP) {
                if ($line -match "^\s*TCP\s+127\.0\.0\.1:(\d+)\s+0\.0\.0\.0:0\s+\S+\s+$($child.Id)\s*$") {
                    return @{origin="http://127.0.0.1:$($Matches[1])"; node=$child.Id}
                }
            }
        }
    } 'package-owned listener'
    $origin = $listener.origin
    $status = Read-Status $origin
    $firstMs = $timer.ElapsedMilliseconds
    if ($status.gateway.state -eq 'starting') {
        $status = Wait-Condition {
            $current = Read-Status $origin
            if ($current.gateway.state -ne 'starting') { $current }
        } 'Gateway result'
    }
    $readyMs = $timer.ElapsedMilliseconds
    $primary = @($launched | Where-Object { !$_.HasExited })
    $gateways = @(Get-Owned rovewire-gateway $Directory)
    $nodes = @(Get-Owned node $Directory)
    Assert-Case ($primary.Count -eq 1 -and $nodes.Count -eq 1 -and $nodes[0].Id -eq $status.pid -and
        $status.pid -eq $listener.node -and $status.workbench.url -eq "$origin/") 'Service identity mismatch'
    foreach ($p in $launched) {
        if ($p.Id -ne $primary[0].Id) { Assert-Case ($p.WaitForExit(5000) -and !$p.ExitCode) 'Secondary failed' }
    }
    # Keep handles open across shutdown, even for fast exits.
    foreach ($p in $nodes+$gateways) { $null = $p.Handle }
    Record-Observation $Label @{launches=@($launched | ForEach-Object Id); launcher=$primary[0].Id; node=$status.pid; gateways=@($gateways | ForEach-Object Id)
        origin=$origin; instance=$status.instance; gateway=$status.gateway; statusMs=$firstMs; settledMs=$readyMs}
    Assert-Case (!$status.hosts.Count -and !$status.failures.Count -and $status.revision -eq 3) 'Unexpected hosts or revision'
    if ($Missing) {
        Assert-Case (!$gateways.Count -and !$status.ready -and $status.gateway.state -eq 'error' -and
            $status.gateway.error -eq 'gateway_missing') 'Missing Gateway did not degrade'
    } else {
        # bridge is the stdio client. Only the start process owns the Gateway lock.
        $roles = @(Get-CimInstance Win32_Process -Filter "Name='rovewire-gateway.exe'" |
            Where-Object { $_.ProcessId -in $gateways.Id })
        $bridge = @($roles | Where-Object CommandLine -Match '\sbridge\s')
        $owner = @($roles | Where-Object CommandLine -Match '\sstart\s')
        Assert-Case ($status.ready -and $status.gateway.state -eq 'ready' -and $gateways.Count -eq 2 -and
            $owner.Count -eq 1 -and $bridge.Count -eq 1 -and $bridge[0].ParentProcessId -eq $status.pid -and
            $owner[0].ParentProcessId -eq $bridge[0].ProcessId -and
            (Read-JsonFile "$data\gateway\gateway.lock").pid -eq $owner[0].ProcessId) 'Expected one bridge and one Gateway owner'
        $ownerId = $owner[0].ProcessId
        Record-Observation 'gateway roles' @{bridge=$bridge[0].ProcessId; owner=$ownerId}
        $reply = Send-Request exchange @{method='host_exchange';revision=3;op='host.describe';request_id=[guid]::NewGuid().ToString();target=@{};body=@{}}
        $result = $reply.body.data.result
        Assert-Case ($result.hosts -is [array] -and $result.failures -is [array] -and !$result.hosts.Count -and
            !$result.failures.Count -and @($result.PSObject.Properties).Count -eq 2) 'Unexpected host.describe'
        Record-Observation 'host.describe' $result
        Assert-Case ((Read-JsonFile $registry).adapters.Count -eq 0) 'Nonempty registry'
    }
    return @{origin=$origin; instance=$status.instance; desktop=$primary[0]; gateway=$gateways; owner=$ownerId; dir=$Directory; node=$nodes[0]}
}
function Stop-Case($Case,[switch]$Crash) {
    if ($Crash) { $Case.desktop.Kill() }
    else { Assert-Case ((Send-Request shutdown @{}).status -eq 'stopping') 'Shutdown rejected' }
    foreach ($p in @($Case.desktop,$Case.node)+$Case.gateway) {
        Assert-Case ($p.WaitForExit(20000)) "Process $($p.Id) survived exit"
    }
    if (!$Crash) {
        Assert-Case ($Case.desktop.ExitCode -eq 0 -and $Case.node.ExitCode -eq 0) 'Abnormal launcher or service exit'
    }
    Assert-Case (!(Get-Owned @('Rovewire','node','rovewire-gateway') $Case.dir)) 'Orphan process'
    Record-Observation 'exit' @{crash=[bool]$Crash; launcher=$Case.desktop.ExitCode; node=$Case.node.ExitCode
        gatewayExits=@($Case.gateway | ForEach-Object ExitCode); remaining=0}
}
function Test-Renderer($Case,$Mode) {
    $raw = & "$($Case.dir)\runtime\node.exe" "$PSScriptRoot\browser-probe.mjs" $Edge "$($Case.origin)/" $Mode "$run\$Mode"
    Assert-Case (!$LASTEXITCODE) 'Browser probe failed'
    Copy-Item -LiteralPath "$run\$Mode.png" -Destination $Evidence
    Record-Observation 'Edge' ($raw | ConvertFrom-Json)
}

Record-Observation 'environment' @{sha256=$sha; os=[Environment]::OSVersion.VersionString; elevated=$admin; path="$run\empty"
    directory=$first; physicalOffline='NOT RUN'; cleanMachine='NOT RUN'}
try {
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip,$first)
    $build = Read-JsonFile "$first\resources\build.json"
    Assert-Case ($build.development_override -eq $false -and $build.version -eq '0.0.1') 'Not a release build'
    Record-Observation 'build' @{revision=$build.git_sha; adapter=$build.adapter_sha; node=$build.node_version}
    $acl = Get-Acl -LiteralPath $first
    $locked = Get-Acl -LiteralPath $first
    $locked.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $identity.User,'Write,Delete,DeleteSubdirectoriesAndFiles','ContainerInherit,ObjectInherit','None','Deny'))
    try {
        Set-Acl -LiteralPath $first -AclObject $locked
        try { [IO.File]::WriteAllText("$first\probe",''); throw 'ACL allowed creation' }
        catch [UnauthorizedAccessException] {}
        try { [IO.File]::OpenWrite("$first\web\index.html").Dispose(); throw 'ACL allowed writing' }
        catch [UnauthorizedAccessException] {}
        $before = @(Get-Inventory $first)
        $before | Set-Content "$Evidence\before.txt"
        $cold = Start-Case $first 'concurrent cold' 9
        Test-Renderer $cold ready
        $warm = [Diagnostics.Stopwatch]::StartNew()
        $wake = Start-Desktop $first
        Assert-Case ($wake.WaitForExit(5000) -and !$wake.ExitCode) 'Wake process failed'
        $same = Read-Status $cold.origin
        $elapsed = $warm.ElapsedMilliseconds
        Assert-Case ($same.instance -eq $cold.instance -and $same.pid -eq $cold.node.Id -and
            $same.workbench.url -eq "$($cold.origin)/" -and $same.ready -and !$cold.gateway[0].HasExited -and
            !$cold.gateway[1].HasExited -and @(Get-Owned node $first).Count -eq 1 -and
            @(Get-Owned rovewire-gateway $first).Count -eq 2 -and
            (Read-JsonFile "$data\gateway\gateway.lock").pid -eq $cold.owner) 'Wake lost service'
        Record-Observation 'warm after browser close' @{elapsedMs=$elapsed; wake=$wake.Id; instance=$same.instance; origin=$same.workbench.url}
        Stop-Case $cold
        $after = @(Get-Inventory $first)
        $after | Set-Content "$Evidence\after.txt"
        Assert-Case (!(Compare-Object $before $after)) 'Modified application tree'
        Record-Observation 'ACL denied create/write' @{entries=$before.Count; changes=0}
    } finally { Set-Acl -LiteralPath $first -AclObject $acl }

    $saved = (Get-FileHash $config).Hash
    $stamp = (Get-Item $config).LastWriteTimeUtc.Ticks
    Remove-Item -LiteralPath "$first\runtime\rovewire-gateway.exe"
    $degraded = Start-Case $first 'missing Gateway' -Missing
    Test-Renderer $degraded error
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
        Assert-Case ($busy.origin -ne 'http://127.0.0.1:17860' -and $ports.Count -and
            $ports -notcontains 17864 -and !$tcp.Pending() -and !$udp.Available) 'Port isolation failed'
        Record-Observation 'fallback' @{origin=$busy.origin; gatewayUdp=$ports; tcpPending=$tcp.Pending(); udpBytes=$udp.Available}
        Stop-Case $busy -Crash
    } finally { $tcp.Stop(); $udp.Dispose() }

    $restart = Start-Case $second 'post-crash restart'
    Assert-Case ($restart.instance -ne $busy.instance -and !(Test-Path -LiteralPath $first) -and
        (Get-FileHash $config).Hash -eq $saved -and (Get-Item $config).LastWriteTimeUtc.Ticks -eq $stamp -and
        (Read-JsonFile $config).schema_version -eq 1) 'Settings were replaced or lost'
    Record-Observation 'settings preserved' @{sha256=$saved; modifiedUtcTicks=$stamp; directory=$second}
    Stop-Case $restart
} finally {
    foreach ($dir in $first,$second) {
        foreach ($p in Get-Owned Rovewire $dir) { $p.Kill(); $p.WaitForExit(10000) | Out-Null }
    }
}
