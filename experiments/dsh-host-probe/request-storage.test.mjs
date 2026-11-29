import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from './index.js'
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

test('concurrent approvals cannot overwrite the first request binding', async () => {
  const records = {}
  let writes = 0
  const unit = {
    loadAll: async () => ({ tables: { requests: { ...records } } }),
    putRecord: async (_table, key, record) => {
      writes++
      records[key] = record
    },
    close: async () => {},
  }
  const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
  const write = digest => probeRequestStorage(storage, {
    operation: 'write', requestId, workerId, inputDigest: digest,
  })
  const [first, conflicting] = await Promise.allSettled([write(inputDigest), write('d'.repeat(64))])
  assert.equal(first.status, 'fulfilled')
  assert.equal(conflicting.status, 'rejected')
  assert.match(conflicting.reason.message, /different worker or input/)
  await write(inputDigest)
  assert.equal(writes, 1)
  assert.equal(records[requestId].inputDigest, inputDigest)
})

test('storage activation uses the registered JSON backend for the full request lifecycle', async () => {
  const requests = {}
  const unit = {
    loadAll: async () => ({ tables: { requests } }),
    putRecord: async (_, key, value) => { requests[key] = value },
    deleteRecord: async (_, key) => { delete requests[key] },
    close: async () => {},
  }
  const storage = { backend: { get(name) {
    assert.equal(name, 'json')
    return { kv: { open: async () => unit } }
  } } }
  const ctx = { async plugin(child) {
    assert.deepEqual(child.inject, ['storage', 'storage.backend.json'])
    await child.apply({ storage })
  } }
  const binding = { requestId, workerId, inputDigest }
  for (const operation of ['write', 'read', 'remove']) {
    await apply(ctx, { requestStorage: { operation, ...binding } })
    assert.deepEqual(requests[requestId], operation === 'remove' ? undefined : { ...binding, state: 'pending' })
  }
})
