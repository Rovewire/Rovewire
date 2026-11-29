import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { decodeLookupOutput } from './lookup-receipt.js'

const vectors = JSON.parse(readFileSync(new URL('../authorization/lookup-receipts-v1.json', import.meta.url)))
const requester = 'ab'.repeat(32)
const frame = receipt => `id=${requester}\nreceipt=${receipt}\n`

test('partner adapter preserves all worker outcomes', () => {
  const states = {
    success: { state: 'exited', exitCode: 0 },
    failure: { state: 'exited', exitCode: 17 },
    signal: { state: 'exited', exitCode: -9 },
    running: { state: 'running' },
    uncertain: { state: 'outcome_unknown' },
    denied: { state: 'dispatch_denied' },
  }
  for (const [name, state] of Object.entries(states)) {
    assert.deepEqual(decodeLookupOutput(frame(vectors.receipts[name]), requester), { taskId: vectors.task, ...state })
  }
})

test('partner adapter rejects a different requester, mixed frames and invalid status', () => {
  const valid = frame(vectors.receipts.success)
  assert.throws(() => decodeLookupOutput(valid, 'cd'.repeat(32)))
  for (const input of [valid + valid, valid + 'extra', 'submission_reply_lost=true',
    ...['01', '-0', '2147483648', '-2147483649', 'unknown'].map(code => frame(`${vectors.task} ${code}`))]) {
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
