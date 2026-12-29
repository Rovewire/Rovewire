# Only QA copies of the verified payload receive these changes. Two older
# builds replace shared names and retire distinct dependencies on each hop.
function Get-TestRevisionFiles([string]$Revision) {
    if ($Revision -cnotmatch '^Rovewire-Test-Previous-[12]$') { throw 'Invalid test revision' }
    $files = [ordered]@{}
    foreach ($stem in $Revision,'Rovewire-Test-Shared') {
        foreach ($name in "app/$stem.dll","app/data/flutter_assets/retired/$stem.bin","service/$stem.mjs") {
            $files[$name] = "installer fixture $Revision $name"
        }
    }
    $files
}

function Set-TestRevision([string]$Payload, [string]$Revision) {
    $files = Get-TestRevisionFiles $Revision
    $file = Join-Path $Payload 'resources\build.json'
    $manifest = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json -AsHashtable -Depth 50
    $service = Join-Path $Payload 'service/main.mjs'
    $pin = $manifest.files['service/main.mjs']
    if ($pin.sha256 -cne (Get-FileHash -LiteralPath $service).Hash.ToLowerInvariant()) {
        throw 'Unexpected service module in QA stage'
    }
    foreach ($name in $files.Keys) {
        $path = Join-Path $Payload $name
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
        $bytes = [Text.Encoding]::UTF8.GetBytes($files[$name])
        $stream = [IO.File]::Open($path,'CreateNew','Write','None')
        try { $stream.Write($bytes) } finally { $stream.Dispose() }
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        $manifest.files[$name] = [ordered]@{bytes=$bytes.Length; sha256=$hash}
    }
    [IO.File]::AppendAllText($service, "`n// $Revision`n")
    $pin.bytes = [IO.FileInfo]::new($service).Length
    $pin.sha256 = (Get-FileHash -LiteralPath $service).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText($file, ($manifest | ConvertTo-Json -Depth 50) + [char]10)
}

function Test-RevisionFiles([string]$Program, [string]$Revision) {
    $files = Get-TestRevisionFiles $Revision
    foreach ($name in $files.Keys) {
        if ([IO.File]::ReadAllText((Join-Path $Program $name)) -cne $files[$name]) {
            throw "Wrong dependency revision for $name"
        }
    }
    $service = Join-Path $Program 'service/main.mjs'
    $manifest = Get-Content -LiteralPath (Join-Path $Program 'resources/build.json') -Raw | ConvertFrom-Json -AsHashtable
    if (![IO.File]::ReadAllText($service).EndsWith("`n// $Revision`n",[StringComparison]::Ordinal) -or
        (Get-FileHash -LiteralPath $service).Hash.ToLowerInvariant() -cne $manifest.files['service/main.mjs'].sha256) {
        throw "Service did not match $Revision"
    }
}

function Test-InventoryComparison([string]$Root) {
    # A duplicate name and an unrelated file keep the two counts equal.
    $program = Join-Path $Root 'inventory-fixture'
    $zip = Join-Path $Root 'duplicate-names.zip'
    if (Test-Path -LiteralPath $program) { throw 'Inventory fixture already exists' }
    [void][IO.Directory]::CreateDirectory($program)
    $file = Join-Path $program 'module.mjs'
    [IO.File]::WriteAllText($file,'listed')
    [IO.File]::WriteAllText((Join-Path $program 'unlisted.dll'),'unknown')
    $archive = [IO.Compression.ZipFile]::Open($zip,'Create')
    try {
        foreach ($copy in 1,2) {
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$file,'module.mjs')
        }
    } finally { $archive.Dispose() }
    try { Get-VerifiedPayloadFiles -Program $program -Zip $zip -Exact | Out-Null }
    catch {
        if ($_.Exception.Message -cne 'Unsafe or duplicate payload path module.mjs') { throw }
        Write-Host 'PASS - a duplicate archive entry cannot hide an unknown installed file'
        return
    }
    throw 'Accepted a duplicate ZIP entry instead of checking all installed paths'
}
