// Run in a writable scratch directory with the installed JSON backend entry point.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { listPendingRequests, probeRequestStorage, readPendingRequest } from './request-storage.js'

import { recoverOfflineTerminalReceipt, recoverBoundTaskRecord } from './lookup-receipt.js'

const [entry, phase, directory] = process.argv.slice(2)
const { JsonStorageBackend } = await import(pathToFileURL(resolve(entry)))
const binding = {
  requestId: 'a'.repeat(32),
  workerId: 'b'.repeat(64),
  inputDigest: 'c'.repeat(64),
}

const requesterId = 'e'.repeat(64)
const terminal = { version: 1, request: binding.requestId, submission_digest: binding.inputDigest,
  task: '00000000-0000-4000-8000-000000000001', attempt: '00000000-0000-4000-8000-000000000002',
  state: 'exited', exit_code: 17 }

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
      const recover = lookupRecord => recoverBoundTaskRecord({ storage, requesterId, lookupRecord }, binding.requestId)
      const frame = record => `id=${requesterId}\nreceipt=${record.task} ${record.exit_code}\nrecord=${JSON.stringify(record)}`
      const started = Promise.withResolvers()
      const delayed = Promise.withResolvers()
      const lateLookup = recover(() => {
        started.resolve()
        return delayed.promise
      })
      await started.promise
      try {
        assert.deepEqual(await recover(() => frame(terminal)), terminal)
      } finally {
        delayed.resolve(frame({ ...terminal, exit_code: 0 }))
        await assert.rejects(lateLookup, /Conflicting terminal receipt/)
      }
      const offline = () => recoverOfflineTerminalReceipt({ storage, requesterId }, binding.requestId)
      const missing = await recover(() => `id=${requesterId}\nreceipt=not_found\nrecord=not_found`)
      assert.deepEqual(missing, { state: 'not_found' })
      assert.deepEqual(await offline(), terminal)
      const disconnected = new Error('Worker disconnected')
      await assert.rejects(recover(() => Promise.reject(disconnected)), error => error === disconnected)
      assert.deepEqual(await offline(), terminal)
    }
    assert.deepEqual(await listPendingRequests(storage), [binding])
    assert.deepEqual(await recoverOfflineTerminalReceipt({ storage, requesterId }, binding.requestId), terminal)
    assert.equal(await recoverOfflineTerminalReceipt({ storage, requesterId: binding.workerId }, binding.requestId), null)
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
    console.log('Verified binding and offline terminal receipt in a fresh process')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
