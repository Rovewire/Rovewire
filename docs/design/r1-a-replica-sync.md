# R1-A Replica synchronization contract, version 1

**Contract version 1.** P2C owns requester synchronization semantics and the shared conformance fixture. P2B supplies authenticated read-side operations through `SyncSource`. P2F uses `rovewire-replica` or implements this contract and runs the shared fixture. Any incompatible change to replay, Snapshot handoff, acknowledgement, or binding recovery requires a new contract version and fixtures.

This contract uses the [Agent Session v1 schema](../schemas/agent-session-event-v1.json) and the [acknowledgement and Snapshot supplement](r1-a-ack-snapshot-contract.md). Each Replica file is scoped to one authenticated requester/executor relationship. Share one live `Replica` handle for synchronization and use the same executor identity when reactivating bindings.

## Replay and acknowledgement

1. Read the durable confirmed cursor for the Session. Zero represents an empty log. Issue `events_after(session_id, confirmed_cursor, max)` with `max` clamped to `1..=256`. Ordinary reconnect uses this path.
2. The source provides an ascending, contiguous, strictly-after batch with the latest cursor observed at the same read cut. The latest cursor may exceed the last returned entry because of the batch limit. An empty reply has the requested cursor as its watermark.
3. A redelivered, contiguous prefix at or below the confirmed cursor is recognized by `(session_id, session_cursor)`. Compare it to the saved entry and skip it when equal. Reject conflicting content, repeats within a single batch, out-of-order entries, gaps, foreign Sessions, a missing or regressive watermark, and batches above the requested limit. Optional `host.event` entries occupy a cursor even when the UI omits their display. The v1 reader rejects unknown required event kinds.
4. Commit every new entry, its Task/Attempt projections, the last applied cursor, and an ACK-pending flag in a single SQLite transaction. The confirmed cursor is the last durably applied entry. The source watermark only tells the caller whether to pull again immediately.
5. After commit, call `ack_cursor(session_id, confirmed_cursor)` for a nonempty batch. A rejected or uncommitted batch does not generate a new ACK. Successful ACK clears the pending flag. If the call or its reply fails, the next pull retries the durable ACK before asking for the suffix. Source ACK is monotonic and accepts a repeat of the same cursor. It is advisory and has no execution or retention effect.

The SQLite store uses bundled SQLite, WAL, full synchronization, and an immediate write transaction. The schema version is stored in `user_version`. The reference handle permits one in-flight operation per Session and at most eight Sessions across sync and remote detail calls. Concurrent calls that cannot reserve capacity return `Busy`. SQLite writes execute synchronously with no internal write queue. A caller waiting for external I/O holds the Session slot without holding the database lock, so other Sessions can make progress. A caller schedules further bounded pulls as needed.

## Snapshot bootstrap and repair

At `cb03de1`, the only available Snapshot is the transitional full prefix, with at most 256 entries. `FullSnapshot` follows the existing v1 Snapshot schema. An adapter wrapping the baseline Core struct adds the schema discriminator defined there.

Use `recover_snapshot` for explicit bootstrap, a source `SnapshotRequired` reply, or a damaged log. Validate the Session identity, version, full contiguous prefix from cursor 1, watermark, and unique Task/Attempt identities. The reference also bounds Task and total Attempt rows to 256 each. Install the metadata, views, and log prefix in one transaction, and set the saved cursor to `snapshot_cursor`. Snapshot replacement can repair history at the same watermark. Reject a watermark older than the locally confirmed cursor. For a nonzero installed watermark, send its advisory ACK and then issue `events_after(session_id, snapshot_cursor, max)`. A failed ACK or first pull leaves the installed prefix available offline. A zero watermark starts the increment at zero.

The source is responsible for capturing metadata, views, log, and watermark consistently. The P2A Core reads those parts separately. The reference validates the response shape and cursors, and depends on P2H for consistent source reads under concurrent changes.

**P2H alignment pending.** The full-prefix path is limited to the baseline. When P2H lands its bounded resumable Snapshot API, use its page identity, resume and completion rules and extend the shared vectors. A partial Snapshot must leave the previously confirmed Replica readable and must never generate a Snapshot ACK. On successful completion, publish the Snapshot atomically and use the same ACK and strictly-after suffix rules above.

## Offline views and lazy detail

Persist metadata from the Session create/lookup result with `remember_session`, or obtain it through Snapshot recovery. A replay started before metadata is available can retain log entries and views. `session`, `sessions`, `log_after`, and `recovery_bindings` read local state. Log pages are ascending by cursor, and Task/Attempt views are ordered by ID. The Session busy flag advances from observed running attempts. Task terminal state comes from the canonical `task_state` event. In the P2A replay format, `user_input` carries an Attempt ID at admission, and a subsequent `attempt_state` supplies Attempt state.

`ToolCall::summary_text` returns text to display literally. A string summary is returned as text and a structured summary as compact JSON. A missing renderer for an ordinary tool does not prevent replay. The inline serialized summary limit is 1,024 UTF-8 bytes. Detail fetches are independent of replay. They do not change the cursor or create execution.

Resolve a `DetailRef` through the Session-scoped cache, then `get_detail` on cache miss. The bytes must match a lower-case SHA-256 pin from authenticated reference metadata or a SHA-256 digest advertised by the authenticated source. If both are present, they must agree. Verify before saving, and verify stored bytes again on read. The payload limit is 1 MiB. An unpinned opaque reference with a bytes-only reply cannot be verified. Core at `cb03de1` exposes a bytes-only read for its opaque references, so the caller supplies an independently obtained pin or the transport supplies the authoritative digest in its authenticated response. Hashing received bytes to create their own expected digest does not satisfy the contract.

A cache miss without a connection yields the display message `reconnect required`. Invalid or corrupted content yields an integrity error and leaves saved history browsable. Cache entries are keyed by Session ID, reference ID, and verified digest.

## Recovery bindings

Persist the original executor, Request ID, approved input digest, and known Session ID before sending. At reactivation enumerate `pending`, `running`, and `cancellation_pending` in a stable order. Recover status through authenticated lookup at the original executor under the original requester identity. Bind a verified running result to its Task and Attempt IDs. A late running observation may supply identities for a cancellation-pending binding while preserving the cancellation. A lookup miss alone leaves the binding open. Reconcile a terminal result or a provably unsent local withdrawal explicitly. A resolved binding retains its identity as a tombstone so a late retry cannot reopen it. The Replica performs no submission, cancellation delivery, or executor recovery.

## Shared conformance fixture

[replica-sync-v1.json](../../crates/replica/fixtures/replica-sync-v1.json) contains usable v1 wire objects and ordered operation vectors for other implementations:

| Fixture section | Expected behavior |
| --- | --- |
| `incremental` and `rejected_after_four` | Request the saved suffix, skip an equal redelivered prefix, reject malformed or conflicting batches, and ACK only committed progress. |
| `snapshot`, `suffix`, and `snapshot_then_suffix` | Install exactly the advertised cut and hand off to the suffix at the installed watermark. |
| `crash_before_commit` and `lost_ack` | Reopen with the last durable cut, suppress ACK after an uncommitted write, and retry an interrupted ACK before pulling more. |
| `offline` and `detail` | Read durable views and history without the source, display an unknown tool summary literally, and reject tampered detail. |
| `recovery` | Preserve all three binding states and original request identity across a reopen. |

Cursor lists under `delivered` and `resume_batch` select entries by `session_cursor` from `snapshot.log` followed by `suffix`. The rejection vectors optionally replace a field on the first selected entry. Trace items `events:<after>:<max>`, `ack:<cursor>` and `snapshot` record ordered source calls for this fixture's Session. The Rust tests execute the vectors against the public API and use a subprocess that exits after staging the real event/cursor transaction but before committing it.
