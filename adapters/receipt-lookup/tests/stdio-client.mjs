// Run from the workspace root with the standalone MCP client and mcp_worker example.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const command = resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug/examples/mcp_worker')
const worker = 'experiments/authorization/relay_worker.py'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = sha256('{"capability":"project.test","grant":"one-test"}')
const requestId = 'lookup.9'

async function recover(directory, peer, expectedDigest = digest, mode = { pin: '2026-07-28' }) {
  const client = new Client({ name: 'lookup-check', version: '1.0.0' }, { versionNegotiation: { mode } })
  const transport = new StdioClientTransport({
    command,
    args: [directory, peer, requestId, expectedDigest],
    env: { PATH: process.env.PATH },
  })
  const lookup = args => client.callTool({
    name: 'rovewire.lookup',
    arguments: args,
    _meta: { 'rovewire.peer': 'owner' },
  })
  try {
    await client.connect(transport)
    const discovery = await client.discover()
    assert.deepEqual(discovery.supportedVersions, ['2026-07-28'])
    assert.deepEqual(discovery.capabilities, { tools: {} })
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28')
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(tool => tool.name), ['rovewire.lookup'])

    const first = await lookup({ requestId })
    assert.deepEqual(JSON.parse(first.content[0].text), first.structuredContent)
    for (const replay of await Promise.all([lookup({ requestId }), lookup({ requestId })])) {
      assert.deepEqual(replay.structuredContent, first.structuredContent)
      assert.equal(replay.isError, first.isError)
    }
    const missing = await lookup({ requestId: 'absent' })
    assert.equal(missing.isError, true)
    assert.deepEqual(missing.structuredContent, { requestId: 'absent', code: 'request_missing' })
    const forged = await lookup({ requestId, peer: 'owner' })
    assert.equal(forged.isError, true)
    assert.deepEqual(forged.structuredContent, { code: 'invalid_arguments' })
    return first
  } finally {
    await client.close()
  }
}

for (const exit of [0, 17]) {
  test(`recover project.test exit ${exit} across MCP client restarts`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'receipt-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const native = (method, ...args) => execFileSync('python3', [
      '-B', worker, directory, method, 'owner', ...args,
    ], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ROVEWIRE_FAIL_PROJECT_TEST: exit ? '1' : '0' },
    }).trim()

    native('init')
    native('grant')
    native('submit', requestId) // Discard the acceptance reply.
    const recovered = await recover(directory, 'owner')
    const record = JSON.parse(native('task-record', requestId))
    assert.equal(record.exit_code, exit)
    assert.equal(record.submission_digest, digest)
    assert.equal(recovered.isError, false)
    assert.deepEqual(recovered.structuredContent, {
      requestId, taskId: record.task, attemptId: record.attempt, receiptState: 'exited', exitCode: String(exit),
    })
    const restarted = await recover(directory, 'owner', digest, 'auto')
    assert.deepEqual(restarted.structuredContent, recovered.structuredContent)
    assert.equal(restarted.isError, false)

    const other = await recover(directory, 'other')
    assert.equal(other.isError, true)
    assert.deepEqual(other.structuredContent, { requestId, code: 'request_missing' })
    const mismatch = await recover(directory, 'owner', 'c'.repeat(64))
    assert.equal(mismatch.isError, true)
    assert.deepEqual(mismatch.structuredContent, { requestId, code: 'receipt_malformed' })

    const manifest = JSON.parse(native('manifest', requestId))
    assert.equal(manifest.task, record.task)
    assert.equal(manifest.attempt, record.attempt)
    assert.equal(manifest.exit_code, exit)
    const report = readFileSync(join(directory, record.task + '.json'))
    assert.equal(manifest.artifact.size, report.length)
    assert.equal(manifest.artifact.sha256, sha256(report))
    assert.deepEqual(JSON.parse(native('task-record', requestId)), record)
    assert.equal(readFileSync(join(directory, 'starts'), 'utf8'), record.task + '\n')
  })
}
