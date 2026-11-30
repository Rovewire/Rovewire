import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { decodeLookupOutput, decodeTaskRecordOutput, recoverBoundTaskRecord, recoverOfflineTerminalReceipt, recoverPendingTest } from './lookup-receipt.js'

const vectors = JSON.parse(readFileSync(new URL('../authorization/lookup-receipts-v1.json', import.meta.url)))
const requester = 'ab'.repeat(32)
const frame = receipt => `id=${requester}\nreceipt=${receipt}\n`

test('task record exit codes match the integer token carried by the receipt', () => {
  const binding = { requestId: '12'.repeat(16), inputDigest: '34'.repeat(32) }
  function decode(token, expected) {
    const fields = { version: 1, request: binding.requestId, submission_digest: binding.inputDigest,
      task: vectors.task, attempt: null, state: 'exited', extension: { exit_code: 1.5 } }
    const record = JSON.stringify(fields).slice(0, -1) + `,"exit_code":${token}}`
    return decodeTaskRecordOutput(frame(`${vectors.task} ${expected}`) + 'record=' + record, requester, binding)
  }
  for (const code of [-2147483648, -9, 0, 17, 2147483647]) {
    assert.equal(decode(String(code), code).exit_code, code)
  }
  for (const [token, expected] of [['17.0000000000000001', 17], ['-1e-500', 0],
    ['17.0', 17], ['1.7e1', 17], ['17.5', 17]]) {
    assert.throws(() => decode(token, expected), /Invalid terminal task record/)
  }
})

test('task records require an integer version token at the top level', () => {
  const binding = { requestId: '12'.repeat(16), inputDigest: '34'.repeat(32) }
  const fields = { request: binding.requestId, submission_digest: binding.inputDigest,
    task: vectors.task, attempt: null, state: 'running' }
  const decode = token => {
    const record = JSON.stringify(fields).slice(0, -1) + `,"version":${token},"extension":{"version":1.5}}`
    return decodeTaskRecordOutput(frame(`${vectors.task} running`) + 'record=' + record, requester, binding)
  }
  assert.equal(decode('1').version, 1)
  for (const token of ['1.0', '1e0', '1.0000000000000001']) {
    assert.throws(() => decode(token), /Invalid task record binding/)
  }
})

test('partner adapter preserves all worker outcomes', () => {
  const states = {
    success: { state: 'exited', exitCode: 0 },
    failure: { state: 'exited', exitCode: 17 },
    cooperativeStopExit: { state: 'exited', exitCode: 125 },
    signal: { state: 'exited', exitCode: -9 },
    running: { state: 'running' },
    uncertain: { state: 'outcome_unknown' },
    denied: { state: 'dispatch_denied' },
  }
  assert.deepEqual(Object.keys(states).sort(), Object.keys(vectors.receipts).sort())
  for (const [name, state] of Object.entries(states)) {
    assert.deepEqual(decodeLookupOutput(frame(vectors.receipts[name]), requester), { taskId: vectors.task, ...state })
  }
})

test('partner adapter rejects a different requester, mixed frames and invalid status', () => {
  const valid = frame(vectors.receipts.success)
  assert.throws(() => decodeLookupOutput(valid, 'cd'.repeat(32)))
  for (const input of [valid + valid, valid + 'extra', 'submission_reply_lost=true',
    frame(`${vectors.task} unknown`), ...vectors.invalidReceipts.map(frame)]) {
    assert.throws(() => decodeLookupOutput(input, requester))
  }
})

test('a missing request has no task identity or exit status', () => {
  assert.deepEqual(decodeLookupOutput(frame('not_found'), requester), { state: 'not_found' })
  for (const invalid of ['not_found 0', 'denied', 'not_found extra']) {
    assert.throws(() => decodeLookupOutput(frame(invalid), requester))
  }
  assert.throws(() => decodeLookupOutput(frame('not_found'), 'cd'.repeat(32)))
})

test('recovery queries only the persisted worker and retains the binding when no receipt exists', async () => {
  const requestId = '12'.repeat(16)
  const binding = { requestId, workerId: '34'.repeat(32), inputDigest: '56'.repeat(32) }
  const record = Object.freeze({ ...binding, state: 'pending' })
  const requests = Object.freeze({ [requestId]: record })
  let closed = 0
  let queries = 0
  const storage = { backend: { get: () => ({ kv: { open: async () => ({
    loadAll: async () => ({ tables: { requests } }),
    close: async () => { closed++ },
  }) } }) } }
  const host = { storage, requesterId: requester, async lookup(target) {
    assert.deepEqual(target, { requestId, workerId: binding.workerId })
    assert.equal(closed, 2)
    queries++
    return frame('not_found')
  } }
  assert.equal(await recoverPendingTest(host, '78'.repeat(16)), null)
  assert.equal(queries, 0)
  assert.deepEqual(await recoverPendingTest(host, requestId), { ...binding, receipt: { state: 'not_found' } })
  assert.equal(queries, 1)
  assert.equal(requests[requestId], record)
})

test('invalid saved bindings close storage without contacting a worker', async t => {
  const requestId = '12'.repeat(16)
  const valid = { requestId, state: 'pending', workerId: requester, inputDigest: '56'.repeat(32) }
  for (const [name, override] of Object.entries({
    missingWorker: { workerId: undefined },
    missingDigest: { inputDigest: undefined },
    differentRequest: { requestId: '78'.repeat(16) },
    terminalRecord: { state: 'exited' },
  })) {
    await t.test(name, async () => {
      const record = Object.freeze({ ...valid, ...override })
      const unit = {
        loadAll: async () => ({ tables: { requests: { [requestId]: record } } }),
        close: t.mock.fn(),
      }
      const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
      const lookup = t.mock.fn()
      await assert.rejects(recoverPendingTest({ storage, lookup, requesterId: requester }, requestId),
        /Incomplete pending request binding/)
      assert.equal(unit.close.mock.callCount(), 1)
      assert.equal(lookup.mock.callCount(), 0)
    })
  }
})

const taskRecords = JSON.parse(readFileSync(new URL('../../crates/protocol/fixtures/task-records-v1.json', import.meta.url)))
for (const vector of taskRecords.cases) {
  test(vector.name, async () => {
    const binding = { ...taskRecords.binding, state: 'pending', workerId: '34'.repeat(32) }
    const requests = { [binding.requestId]: binding }
    const unit = {
      loadAll: async () => ({ tables: { requests } }),
      putRecord: async (table, key, value) => {
        assert.equal(table, 'requests')
        assert.equal(key, binding.requestId)
        requests[key] = value
      },
      close: async () => {},
    }
    const storage = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
    const payload = typeof vector.record === 'string' ? vector.record : JSON.stringify(vector.record)
    const lookupRecord = async target => {
      assert.deepEqual(target, { requestId: binding.requestId, workerId: binding.workerId })
      return frame(vector.receipt) + 'record=' + payload
    }
    const recover = requesterId => recoverBoundTaskRecord({ storage, lookupRecord, requesterId }, binding.requestId)
    if (vector.valid) {
      const expected = vector.record === 'not_found' ? { state: 'not_found' } : vector.record
      assert.deepEqual(await recover(requester), expected)
      const offline = await recoverOfflineTerminalReceipt({ storage, requesterId: requester }, binding.requestId)
      assert.deepEqual(offline, expected.state === 'exited' ? expected : null)
      await assert.rejects(recover('cd'.repeat(32)), /Invalid requester lookup output/)
    } else {
      await assert.rejects(recover(requester))
    }
  })
}
