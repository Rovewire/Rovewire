import assert from 'node:assert/strict'
import test from 'node:test'
import { listPendingRequests, probeRequestStorage } from './request-storage.js'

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

for (const [name, overrides] of [
  ['different embedded request ID', { requestId: 'd'.repeat(32) }],
  ['unrecognized state', { state: 'completed' }],
  ['different worker', { workerId: 'e'.repeat(64) }],
  ['different input', { inputDigest: 'f'.repeat(64) }],
  ['matching pending request', {}],
]) {
  test(`remove a stored request: ${name}`, async () => {
    const record = { requestId, workerId, inputDigest, state: 'pending', ...overrides }
    const requests = { [requestId]: record }
    let closed = false
    const unit = {
      loadAll: async () => ({ tables: { requests } }),
      deleteRecord: async (table, key) => {
        assert.equal(table, 'requests')
        delete requests[key]
      },
      close: async () => { closed = true },
    }
    const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
    const removal = probeRequestStorage(storage, { operation: 'remove', requestId, workerId, inputDigest })
    if (Object.keys(overrides).length) {
      await assert.rejects(removal)
      assert.equal(requests[requestId], record)
    } else {
      await removal
      assert.equal(requests[requestId], undefined)
    }
    assert.equal(closed, true)
  })
}
