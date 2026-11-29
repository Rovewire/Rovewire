// Run with the host Node runtime. Pass the installed approval service entry point.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { submitApprovedTest } from './approved-test.js'

const { ApprovalService } = await import(pathToFileURL(process.argv[2]))

test('cancelling a pending host approval prevents a late grant from dispatching', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers()
  const answer = Promise.withResolvers()
  const audit = []
  const effects = []
  const controller = new AbortController()
  const service = Object.create(ApprovalService.prototype)
  service.config = { policy: 'ask' }
  service.approvalStateOf = () => ({ turnOpen: true })
  service.ctx = {
    waterfall(_scope, event) {
      assert.equal(event, 'approval/request')
      entered.resolve()
      return answer.promise
    },
  }

  const session = { append: (event, data) => audit.push({ event, data }) }
  const pending = submitApprovedTest({
    approval: service,
    storage: new Proxy({}, { get(_target, method) { effects.push(method) } }),
    dispatch: () => effects.push('dispatch'),
  }, {
    signal: controller.signal, agent: { session }, callId: 'approval-probe',
    requestId: 'a'.repeat(32), workerId: 'b'.repeat(64), input: Buffer.from('fixture'),
  })

  await entered.promise
  controller.abort()
  assert.deepEqual(await pending, { dispatched: false, decision: 'cancelled' })
  answer.resolve('allowed-once')
  await new Promise(setImmediate)

  assert.deepEqual(audit.map(record => record.event), ['approval/asked', 'approval/decided'])
  assert.ok(audit[0].data.id)
  assert.equal(audit[0].data.callId, 'approval-probe')
  assert.deepEqual(audit[1].data, { id: audit[0].data.id, outcome: 'cancelled' })
  assert.deepEqual(effects, [])
})
