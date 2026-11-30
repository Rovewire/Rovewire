import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { decodeRecoveredEvents } from './lookup-receipt.js'

test('partner decoder validates a completed worker attempt at each checkpoint', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rovewire-replay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const requesterId = 'ab'.repeat(32)
  const request = '12'.repeat(16)
  const worker = fileURLToPath(new URL('../authorization/relay_worker.py', import.meta.url))
  const call = (operation, ...args) => execFileSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-B', worker, dir, operation, requesterId, ...args], { encoding: 'utf8', timeout: 10000 }).trim()
  call('init')
  call('grant')
  const receipt = call('submit', request)
  const [taskId, code] = receipt.split(' ')
  assert.equal(code, '0')
  const attemptId = JSON.parse(call('events', request, '0'))[0].attempt
  const frame = events => `id=${requesterId}\nreceipt=${receipt}\nevents=${events}\n`
  for (let cursor = 0; cursor <= 3; cursor++) {
    const checkpoint = { requesterId, taskId, attemptId, cursor }
    const legacy = frame(call('events', request, String(cursor)))
    const stdout = legacy.replace('\nevents=', `\nattempt=${attemptId}\nevents=`)
    assert.throws(() => decodeRecoveredEvents(stdout, { ...checkpoint, attemptId: taskId }))
    if (cursor === 3) assert.throws(() => decodeRecoveredEvents(legacy, checkpoint))
    else assert.equal(decodeRecoveredEvents(legacy, checkpoint).events.length, 3 - cursor)
    assert.equal(decodeRecoveredEvents(stdout, checkpoint).events.length, 3 - cursor)
    assert.throws(() => decodeRecoveredEvents(stdout, { ...checkpoint, taskId: 'other' }))
    if (cursor < 3) {
      assert.throws(() => decodeRecoveredEvents(frame('[]'), checkpoint))
    }
  }
})
const vectors = JSON.parse(readFileSync(
  new URL('../../crates/protocol/fixtures/terminal-replay-v1.json', import.meta.url), 'utf8',
))
assert.equal(vectors.version, 1)
for (const vector of vectors.cases) {
  test(`terminal replay contract: ${vector.name}`, () => {
    const requesterId = 'ab'.repeat(32)
    const lastCursor = vector.valid ? vector.events.length : 0
    for (let cursor = 0; cursor <= lastCursor; cursor++) {
      const checkpoint = { requesterId, taskId: vectors.task, attemptId: vectors.attempt, cursor }
      const suffix = vector.events.slice(cursor)
      const frame = `id=${requesterId}\nreceipt=${vector.receipt}\nattempt=${vectors.attempt}\nevents=${JSON.stringify(suffix)}`
      const recover = () => decodeRecoveredEvents(frame, checkpoint)
      if (vector.valid) assert.deepEqual(recover().events, suffix)
      else assert.throws(recover, /Inconsistent recovered event history/)
    }
  })
}

test('uncertain replay preserves an empty checkpoint and requires the confirmed attempt', () => {
  const requesterId = 'ab'.repeat(32)
  const taskId = vectors.task
  const attemptId = vectors.attempt
  const checkpoint = { requesterId, taskId, attemptId, cursor: 2 }
  const receipt = `id=${requesterId}\nreceipt=${taskId} outcome_unknown`
  const frame = events => `${receipt}\nattempt=${attemptId}\nevents=${JSON.stringify(events)}`
  assert.deepEqual(decodeRecoveredEvents(frame([]), checkpoint), {
    receipt: { taskId, state: 'outcome_unknown' }, events: [],
  })
  const event = { attempt: attemptId, cursor: 3, kind: 'outcome_unknown' }
  assert.deepEqual(decodeRecoveredEvents(frame([event]), checkpoint).events, [event])
  assert.throws(() => decodeRecoveredEvents(`${receipt}\nevents=[]`, checkpoint))
  assert.throws(() => decodeRecoveredEvents(frame([{ ...event, kind: 'exited' }]), checkpoint))
})
