import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

test('peer activation isolates the linker path and preserves the host environment', {
  skip: process.platform === 'win32' && 'requires a POSIX executable fixture',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-child-env-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const file of ['index.js', 'request-storage.js', 'package.json']) {
    await copyFile(new URL(file, import.meta.url), join(dir, file))
  }
  await mkdir(join(dir, 'bin'))
  const fixture = [
    '#!/bin/sh',
    'test -z "${LD_LIBRARY_PATH+x}" || exit 41',
    'test "$ROVEWIRE_TEST_VALUE" = inherited || exit 42',
    'echo "peer=' + 'a'.repeat(64) + ' query=1 capability=fixture.report"',
    'echo "peer=' + 'b'.repeat(64) + ' query=2 capability=fixture.test"',
  ]
  await writeFile(join(dir, 'bin', 'peer-connectivity'), fixture.join('\n') + '\n', { mode: 0o700 })
  for (const [name, value] of Object.entries({
    LD_LIBRARY_PATH: '/fixture/host-libs',
    ROVEWIRE_TEST_VALUE: 'inherited',
  })) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = value
  }
  const { apply } = await import(pathToFileURL(join(dir, 'index.js')))
  await apply({ fiber: { effect: setup => t.after(setup()) } })
  assert.equal(process.env.LD_LIBRARY_PATH, '/fixture/host-libs')
})
