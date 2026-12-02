import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

test('only disposal of the activating fiber interrupts its peer process', {
  skip: process.platform === 'win32' && 'requires a POSIX executable fixture',
  timeout: 5000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-child-disposal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const file of ['index.js', 'request-storage.js', 'package.json']) {
    await copyFile(new URL(file, import.meta.url), join(dir, file))
  }
  const bin = join(dir, 'bin')
  await mkdir(bin)
  const pidFile = join(bin, 'pid')
  await writeFile(join(bin, 'peer-connectivity'), [
    '#!/bin/sh',
    "trap '' TERM",
    'printf "%s\\n" "$$" > "${0%/*}/pid.tmp"',
    'mv "${0%/*}/pid.tmp" "${0%/*}/pid"',
    'exec sleep 10',
  ].join('\n') + '\n', { mode: 0o700 })
  const { apply } = await import(pathToFileURL(join(dir, 'index.js')))
  let dispose
  let notify
  const fiber = { uid: 1, effect(setup) { dispose = setup() } }
  const activation = apply({ fiber, on(event, handler) {
    assert.equal(event, 'internal/plugin')
    notify = handler
  } })
  const rejected = assert.rejects(activation, { name: 'AbortError' })
  try {
    let pid
    await waitFor(async () => {
      try {
        pid = Number(await readFile(pidFile, 'utf8'))
        return Number.isSafeInteger(pid) && pid > 0
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return false
      }
    })
    notify({ uid: null })
    notify(fiber)
    // An unrelated disposal and the live fiber's own registration must leave activation pending.
    const status = await Promise.race([
      activation.then(() => 'completed', () => 'rejected'),
      new Promise(resolve => setTimeout(() => resolve('pending'), 50)),
    ])
    assert.equal(status, 'pending')
    process.kill(pid, 0)
    fiber.uid = null
    notify(fiber)
    await rejected
    await waitFor(() => {
      try { process.kill(pid, 0); return false } catch (error) {
        if (error.code !== 'ESRCH') throw error
        return true
      }
    })
  } finally {
    dispose()
  }
})

async function waitFor(predicate) {
  const deadline = performance.now() + 2000
  while (performance.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for the peer process')
}
