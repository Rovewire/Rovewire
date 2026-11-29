import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const moduleUrl = new URL('./lookup-receipt.js', import.meta.url).href

test('a fresh requester uses its persisted binding and rejects unbound history before lookup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rovewire-task-history-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const requestId = '12'.repeat(16)
  const workerId = '34'.repeat(32)
  const inputDigest = '56'.repeat(32)
  const path = join(dir, 'requests.json')
  const stored = { requestId, state: 'pending', workerId, inputDigest }
  const child = `
    import { readFileSync } from 'node:fs'
    import { recoverBoundTaskRecord } from ${JSON.stringify(moduleUrl)}
    const [path, requestId] = process.argv.slice(1)
    const unit = {
      loadAll: async () => ({ tables: { requests: JSON.parse(readFileSync(path, 'utf8')) } }),
      close: async () => {},
    }
    const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
    const requesterId = '78'.repeat(32)
    const result = await recoverBoundTaskRecord({ storage, requesterId, lookupRecord: async target => {
      console.log(JSON.stringify(target))
      return 'id=' + requesterId + '\\nreceipt=not_found\\nrecord=not_found'
    } }, requestId)
    console.log(JSON.stringify(result))
  `
  function recover(records) {
    const snapshot = JSON.stringify(records)
    writeFileSync(path, snapshot)
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', child, path, requestId],
      { cwd: dir, encoding: 'utf8', timeout: 10000 })
    if (run.error) throw run.error
    assert.equal(readFileSync(path, 'utf8'), snapshot)
    return run
  }

  const bound = recover({ [requestId]: stored })
  assert.equal(bound.status, 0, bound.stderr)
  assert.deepEqual(bound.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)),
    [{ requestId, workerId }, { state: 'not_found' }])
  const missing = recover({})
  assert.equal(missing.status, 0, missing.stderr)
  assert.equal(missing.stdout.trim(), 'null')
  const legacy = recover({ [requestId]: { requestId, state: 'pending' } })
  assert.notEqual(legacy.status, 0)
  assert.match(legacy.stderr, /Incomplete pending request binding/)
  assert.equal(legacy.stdout, '')
})
