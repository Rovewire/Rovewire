#Requires -Version 7.2
param(
    [Parameter(Mandatory)][ValidateSet('x64','arm64')][string]$Arch,
    [Parameter(Mandatory)][ValidatePattern('^[0-9]{1,6}(\.[0-9]{1,6}){5}$')][string]$Version,
    [string]$TestRun
)
$ErrorActionPreference = 'Stop'
$repo = 'Rovewire/Rovewire-Adapter'
$shared = 'apps/desktop/shared'
$root = Join-Path $env:RUNNER_TEMP ('adapter-inputs-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
if ($TestRun) {
    if ($env:DRY_RUN -cne 'true' -or $TestRun -notmatch '^[1-9][0-9]+$') {
        throw 'Adapter test artifacts are restricted to dry runs'
    }
    $run = gh api "repos/$repo/actions/runs/$TestRun" | ConvertFrom-Json
    if ($LASTEXITCODE -or $run.conclusion -cne 'success' -or $run.path -cne '.github/workflows/release.yml' -or
        $run.head_repository.full_name -cne $repo -or $run.event -cne 'workflow_dispatch') {
        throw 'Expected a successful official Adapter workflow'
    }
    gh run download $TestRun -R $repo -n "release-dry-run-$Version" -D "$root/test"
    if ($LASTEXITCODE) { throw 'Adapter test release download failed' }
    gh run download $TestRun -R $repo -n "release-dry-run-public-key-$Version" -D "$root/key"
    if ($LASTEXITCODE) { throw 'Adapter test key download failed' }
    Copy-Item -LiteralPath "$root/key/signing-public.pem" -Destination "$shared/update-public-keys/adapter-index-public.pem"
}
foreach ($cpu in 'x64','arm64') {
    $suffix = if ($cpu -eq 'arm64') { '-arm64' } else { '' }
    $dir = "$root/$cpu"
    $catalog = "catalog$suffix.json"
    $integration = "rovewire-integration$suffix-v$Version.zip"
    $patterns = @($catalog, $integration, "index$suffix.json", "*-windows-$cpu-v$Version.zip")
    if ($TestRun) {
        New-Item -ItemType Directory -Path $dir | Out-Null
        foreach ($pattern in $patterns) { Copy-Item -Path "$root/test/$pattern" -Destination $dir }
        node scripts/distribution/update-adapter-pairing.mjs --arch $cpu --adapter-version $Version --from-dir $dir
        if ($LASTEXITCODE) { throw "Test pairing failed for $cpu" }
    } elseif ($cpu -eq $Arch) {
        gh release download "v$Version" --repo $repo --pattern $catalog --pattern $integration --pattern "index$suffix.json" --pattern "*-windows-$cpu-v$Version.zip" --dir $dir
        if ($LASTEXITCODE) { throw "Adapter release download failed for $cpu" }
    }
    if ($cpu -eq $Arch -or $TestRun) {
        node scripts/distribution/verify-adapter-pairing.mjs --arch $cpu --adapter-version $Version --integration "$dir/$integration" --catalog "$dir/$catalog" --adapters-dir $dir
        if ($LASTEXITCODE) { throw "Adapter release verification failed for $cpu" }
    }
    if ($cpu -eq $Arch) {
        "adapters_dir=$dir" >> $env:GITHUB_OUTPUT
        "integration_zip=$dir/$integration" >> $env:GITHUB_OUTPUT
    }
}
$x64 = Get-Content "$shared/adapter-assets.lock.json" -Raw | ConvertFrom-Json
$arm = Get-Content "$shared/launcher/rules/arm64/adapter-assets.lock.json" -Raw | ConvertFrom-Json
foreach ($key in 'commit','tag','repository','host_session_revision','r3_contract_sha256','node_major') {
    if (!$x64.$key -or $arm.$key -cne $x64.$key) { throw "Adapter release differs across architectures ($key)" }
}
if ($TestRun) {
    # Keep disposable test pins on the runner. Never publish this commit.
    git add -- apps/desktop/shared scripts/distribution/node-windows-x64.json scripts/distribution/node-windows-arm64.json
    git -c user.name=CI -c user.email=ci@localhost commit -m 'Pair isolated adapter fixtures'
    if ($LASTEXITCODE) { throw 'Failed to freeze test inputs' }
}
"commit=$(git rev-parse HEAD)" >> $env:GITHUB_OUTPUT
"paired_adapter_version=$Version" >> $env:GITHUB_OUTPUT
