import './development.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeVersion } from './paths.mjs';

test('generated DSH and Pi profiles enable image input only for an explicit opt-in', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rw-model-'));
  const keys = ['ROVEWIRE_LOCAL_STATE', 'ROVEWIRE_LOCAL_IMAGE_INPUT', 'ROVEWIRE_CODEX_INSTALLATION'];
  const previous = keys.map(key => [key, process.env[key]]);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { force: true, recursive: true });
  });
  delete process.env.ROVEWIRE_CODEX_INSTALLATION;
  process.env.ROVEWIRE_LOCAL_STATE = dir;
  const { modelProfiles } = await import('../../apps/desktop/shared/service/hosts.mjs');
  const cases = [
    [{}, undefined, false],
    [{ imageInput: 'true' }, undefined, false],
    [{ imageInput: true }, undefined, true],
    [{ imageInput: false }, '1', true],
    [{ imageInput: true }, '0', false],
    [{ imageInput: true }, 'yes', false],
  ];
  for (const [i, [profile, flag, expected]] of cases.entries()) {
    await writeFile(join(dir, 'profile.json'), JSON.stringify(profile));
    if (flag === undefined) delete process.env.ROVEWIRE_LOCAL_IMAGE_INPUT;
    else process.env.ROVEWIRE_LOCAL_IMAGE_INPUT = flag;
    const paths = await import('./paths.mjs?case=' + i);
    assert.equal(paths.imageInput, expected);
    assert.equal(paths.runtimeEnvOverrides.ROVEWIRE_LOCAL_IMAGE_INPUT, expected ? '1' : '0');
    const { dsh, pi } = modelProfiles(paths, paths.baseURL);
    const input = expected ? ['text', 'image'] : ['text'];
    const llm = dsh.find(plugin => plugin.id === 'llm-pi-ai');
    assert.deepEqual(llm.config.providers[paths.provider].models[0].input, input);
    assert.deepEqual(pi.providers[paths.provider].models[0].input, input);
  }
});

test('host versions follow the installed CLI package including prerelease identifiers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rw-version-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const manifest = join(root, 'package.json');
  const entry = join(root, 'lib', 'bin.js');
  await mkdir(join(root, 'lib'));
  await writeFile(entry, 'throw new Error("CLI must not run during version lookup");');
  const name = '@deepseek-ai/dsh';
  for (const version of ['0.3.0-rc.4', '1.2.3']) {
    await writeFile(manifest, JSON.stringify({ name, version }));
    assert.equal(runtimeVersion(entry, name), version);
    assert.equal(runtimeVersion(entry, '@earendil-works/pi-coding-agent'), '');
    assert.equal(runtimeVersion(join(root, 'lib', 'missing.js'), name), '');
  }
  for (const data of ['{', '{}', JSON.stringify({ name, version: 12 })]) {
    await writeFile(manifest, data);
    assert.equal(runtimeVersion(entry, name), '');
  }
});

import { validatePi } from './paths.mjs';
test('Pi selects the matching package and CLI layout across releases',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rw-pi-package-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const entry=join(root,'dist','index.js');
  const cli=join(root,'dist','bundle','cli.js');
  await mkdir(join(root,'dist','bundle'),{recursive:true});
  await writeFile(entry,'');
  await writeFile(cli,'');
  const save=(version,bin='dist/bundle/cli.js')=>writeFile(join(root,'package.json'),
    JSON.stringify({name:'@earendil-works/pi-coding-agent',version,bin:{pi:bin}}));
  for(const version of ['1.10.0','0.45.3','9.11.2-rc.1+local']) {
    await save(version);
    assert.equal(validatePi(entry),entry);
    assert.equal(validatePi(cli),cli);
  }
  await save('9.11.2','dist/unrelated.js');
  assert.throws(()=>validatePi(entry),{code:'invalid_host_binary'});
  await save('invalid');
  assert.throws(()=>validatePi(cli),{code:'invalid_host_binary'});
});

test('an unrelated pi cannot serve as a coding agent', async t => {
  const root = await mkdtemp(join(tmpdir(),'rw-impostor-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const path = join(root,'dist','index.js');
  await mkdir(join(root,'dist'));
  await writeFile(path,'');
  await writeFile(join(root,'package.json'),JSON.stringify({name:'pi',version:'1.8.0'}));
  assert.throws(() => validatePi(path), {code:'invalid_host_binary'});
});
