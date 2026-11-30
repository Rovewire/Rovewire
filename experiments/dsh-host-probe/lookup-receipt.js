import { readPendingRequest, readTerminalReceipt, saveTerminalReceipt } from './request-storage.js'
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
      attemptId === expectedTask || !isTaskIdentifier(attemptId)) {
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
  if (receipt.taskId !== expectedTask) throw new Error('Unexpected recovered task')
  const events = JSON.parse(lines.at(-1).slice('events='.length))
  if (receipt.state === 'outcome_unknown') {
    // An empty suffix cannot identify its attempt without the worker's bound record.
    const histories = [
      ['accepted'], ['accepted', 'started'],
      ['accepted', 'outcome_unknown'], ['accepted', 'started', 'outcome_unknown'],
    ]
    const matches = hasAttempt && Array.isArray(events) && histories.some(history =>
      history.length === cursor + events.length && events.every((event, index) =>
        event?.attempt === attemptId && event.cursor === cursor + index + 1 &&
        event.kind === history[cursor + index] && !Object.hasOwn(event, 'reason')))
    if (!matches) throw new Error('Inconsistent uncertain event history')
    return { receipt, events }
  }
  if (receipt.state !== 'exited') throw new Error('Unexpected recovered task')
  if (!Array.isArray(events) || events.length !== kinds.length - cursor ||
      !events.every((event, index) => event?.attempt === attemptId &&
        event.cursor === cursor + index + 1 && event.kind === kinds[cursor + index] &&
        (event.reason !== 'cooperative_stop' || (event.kind === 'exited' && receipt.exitCode === 125)))) {
    throw new Error('Inconsistent recovered event history')
  }
  return { receipt, events }
}

function isTaskIdentifier(value) {
  return typeof value === 'string' && value.length === 36 && identifier.test(value)
}

function decodeTaskRecord(output, binding) {
  // Compare the original token before a rounded JSON number can match a receipt.
  // Only the top-level record participates in this check; extensions have their own schema.
  const noncanonicalVersions = new WeakSet()
  const noncanonicalExitCodes = new WeakSet()
  const record = JSON.parse(output, function (key, value, context) {
    if (key === 'version' && value === 1 && context?.source !== '1') noncanonicalVersions.add(this)
    if (key === 'exit_code' && typeof value === 'number' && context?.source !== String(value)) {
      noncanonicalExitCodes.add(this)
    }
    return value
  })
  if (record?.version !== 1 || noncanonicalVersions.has(record) || record.request !== binding.requestId ||
      record.submission_digest !== binding.inputDigest || !isTaskIdentifier(record.task) ||
      !(record.attempt === null || (isTaskIdentifier(record.attempt) && record.task !== record.attempt))) {
    throw new Error('Invalid task record binding')
  }
  if (record.state === 'exited') {
    if (noncanonicalExitCodes.has(record) || !Number.isInteger(record.exit_code) ||
        record.exit_code < -2147483648 || record.exit_code > 2147483647) {
      throw new Error('Invalid terminal task record')
    }
  } else if (!['running', 'dispatch_denied', 'outcome_unknown'].includes(record.state) ||
      Object.hasOwn(record, 'exit_code')) {
    throw new Error('Invalid task record state')
  }
  return record
}

// Decode the three lines emitted by lookup-task-record before exposing its result.
export function decodeTaskRecordOutput(stdout, requesterId, binding) {
  const lines = typeof stdout === 'string' && stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  if (!lines || lines.length !== 3 || !lines[2].startsWith('record=')) {
    throw new Error('Invalid task lookup output')
  }
  const receipt = decodeLookupOutput(lines.slice(0, 2).join('\n'), requesterId)
  const payload = lines[2].slice('record='.length)
  if (receipt.state === 'not_found' && payload === 'not_found') return receipt
  const record = decodeTaskRecord(payload, binding)
  if (record.task !== receipt.taskId || record.state !== receipt.state ||
      record.exit_code !== receipt.exitCode) {
    throw new Error('Task record differs from lookup receipt')
  }
  return record
}

export async function recoverBoundTaskRecord({ storage, lookupRecord, requesterId }, requestId) {
  const binding = await readPendingRequest(storage, requestId)
  if (!binding) return null
  const output = await lookupRecord({ requestId, workerId: binding.workerId })
  const record = decodeTaskRecordOutput(output, requesterId, binding)
  if (record.state === 'exited') await saveTerminalReceipt(storage, binding, requesterId, record)
  return record
}

export async function recoverOfflineTerminalReceipt({ storage, requesterId }, requestId) {
  const record = await readTerminalReceipt(storage, requestId, requesterId)
  if (!record) return null
  return decodeTaskRecord(JSON.stringify(record), { requestId, inputDigest: record.submission_digest })
}
