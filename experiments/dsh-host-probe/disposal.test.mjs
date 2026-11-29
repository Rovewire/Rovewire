import { strict as assert } from 'node:assert'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

test('disposal stops a probe that ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'rovewire-disposal-'))
  const marker = join(root, 'ready')
  let pid
  try {
    await mkdir(join(root, 'bin'))
    await copyFile(new URL('./index.js', import.meta.url), join(root, 'probe.mjs'))
    await writeFile(join(root, 'bin', 'peer-connectivity'), [
      '#!/usr/bin/env node',
      "process.on('SIGTERM', () => {})",
      'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', String(process.pid))',
      'setInterval(() => {}, 1000)',
    ].join('\n'), { mode: 0o755 })
    const { apply } = await import(pathToFileURL(join(root, 'probe.mjs')))
    let dispose
    const result = apply({ fiber: { effect(register) { dispose = register() } } }).catch(error => error)
    for (let i = 0; i < 200 && !pid; i++) {
      try { pid = Number(await readFile(marker, 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (!pid) await delay(25)
    }
    assert.ok(pid, 'probe must install its signal handler before disposal')
    dispose()
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0) }
      catch (error) { if (error.code === 'ESRCH') break; throw error }
      await delay(20)
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    pid = undefined
    assert.ok(await result instanceof Error)
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL') }
      catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    await rm(root, { recursive: true, force: true })
  }
})
