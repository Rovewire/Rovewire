# The test chain deliberately retires one native dependency, a Dart asset
# and a service module on each upgrade. Its destination is a fresh stage.
function Set-TestRevision([string]$Payload, [string]$Revision) {
    if ($Revision -cnotmatch '^Rovewire-Test-Previous-[12]$') { throw 'Invalid test revision' }
    $file = Join-Path $Payload 'resources\build.json'
    $manifest = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json -AsHashtable -Depth 50
    foreach ($name in "app/$Revision.dll","app/data/flutter_assets/retired/$Revision.bin","service/$Revision.mjs") {
        $path = Join-Path $Payload $name
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
        $bytes = [Text.Encoding]::UTF8.GetBytes("installer fixture $name")
        $stream = [IO.File]::Open($path,'CreateNew','Write','None')
        try { $stream.Write($bytes) } finally { $stream.Dispose() }
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        $manifest.files[$name] = [ordered]@{bytes=$bytes.Length; sha256=$hash}
    }
    [IO.File]::WriteAllText($file, ($manifest | ConvertTo-Json -Depth 50) + [char]10)
}
