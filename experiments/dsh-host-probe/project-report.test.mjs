import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { readVerifiedProjectReport } from './project-report.js'

for (const exitCode of [0, 17]) {
  test(`read verified worker report with exit code ${exitCode}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'rovewire-report-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const requesterId = 'aa'.repeat(32)
    const requestId = 'bb'.repeat(16)
    const script = fileURLToPath(new URL('../authorization/relay_worker.py', import.meta.url))
    const call = (op, ...args) => execFileSync(process.env.PYTHON ||
      (process.platform === 'win32' ? 'python' : 'python3'), ['-B', script, dir, op, requesterId, ...args],
      { encoding: 'utf8', timeout: 10000, env: { ...process.env, ROVEWIRE_FAIL_PROJECT_TEST: exitCode ? '1' : '0' } })
    call('init')
    call('grant')
    call('submit', requestId)
    const record = JSON.parse(call('task-record', requestId))
    const manifest = JSON.parse(call('manifest', requestId))
    const bytes = Buffer.from(call('range', requestId, '0', String(manifest.artifact.size)).trim(), 'hex')
    const binding = { requestId, inputDigest: record.submission_digest, workerId: 'cc'.repeat(32) }
    const confirmed = { ...binding, requesterId, task: record.task, attempt: record.attempt, exitCode: record.exit_code }
    const requests = { [requestId]: { ...binding, state: 'pending', confirmed } }
    const unit = { loadAll: async () => ({ tables: { requests } }), close: async () => {} }
    const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
    const read = (manifest, bytes, peer = requesterId) =>
      readVerifiedProjectReport({ storage, requesterId: peer }, requestId, manifest, bytes)
    assert.deepEqual(await read(manifest, bytes), {
      task: record.task, attempt: record.attempt, capability: 'project.test', exitCode,
    })
    await assert.rejects(read(manifest, bytes, 'dd'.repeat(32)), /No confirmed/)
    await assert.rejects(read({ ...manifest, attempt: record.task }, bytes), /confirmed task/)
    const tampered = Buffer.from(bytes)
    tampered[0] ^= 1
    await assert.rejects(read(manifest, tampered), /failed verification/)
    const substituted = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), task: record.attempt }))
    const artifact = { ...manifest.artifact, size: substituted.length,
      sha256: createHash('sha256').update(substituted).digest('hex') }
    await assert.rejects(read({ ...manifest, artifact }, substituted), /confirmed execution/)
  })
}
