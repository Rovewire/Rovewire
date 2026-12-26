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

function Get-VerifiedPayloadFiles([string]$Program, [string]$Zip, [switch]$Exact) {
    # Compare with the independently verified archive, including the manifest
    # and all empty directories. Only fresh installs must match exactly.
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        foreach ($entry in $archive.Entries) {
            $path = Join-Path $Program $entry.FullName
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
        if ($Exact -and @(Get-ChildItem -LiteralPath $Program -Recurse -Force).Count -ne $archive.Entries.Count) {
            throw 'Fresh install contains unexpected files or directories'
        }
    } finally { $archive.Dispose() }
}
