const descriptor = {
  name: 'rovewire_host_probe',
  version: 1,
  tables: ['requests'],
  hasGlobal: false,
}

const requestIdPattern = /^[a-f0-9]{32}$/
const digestPattern = /^[a-f0-9]{64}$/

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value)
}

function pendingBinding(requestId, record) {
  if (record === undefined) return null
  if (record?.requestId !== requestId || record.state !== 'pending' ||
      !matches(digestPattern, record.workerId) || !matches(digestPattern, record.inputDigest)) {
    throw new Error('Incomplete pending request binding')
  }
  return { requestId, workerId: record.workerId, inputDigest: record.inputDigest }
}

// Legacy storage probes have no worker binding and cannot be reopened.
export function listPendingRequests(storage) {
  return withStorageTurn(() => loadHistory(storage))
}

async function loadHistory(storage) {
  const unit = await storage.backend.get('json').kv.open(descriptor)
  try {
    const { tables } = await unit.loadAll()
    const history = []
    for (const [requestId, record] of Object.entries(tables.requests)) {
      if (!matches(requestIdPattern, requestId)) throw new Error('Invalid stored request ID')
      if (record?.requestId === requestId && record.state === 'pending' &&
          record.workerId === undefined && record.inputDigest === undefined) continue
      history.push(pendingBinding(requestId, record))
    }
    return history
  } finally {
    await unit.close()
  }
}

export function readPendingRequest(storage, requestId) {
  return withStorageTurn(() => loadPendingRequest(storage, requestId))
}

async function loadPendingRequest(storage, requestId) {
  if (!matches(requestIdPattern, requestId)) throw new Error('Invalid request ID')
  const unit = await storage.backend.get('json').kv.open(descriptor)
  try {
    const record = (await unit.loadAll()).tables.requests[requestId]
    return pendingBinding(requestId, record)
  } finally {
    await unit.close()
  }
}

// Reload the binding under the storage turn after the peer lookup completes.
export function saveTerminalReceipt(storage, binding, requesterId, receipt) {
  return withStorageTurn(async () => {
    const unit = await storage.backend.get('json').kv.open(descriptor)
    try {
      const { requestId } = binding
      const record = (await unit.loadAll()).tables.requests[requestId]
      const current = pendingBinding(requestId, record)
      if (!current || current.workerId !== binding.workerId || current.inputDigest !== binding.inputDigest) {
        throw new Error('Task binding changed during lookup')
      }
      const confirmed = { ...current, requesterId, task: receipt.task, attempt: receipt.attempt, exitCode: receipt.exit_code }
      if (record.confirmed !== undefined) {
        if (!Object.keys(confirmed).every(key => record.confirmed?.[key] === confirmed[key])) {
          throw new Error('Conflicting terminal receipt')
        }
        return
      }
      await unit.putRecord('requests', requestId, { ...record, confirmed })
    } finally {
      await unit.close()
    }
  })
}

export function readTerminalReceipt(storage, requestId, requesterId) {
  return withStorageTurn(async () => {
    if (!matches(requestIdPattern, requestId) || !matches(digestPattern, requesterId)) {
      throw new Error('Invalid receipt lookup identity')
    }
    const unit = await storage.backend.get('json').kv.open(descriptor)
    try {
      const record = (await unit.loadAll()).tables.requests[requestId]
      const binding = pendingBinding(requestId, record)
      if (!binding || record.confirmed?.requesterId !== requesterId) return null
      if (!Object.keys(binding).every(key => record.confirmed[key] === binding[key])) {
        throw new Error('Stored terminal receipt binding mismatch')
      }
      const { task, attempt, exitCode } = record.confirmed
      return { version: 1, request: requestId, submission_digest: binding.inputDigest,
        task, attempt, state: 'exited', exit_code: exitCode }
    } finally {
      await unit.close()
    }
  })
}

// The host KV API separates lookup and write. Order binding checks and mutations
// within this plugin instance so competing approvals cannot replace a binding.
let storageTail = Promise.resolve()

function withStorageTurn(access) {
  const result = storageTail.then(access)
  storageTail = result.catch(() => {})
  return result
}

export function probeRequestStorage(storage, { operation, requestId, workerId, inputDigest }) {
  return withStorageTurn(() => accessRequest(storage, operation, requestId, workerId, inputDigest))
}

async function accessRequest(storage, operation, requestId, workerId, inputDigest) {
  if (!['write', 'read', 'remove'].includes(operation) || !matches(requestIdPattern, requestId)) {
    throw new Error('Expected a storage probe operation and a 128-bit request ID')
  }
  const bound = workerId !== undefined || inputDigest !== undefined
  if (bound && ![workerId, inputDigest].every(value =>
    matches(digestPattern, value))) {
    throw new Error('Expected both a worker identity and an approved input digest')
  }
  const unit = await storage.backend.get('json').kv.open(descriptor)
  try {
    const existing = (await unit.loadAll()).tables.requests[requestId]
    if (existing !== undefined && (existing?.requestId !== requestId || existing.state !== 'pending')) {
      throw new Error('Stored record does not identify this pending request')
    }
    if (existing !== undefined &&
        (existing.workerId !== workerId || existing.inputDigest !== inputDigest)) {
      throw new Error('Pending request already belongs to a different worker or input')
    }
    if (operation === 'write') {
      if (existing === undefined) {
        const record = { requestId, state: 'pending' }
        if (bound) Object.assign(record, { workerId, inputDigest })
        await unit.putRecord('requests', requestId, record)
      }
    } else if (operation === 'remove') {
      await unit.deleteRecord('requests', requestId)
    }
    const { tables } = await unit.loadAll()
    const stored = tables.requests[requestId]
    if (operation === 'remove' ? stored !== undefined :
      stored?.requestId !== requestId || stored?.state !== 'pending' ||
      stored.workerId !== workerId || stored.inputDigest !== inputDigest) {
      throw new Error('Host request storage did not match the expected record')
    }
  } finally {
    await unit.close()
  }
}
