import { readPendingRequest } from './request-storage.js'
export { listPendingRequests } from './request-storage.js'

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

const identifier = new RegExp(`^${taskId}$`)

export function decodeRecoveredEvents(stdout, { requesterId, taskId: expectedTask, attemptId, cursor }) {
  const kinds = ['accepted', 'started', 'exited']
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > kinds.length ||
      attemptId === expectedTask || typeof attemptId !== 'string' || attemptId.length !== 36 || !identifier.test(attemptId)) {
    throw new Error('Invalid saved event checkpoint')
  }
  const lines = typeof stdout === 'string' && stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  const hasAttempt = lines?.length === 4
  if (!lines || !(hasAttempt || lines.length === 3) || !lines.at(-1).startsWith('events=')) {
    throw new Error('Invalid recovery output')
  }
  if (hasAttempt ? lines[2] !== `attempt=${attemptId}` : cursor === kinds.length) {
    throw new Error('Unconfirmed recovery attempt')
  }
  const receipt = decodeLookupOutput(lines.slice(0, 2).join('\n'), requesterId)
  if (receipt.state !== 'exited' || receipt.taskId !== expectedTask) throw new Error('Unexpected recovered task')
  const events = JSON.parse(lines.at(-1).slice('events='.length))
  if (!Array.isArray(events) || events.length !== kinds.length - cursor ||
      !events.every((event, index) => event?.attempt === attemptId &&
        event.cursor === cursor + index + 1 && event.kind === kinds[cursor + index] &&
        (event.reason !== 'cooperative_stop' || (event.kind === 'exited' && receipt.exitCode === 125)))) {
    throw new Error('Inconsistent recovered event history')
  }
  return { receipt, events }
}
