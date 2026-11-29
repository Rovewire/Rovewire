import assert from 'node:assert/strict'
import test from 'node:test'
import { listPendingRequests } from './request-storage.js'

const requestId = 'a'.repeat(32)
const workerId = 'b'.repeat(64)
const inputDigest = 'c'.repeat(64)

test('history recovers bound requests without a conversation and skips unbound legacy probes', async () => {
  const legacyId = '1'.repeat(32)
  const binding = { requestId, workerId, inputDigest }
  const records = {
    [requestId]: { ...binding, state: 'pending' },
    [legacyId]: { requestId: legacyId, state: 'pending' },
  }
  let closes = 0
  const unit = {
    loadAll: async () => ({ tables: { requests: records } }),
    close: async () => { closes++ },
  }
  const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
  assert.deepEqual(await listPendingRequests(storage), [binding])
  records[legacyId].workerId = workerId
  await assert.rejects(listPendingRequests(storage), /Incomplete pending request binding/)
  assert.equal(closes, 2)
})
