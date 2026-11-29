import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { decodeTaskRecordOutput } from '../../dsh-host-probe/lookup-receipt.js'

const [requesterId, requestId] = process.argv.slice(2)
const inputDigest = createHash('sha256')
  .update('{"capability":"project.test","grant":"one-test"}')
  .digest('hex')
const record = decodeTaskRecordOutput(readFileSync(0, 'utf8'), requesterId, { requestId, inputDigest })
console.log(JSON.stringify(record))
