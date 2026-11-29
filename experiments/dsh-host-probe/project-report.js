import { createHash } from 'node:crypto'
import { recoverOfflineTerminalReceipt } from './lookup-receipt.js'

// The caller retrieves the manifest over the authenticated worker connection.
// The display receives only the fields defined by the project.test fixture.
export async function readVerifiedProjectReport({ storage, requesterId }, requestId, manifest, bytes) {
  const receipt = await recoverOfflineTerminalReceipt({ storage, requesterId }, requestId)
  if (!receipt) throw new Error('No confirmed task receipt')
  const artifact = manifest?.artifact
  if (manifest?.task !== receipt.task || manifest.attempt !== receipt.attempt ||
      manifest.exit_code !== receipt.exit_code || artifact?.name !== 'report.json') {
    throw new Error('Report does not match the confirmed task receipt')
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 4 * 1024 * 1024 ||
      artifact.size !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) {
    throw new Error('Report content failed verification')
  }
  const report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  // Earlier successful fixture reports omitted the exit code.
  const exitCode = Object.hasOwn(report, 'exit_code') ? report.exit_code : 0
  if (report.task !== receipt.task || report.attempt !== receipt.attempt ||
      report.capability !== 'project.test' || exitCode !== receipt.exit_code) {
    throw new Error('Report content differs from the confirmed execution')
  }
  return { task: receipt.task, attempt: receipt.attempt, capability: 'project.test', exitCode }
}
