// Independent JSON-RPC client for the optional early cancellation method.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const binary = resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug/examples/a2a_worker')
const worker = 'experiments/authorization/relay_worker.py'
const extension = 'https://github.com/Rovewire/Rovewire/blob/main/docs/interop-a2a-mcp.md#early-cancellation-v1'
const requestId = 'before-acceptance.7'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'a2a-cancel-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const native = (operation, peer, ...args) => execFileSync('python3', [
    '-B', worker, directory, operation, peer, ...args.map(String),
  ], { encoding: 'utf8', env: { PATH: process.env.PATH } }).trim()
  native('init', 'owner')
  native('grant', 'owner')
  const now = Math.floor(Date.now() / 1000)
  const deadline = now + 120
  const starts = () => {
    const path = join(directory, 'starts')
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
  }
  // The host binds the authenticated peer and membership expiry independently
  // of the JSON-RPC frame. Each call starts a new bridge and worker process.
  const cancel = ({ peer = 'owner', lease = now + 240, until = deadline, uri = extension } = {}) => {
    const message = {
      jsonrpc: '2.0', id: 'cancel', method: 'rovewire.CancelBeforeAcceptance',
      params: { requestId, acceptanceDeadline: until },
    }
    const frame = JSON.stringify({ version: '1.0', extensions: uri, message })
    const reply = JSON.parse(execFileSync(binary, [
      'cancel', directory, peer, String(lease),
    ], { input: frame + '\n', encoding: 'utf8', env: { PATH: process.env.PATH } }))
    assert.equal(reply.jsonrpc, '2.0')
    assert.equal(reply.id, 'cancel')
    return reply
  }
  return { cancel, deadline, native, now, starts }
}

test('a persisted cancellation wins over a delayed submission without consuming the grant', t => {
  const { cancel, deadline, native, starts } = fixture(t)
  const expected = {
    jsonrpc: '2.0', id: 'cancel',
    result: { requestId, acceptanceDeadline: deadline, receiptState: 'cancelled_before_acceptance' },
  }
  assert.deepEqual(cancel(), expected)
  native('recover', 'owner')
  // Check the stored decision before any retry could write a fresh one.
  assert.equal(native('submit', 'owner', requestId, deadline), 'cancelled_before_acceptance')
  assert.deepEqual(starts(), [])
  assert.deepEqual(cancel(), expected)
  assert.equal(cancel({ until: deadline + 1 }).error.message, 'request_conflict')
  assert.equal(native('submit', 'owner', requestId, deadline + 1), 'conflict')
  assert.equal(native('submit', 'owner', requestId, deadline), 'cancelled_before_acceptance')
  assert.equal(native('lookup', 'owner', requestId), 'not_found')
  assert.deepEqual(starts(), [])
  const receipt = native('submit', 'owner', 'separate', deadline)
  assert.match(receipt, /^[a-f0-9-]{36} 0$/)
  assert.deepEqual(starts(), [receipt.split(' ')[0]])
})

test('an inactive extension, stale membership or invalid deadline creates no cancellation', t => {
  const { cancel, deadline, native, now, starts } = fixture(t)
  assert.equal(cancel({ uri: '' }).error.code, -32601)
  assert.equal(cancel({ lease: now - 1 }).error.message, 'membership_denied')
  for (const until of [now - 1, now + 3600]) {
    assert.equal(cancel({ until }).error.message, 'invalid_deadline')
  }
  const receipt = native('submit', 'owner', requestId, deadline)
  assert.match(receipt, /^[a-f0-9-]{36} 0$/)
  assert.deepEqual(starts(), [receipt.split(' ')[0]])
})

test('another peer cannot cancel the owner request and a terminal receipt wins a late cancel', t => {
  const { cancel, deadline, native, starts } = fixture(t)
  assert.equal(cancel({ peer: 'other' }).result.receiptState, 'cancelled_before_acceptance')
  const receipt = native('submit', 'owner', requestId, deadline)
  assert.match(receipt, /^[a-f0-9-]{36} 0$/)
  assert.deepEqual(cancel().error, { code: -32002, message: 'task_already_accepted' })
  assert.equal(native('lookup', 'owner', requestId), receipt)
  assert.deepEqual(starts(), [receipt.split(' ')[0]])
})
