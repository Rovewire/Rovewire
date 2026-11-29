import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { recoverBoundTaskRecord } from './lookup-receipt.js'
import { readVerifiedProjectReport } from './project-report.js'
import { probeRequestStorage } from './request-storage.js'

// Run in an empty app-private scratch directory with the worker's record,
// manifest and report. Reopen the installed backend in a fresh Node process.
const [backendEntry, phase] = process.argv.slice(2)
const { JsonStorageBackend } = await import(pathToFileURL(resolve(backendEntry)))
const backend = new JsonStorageBackend(resolve('store'))
const storage = { backend: { get(name) { assert.equal(name, 'json'); return backend } } }
const requesterId = 'aa'.repeat(32)
const workerId = 'bb'.repeat(32)
const requestId = 'cc'.repeat(16)
try {
  if (phase === 'reopen') {
    const manifest = JSON.parse(await readFile('manifest.json', 'utf8'))
    const bytes = await readFile('report.json')
    const read = peer => readVerifiedProjectReport({ storage, requesterId: peer }, requestId, manifest, bytes)
    const result = await read(requesterId)
    assert.equal(result.exitCode, 17)
    await assert.rejects(read(workerId), /No confirmed task receipt/)
    bytes[0] ^= 1
    await assert.rejects(read(requesterId), /failed verification/)
    console.log('Recovered exit 17; different requester and altered report rejected')
  } else {
    const record = JSON.parse(await readFile('record.json', 'utf8'))
    await probeRequestStorage(storage, { operation: 'write', requestId, workerId,
      inputDigest: '6b4cd6c66f11841bb9cda412c1f7ac62d695bf910f7bad78338cd078caacd4f6' })
    await recoverBoundTaskRecord({ storage, requesterId, lookupRecord: async () =>
      `id=${requesterId}\nreceipt=${record.task} ${record.exit_code}\nrecord=${JSON.stringify(record)}` }, requestId)
  }
} finally {
  await backend.close()
}
if (phase !== 'reopen') {
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), resolve(backendEntry), 'reopen'],
    { stdio: 'inherit', timeout: 10000 })
}
