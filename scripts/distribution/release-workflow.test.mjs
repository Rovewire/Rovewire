import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The CLI tests verify bytes and draft metadata. Guard the workflow boundaries
// that decide which installers are executed and which files leave the runner.
const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
const steps = workflow.split(/^      - name: /m).slice(1);

function stepContaining(fragment) {
  const matches = steps.filter(step => step.includes(fragment));
  assert.equal(matches.length, 1, `Expected one release step containing ${fragment}`);
  return matches[0];
}

test('release CI runs the standalone Windows tests with a real Node executable', () => {
  const step = stepContaining('real_node_auth_wake_and_job_cleanup');
  assert.match(step, /cargo test --manifest-path apps\/desktop\/windows\/Cargo\.toml --locked$/m);
  assert.match(step, /\$env:ROVEWIRE_TEST_NODE = \(Get-Command node\.exe\)\.Source/);
  assert.match(step, /real_node_auth_wake_and_job_cleanup -- --ignored/);
});

test('upgrades gate the production build and its own installation gates upload', () => {
  const step = stepContaining('packaging/installer.ps1');
  const commands = step.split(/\r?\n/).map(line => line.trim());
  const builds = commands.filter(line => line.startsWith('pwsh @build '));
  assert.equal(builds.length, 2);
  assert.match(builds[0], /-OutDir \$qaDir -TestRoot \$qaRoot -TestUpgradeChain$/);
  assert.match(builds[1], /-OutDir \$assetsDir$/);
  const check = commands.find(line => line.startsWith('& ./scripts/distribution/verify-installer.ps1 '));
  assert.match(check, /Rovewire-Test-Setup\.exe.*-Root \$qaRoot -PreviousInstallers \$previousInstallers/);
  assert.deepEqual(step.match(/Rovewire-Test-Previous-\d+\.exe/g),
    ['Rovewire-Test-Previous-1.exe', 'Rovewire-Test-Previous-2.exe']);
  assert(commands.indexOf(builds[0]) < commands.indexOf(check));
  assert(commands.indexOf(check) < commands.indexOf(builds[1]));
  const production = commands.find(line => line.startsWith('& ./scripts/distribution/verify-release-install.ps1 '));
  assert.match(production, /\$assetsDir "Rovewire-\$env:RELEASE_VERSION-windows-\$env:LABEL-setup\.exe".*-Zip \$env:PORTABLE_ZIP -ReleaseVersion \$env:RELEASE_VERSION/);
  assert(commands.indexOf(builds[1]) < commands.indexOf(production));
  assert(commands.indexOf(production) < commands.findIndex(line => line.includes('assets_dir=')));
});

test('both native installers and a verified draft gate publishing', () => {
  assert.match(workflow, /runner: windows-2022, arch: x64, label: amd64, rust: x86_64/);
  assert.match(workflow, /runner: windows-11-arm, arch: arm64, label: arm64, rust: aarch64/);
  assert.match(workflow, /release:\r?\n    needs: build/);
  const upload = stepContaining('Upload the verified native installer');
  assert.match(upload, /actions\/upload-artifact@/);
  assert.match(upload, /matrix.label .*?-setup.exe/);
  assert.match(upload, /archive: false/);
  const collect = stepContaining('actions/download-artifact@');
  assert.match(collect, /skip-decompress: true/);
  assert.match(collect, /digest-mismatch: error/);
  const create = stepContaining('gh release create ');
  const verify = stepContaining('gh release download $tag ');
  const publish = stepContaining('gh release edit ');
  for (const step of [create, verify, publish]) assert.match(step, /if: needs.build.outputs.dry == 'false'/);
  assert.match(create, /gh release create .*--draft --target .*--notes-file .* @paths/);
  assert.doesNotMatch(workflow, /gh release upload /);
  assert.match(verify, /--json 'isDraft,tagName,assets,body,targetCommitish'/);
  assert.match(verify, /build-release-manifest\.mjs .*--verify-dir \$verifyDir --draft \$draft/);
  assert(steps.indexOf(create) < steps.indexOf(verify));
  assert(steps.indexOf(verify) < steps.indexOf(publish));
});

test('only a main build with matching provenance on the downloaded installer can publish', () => {
  const preflight = stepContaining('Publish the checked-out main commit only');
  assert(preflight.includes('"$GITHUB_REF" != "refs/heads/main"'));
  assert(preflight.includes('"$GITHUB_SHA" != "$(git rev-parse HEAD)"'));
  const attest = stepContaining('uses: actions/attest@');
  assert.match(attest, /uses: actions\/attest@[0-9a-f]{40} /);
  assert.match(attest, /if: needs.build.outputs.dry == 'false'/);
  assert(attest.includes('subject-path: installers/*.exe'));
  assert.match(workflow, /^  id-token: write$/m);
  assert.match(workflow, /^  attestations: write$/m);
  assert(steps.indexOf(stepContaining('Release installer verification failed')) < steps.indexOf(attest));
  assert(steps.indexOf(attest) < steps.indexOf(stepContaining('gh release create ')));
  const verify = stepContaining('gh attestation verify ');
  assert.equal(verify,stepContaining('gh release download $tag '));
  assert(verify.includes('BUNDLE_PATH: ${{ steps.provenance.outputs.bundle-path }}'));
  assert(verify.includes('foreach ($download in (Get-ChildItem "$verifyDir/*.exe"'));
  assert(verify.includes('"$env:GITHUB_REPOSITORY/.github/workflows/release.yml"'));
  assert(verify.includes('gh attestation verify $download --bundle $env:BUNDLE_PATH --repo $env:GITHUB_REPOSITORY --signer-workflow $workflow --source-ref refs/heads/main --source-digest $env:GITHUB_SHA --deny-self-hosted-runners'));
  assert(verify.indexOf('gh attestation verify ') < verify.indexOf("if ($LASTEXITCODE) { throw 'Installer provenance verification failed' }"));
});

test('only dry runs keep the isolated test launcher and verified portable archive', () => {
  const build = stepContaining('RovewireWindowTest.exe');
  const save = stepContaining('steps.window_test.outputs.directory');
  for (const step of [build, save]) assert.ok(step.includes("if: steps.version.outputs.dry_run == 'true'"));
  assert.match(build, /steps\.package\.outputs\.portable_zip/);
  assert.match(build, /--bin Rovewire --no-run --message-format=json/);
  assert.match(save, /name: window-test-/);
  assert.match(save, /retention-days: 7/);
  assert.match(stepContaining('actions/download-artifact@'), /pattern: Rovewire-\*-windows-\*-setup\.exe/);
});
