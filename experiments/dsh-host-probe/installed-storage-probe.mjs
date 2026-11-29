// Run in a writable scratch directory with the installed JSON backend entry point.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { listPendingRequests, probeRequestStorage, readPendingRequest } from './request-storage.js'

const [entry, phase, directory] = process.argv.slice(2)
const { JsonStorageBackend } = await import(pathToFileURL(resolve(entry)))
const binding = {
  requestId: 'a'.repeat(32),
  workerId: 'b'.repeat(64),
  inputDigest: 'c'.repeat(64),
}

async function verify(root, write) {
  const backend = new JsonStorageBackend(root)
  const storage = { backend: { get(name) { assert.equal(name, 'json'); return backend } } }
  try {
    if (write) {
      const save = inputDigest => probeRequestStorage(storage, { ...binding, operation: 'write', inputDigest })
      const [accepted, conflict, lookup, history] = await Promise.allSettled([
        save(binding.inputDigest), save('d'.repeat(64)),
        readPendingRequest(storage, binding.requestId), listPendingRequests(storage),
      ])
      assert.equal(accepted.status, 'fulfilled')
      assert.equal(conflict.status, 'rejected')
      assert.match(conflict.reason.message, /different worker or input/)
      assert.deepEqual(lookup.value, binding)
      assert.deepEqual(history.value, [binding])
    }
    assert.deepEqual(await listPendingRequests(storage), [binding])
  } finally {
    await backend.close()
  }
}

if (phase === 'reopen') {
  await verify(directory, false)
} else {
  const root = await mkdtemp(resolve('request-store-'))
  try {
    await verify(root, true)
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), resolve(entry), 'reopen', root], {
      stdio: 'inherit', timeout: 10_000,
    })
    console.log('Verified concurrent binding and recovery in a fresh process')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
