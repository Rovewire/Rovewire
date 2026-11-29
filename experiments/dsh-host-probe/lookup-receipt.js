import { readPendingRequest } from './request-storage.js'
const taskId = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const lookupOutput = new RegExp(
  `^id=([a-f0-9]{64})\\r?\\nreceipt=(?:not_found|(${taskId}) (running|outcome_unknown|dispatch_denied|0|-?[1-9][0-9]{0,9}))(?:\\r?\\n)?$`,
)

// lookup-peer prints its local identity before querying the enrolled worker.
export function decodeLookupOutput(stdout, expectedRequesterId) {
  const match = typeof stdout === 'string' && lookupOutput.exec(stdout)
  if (!match || match[1] !== expectedRequesterId) throw new Error('Invalid requester lookup output')
  const [, , taskId, outcome] = match
  if (taskId === undefined) return { state: 'not_found' }
  switch (outcome) {
    case 'running':
    case 'outcome_unknown':
    case 'dispatch_denied':
      return { taskId, state: outcome }
    default: {
      const exitCode = Number(outcome)
      if (exitCode < -2147483648 || exitCode > 2147483647) throw new Error('Invalid exit code')
      return { taskId, state: 'exited', exitCode }
    }
  }
}


// The host supplies lookup for its enrolled requester. The caller supplies only the saved request ID.
export async function recoverPendingTest({ storage, lookup, requesterId }, requestId) {
  const binding = await readPendingRequest(storage, requestId)
  if (!binding) return null
  const output = await lookup({ requestId: binding.requestId, workerId: binding.workerId })
  return { ...binding, receipt: decodeLookupOutput(output, requesterId) }
}
