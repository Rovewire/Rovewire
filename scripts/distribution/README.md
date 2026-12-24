# Windows x64 portable release

Run in PowerShell 7.2 or newer from a clean checkout. Use the stable Rust
x86_64-pc-windows-msvc toolchain, Visual Studio x64 build tools including
dumpbin, and the locked integration ZIP. Set CARGO_TARGET_DIR to a writable
build directory outside the checkout. Use a fresh output directory.

The Node executable is pinned to the [Windows x64 checksum](https://nodejs.org/dist/v24.17.0/SHASUMS256.txt).
Supply the complete [Node 24.17.0 license](https://raw.githubusercontent.com/nodejs/node/v24.17.0/LICENSE)
with its original line endings. No npm install or network access during
staging is required. Cargo needs its locked dependencies available.

```powershell
$env:CARGO_TARGET_DIR = 'D:\build\rust'
$node = 'C:\Program Files\nodejs\node.exe'
$integration = 'D:\inputs\rovewire-integration-v0.0.1.zip'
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

- `adapter_version` (optional string): the paired three-part Adapter version,
  such as `26.1224.1`. Leave it empty to use `catalog_version` from
  `apps/desktop/shared/launcher/rules/catalog.json` (which must also match
  `adapter-assets.lock.json`).
- `dry_run` (boolean, default `true`): when `true`, the workflow builds,
  verifies, generates bilingual notes and manifest files, and uploads a single
  workflow artifact named `rovewire-portable-dry-run-<release_version>`. It
  creates **zero GitHub Releases**, draft or public. Set `dry_run` to `false`
  only for a real production release.

### Release environment and approval

The job uses the GitHub Environment named `release`. To require human approval
before any release run starts (and especially before publishing), open
**GitHub > Settings > Environments > release**, add **Required reviewers**, and
save. Configure the reviewers before running with `dry_run=false`.

### Release version and manifest fields

- Six-part desktop version: `release_version` is computed by
  `scripts/release-version.mjs` as `<base_version>.<YY>.<MMDD>.<N>` in
  `Asia/Shanghai`, where `<base_version>` comes from `release.config.json` and
  `N` is `max(existing N in remote tags ending in .YY.MMDD.N) + 1`.
- Desktop tags and release titles use `v<release_version>`, and the portable
  archive is renamed to `Rovewire-<release_version>-windows-x64.zip`.
- In `release-manifest.json`, top-level `release_version` is the six-part
  desktop version, while top-level `adapter_version` is the paired three-part
  Adapter version (for example `26.1224.1`), **not** a date suffix of the
  desktop version. The `desktop-portable` package entry also records
  `bundled_adapters` (the bundled version of each of the five agents).
- Release assets are attached flat to the release page: the renamed portable
  zip, `release-manifest.json`, `SHA256SUMS.txt`, `CHANGELOG.md`, and
  `CHANGELOG.zh-CN.md`. Draft releases are downloaded back and checked against
  `release-manifest.json` before the release is switched from draft to public.

### Runtime pin and trusted update key

- Node.js is pinned by `scripts/distribution/node-windows-x64.json` to version
  `24.17.0`. The workflow downloads `node.exe` (falling back to the official
  `node-v24.17.0-win-x64.zip`) and `LICENSE`, then checks exact byte lengths
  and lowercase SHA-256 digests from that JSON file. `setup-node` also runs
  Node `24.17.0` so `verify-package.mjs` and post-package verification run on
  the exact pinned Node version.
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
`apps/desktop/shared/adapter-assets.lock.json` and its initial adapter catalog
and discovery rules in `apps/desktop/shared/launcher/rules/`. For a given
three-part `adapter_version`, all of the following must hold:

- `lock.tag` equals `adapters-v<adapter_version>` and `lock.asset` equals
  `rovewire-integration-v0.0.1.zip`.
- `lock.bytes` and `lock.sha256` equal the byte length and SHA-256 of the
  downloaded integration zip, and `lock.commit` equals `meta.commit` inside the
  zip's `integration.json` (along with matching `r3_contract_sha256`).
- `rules/catalog.json` has `catalog_version === adapter_version`, every agent's
  download URL points to `adapters-v<adapter_version>`, and its normalized
  text is byte-for-byte identical to both the release's `catalog.json` and the
  integration zip's `catalog.json` (`verify-package.mjs` requires this).

If pairing files do not match, the release fails early with instructions to
open a pairing PR. Never hand-edit lock hashes. Prepare a pairing branch on
your computer with GitHub CLI (`gh`) authenticated:

```sh
git switch -c chore/pair-adapters-<adapter_version> main
node scripts/distribution/update-adapter-pairing.mjs --adapter-version <adapter_version>
# Review the lock and rules changes, run tests, then commit:
git add apps/desktop/shared/adapter-assets.lock.json apps/desktop/shared/launcher/rules
git commit -m "chore: pair adapters-v<adapter_version>"
git push -u origin chore/pair-adapters-<adapter_version>
gh pr create --base main --title "chore: pair adapters-v<adapter_version>" --body "Update Adapter release pairing."
```

`update-adapter-pairing.mjs` downloads `catalog.json` and
`rovewire-integration-v0.0.1.zip` from the public `adapters-v<adapter_version>`
release (or reads them locally with `--from-dir <dir>`), verifies their
metadata and matching catalog text, and writes `lock` and `rules/` files in
the repository's existing format. After review, merge this PR into `main`.

### First-release order

Follow this order strictly for the first automated release and for new
Adapter version pairings:

1. **Publish the Adapter release first.** Run the Adapter repository's release
   workflow so the public `adapters-v<adapter_version>` release (and the update
   index) exist and can be downloaded anonymously.
2. **Merge pairing into `main`.** In this repository, run
   `node scripts/distribution/update-adapter-pairing.mjs --adapter-version <adapter_version>`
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
