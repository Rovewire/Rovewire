# Host Session revision 3

## Negotiation and deployment

The transport Hello stays at revision 1. Require `host_session_v1_r3` in both directions. The sole session method is `host_exchange` with numeric revision 3. Authenticate the local installation before discovery. Keep lifecycle negotiation separate. A deployment must change both peers, their adapters and the workbench together. Stop previous writers and keep their pending ledgers offline. Never replay an old write into another store.

Start from the [operation table](../schemas/host-session-r3/operations.json) and [records](../schemas/host-session-r3/types.json). The table lists target requirements, not release qualifications. A value of 1 requires support, S requires a registered native service, V and E need separate native qualification, and 0 disables that direction. The [request](../schemas/host-session-r3-request.schema.json) and [reply](../schemas/host-session-r3-response.schema.json) schemas are standalone. Run schema.py and fixtures.py after changing records. Run verify.py to compare generated and tracked schemas, source digests and reachable edge counts. Use --require-r3-core with --paired-logs for execution evidence. --require-complete also blocks on deferred operations and unresolved field dispositions.

## Authority and routing

The authenticated installation reference selects a connector. Features come from its manifest, workspace policy and current runtime. Configure additional loopback installations under session_hosts keyed by reference. Each entry supplies address, token_file, workspaces and creation_grants. The two grant maps associate workspace identifiers with authorized endpoint identifiers. Control grants in ROVEWIRE_R3_CONTROL_GRANTS are a JSON array of records containing peer, host, workspace and operations. Disable unsupported operations before dispatch. A display name never grants a permission.

Use host.describe first. Inspect failures even when hosts is nonempty. Select a catalog entry by its scoped handle. Bind with the workspace, mode and installation profile_epoch. Use the resulting session_id and binding_id together. Refresh state on capability changes. The controls object and occupancy determine available actions. Browsing or reading the pending summary never claims a question. Only an authorized user action can claim, answer, stop or release a writer.

Managed activity and cooling describe execution owned by this instance. Release is possible only after work, interactions and queues settle. A successful handoff requires process exit evidence. External locks are read-only. Unknown occupancy permits explicit revalidation. Never infer an interruption from a cold read. Detached idle still requires continuation authority.

## Forking and lineage

`session.fork_latest` forks the source session at its last completed turn. Its target is `{session_id, binding_id}`, its body is empty, and `if_match` carries only `profile_epoch`. A successful result contains the Open fields plus the required `parent_session_id`. The host advertises availability with the `session.fork_latest` manifest feature.

A fork excludes any in-progress turn and does not require the caller to choose an anchor. It is an ordinary fork, not an attached or auxiliary thread, and it leaves the source session and its history unchanged. It does not acquire the source writer lock: a fork remains available while the source session is `external_locked` by another application.

`Entry` and `State` may carry `forked_from: {title, native_id?}` for a forked session. `title` is a display title of the source session and `native_id` is the optional native identifier of that source. Later catalog and state reads retain the same origin.

## Recovery and flow control

Reserve a request identity and intent fingerprint before admission. For a lost response query the original request ID. Accepted, queued and completed represent different effects. An ambiguous result prohibits automatic replay. Match attempts and turns before accepting cancellation evidence. Treat model, reasoning and permission requests as pending until verified. Never log native credentials, raw approvals or private transcripts.

A history page is a recent window. Stage full snapshots by generation. Apply contiguous deltas and acknowledge only a durable prefix. On resync_required withdraw the old generation, discard late responses and reload history, state and live baseline. The baseline covers through its after index. An expired ring or changed epoch requires a new baseline. A live frame is never a durable event.

Limits are defined in the [manifest schema](../schemas/host-session-r3/manifest.schema.json). The lower bound across layers wins. A live turn retains at most 512 KiB of blocks and 1 MiB of frames. Tool parameters and output each have separate 32 KiB limits. Truncation must be visible. Settlement releases the window regardless of subscribers. File transfers retain independent ownership, digest, offset and per-session grants.

## Message attachments

Before uploading, check the bound manifest's content, writable resource operations, allowed kinds and submit mode. Each attachment is limited to the smaller of `limits.transfer_bytes` and 8 MiB. Count every non-text part, including repeated references. A message may contain up to eight attachments totaling at most 16 MiB before base64 encoding. Preserve the draft if the selection exceeds these limits.

The Gateway verifies resource ownership, digest, type and image decoding before reserving a submission. PNG, JPEG, GIF and WebP images are limited to 4096 pixels per side. The framed route delivers images by unique part ID within its 24 MiB local frame. Executor attachments require start mode and follow the initial text, with images before files. Two attachment batches can be prepared or dispatched concurrently per Gateway. Additional batches receive retryable backpressure without admission. Plain text does not consume a media slot. Look up a lost receipt by the original request ID.
