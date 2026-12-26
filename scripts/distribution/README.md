# Windows x64 portable release

Run in PowerShell 7.2 or newer from a clean checkout. Use the stable Rust
x86_64-pc-windows-msvc toolchain, Visual Studio x64 build tools including
dumpbin, and the locked integration ZIP. Set CARGO_TARGET_DIR to a writable
build directory outside the checkout. Use a fresh output directory.

Use the executable and license in `node-windows-x64.json` for the paired version.
For the original [Windows x64 pin](https://nodejs.org/dist/v24.17.0/SHASUMS256.txt),
supply the complete [Node 24.17.0 license](https://raw.githubusercontent.com/nodejs/node/v24.17.0/LICENSE)
with its original line endings. No npm install or network access during
staging is required. Cargo needs its locked dependencies available.

```powershell
$env:CARGO_TARGET_DIR = 'D:\build\rust'
$node = 'C:\Program Files\nodejs\node.exe'
$integration = 'D:\inputs\rovewire-integration-v0.0.1.26.1224.1.zip'
$out = 'D:\build\windows-release'
./apps/desktop/windows/packaging/portable.ps1 -Integration $integration -NodeExe $node -NodeLicense D:\inputs\Node-LICENSE -OutDir $out
```

The packager statically links the CRT, stages the release and verifies the
actual ZIP before writing SHA256SUMS. The manifest covers every other file.
SHA256SUMS covers the entire archive including the manifest. Preserve the
trusted checksum separately. These digests do not authenticate the publisher.

Use -DevelopmentOverride only for local work. It permits a dirty checkout,
retains all input pins and records development_override=true. The default
verifier rejects that flag. To verify again on the build revision in an
x64 developer shell, run

```powershell
$zip = "$out\Rovewire-0.0.1-windows-x64.zip"
& $node scripts/distribution/verify-package.mjs --zip $zip --integration $integration --git (git rev-parse HEAD) --dumpbin (Get-Command dumpbin.exe).Source
```

## Acceptance

Use a non-elevated Windows x64 test account with Edge, no running Rovewire
instance, empty settings and adapter registry, and free TCP 17860 and UDP
17864. The launcher opens the default browser. The tests use the real
per-user data directory and perform normal writes to logs and Gateway state.
Only disposable application copies are modified or removed.

```powershell
./scripts/distribution/acceptance.ps1 -Zip $zip -Evidence D:\build\evidence
```

The script launches from an empty working directory with an empty directory
as PATH. The test runner itself uses Windows tooling. A separate Edge
profile captures the diagnostics and exits before the reuse check. The
process-cold time ends at the first verified status response. The warm time
includes the wake process and a response from the original service. Neither
measures page paint or a reboot with a cold filesystem cache.

The Gateway binary has two roles. One stdio bridge starts one server.
The server PID must match gateway.lock. Both roles must exit with the
launcher. UDP uses an ephemeral port even when 17864 is available.
A clean computer and physical network isolation require separate runs.

## Automated GitHub Release

The desktop release workflow lives at `.github/workflows/release.yml` and runs
manually on `windows-2022` with the MSVC x64 toolchain. It only runs when started
by hand from **GitHub > Actions > Release desktop > Run workflow**. It never
triggers on ordinary pushes and never commits changelogs back to `main`.

### Workflow inputs

- `adapter_version` (optional string): the full six-part version shared by the
  desktop release and its paired Adapter release, such as `0.0.1.26.1224.1`.
  It must equal the computed `release_version`. Leave it empty to use
  `catalog_version` from
  `apps/desktop/shared/launcher/rules/catalog.json` (which must also match
  `adapter-assets.lock.json`).
- `dry_run` (boolean, default `true`): when `true`, the workflow builds,
  verifies, generates English notes and manifest files, and uploads a single
  workflow artifact named `rovewire-portable-dry-run-<release_version>`. It
  creates **zero GitHub Releases**, draft or public. Set `dry_run` to `false`
  only for a real production release.

### Release environment and approval

The job uses the GitHub Environment named `release`. To require human approval
before any release run starts (and especially before publishing), open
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
  `Rovewire` prefix). The release page body uses the English changelog. The portable archive is staged and attached as
  `Rovewire-<release_version>-windows-amd64.zip` (`portable.ps1` itself still
  produces the intermediate `Rovewire-0.0.1-windows-x64.zip`).
- In `release-manifest.json`, top-level `release_version` and
  `adapter_version` are both the same six-part version (for example
  `0.0.1.26.1224.1`). The `desktop-portable` package entry has `name` equal to
  `Rovewire-<release_version>-windows-amd64.zip`, `os: "windows"`,
  `arch: "amd64"`, and records `bundled_adapters` with the six-part version of
  each adapter in the paired catalog. The portable ZIP includes the catalog
  and its discovery rules. Users download each adapter ZIP independently.
- Release assets are attached flat to the release page: the renamed portable
  zip, `release-manifest.json`, `SHA256SUMS.txt`, and `CHANGELOG.md`. Draft releases are downloaded back and checked against
  `release-manifest.json` before the release is switched from draft to public.

### Runtime pin and trusted update key

- Pairing selects a reviewed Windows runtime from `dsh-runtime.mjs` and writes
  `node-windows-x64.json` alongside the launcher rules. The existing DSH rule
  keeps Node 24.17.0. The paired 0.3.0-rc.4 and 0.3.0-rc.5 rules require Node 24.24.0.
  Review the [Windows x64 checksum](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)
  and [license](https://raw.githubusercontent.com/nodejs/node/v24.24.0/LICENSE)
  when changing that pin. The workflow uses the selected version for setup and
  verifies the executable and license lengths and SHA-256 digests before packaging.
- Formal adapter-update verification is enabled with
  `apps/desktop/shared/update-public-keys/adapter-index-public.pem`. The
  workflow sets `ROVEWIRE_UPDATE_PUBLIC_KEYS` to a JSON array containing that
  file's absolute path before invoking `portable.ps1`, and keeps the same
  variable set when re-running `verify-package.mjs --zip` on the renamed zip.
- After packaging, `verify-portable-trusted-keys.mjs` reads the final zip's
  `service/adapter-updates.mjs` directly and asserts that `const trusted = [`
  is populated (never `const trusted = [];`) with the formal public key.

### Adapter pairing rules and pairing PRs

A desktop build pins its Adapter integration bundle in
`apps/desktop/shared/adapter-assets.lock.json` and its offline adapter catalog
and discovery rules in `apps/desktop/shared/launcher/rules/`.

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
as `0.0.1.26.1224.1`. The following rules apply to each release.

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
node scripts/distribution/update-adapter-pairing.mjs --adapter-version <release_version>
# Review the lock and rules changes, run tests, then commit:
git add apps/desktop/shared/adapter-assets.lock.json apps/desktop/shared/launcher/rules scripts/distribution/node-windows-x64.json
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
   workflow so the public `v<release_version>` release and its signed index.json exist and can be downloaded anonymously.
2. **Merge pairing into `main`.** In this repository, run
   `node scripts/distribution/update-adapter-pairing.mjs --adapter-version <release_version>`
   on a branch, commit the updated lock and rules files, open a pairing PR,
   and merge it to `main`.
3. **Validate with a desktop dry run.** Start **Release desktop** with
   `dry_run=true` and the matching `adapter_version` (or leave it empty to use
   `main`'s pinned catalog). Check that tests, packaging, key verification, and
   manifest checks pass, and optionally download the workflow artifact.
4. **Publish the desktop release.** Start **Release desktop** again with
   `dry_run=false`. Approve the `release` environment prompt if reviewers are
   configured. The workflow creates a draft `v<release_version>` release,
   downloads its assets back to verify hashes, and only then makes it public.
