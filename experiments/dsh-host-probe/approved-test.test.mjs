import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { submitApprovedTest } from './approved-test.js'

const request = () => ({
  agent: {}, callId: 'call', requestId: 'ab'.repeat(16), workerId: 'cd'.repeat(32),
  input: Buffer.from('before'),
})

test('an allowed call sends the exact reviewed bytes after saving their binding', async () => {
  const req = request()
  const digest = createHash('sha256').update(req.input).digest('hex')
  const requests = {}
  const store = {
    loadAll: async () => ({ tables: { requests } }),
    putRecord: async (_, key, record) => { requests[key] = record },
    close: async () => {},
  }
  const result = await submitApprovedTest({
    approval: { async request(prompt) {
      assert.equal(prompt.agent, req.agent)
      assert.equal(prompt.callId, req.callId)
      assert.equal(prompt.toolName, 'project.test')
      assert.ok(prompt.reason.includes(req.workerId) && prompt.reason.includes(digest))
      req.input.fill(0)
      return 'allowed-once'
    } },
    storage: { backend: { get: () => ({ kv: { open: async () => store } }) } },
    async dispatch(bound) {
      assert.equal(requests[req.requestId].inputDigest, digest)
      assert.equal(requests[req.requestId].workerId, bound.workerId)
      assert.equal(bound.input.toString(), 'before')
      return 'fixture receipt'
    },
  }, req)
  assert.deepEqual(result, { dispatched: true, receipt: 'fixture receipt' })
})

test('rejection, withdrawal and unavailable approval never submit', async () => {
  for (const decision of ['rejected', 'cancelled', 'unavailable']) {
    const result = await submitApprovedTest({ approval: { request: async () => decision } }, request())
    assert.deepEqual(result, { dispatched: false, decision })
  }
  const controller = new AbortController()
  const approval = { async request() { controller.abort(); return 'allowed-once' } }
  await assert.rejects(submitApprovedTest({ approval }, { ...request(), signal: controller.signal }), { name: 'AbortError' })
})

test('approved calls require a verified write and a live request before dispatch', async t => {
  for (const failure of ['write failure', 'missing readback', 'conflicting binding', 'withdrawal during write']) {
    await t.test(failure, async () => {
      const req = request()
      const controller = new AbortController()
      const requests = {}
      if (failure === 'conflicting binding') {
        requests[req.requestId] = { requestId: req.requestId, state: 'pending',
          workerId: 'ef'.repeat(32), inputDigest: 'aa'.repeat(32) }
      }
      const original = structuredClone(requests)
      let closed = 0
      let sends = 0
      const store = {
        loadAll: async () => ({ tables: { requests } }),
        async putRecord(_, key, record) {
          if (failure === 'write failure') throw new Error('fixture write failed')
          if (failure === 'missing readback') return
          requests[key] = record
          if (failure === 'withdrawal during write') controller.abort()
        },
        async close() { closed++ },
      }
      const errors = {
        'write failure': /fixture write failed/,
        'missing readback': /did not match/,
        'conflicting binding': /different worker or input/,
        'withdrawal during write': { name: 'AbortError' },
      }
      await assert.rejects(submitApprovedTest({
        approval: { request: async () => 'allowed-once' },
        storage: { backend: { get: () => ({ kv: { open: async () => store } }) } },
        dispatch() { sends++ },
      }, { ...req, signal: controller.signal }), errors[failure])
      assert.equal(sends, 0)
      assert.equal(closed, 1)
      if (failure === 'withdrawal during write') {
        assert.equal(requests[req.requestId].workerId, req.workerId)
        assert.equal(requests[req.requestId].state, 'pending')
      } else {
        assert.deepEqual(requests, original)
      }
    })
  }
})
