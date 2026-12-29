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
  assert.match(production, /\$assetsDir "Rovewire-\$env:RELEASE_VERSION-windows-amd64-setup\.exe".*-Zip \$env:PORTABLE_ZIP -ReleaseVersion \$env:RELEASE_VERSION/);
  assert(commands.indexOf(builds[1]) < commands.indexOf(production));
  assert(commands.indexOf(production) < commands.findIndex(line => line.includes('assets_dir=')));
});

test('dry runs upload the raw installer and publishing requires a verified single-asset draft', () => {
  const dry = stepContaining('actions/upload-artifact@');
  assert.match(dry, /if: steps.version.outputs.dry_run == 'true'/);
  assert.match(dry, /path: \$\{\{ steps.assets.outputs.installer_path \}\}/);
  assert.match(dry, /archive: false/);
  const create = stepContaining('gh release create ');
  const verify = stepContaining('gh release download $tag ');
  const publish = stepContaining('gh release edit ');
  for (const step of [create, verify, publish]) {
    assert.match(step, /if: steps.version.outputs.dry_run == 'false'/);
  }
  assert.match(create, /INSTALLER_PATH: \$\{\{ steps.assets.outputs.installer_path \}\}/);
  assert.match(create, /gh release create \$tag --draft --target \$env:COMMIT --title \$env:RELEASE_VERSION --notes-file \(Join-Path \$env:METADATA_DIR 'release-notes\.md'\) \$env:INSTALLER_PATH$/m);
  assert.doesNotMatch(workflow, /gh release upload /);
  assert.match(verify, /gh release view .*--json 'isDraft,tagName,assets,body'/);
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
  assert.match(attest, /if: steps.version.outputs.dry_run == 'false'/);
  assert(attest.includes('subject-path: ${{ steps.assets.outputs.installer_path }}'));
  assert.match(workflow, /^  id-token: write$/m);
  assert.match(workflow, /^  attestations: write$/m);
  assert(steps.indexOf(stepContaining('Release installer verification failed')) < steps.indexOf(attest));
  assert(steps.indexOf(attest) < steps.indexOf(stepContaining('gh release create ')));
  const verify = stepContaining('gh attestation verify ');
  assert.equal(verify,stepContaining('gh release download $tag '));
  assert(verify.includes('BUNDLE_PATH: ${{ steps.provenance.outputs.bundle-path }}'));
  assert(verify.includes('$download = Join-Path $verifyDir ([IO.Path]::GetFileName($env:INSTALLER_PATH))'));
  assert(verify.includes('"$env:GITHUB_REPOSITORY/.github/workflows/release.yml"'));
  assert(verify.includes('gh attestation verify $download --bundle $env:BUNDLE_PATH --repo $env:GITHUB_REPOSITORY --signer-workflow $workflow --source-ref refs/heads/main --source-digest $env:GITHUB_SHA --deny-self-hosted-runners'));
  assert(verify.indexOf('gh attestation verify ') < verify.indexOf("if ($LASTEXITCODE) { throw 'Installer provenance verification failed' }"));
});
