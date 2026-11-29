import { createHash } from 'node:crypto'
import { probeRequestStorage } from './request-storage.js'

// One host tool invocation approves one immutable fixture input for one worker.
export async function submitApprovedTest({ approval, storage, dispatch }, {
  agent, callId, signal, requestId, workerId, input,
}) {
  if (typeof workerId !== 'string' || !/^[a-f0-9]{64}$/.test(workerId) ||
      typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId) ||
      !(input instanceof Uint8Array)) {
    throw new TypeError('Invalid project.test request binding')
  }
  signal?.throwIfAborted()
  const bytes = Buffer.from(input)
  const inputDigest = createHash('sha256').update(bytes).digest('hex')
  const binding = { requestId, workerId, inputDigest }
  const reason = `Run project.test on worker ${workerId} with ${bytes.length} input bytes (SHA-256 ${inputDigest})?`
  const decision = await approval.request({ agent, callId, signal, toolName: 'project.test', reason })
  if (decision !== 'allowed-once') return { dispatched: false, decision }
  signal?.throwIfAborted()
  await probeRequestStorage(storage, { operation: 'write', ...binding })
  signal?.throwIfAborted()
  return { dispatched: true, receipt: await dispatch({ ...binding, input: bytes, signal }) }
}
