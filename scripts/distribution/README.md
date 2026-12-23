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
