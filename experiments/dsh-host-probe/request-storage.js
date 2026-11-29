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
