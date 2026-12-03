# R1-A Contract Supplement: Event Acknowledgement and Snapshot Watermark

Status: approved design supplement, fixed before Phase 2A implementation.
Extends docs/design/r1-a-session-design.md sections 4 and 5.

## 1. Event acknowledgement: pull-based bounded batches with explicit ack_cursor

The session event API is **pull-based**. There is no implicit "delivered =
saved" assumption anywhere in the Gateway or Core.

- `events_after(session_id, saved_cursor, max_entries) -> EventBatch` returns
  at most `max_entries` consecutive entries beginning at
  `saved_cursor + 1`, plus the `latest_cursor` watermark observed by the
  same consistent read. `saved_cursor = 0` means "nothing received yet".
- The requester's Persistent Replica appends the batch entries and advances
  its confirmed cursor in **one local transaction**. Only after that commit
  does it call `ack_cursor(session_id, cursor)`.
- `ack_cursor` is advisory bookkeeping for flow control and diagnostics. Core
  never treats an unacknowledged entry as safely saved, never prunes based on
  it, and never uses it to drive execution. Reconnect without any ack simply
  replays from the replica's durable cursor.
- Reconnection never re-executes a Task: replay is read-only over the
  Authoritative Session Log, and execution is driven exclusively by
  `submit_turn` idempotency records, not by event delivery state.
- Duplicate delivery is expected and harmless: entries are keyed by
  `(session_id, session_cursor)`, and the replica upserts or skips entries at
  or below its confirmed cursor, so re-delivered prefixes are idempotent.
- Bounds: `max_entries` is clamped server-side; the replica's write queue,
  the unacknowledged event window, and every transport buffer are bounded
  (R1-A defaults: batch cap 256 entries, one in-flight batch per session
  subscription). Live tailing in later phases is a repeated bounded pull, not
  an unbounded push.

## 2. snapshot_cursor consistency

`get_session_snapshot(session_id)` performs one consistent read (a single
SQLite read transaction) covering the Session metadata, the Task/Attempt
history, the retained log prefix, and the `snapshot_cursor` watermark.
`snapshot_cursor` is exactly the cursor of the newest log entry included in
that snapshot — the log watermark of the same consistent read, never a value
captured separately.

After installing a snapshot the replica sets its confirmed cursor to
`snapshot_cursor` and resumes with
`events_after(session_id, snapshot_cursor, max_entries)`:

- **No gaps**: every entry after the watermark is delivered by the incremental
  path, in cursor order.
- **No duplicates that matter**: if an implementation chooses to include the
  boundary entry in both paths, the replica recognizes it by
  `(session_id, session_cursor)` and skips it; the contract here is
  strictly-after, so overlap never occurs by construction.
- A snapshot installed over a corrupt or too-old replica replaces the local
  log view up to the watermark; entries past it always come from
  `events_after`.
