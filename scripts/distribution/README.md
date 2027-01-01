# Windows x64 and ARM64 installer release

Publish a single release with `Rovewire-<release_version>-windows-amd64-setup.exe`
and `Rovewire-<release_version>-windows-arm64-setup.exe`. The Inno Setup 7
bootstrap runs as x64 on Windows 11 on Arm. The installed Flutter application,
Node, launcher and Gateway run natively.
The intermediate ZIP is an internal input to the installer and the launcher
tests. Keep it, the test installers and the workflow metadata out of the
public assets. The release body carries the download link, SHA-256 and changes.

Assembly and ZIP verification check the Windows file and product versions of
both Rovewire.exe and RovewireWindow.exe against the full release version.
After updating the adapter lock and catalog, rebuild both executables before
packaging. A matching base version alone cannot identify the release.

## Verify an official installer

Windows can show **Unknown publisher**. Rovewire does not require a paid
Windows publisher certificate. The release workflow records the exact
installer digest and signs its build provenance using GitHub Actions.
These checks leave Windows protection settings unchanged. An administrator
can still restrict installation on a managed device.

For a manual check, compare `Get-FileHash -Algorithm SHA256 <installer>` with
the SHA-256 in the release notes. To verify the source as well, set
`$installer` to the downloaded file and `$commit` to the full commit ID for
the release tag. Run the following command with a current GitHub CLI.

```powershell
gh attestation verify $installer --repo Rovewire/Rovewire --signer-workflow Rovewire/Rovewire/.github/workflows/release.yml --source-ref refs/heads/main --source-digest $commit --deny-self-hosted-runners
```

For [offline verification](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/verify-attestations-offline),
obtain the attestation bundle, trusted roots and commit ID on a trusted
connected computer first. Add `--bundle <bundle> --custom-trusted-root <roots>`
to the command above. Stop if a check fails. Setup itself runs offline
and does not invoke GitHub CLI. Only published desktop installers built by
this workflow have this provenance. Dry runs and local packages do not.

## Build locally

Run in PowerShell 7.2 or newer from a clean checkout. Use the stable Rust
MSVC toolchain for the host (x86_64 or aarch64), Visual Studio C++ build tools including
dumpbin, Flutter 3.50.2 and the GitHub CLI. Set CARGO_TARGET_DIR to a writable
build directory outside the checkout. Use a native developer shell and a fresh
local Windows directory for each output. The build uses the portable
[Inno Setup](https://jrsoftware.org/isinfo.php) 7.1.1 compiler. Its bootstrap
checks the download digest and Authenticode publisher. End users need no
compiler or separate runtime. The installer itself is currently unsigned.

Keep the SDK version, SDK revision and engine revision in
both `flutter-windows-x64.json` and `flutter-windows-arm64.json` together. When upgrading Flutter, check out the
reviewed SDK revision, verify `bin/internal/engine.version` and precache
Windows on a clean runner. Under `bin/cache/artifacts/engine`, compare
`windows-<arch>-release/flutter_windows.dll` and `windows-<arch>/icudtl.dat`
with the clean Release build. Record both byte lengths and SHA-256 digests
in the same change. Assembly and ZIP verification reject mismatched files,
including a Profile engine accidentally copied into a Release directory.

Use the executable and license in `node-windows-<arch>.json` for the paired version.
For the original [Windows x64 pin](https://nodejs.org/dist/v24.17.0/SHASUMS256.txt),
supply the complete [Node 24.17.0 license](https://raw.githubusercontent.com/nodejs/node/v24.17.0/LICENSE)
with its original line endings. No npm install or network access during
staging is required. Cargo needs its locked dependencies available.

Download the paired release once, before offline staging. Keep the integration
ZIP, catalog, signed index and all matching Windows adapter ZIPs in a new directory.
The packager rejects missing or extra files. Store license files, checksums and
build outputs elsewhere.

```powershell
$env:CARGO_TARGET_DIR = 'D:\build\rust'
$node = 'C:\Program Files\nodejs\node.exe'
$version = (Get-Content apps/desktop/shared/launcher/rules/catalog.json -Raw | ConvertFrom-Json).catalog_version
$arch = node -p 'process.arch'
$suffix = if ($arch -eq 'arm64') { '-arm64' } else { '' }
$inputs = Join-Path 'D:\inputs' "adapters-$version-$arch"
New-Item -ItemType Directory -Path $inputs -ErrorAction Stop | Out-Null
$asset = "rovewire-integration$suffix-v$version.zip"
gh release download "v$version" --repo Rovewire/Rovewire-Adapter --pattern "catalog$suffix.json" --pattern "index$suffix.json" --pattern $asset --pattern "*-windows-$arch-v$version.zip" --dir $inputs
if ($LASTEXITCODE) { throw 'Could not download paired adapters' }
$integration = Join-Path $inputs $asset
$out = 'D:\build\payload'
$dumpbin = (Get-Command dumpbin.exe).Source
$env:ROVEWIRE_UPDATE_PUBLIC_KEYS = ConvertTo-Json -AsArray -Compress (Resolve-Path apps/desktop/shared/update-public-keys/adapter-index-public.pem).ProviderPath
flutter --no-version-check precache --windows
Push-Location apps/desktop
try { flutter --no-version-check pub get --enforce-lockfile } finally { Pop-Location }
$packaging = './apps/desktop/windows/packaging'
& "$packaging/compiler.ps1" -OutDir D:\build\compiler
& "$packaging/portable.ps1" -Integration $integration -NodeExe $node -NodeLicense D:\inputs\Node-LICENSE -OutDir $out -Dumpbin $dumpbin
$zip = "$out\Rovewire-windows-$arch.zip"
$build = @{
    PortableZip = $zip
    Integration = $integration
    ReleaseVersion = $version
    Commit = (git rev-parse HEAD)
    Dumpbin = $dumpbin
    CompilerDir = 'D:\build\compiler'
}
& "$packaging/installer.ps1" @build -OutDir D:\build\release
```

The packager builds the Flutter Windows client with a statically linked CRT,
stages it alongside the Rust launcher, gateway and Node service, and verifies the
actual ZIP before writing SHA256SUMS. The manifest covers every other file.
SHA256SUMS covers the entire archive including the manifest. Preserve the
trusted checksum separately. These digests do not authenticate the publisher.

The installer build rechecks the exact archive, paired release, launcher
version and trusted update key. It embeds the digest of the verified file
inventory. Uninstall checks this digest and each file before removal so an
edited file or a repurposed folder is left alone.

Use `-DevelopmentOverride` only for local work. Pass it
to both build scripts, omit the production build and use the isolated
`-TestRoot` below. The default verifier rejects development builds.

## Installer acceptance

Use a new test root for each run. These installers have a separate identity,
shortcuts, user data and uninstall registration. The two synthetic earlier
versions include distinct retired DLLs, Flutter assets and service modules.
The installer checks temporary space before extraction and checks the destination
again after extraction, before moving existing files. The isolated tests simulate
both shortages during replacement and relocation without filling a disk.
The tests check for stale files, rollback after interrupted writes and file
locks, refusal to overwrite unknown runtime files, consecutive upgrades and
numeric version ordering across a single-digit to double-digit build number.

```powershell
$root = Join-Path $env:TEMP ('rovewire-qa-' + [guid]::NewGuid().ToString('N'))
$qa = 'D:\build\installer-tests'
& "$packaging/installer.ps1" @build -OutDir $qa -TestRoot $root -TestUpgradeChain
$prior = @("$qa\Rovewire-Test-Previous-1.exe", "$qa\Rovewire-Test-Previous-2.exe")
./scripts/distribution/verify-installer.ps1 -Installer "$qa\Rovewire-Test-Setup.exe" -Zip $zip -Root $root -PreviousInstallers $prior
```

For migration testing, add `-LegacyZip` with the path to a verified public
Windows ZIP from `0.0.1.26.1224.1` or `0.0.1.26.1225.1`. The installer checks
the original manifest and files before adopting an extracted folder.
Subsequent releases keep the same per-user AppId and record the folder,
six-part version and manifest digest. New releases show an upgrade screen,
the same version offers repair, and an older version cannot replace a newer
one. Keep the file inventory readable across releases. Test migration before
changing the manifest layout.

The checks cover both wizard languages, repair, shortcut ownership, reused
directories and both data choices. They simulate insufficient space before
extraction and before replacement, move the app into a Unicode directory with
payload paths longer than 260 characters, then interrupt a replacement there.
The restored files must match the original archive and the registered
installation and shortcuts must stay intact. Only a separate test build accepts
failure injection or silent data removal. A silent production uninstall
always keeps user data. The workflow also installs
and removes the exact distribution EXE on a clean GitHub-hosted Windows runner
using `verify-release-install.ps1`. This last check uses real per-user folders.

## Launcher acceptance

Run on a fresh, disposable, non-elevated Windows x64 or ARM64 account. The check
requires an unused application data folder and reserves TCP 17860 and UDP
17864 for its port-conflict scenario. It creates an exit-on-close preference
in that profile. It leaves the profile and final copy for inspection.

```powershell
./scripts/distribution/acceptance.ps1 -Zip $zip -Evidence D:\build\evidence
```

The script checks the native window, single-instance wake, service process
ownership, absence of a workbench TCP listener, shutdown, missing gateway,
port conflicts and recovery. Window visibility and log readiness are separate
observations. Neither measures the first completed Flutter frame.

The Gateway binary has two roles. One stdio bridge starts one server.
The server PID must match gateway.lock. Both roles must exit with the
launcher. UDP uses an ephemeral port even when 17864 is available.
A clean computer and physical network isolation require separate runs.

## Automated GitHub Release

The desktop release workflow lives at `.github/workflows/release.yml` and runs
on `windows-2022` and `windows-11-arm` with native MSVC toolchains. It only runs when started
by hand from **GitHub > Actions > Release desktop > Run workflow**. It never
triggers on ordinary pushes and never commits changelogs back to `main`.

### Workflow inputs

- `adapter_version` (optional string): the full six-part version shared by the
  desktop release and its paired Adapter release, such as `0.0.1.26.1224.1`.
  It must equal the computed `release_version`. Leave it empty to use
  `catalog_version` from
  `apps/desktop/shared/launcher/rules/catalog.json` (which must also match
  `adapter-assets.lock.json`).
- `adapter_test_run` optionally selects a successful dry run from the Adapter
  release workflow. Set `adapter_version` to that run's version. The runner
  freezes both catalogs and the ephemeral public key in a disposable local
  commit. These installers are for isolated testing only. Production runs
  reject this input and require both reviewed locks from the checked-out commit.
- With `dry_run` enabled (the default), the workflow builds,
  verifies, generates release notes and a local manifest, and uploads
  both installers as separate direct artifacts. It creates **zero GitHub Releases**, draft or public. Set `dry_run` to `false`
  only for a production release from the checked-out commit on `main`.

### Release environment and approval

The final job uses the GitHub Environment named `release`. To require human approval
before collecting installers and publishing, open
**GitHub > Settings > Environments > release**, add **Required reviewers**, and
save. Configure the reviewers before running with `dry_run=false`.

### Release version and manifest fields

- Six-part desktop version: the desktop release adopts the paired Adapter
  release version from `rules/catalog.json` (or the `adapter_version` input)
  through `scripts/release-version.mjs --paired-version <version>`. The version
  must start with `<base_version>.` from `release.config.json`. It is not
  recomputed from the current date, so a release started after midnight still
  matches its published Adapter release. Without a paired version the script
  falls back to `<base_version>.<YY>.<MMDD>.<N>` in `Asia/Shanghai` for
  standalone development use.
- Desktop release tags use `v<release_version>` and release titles use the bare
  six-part `<release_version>` (for example `0.0.1.26.1224.1`, with no `v` or
  `Rovewire` prefix). Never reuse a published tag for the installer transition.
- The local `release-manifest.json` has matching `release_version` and
  `adapter_version` fields and a `desktop-installer` entry per architecture.
  Each entry records the installer name, URL, byte size, SHA-256 and the
  paired version of each adapter in the embedded catalog under `bundled_adapters`.
  The installer includes the verified adapter archives.
- Before publishing, the workflow checks that the draft has exactly the
  expected assets and notes, downloads both installers again and checks
  their sizes and digests against the local manifest. GitHub's automatically
  generated source archives are separate from uploaded release assets.

### Runtime pin and trusted update key

- Pairing selects a reviewed Windows runtime from `dsh-runtime.mjs` and writes
  `node-windows-<arch>.json` alongside the launcher rules. The legacy DSH rule
  keeps Node 24.17.0. Both reviewed override sets use Node 24.24.0. The first
  covers 0.3.0-rc.4 and 0.3.0-rc.5. The second adds 0.4.0-rc.1. Pairing rejects
  incomplete sets, unreviewed versions and changes to the declared Node range.
  Review the [Windows x64 and ARM64 checksums](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)
  and [license](https://raw.githubusercontent.com/nodejs/node/v24.24.0/LICENSE)
  when changing that pin. The workflow uses the selected version for setup and
  verifies the executable and license lengths and SHA-256 digests before packaging.
- Formal adapter-update verification is enabled with
  `apps/desktop/shared/update-public-keys/adapter-index-public.pem`. The
  workflow sets `ROVEWIRE_UPDATE_PUBLIC_KEYS` to a JSON array containing that
  file's absolute path before invoking `portable.ps1`, and keeps the same
  variable set for the installer build and its payload checks.
- Before compilation, `verify-portable-trusted-keys.mjs` reads the payload's
  `service/adapter-updates.mjs` directly and asserts that `const trusted = [`
  is populated (never `const trusted = [];`) with the formal public key.

### Adapter pairing rules and pairing PRs

A desktop build pins its Adapter integration bundle in
`apps/desktop/shared/adapter-assets.lock.json` and its offline adapter catalog
and discovery rules in `apps/desktop/shared/launcher/rules/` for x64.
ARM64 keeps a separate lock, catalog and rules under `launcher/rules/arm64/`.
Both sets must match the same Adapter commit, version and R3 digest.
The first dual release requires pairing both targets after publishing the
corresponding Adapter version. Earlier releases only supply the x64 set.

The published five-adapter catalog contains `codex`, `claude-code`,
`antigravity`, `dsh` and `pi`. The expanded catalog adds `zcode`,
`kimi-code`, `opencode`, `copilot`, `hermes`, `minimax-code`, `cline`,
`kilo`, `qoder` and `cursor`. Both complete sets are accepted. Missing
members and unknown IDs fail release verification. The launcher and release
scripts share the supported IDs in `scripts/distribution/adapter-ids.json`.

First online installs fetch the latest signed index and verify the same
versioned ZIPs as updates. The bundled catalog sets the minimum version for
first installs. A signed entry can supply a supported adapter that is absent
from an older catalog. Offline import requires either the built-in artifact
or an authenticated selection for that adapter. Installing an update does
not change the pinned catalog or other installed adapters.

The desktop and Adapter releases share a six-part `release_version`, such
as `0.0.1.26.1224.1`. The examples below use x64. On ARM64 use `catalog-arm64.json`, `index-arm64.json`,
`rovewire-integration-arm64-v<version>.zip` and `-windows-arm64-` packages.
Internal filenames inside each bundle stay the same.

- `lock.tag` equals `v<release_version>` (for example `v0.0.1.26.1224.1`) and
  `lock.asset` equals `rovewire-integration-v<release_version>.zip` (for example
  `rovewire-integration-v0.0.1.26.1224.1.zip`). `verify-adapter-pairing.mjs` also
  accepts the legacy pre-pairing format (`lock.tag` = `adapters-v<adapter_version>`
  with a three-part `rovewire-integration-v0.0.1.zip` asset name).
- `lock.bytes` and `lock.sha256` equal the byte length and SHA-256 of the
  downloaded integration zip, and `lock.commit` equals `meta.commit` inside the
  zip's `integration.json` (along with matching `r3_contract_sha256`).
- `rules/catalog.json` has `catalog_version === adapter_version === release_version`,
  every agent's download URL points to
  `.../releases/download/v<release_version>/<id>-windows-x64-v<release_version>.zip`,
  and its normalized text is byte-for-byte identical to both the release's
  `catalog.json` and the integration zip's `catalog.json` (`verify-package.mjs`
  requires this).
- Each adapter's signed `index.json` entry matches its catalog version, byte
  length and SHA-256. Each ZIP contains matching identities in `adapter.json`,
  the `launch.mjs` entry and the same R3 contract data as the integration ZIP.
  The ten additional adapters ship the same top-level `session-host/*.mjs`
  modules, including `session-host/index.mjs`. Their common package provides
  the `./journal` and `./server` exports. They have no adapter-level `dist/`.
- The integration ZIP supplies the R3 digest for that specific pairing.
  Staging recomputes the digest from its registry and both schemas. When
  optional operations change these files, publish a new integration bundle
  and pair it as a unit. Keep each older bundle with its own lock and rules.

If pairing files do not match, the release fails early with instructions to
open a pairing PR. Never hand-edit lock hashes. Prepare a pairing branch on
your computer with GitHub CLI (`gh`) authenticated:

```sh
git switch -c chore/pair-adapters-<release_version> main
node scripts/distribution/update-adapter-pairing.mjs --arch x64 --adapter-version <release_version>
node scripts/distribution/update-adapter-pairing.mjs --arch arm64 --adapter-version <release_version>
# Review the lock and rules changes, run tests, then commit:
git add apps/desktop/shared/adapter-assets.lock.json apps/desktop/shared/launcher/rules scripts/distribution/node-windows-*.json
git commit -m "chore: pair v<release_version>"
git push -u origin chore/pair-adapters-<release_version>
gh pr create --base main --title "chore: pair v<release_version>" --body "Update Adapter release pairing."
```

`update-adapter-pairing.mjs` accepts the full six-part `--adapter-version`
(the shared `release_version`; `--release-version` may also be passed
explicitly). It downloads the catalog, integration ZIP, signed index and
individual adapter ZIPs from the public `v<release_version>` release. It
verifies the index with the desktop update public key, matches each ZIP to
its signed digest and validates the discovery rules before writing any files.

Use `--from-dir <dir>` to read local pairing inputs. A development directory
may contain only `catalog.json` and `rovewire-integration-v<release_version>.zip`.
If `index.json` is present, supply every adapter ZIP and the index signed
with the release key. The release workflow always checks the signed downloads.
To repeat the full verification against a downloaded release without updating
the pairing, run

```sh
dir=./release-downloads
version=0.0.1.26.1224.1
node scripts/distribution/verify-adapter-pairing.mjs \
  --catalog "$dir/catalog.json" --integration "$dir/rovewire-integration-v$version.zip" \
  --adapters-dir "$dir"
```

For compatibility, a legacy three-part `--adapter-version` still derives the
six-part release version from `base_version` in `release.config.json`. After
review, merge this PR into `main`.

### First-release order

Follow this order strictly for the first automated release and for new
Adapter version pairings:

1. **Publish the Adapter release first.** Run the Adapter repository's release
   workflow so both signed indexes and both sets of packages are available under `v<release_version>`.
2. **Merge pairing into `main`.** Run the two pairing commands above
   on a branch, commit both updated locks and rule sets, open a pairing PR,
   and merge it to `main`.
3. **Validate with a desktop dry run.** Start **Release desktop** with
   `dry_run=true` and the matching `adapter_version` (or leave it empty to use
   `main`'s pinned catalog). Check that tests, packaging, key verification, and
   manifest checks pass, and optionally download the workflow artifact.
4. **Publish the desktop release.** Start **Release desktop** again with
   `dry_run=false`. Approve the `release` environment prompt if reviewers are
   configured. The workflow creates a draft `v<release_version>` release,
   checks its asset list, release body and both downloaded installers, and only then
   makes it public.

## Inspect a desktop window from a dry run

On a Windows machine matching the job architecture, download and unpack
the `window-test-<arch>-<version>` workflow artifact within seven days.
Use only a trusted build. A paired dry run can contain a disposable adapter
verification key. The bundle is for local testing and is excluded from
release assets.

Open PowerShell in the extracted folder. Use a fresh destination for the
inner archive. For ARM64, replace `x64` with `arm64`.

```powershell
Expand-Archive ./Rovewire-windows-x64.zip -DestinationPath ./stage
$env:ROVEWIRE_TEST_STAGE = (Resolve-Path ./stage).Path
./RovewireWindowTest.exe --ignored --exact native::tests::staged_window --nocapture
```

The test launcher starts the packaged window and service with a temporary
profile. Exit through Settings so that the launcher can check startup and
shutdown, then remove the temporary profile. Starting the inner
`Rovewire.exe` directly would select the ordinary user profile.
