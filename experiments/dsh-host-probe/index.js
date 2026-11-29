import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
const executable = fileURLToPath(new URL('./bin/peer-connectivity', import.meta.url))

export async function apply(ctx, config = {}) {
  if (config.requestStorage) {
    const { probeRequestStorage } = await import('./request-storage.js')
    await ctx.plugin({
      inject: ['storage', 'storage.backend.json'],
      apply: storageContext => probeRequestStorage(storageContext.storage, config.requestStorage),
    })
    return
  }

  const controller = new AbortController()
  // The native probe resolves Android platform libraries independently of the Node host.
  const childEnv = { ...process.env }
  delete childEnv.LD_LIBRARY_PATH
  const pending = execute(executable, [], {
    env: childEnv,
    // This disposable probe has no persistent work to flush.
    killSignal: 'SIGKILL',
    signal: controller.signal,
    timeout: 30_000,
    maxBuffer: 16_384,
  })
  const stop = () => {
    controller.abort()
    pending.child.kill('SIGKILL')
  }
  ctx.fiber.effect(() => stop)
  // Cordis announces disposal before waiting for pending activation to settle.
  ctx.on?.('internal/plugin', fiber => {
    if (fiber === ctx.fiber && fiber.uid === null) stop()
  })
  const { stdout } = await pending
  const replies = stdout.trimEnd().split(/\r?\n/)
  const report = /^peer=([a-f0-9]{64}) query=1 capability=fixture\.report$/.exec(replies[0])
  const test = /^peer=([a-f0-9]{64}) query=2 capability=fixture\.test$/.exec(replies[1])
  if (replies.length !== 2 || !report || !test || report[1] === test[1]) {
    throw new Error('Loopback peers returned unexpected capability replies')
  }
}
