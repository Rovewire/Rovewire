// Local A2A JSON-RPC transport for the read-only worker example.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { TaskState } from '@a2a-js/sdk'
import { ClientFactory } from '@a2a-js/sdk/client'

const binary = resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug/examples/a2a_worker')
const worker = 'experiments/authorization/relay_worker.py'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const requestId = 'lookup.9'
const fingerprint = sha256('{"capability":"project.test","grant":"one-test"}')

async function serve(binding, peer) {
  // Each listener has one fixed requester. Only a verified reply can populate
  // this peer's content store, and the URL includes no host filesystem path.
  const published = new Map()
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && published.has(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(published.get(req.url))
    }
    if (req.method !== 'POST' || req.url !== '/rpc') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const message = JSON.parse(body)
    const version = req.headers['a2a-version']
    const reply = JSON.parse(execFileSync(binary, [
      binding.directory, peer, requestId, fingerprint, binding.id, binding.context,
      binding.workerTask, origin + '/artifacts',
    ], { input: JSON.stringify({ version, message }) + '\n', encoding: 'utf8' }))
    if (reply.result?.artifacts?.length) {
      const snapshot = readFileSync(binding.report)
      const digest = sha256(snapshot)
      assert.equal(digest, reply.result.artifacts[0].artifactId)
      published.set('/artifacts/sha256/' + digest, snapshot)
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'A2A-Version': '1.0' })
    res.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const connect = () => new ClientFactory().createFromAgentCard({
    name: 'receipt-check', description: 'Local task recovery', version: '1.0.0',
    supportedInterfaces: [{ url: origin + '/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['application/json'], skills: [],
  })
  return { connect, origin, close: () => server.close() }
}

for (const exit of [0, 17]) {
  test(`A2A GetTask recovers exit ${exit} and verifies the report before publishing`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'a2a-task-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const native = (method, ...args) => execFileSync('python3', [
      '-B', worker, directory, method, 'owner', ...args,
    ], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ROVEWIRE_FAIL_PROJECT_TEST: exit ? '1' : '0' },
    }).trim()
    native('init')
    native('grant')
    native('submit', requestId)
    const record = JSON.parse(native('task-record', requestId))
    const report = join(directory, record.task + '.json')
    const original = readFileSync(report)
    const binding = { directory, id: randomUUID(), context: randomUUID(), workerTask: record.task, report }
    const owner = await serve(binding, 'owner')
    t.after(owner.close)
    const other = await serve(binding, 'other')
    t.after(other.close)
    const get = (client, id = binding.id) => client.getTask({ tenant: '', id, historyLength: 0 })
    const task = await get(await owner.connect())
    assert.equal(task.id, binding.id)
    assert.equal(task.contextId, binding.context)
    assert.equal(task.status.state, exit ? TaskState.TASK_STATE_FAILED : TaskState.TASK_STATE_COMPLETED)
    assert.equal(task.metadata['rovewire.attemptId'], record.attempt)
    assert.equal(task.metadata['rovewire.exitCode'], String(exit))
    assert.equal(task.artifacts.length, 1)
    const artifact = task.artifacts[0]
    assert.deepEqual(artifact.metadata, {
      'rovewire.digestSha256': sha256(original), 'rovewire.byteLength': original.length, 'rovewire.name': 'report.json',
    })
    assert.equal(artifact.parts[0].content.$case, 'url')
    const path = '/artifacts/sha256/' + sha256(original)
    const url = artifact.parts[0].content.value
    assert.equal(url, owner.origin + path)
    const download = async () => {
      const response = await fetch(url)
      assert.equal(response.status, 200)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), original)
    }
    await download()
    const restarted = await owner.connect()
    assert.deepEqual(await get(restarted), task)
    await assert.rejects(get(restarted, randomUUID()), { envelopeCode: -32001 })
    await assert.rejects(get(await other.connect()), { envelopeCode: -32001 })
    assert.equal((await fetch(other.origin + path)).status, 404)

    const damaged = Buffer.from(original)
    damaged[damaged.length - 1] ^= 1
    writeFileSync(report, damaged)
    await assert.rejects(get(restarted), { envelopeCode: -32006, message: 'artifact_unverified' })
    await download()
    assert.deepEqual(JSON.parse(native('task-record', requestId)), record)
    assert.equal(readFileSync(join(directory, 'starts'), 'utf8'), record.task + '\n')
  })
}
