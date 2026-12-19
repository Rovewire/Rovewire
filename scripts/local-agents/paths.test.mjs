import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeVersion } from './paths.mjs';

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
test('an unrelated pi cannot serve as a coding agent', async t => {
  const root = await mkdtemp(join(tmpdir(),'rw-impostor-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const path = join(root,'dist','index.js');
  await mkdir(join(root,'dist'));
  await writeFile(path,'');
  await writeFile(join(root,'package.json'),JSON.stringify({name:'pi',version:'1.8.0'}));
  assert.throws(() => validatePi(path), {code:'invalid_host_binary'});
});
