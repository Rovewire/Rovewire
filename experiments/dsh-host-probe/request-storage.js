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

export async function readPendingRequest(storage, requestId) {
  if (!matches(requestIdPattern, requestId)) throw new Error('Invalid request ID')
  const unit = await storage.backend.get('json').kv.open(descriptor)
  try {
    const record = (await unit.loadAll()).tables.requests[requestId]
    if (record === undefined) return null
    if (record?.requestId !== requestId || record.state !== 'pending' ||
        !matches(digestPattern, record.workerId) || !matches(digestPattern, record.inputDigest)) {
      throw new Error('Incomplete pending request binding')
    }
    return { requestId, workerId: record.workerId, inputDigest: record.inputDigest }
  } finally {
    await unit.close()
  }
}
