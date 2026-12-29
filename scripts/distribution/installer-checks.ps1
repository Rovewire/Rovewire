#Requires -Version 7.2

function Invoke-InstallerCheck([string]$Exe, [string]$Log, [string[]]$Options = @(), [switch]$Reject) {
    $flags = @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-',"/LOG=$Log") + $Options
    $arguments = $flags | ForEach-Object { '"' + $_ + '"' }
    # Inno's original uninstaller exits while its temporary copy still runs
    # post-uninstall actions. Wait for the whole tree before testing state.
    $cwd = [IO.Path]::GetDirectoryName($Log)
    $process = Start-Process -FilePath $Exe -WorkingDirectory $cwd -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    try {
        $code = $process.ExitCode
        if (($code -ne 0) -ne [bool]$Reject) {
            if (Test-Path -LiteralPath $Log) { Get-Content -LiteralPath $Log -Tail 16 | Write-Warning }
            throw "Unexpected exit $code. See $Log"
        }
    } finally { $process.Dispose() }
}

function Test-InstallerShortcut([string]$Path, [string]$Program) {
    if (![IO.File]::Exists($Path)) { throw "Missing shortcut $Path" }
    # Inspect the Unicode shell link. The Windows Script Host view can lose
    # characters outside the system code page on an English build machine.
    $folder = (New-Object -ComObject Shell.Application).NameSpace([IO.Path]::GetDirectoryName($Path))
    $link = $folder.ParseName([IO.Path]::GetFileName($Path)).GetLink
    $target = [string]$link.Path
    $working = [string]$link.WorkingDirectory
    if (![IO.Path]::IsPathFullyQualified($target) -or [IO.Path]::GetFullPath($target) -ne "$Program\Rovewire.exe" -or
        ![IO.Path]::IsPathFullyQualified($working) -or [IO.Path]::GetFullPath($working).TrimEnd('\') -ne $Program -or
        $link.Arguments) {
        throw "Invalid shortcut $Path. Target '$target', working directory '$working', arguments '$($link.Arguments)', expected program directory '$Program'."
    }
}

function Test-InstallerSpace([string]$StagingLog, [string]$DestinationLog, [long]$PayloadBytes) {
    # Each QA injection reports exactly one unpacked payload of free space.
    # Shared storage needs room for both copies before extraction and only the
    # final copy afterwards. The same reserve must survive both checks.
    $missing = @{}
    foreach ($phase in 'staging','destination') {
        $log = if ($phase -eq 'staging') { $StagingLog } else { $DestinationLog }
        $pattern = "Rovewire insufficient disk space for $phase \(missing bytes ([1-9][0-9]*)\)"
        $lines = @(Select-String -LiteralPath $log -Pattern $pattern)
        if ($lines.Count -ne 1) { throw "Expected one low space check for $phase" }
        $missing[$phase] = [long]$lines[0].Matches[0].Groups[1].Value
    }
    $single = [Math]::Ceiling($PayloadBytes / 5)
    $shared = [Math]::Ceiling(2 * $PayloadBytes / 5)
    if ($missing.staging -eq $single -and $missing.destination -eq $single) { return }
    if ($missing.staging -eq ($PayloadBytes + $shared) -and $missing.destination -eq $shared) { return }
    throw "Wrong staging or destination shortfall for a $PayloadBytes byte payload"
}

function Get-VerifiedPayloadFiles([string]$Program, [string]$Zip, [switch]$Exact, [string]$ReleaseVersion) {
    # Compare with the independently verified archive, including the manifest
    # and all empty directories. Adoption can keep unrelated documents.
    $root = Get-Item -LiteralPath $Program -Force
    if (!$root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Expected an ordinary program directory'
    }
    $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $installed = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    if ($Exact) {
        foreach ($item in Get-ChildItem -LiteralPath $Program -Recurse -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Redirected payload entry $item" }
            $name = [IO.Path]::GetRelativePath($root.FullName,$item.FullName).Replace('\','/')
            if ($item.PSIsContainer) { $name += '/' }
            if (!$installed.Add($name)) { throw "Duplicate installed path $name" }
        }
    }
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            # Count equality alone lets duplicate ZIP entries hide a stale file.
            if ($name -match '(^/|//|[\\:]|[. ](/|$))' -or !$name -or !$names.Add($name.TrimEnd('/'))) {
                throw "Unsafe or duplicate payload path $name"
            }
            if ($Exact -and !$installed.Remove($name)) { throw "Missing or mismatched payload path $name" }
            $path = Join-Path $root.FullName $name
            if (!$Exact) {
                for ($part = $path.TrimEnd('\','/'); $part -ne $root.FullName; $part = [IO.Path]::GetDirectoryName($part)) {
                    if (!$part -or ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint)) {
                        throw "Redirected payload path $path"
                    }
                }
            }
            if (!$entry.Name) {
                if (![IO.Directory]::Exists($path)) { throw "Missing directory $path" }
                continue
            }
            $stream = $entry.Open()
            try { $digest = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
            finally { $stream.Dispose() }
            if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $digest) {
                throw "Installed file mismatch: $path"
            }
            $entry.FullName
        }
        if ($installed.Count) { throw "Unexpected installed paths: $($installed -join ', ')" }
        if ($ReleaseVersion) {
            foreach ($pair in @(@('resources/build.json','version'),@('resources/catalog.json','catalog_version'))) {
                if (!$names.Contains($pair[0])) { throw "Missing release metadata $($pair[0])" }
                $metadata = Get-Content -LiteralPath (Join-Path $root.FullName $pair[0]) -Raw | ConvertFrom-Json -AsHashtable
                if ($metadata[$pair[1]] -cne $ReleaseVersion) { throw "Unpaired release version in $($pair[0])" }
            }
        }
    } finally { $archive.Dispose() }
}
