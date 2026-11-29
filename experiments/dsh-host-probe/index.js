import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
const executable = fileURLToPath(new URL('./bin/peer-connectivity', import.meta.url))

export async function apply(ctx) {
  const pending = execute(executable, [], {
    // This disposable probe has no persistent work to flush.
    killSignal: 'SIGKILL',
    timeout: 30_000,
    maxBuffer: 16_384,
  })
  ctx.fiber.effect(() => () => pending.child.kill('SIGKILL'))
  const { stdout } = await pending
  const replies = stdout.trimEnd().split(/\r?\n/)
  const report = /^peer=([a-f0-9]{64}) query=1 capability=fixture\.report$/.exec(replies[0])
  const test = /^peer=([a-f0-9]{64}) query=2 capability=fixture\.test$/.exec(replies[1])
  if (replies.length !== 2 || !report || !test || report[1] === test[1]) {
    throw new Error('Loopback peers returned unexpected capability replies')
  }
}
