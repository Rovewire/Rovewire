#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$Zip,
    [Parameter(Mandatory)][string]$Root,
    [string]$LegacyZip = $Zip,
    [string[]]$PreviousInstallers = @(),
    # Pass independently verified desktop ZIPs alongside two older QA builds
    # to check real payloads instead of the generated revision fixtures.
    [string[]]$PreviousZips = @()
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot\installer-checks.ps1"
. "$PSScriptRoot\installer-fixtures.ps1"

function Assert-Result([bool]$Success, [string]$Message) {
    if (!$Success) { throw $Message }
}

function Test-NewerVersion([string]$Candidate, [string]$Previous) {
    $left = $Candidate.Split('.')
    $right = $Previous.Split('.')
    for ($i = 0; $i -lt 6; $i++) {
        $order = ([long]$left[$i]).CompareTo([long]$right[$i])
        if ($order) { return $order -gt 0 }
    }
    return $false
}

# Never run the release build. A QA installer embeds its own paths, product
# name, uninstall key and application mutex at compile time.
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows' }
$Zip = (Resolve-Path -LiteralPath $Zip).ProviderPath
$LegacyZip = (Resolve-Path -LiteralPath $LegacyZip).ProviderPath
if ($PreviousZips.Count) {
    if ($PreviousZips.Count -ne 2 -or $PreviousInstallers.Count -ne 2) {
        throw 'Two previous QA installers and their two verified desktop ZIPs are required'
    }
    $PreviousZips = @($PreviousZips | ForEach-Object { (Resolve-Path -LiteralPath $_).ProviderPath })
}
$generated = $PreviousInstallers.Count -gt 0 -and !$PreviousZips.Count
$Root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Root)
if ($Root -notmatch '^[a-z]:\\' -or [IO.Path]::GetFileName($Root) -cnotmatch '^rovewire-qa-([a-f0-9]{32})$') {
    throw 'Supply the fresh local rovewire-qa-<GUID N> directory compiled into this QA installer'
}
$id = $Matches[1]
$chain = @()
foreach ($file in $PreviousInstallers + @($Installer)) {
    $path = (Resolve-Path -LiteralPath $file).ProviderPath
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
    # Inno pads version-resource strings with spaces.
    if (([string]$info.ProductName).TrimEnd() -cne "Rovewire Installer Test $id") {
        throw 'Refusing production or unrelated installer'
    }
    $version = ([string]$info.ProductVersion).TrimEnd()
    if ($version -notmatch '^[0-9]+(\.[0-9]+){5}$' -or
        ($chain.Count -and !(Test-NewerVersion $version $chain[-1].Version))) {
        throw 'Supply matching QA installers with strictly increasing six-part versions'
    }
    $chain += @{Path=$path; Version=$version}
}
$Installer = $chain[-1].Path
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Rovewire.Test.$($id)_is1"
if ((Test-Path -LiteralPath $Root) -or (Test-Path -LiteralPath $key)) { throw 'QA identity already in use' }

$first = "$Root\应用 目录 (自选)"
# Exercise a nested asset beyond MAX_PATH regardless of CI root and font names.
$moved = "$Root\迁移后的安装目录"
$archive = [IO.Compression.ZipFile]::OpenRead($Zip)
try {
    $payloadBytes = [long]($archive.Entries | Measure-Object -Property Length -Sum).Sum
    $relativeMax = ($archive.Entries | Where-Object Name |
        ForEach-Object { $_.FullName.Length } | Measure-Object -Maximum).Maximum
} finally { $archive.Dispose() }
while ($moved.Length + 1 + $relativeMax -lt 275) { $moved = Join-Path $moved '深层路径测试目录' }
$default = "$Root\Programs\Rovewire"
$legacy = "$Root\旧版便携包"
$data = "$Root\Data\Rovewire"
$desktop = "$Root\Desktop\Rovewire.lnk"
$start = "$Root\Start\Rovewire.lnk"
[IO.Directory]::CreateDirectory("$Root\Logs") | Out-Null

function Invoke-Setup([string]$Case, [string]$Exe, [string[]]$Options = @(), [switch]$Reject) {
    Write-Host "Checking $Case"
    Invoke-InstallerCheck -Exe $Exe -Log "$Root\Logs\$Case.log" -Options $Options -Reject:$Reject
}

function Get-Uninstaller {
    $command = (Get-ItemProperty -LiteralPath $key).UninstallString
    $path = $command.Trim('"')
    Assert-Result ([IO.Path]::GetDirectoryName($path) -eq "$Root\Maintenance" -and
        [IO.Path]::GetFileName($path) -match '^unins[0-9]+\.exe$' -and
        [IO.File]::Exists($path)) 'Missing or unsafe uninstaller'
    return $path
}

function Get-ProgramTree([string]$Program) {
    $tree = [ordered]@{}
    foreach ($entry in (Get-ChildItem -LiteralPath $Program -Recurse -Force | Sort-Object FullName)) {
        $name = [IO.Path]::GetRelativePath($Program,$entry.FullName)
        $tree[$name] = if ($entry.PSIsContainer) { 'dir' } else { (Get-FileHash -LiteralPath $entry.FullName).Hash }
    }
    $tree | ConvertTo-Json -Compress
}

function Get-InstallationState {
    $entry = Get-Item -LiteralPath $key
    try {
        $values = [ordered]@{}
        foreach ($name in ($entry.GetValueNames() | Sort-Object)) { $values[$name] = $entry.GetValue($name) }
        $files = [ordered]@{}
        foreach ($path in @($desktop,$start) + @([IO.Directory]::GetFiles("$Root\Maintenance") | Sort-Object)) {
            $files[$path] = (Get-FileHash -LiteralPath $path).Hash
        }
        [ordered]@{registration=$values; shortcutsAndUninstaller=$files} | ConvertTo-Json -Depth 5 -Compress
    } finally { $entry.Dispose() }
}

function Test-Registration([string]$Program, [bool]$DesktopIcon, [string]$Version = $chain[-1].Version) {
    $entry = Get-ItemProperty -LiteralPath $key
    Assert-Result ($entry.DisplayName -ceq 'Rovewire' -and $entry.InstallLocation.TrimEnd('\') -eq $Program -and
        $entry.DisplayVersion -ceq $Version) 'Wrong registered directory or version'
    Get-Uninstaller | Out-Null
    Assert-Result ([IO.File]::Exists("$Program\Rovewire.exe")) 'Launcher not installed'
    Assert-Result ([IO.File]::Exists($desktop) -eq $DesktopIcon) 'Desktop shortcut choice not respected'
    Test-InstallerShortcut -Path $start -Program $Program
    if ($DesktopIcon) { Test-InstallerShortcut -Path $desktop -Program $Program }
}

function Test-Wizard([string]$Case, [string]$Heading, [string]$Action, [string[]]$Versions) {
    $pages = @(Get-Content -LiteralPath "$Root\Logs\$Case.log" |
        Where-Object { $_.Contains('Rovewire wizard ') })
    Assert-Result ($pages.Count -eq 2) 'Expected both directory and confirmation pages'
    foreach ($page in $pages) {
        Assert-Result ($page.Contains(" | $Heading | ")) "Wrong wizard title on $page"
        foreach ($version in $Versions) {
            Assert-Result ($page.Contains($version)) "Missing version $version on $page"
        }
    }
    Assert-Result ($pages[-1].EndsWith(" | $Action")) "Wrong confirmation button on $($pages[-1])"
}

function Test-InstalledRevision([int]$Index) {
    if ($Index -eq $chain.Count - 1) {
        $options = @{}
        if ($PreviousZips.Count) { $options.ReleaseVersion = $chain[$Index].Version }
        Get-VerifiedPayloadFiles -Program $first -Zip $Zip -Exact @options
    } elseif ($PreviousZips.Count) {
        Get-VerifiedPayloadFiles -Program $first -Zip $PreviousZips[$Index] -Exact -ReleaseVersion $chain[$Index].Version
    } else {
        Test-RevisionFiles -Program $first -Revision "Rovewire-Test-Previous-$($Index+1)"
    }
}

function Test-InterruptedHop([int]$Index, [string]$Failure, [string]$Marker) {
    $case = "upgrade-$Index-$Failure"
    $tree = Get-ProgramTree $first
    $state = Get-InstallationState
    Invoke-Setup $case $chain[$Index].Path @("/TESTINTERRUPT=$Failure",'/MERGETASKS=!desktopicon') -Reject
    Assert-Result (Select-String -LiteralPath "$Root\Logs\$case.log" -SimpleMatch -Quiet -Pattern $Marker) 'Failure injection did not reach the requested step'
    Assert-Result ((Get-ProgramTree $first) -ceq $tree) 'Upgrade failed to restore the immediately preceding payload'
    Assert-Result ((Get-InstallationState) -ceq $state) 'Failed hop changed shortcuts, registration or the uninstaller'
    Test-Registration $first $true $chain[$Index-1].Version
    Test-Data $true
    Write-Host "PASS - $case restored $($chain[$Index-1].Version)"
}

function Test-PayloadRemoved([string]$Program, [string]$Except = '') {
    foreach ($file in $payloadFiles) {
        if ($file -eq $Except) { continue }
        Assert-Result (![IO.File]::Exists((Join-Path $Program $file))) "Left behind $file"
    }
}

function Test-Unregistered {
    foreach ($path in $key,$start,$desktop) {
        Assert-Result (!(Test-Path -LiteralPath $path)) "Left behind $path"
    }
}

# Simulate a manual move followed by another program reusing the registered
# location. Its filenames overlap with Rovewire but its inventory is invalid.
$foreignFiles = 'Rovewire.exe','service\main.mjs','resources\build.json'
function Move-TestInstallation([string]$Program) {
    $from = (Resolve-Path -LiteralPath $Program).ProviderPath
    $to = [IO.Path]::GetFullPath("$Program.saved")
    foreach ($path in $from,$to) {
        Assert-Result ($path.StartsWith("$Root\", [StringComparison]::OrdinalIgnoreCase)) 'Unsafe test move'
    }
    Assert-Result (!(Test-Path -LiteralPath $to)) 'Test backup already exists'
    Move-Item -LiteralPath $from -Destination $to
    foreach ($file in $foreignFiles) {
        $path = Join-Path $Program $file
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
        [IO.File]::WriteAllText($path,"unrelated $file")
    }
}

function Test-DisplacedInstallation([string]$Program) {
    foreach ($file in $foreignFiles) {
        $path = Join-Path $Program $file
        Assert-Result ([IO.File]::ReadAllText($path) -ceq "unrelated $file") "Changed unrelated file $path"
    }
    Assert-Result (@(Get-ChildItem -LiteralPath $Program -File -Recurse -Force).Count -eq $foreignFiles.Count) 'Wrote into a reused directory'
    Get-VerifiedPayloadFiles -Program "$Program.saved" -Zip $Zip -Exact | Out-Null
}

function Remove-TestJunction([string]$Path) {
    $item = Get-Item -LiteralPath $Path
    Assert-Result ($item.FullName.StartsWith("$Root\", [StringComparison]::OrdinalIgnoreCase) -and
        $item.LinkType -eq 'Junction' -and $item.Target -eq "$Root\Workspace") 'Unexpected junction'
    [IO.Directory]::Delete($item.FullName)
}

function Test-ShortcutConflict {
    [IO.Directory]::CreateDirectory("$Root\Desktop") | Out-Null
    $foreign = (New-Object -ComObject WScript.Shell).CreateShortcut($desktop)
    $foreign.TargetPath = "$Root\Workspace\project.txt"
    $foreign.Save()
    $hash = (Get-FileHash -LiteralPath $desktop).Hash
    Invoke-Setup conflict $Installer @("/DIR=$first") -Reject
    Assert-Result ((Get-FileHash -LiteralPath $desktop).Hash -ceq $hash) 'Overwrote an unrelated shortcut'
    # WScript.Shell can only create targets in the active system code page.
    # Use the default path for this custom command. Setup itself creates
    # the Unicode shortcuts in the subsequent install and upgrade tests.
    $foreign.TargetPath = "$default\Rovewire.exe"
    $foreign.Arguments = '--custom'
    $foreign.Save()
    $hash = (Get-FileHash -LiteralPath $desktop).Hash
    Invoke-Setup custom-link $Installer @("/DIR=$default") -Reject
    Assert-Result ((Get-FileHash -LiteralPath $desktop).Hash -ceq $hash) 'Overwrote a custom launch command'
    [IO.File]::Delete($desktop)
    # Inno can remove same-name shortcuts of other types before writing a .lnk.
    foreach ($extension in 'url','pif') {
        $other = [IO.Path]::ChangeExtension($desktop,$extension)
        [IO.File]::WriteAllText($other,'user shortcut')
        Invoke-Setup "conflict-$extension" $Installer @("/DIR=$first") -Reject
        Assert-Result ([IO.File]::ReadAllText($other) -ceq 'user shortcut') "Overwrote $other"
        [IO.File]::Delete($other)
    }
}

$areas = 'config','gateway','logs','tmp','home','launcher','adapters','hosts','workbench'
function Test-Data([bool]$Keep) {
    foreach ($area in $areas) {
        $path = "$data\$area\state.txt"
        if ($Keep) { Assert-Result ([IO.File]::ReadAllText($path) -ceq $area) "Lost data in $area" }
        else { Assert-Result (!(Test-Path -LiteralPath $path)) "Data not purged in $area" }
    }
    foreach ($path in "$data\other.txt","$data\other\external.txt","$Root\Workspace\project.txt") {
        Assert-Result ([IO.File]::ReadAllText($path) -ceq 'preserve') "Unexpected change to $path"
    }
}

try {
    foreach ($area in $areas) {
        [IO.Directory]::CreateDirectory("$data\$area") | Out-Null
        [IO.File]::WriteAllText("$data\$area\state.txt",$area)
    }
    [IO.Directory]::CreateDirectory("$data\other") | Out-Null
    [IO.Directory]::CreateDirectory("$Root\Workspace") | Out-Null
    [IO.File]::WriteAllText("$data\other.txt",'preserve')
    [IO.File]::WriteAllText("$data\other\external.txt",'preserve')
    [IO.File]::WriteAllText("$Root\Workspace\project.txt",'preserve')

    Test-InventoryComparison $Root
    Invoke-Setup overlap $Installer @("/DIR=$data\program") -Reject
    Invoke-Setup unrelated $Installer @("/DIR=$Root\Workspace") -Reject
    New-Item -ItemType Junction -Path "$Root\Alias" -Target "$Root\Workspace" | Out-Null
    Invoke-Setup junction $Installer @("/DIR=$Root\Alias\program") -Reject
    Assert-Result (!(Test-Path -LiteralPath "$Root\Workspace\program")) 'Followed installation junction'
    Remove-TestJunction "$Root\Alias"
    Test-ShortcutConflict
    Assert-Result (!(Test-Path -LiteralPath $key)) 'Rejected install wrote registration'
    Test-Data $true
    Write-Host 'PASS - unsafe directories and a conflicting shortcut refused'

    Invoke-Setup install $chain[0].Path @("/DIR=$first")
    Test-Registration $first $true $chain[0].Version
    $payloadFiles = @(Test-InstalledRevision 0)
    Test-Data $true
    Write-Host 'PASS - custom Unicode directory, desktop and Start shortcuts, uninstall registration'

    foreach ($name in 'Running','Setup','Maintenance') {
        $mutex = [Threading.Mutex]::new($true,"Local\Rovewire.Test.$id.$name")
        try {
            Invoke-Setup "busy-$name-upgrade" $Installer -Reject
            Invoke-Setup "busy-$name-uninstall" (Get-Uninstaller) -Reject
            Test-Registration $first $true $chain[0].Version
            Test-Data $true
        } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
    }
    Write-Host 'PASS - running, setup and maintenance mutexes block concurrent upgrades and removal'

    # Check the entire old installation independently of the incoming ZIP.
    $originalState = Get-InstallationState
    $originalTree = Get-ProgramTree $first
    $old = Join-Path $first 'app\Rovewire-Test-Previous-1.dll'
    $collision = Join-Path $first 'service\Rovewire-Test-Previous-2.mjs'
    $unknown = @('app\unlisted-test.dll','package.json','resources\unlisted-test.zip')
    $cases = @($unknown | ForEach-Object { Join-Path $first $_ })
    if ($generated) { $cases += $old }
    if ($generated -and $chain.Count -eq 3) { $cases += $collision }
    foreach ($file in $cases) {
        if ($file -eq $old) { $before = [IO.File]::ReadAllBytes($old) }
        else { Assert-Result (!(Test-Path -LiteralPath $file)) 'Unexpected fixture conflict' }
        [IO.File]::WriteAllText($file,'user change')
        try {
            $changed = Get-ProgramTree $first
            $label = 'changed-' + [IO.Path]::GetFileName($file)
            $target = if ($file -eq $collision) { $chain[1].Path } else { $Installer }
            Invoke-Setup $label $target -Reject
            Invoke-Setup "$label-move" $target @("/DIR=$moved") -Reject
            Assert-Result ((Get-ProgramTree $first) -ceq $changed) 'Changed runtime was overwritten'
            Assert-Result (!(Test-Path -LiteralPath "$moved\Rovewire.exe")) 'Second launcher after rejected move'
            Assert-Result ((Get-InstallationState) -ceq $originalState) 'Changed registration after rejection'
            Test-Data $true
            Write-Host "PASS - $label blocked replacement and relocation without changing installed files"
        } finally {
            if ($file -ne $old) { [IO.File]::Delete($file) }
            else { [IO.File]::WriteAllBytes($old,$before) }
        }
    }
    $locks = @('service\main.mjs')
    if ($generated) {
        $locks += @('app\Rovewire-Test-Previous-1.dll','app\data\flutter_assets\retired\Rovewire-Test-Previous-1.bin')
    }
    foreach ($move in $false,$true) {
        $mode = if ($move) {'relocate'} else {'replace'}
        $argsForCase = @('/MERGETASKS=!desktopicon')
        if ($move) { $argsForCase += "/DIR=$moved" }
        foreach ($leaf in ($locks + @('staging','destination','copy','interrupted'))) {
            $label = $mode + '-' + [IO.Path]::GetFileName($leaf)
            if ($leaf -in 'staging','destination') {
                Invoke-Setup $label $Installer ($argsForCase + "/TESTLOWSPACE=$leaf") -Reject
                if ($leaf -eq 'destination') {
                    Test-InstallerSpace "$Root\Logs\$mode-staging.log" "$Root\Logs\$mode-destination.log" $payloadBytes
                }
            } elseif ($leaf -eq 'copy') {
                Invoke-Setup $label $Installer ($argsForCase + '/TESTINTERRUPT=copy') -Reject
                Assert-Result (Select-String -LiteralPath "$Root\Logs\$label.log" -SimpleMatch -Quiet -Pattern 'Rovewire QA truncated pending copy') 'Did not exercise copy verification'
            } elseif ($leaf -ne 'interrupted') {
                $locked = [IO.File]::Open((Join-Path $first $leaf),'Open','Read','None')
                try { Invoke-Setup $label $Installer $argsForCase -Reject }
                finally { $locked.Dispose() }
            } else {
                Invoke-Setup $label $Installer ($argsForCase + '/TESTINTERRUPT=1') -Reject
                Assert-Result (Select-String -LiteralPath "$Root\Logs\$label.log" -SimpleMatch -Quiet -Pattern 'Rovewire QA interrupted replacement') 'Failure injection did not reach file replacement'
            }
            Assert-Result ((Get-ProgramTree $first) -ceq $originalTree) 'Rollback did not restore the whole prior tree'
            Assert-Result (!(Test-Path -LiteralPath "$moved\Rovewire.exe")) 'Failed move left a second launcher'
            Assert-Result ((Get-InstallationState) -ceq $originalState) 'Failed update changed shortcuts or uninstaller'
            Test-Registration $first $true $chain[0].Version
            Test-Data $true
            Write-Host "PASS - $label preserved files, data, registration and shortcuts"
        }
    }

    $service = "$first\service\main.mjs"
    for ($i = 1; $i -lt $chain.Count; $i++) {
        $previous = $chain[$i-1]
        $current = $chain[$i]
        # An unrelated document in the application root must survive both
        # rollback and successful replacement, even when the filename is new.
        $document = Join-Path $first "user-$id-$i.txt"
        Assert-Result (!(Test-Path -LiteralPath $document)) 'Unexpected user fixture conflict'
        [IO.File]::WriteAllText($document, $id)
        Test-InterruptedHop $i '1' 'Rovewire QA interrupted replacement'
        $versions = @($previous.Version, $current.Version)
        if ($i % 2) {
            Invoke-Setup "upgrade-$i" $current.Path @('/LANG=zh')
            Test-Wizard "upgrade-$i" '升级 Rovewire' '升级(&U)' $versions
        } else {
            Invoke-Setup "upgrade-$i" $current.Path @('/LANG=en')
            Test-Wizard "upgrade-$i" 'Upgrade Rovewire' '&Upgrade' $versions
        }
        Test-Registration $first $true $current.Version
        Test-Data $true
        Assert-Result ([IO.File]::ReadAllText($document) -ceq $id) 'Upgrade changed a user document'
        [IO.File]::Delete($document)
        if ($generated) {
            $retired = "Rovewire-Test-Previous-$i"
            foreach ($leaf in "app\$retired.dll","app\data\flutter_assets\retired\$retired.bin","service\$retired.mjs") {
                Assert-Result (!(Test-Path -LiteralPath (Join-Path $first $leaf))) "Stale versioned file $leaf"
            }
        }
        $payloadFiles = @(Test-InstalledRevision $i)
        Assert-Result (!(Get-ChildItem -LiteralPath $first -Force -Filter '.Rovewire-backup-*')) 'Abandoned setup backup'
        $upgradedTree = Get-ProgramTree $first
        $upgradedState = Get-InstallationState
        Invoke-Setup "downgrade-$i" $previous.Path @('/MERGETASKS=!desktopicon') -Reject
        Assert-Result ((Get-ProgramTree $first) -ceq $upgradedTree) 'Rejected downgrade changed installed files'
        Assert-Result ((Get-InstallationState) -ceq $upgradedState) 'Rejected downgrade changed installation state'
        Test-Registration $first $true $current.Version
        Test-Data $true
        Write-Host "PASS - in-place upgrade $($previous.Version) to $($current.Version) and downgrade rejection"
    }
    Write-Host "PASS - $($payloadFiles.Count) payload files and all directories match the verified archive"


    New-Item -ItemType Junction -Path "$first\redirected-assets" -Target "$Root\Workspace" | Out-Null
    try {
        Invoke-Setup redirected-upgrade $Installer -Reject
        Invoke-Setup redirected-uninstall (Get-Uninstaller) -Reject
        Test-Registration $first $true
        Test-Data $true
    }
    finally {
        Remove-TestJunction "$first\redirected-assets"
    }
    $before = (Get-FileHash -LiteralPath $service).Hash
    [IO.File]::WriteAllText($service,'outdated payload')
    Invoke-Setup repair $Installer @('/MERGETASKS=!desktopicon','/LANG=en')
    Test-Wizard repair 'Repair Rovewire' '&Repair' @($chain[-1].Version)
    Test-Registration $first $false
    Assert-Result ((Get-FileHash -LiteralPath $service).Hash -ceq $before) 'Upgrade failed to replace old files'
    Get-VerifiedPayloadFiles -Program $first -Zip $Zip -Exact | Out-Null
    Test-Data $true
    Write-Host 'PASS - inherited directory, replaced old payload, disabled desktop shortcut'

    [IO.File]::WriteAllText("$first\notes.txt",'preserve')
    Invoke-Setup move $Installer @("/DIR=$moved",'/MERGETASKS=desktopicon')
    Test-Registration $moved $true
    Get-VerifiedPayloadFiles -Program $moved -Zip $Zip -Exact | Out-Null
    $longest = $moved.Length + 1 + $relativeMax
    $deepState = Get-InstallationState
    Invoke-Setup deep-interrupted $Installer @('/TESTINTERRUPT=1') -Reject
    Assert-Result (Select-String -LiteralPath "$Root\Logs\deep-interrupted.log" -SimpleMatch -Quiet -Pattern 'Rovewire QA interrupted replacement') 'Deep rollback did not reach file replacement'
    Assert-Result ((Get-InstallationState) -ceq $deepState) 'Deep rollback changed registration or shortcuts'
    Get-VerifiedPayloadFiles -Program $moved -Zip $Zip -Exact | Out-Null
    Write-Host "PASS - replacement rolled back with payload paths up to $longest UTF-16 code units"
    Test-PayloadRemoved $first
    Assert-Result ([IO.File]::ReadAllText("$first\notes.txt") -ceq 'preserve') 'Migration removed unrelated files'
    Test-Data $true
    Write-Host 'PASS - installation moved, shortcuts updated, unrelated files preserved'

    # An uninstaller with a stale append-only history could still delete a
    # replacement file in the old directory after a successful move.
    [IO.Directory]::CreateDirectory("$first\service") | Out-Null
    [IO.File]::WriteAllText($service,'now owned by another program')
    [IO.File]::WriteAllText("$moved\notes.txt",'preserve')
    [IO.File]::WriteAllText("$moved\service\main.mjs",'user edits')
    Invoke-Setup uninstall (Get-Uninstaller)
    Test-Unregistered
    Test-PayloadRemoved $moved -Except 'service/main.mjs'
    Test-Data $true
    Assert-Result ([IO.File]::ReadAllText($service) -ceq 'now owned by another program') 'Uninstalled a path at the previous location'
    Assert-Result ([IO.File]::ReadAllText("$moved\notes.txt") -ceq 'preserve') 'Uninstaller removed unrelated files'
    Assert-Result ([IO.File]::ReadAllText("$moved\service\main.mjs") -ceq 'user edits') 'Uninstaller removed an edited file'
    Write-Host 'PASS - default uninstall kept data and edited files while removing unmodified files and shortcuts'

    [IO.Compression.ZipFile]::ExtractToDirectory($LegacyZip,$legacy)
    $source = "$legacy\service\main.mjs"
    $original = [IO.File]::ReadAllBytes($source)
    [IO.File]::WriteAllText($source,'modified by user')
    Invoke-Setup modified-portable $Installer @("/DIR=$legacy") -Reject
    Assert-Result ([IO.File]::ReadAllText($source) -ceq 'modified by user') 'Overwrote modified portable file'
    [IO.File]::WriteAllBytes($source,$original)
    Invoke-Setup portable $Installer @("/DIR=$legacy")
    Test-Registration $legacy $true
    Get-VerifiedPayloadFiles -Program $legacy -Zip $Zip | Out-Null
    Test-Data $true
    Write-Host 'PASS - adopted intact portable directory and refused damaged copy'

    $redirect = "$data\logs\redirect"
    New-Item -ItemType Junction -Path $redirect -Target "$Root\Workspace" | Out-Null
    try {
        Invoke-Setup unsafe-purge (Get-Uninstaller) @('/PURGEDATA=1')
        Test-Unregistered
        Test-PayloadRemoved $legacy
        Test-Data $true
    } finally { Remove-TestJunction $redirect }
    Write-Host 'PASS - redirected data tree blocked purge without blocking uninstallation'

    Invoke-Setup reinstall $Installer
    Test-Registration $default $true
    Test-Data $true
    Move-TestInstallation $default
    $fresh = "$Root\重新选择的目录"
    Invoke-Setup unverified-move $Installer @("/DIR=$fresh") -Reject
    Assert-Result (!(Test-Path -LiteralPath "$fresh\Rovewire.exe")) 'Unverified move left another launcher'
    Test-DisplacedInstallation $default
    Test-Data $true
    Write-Host 'PASS - no second installation when the previous location has been repurposed'

    Invoke-Setup purge (Get-Uninstaller) @('/PURGEDATA=1')
    Test-Unregistered
    Test-DisplacedInstallation $default
    Test-Data $false
    Write-Host 'PASS - uninstall and opt-in data purge spared a moved copy and reused directory'
} catch {
    Write-Warning $_.ScriptStackTrace
    throw
} finally {
    if (Test-Path -LiteralPath $key) {
        try { Invoke-Setup cleanup (Get-Uninstaller) }
        catch { Write-Warning "Could not uninstall the failed isolated case. See $Root\Logs" }
    }
}
