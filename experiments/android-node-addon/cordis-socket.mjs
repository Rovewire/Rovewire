import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const { Context } = await import(pathToFileURL(resolve(process.argv[2])))
const bindLoopback = createRequire(import.meta.url)('./loopback_socket.node')
const root = new Context()
const client = createSocket('udp4')
let port
try {
  const fiber = await root.plugin(async ctx => {
    const socket = createSocket('udp4')
    const ready = once(socket, 'listening')
    socket.bind({ fd: bindLoopback() })
    await ready
    ctx.fiber.effect(() => () => new Promise(resolve => socket.close(resolve)))
    port = socket.address().port
    socket.on('message', (message, peer) => socket.send(message, peer.port, peer.address))
  })
  const reply = once(client, 'message', { signal: AbortSignal.timeout(3000) })
  client.send('rovewire', port, '127.0.0.1')
  const [message, peer] = await reply
  assert.equal(message.toString(), 'rovewire')
  assert.equal(peer.port, port)
  const contender = createSocket('udp4')
  try {
    const occupied = once(contender, 'error')
    contender.bind(port, '127.0.0.1')
    assert.equal((await occupied)[0].code, 'EADDRINUSE')
  } finally {
    contender.close()
  }
  await fiber.dispose()
  const replacement = createSocket('udp4')
  try {
    const ready = once(replacement, 'listening')
    replacement.bind(port, '127.0.0.1')
    await ready
    assert.equal(replacement.address().port, port)
  } finally {
    replacement.close()
  }
  console.log('UDP exchange, exclusive bind and same-port rebind verified')
} finally {
  client.close()
  await root.fiber.dispose()
}
