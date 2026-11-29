import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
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
test('cooperative stop evidence agrees with the terminal event and receipt', () => {
  const requesterId = 'ab'.repeat(32)
  const taskId = '00000000-0000-0000-0000-000000000001'
  const attemptId = '00000000-0000-0000-0000-000000000002'
  function recover(exitCode, reasonAt) {
    const events = ['accepted', 'started', 'exited'].map((kind, index) => ({
      kind, cursor: index + 1, attempt: attemptId,
      ...(kind === reasonAt && { reason: 'cooperative_stop' }),
    }))
    const frame = `id=${requesterId}\nreceipt=${taskId} ${exitCode}\nattempt=${attemptId}\nevents=${JSON.stringify(events)}`
    return decodeRecoveredEvents(frame, { requesterId, taskId, attemptId, cursor: 0 })
  }
  assert.equal(recover(125, 'exited').events[2].reason, 'cooperative_stop')
  assert.equal(recover(125).events[2].reason, undefined)
  assert.throws(() => recover(0, 'exited'), /Inconsistent recovered event history/)
  for (const kind of ['accepted', 'started']) {
    assert.throws(() => recover(125, kind), /Inconsistent recovered event history/)
  }
})
