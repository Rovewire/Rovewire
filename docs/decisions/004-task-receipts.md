# 004. Request identity, task acceptance and durable receipts

Status — proposed. The worker fixture covers lost replies, early cancellation and a crash after an external effect. Attempt identity, restart recovery, the acceptance-deadline replay window, a fixed refusal order and a bounded retention policy have evidence. The live adapter reaches every state of the wire vocabulary.

## Decision

A requester generates a Request ID before transmission. The executor scopes that identifier to the authenticated requester and records the immutable submission fingerprint and assigned Task ID together. After a lost acceptance reply the requester can query by its original Request ID. The executor scopes this read-only lookup to the authenticated node. A miss leaves the execution queue untouched. The requester can also repeat its original submission. A matching fingerprint retrieves the original record. A different fingerprint signals a conflict. Assign a distinct Attempt ID to each actual execution.

Looking up only by Task ID would leave a requester unable to recover when the reply assigning that ID is lost. Starting another attempt on timeout could repeat an external effect. Persist acceptance before dispatch and preserve uncertainty when recovery cannot establish the outcome.

## Restart recovery

An attempt record carries the boot epoch of the worker that accepted it and a heartbeat once it starts. A restart mints a new epoch and supersedes the old one. An attempt owned by a superseded epoch, or one whose heartbeat is older than the lease interval, cannot be verified and moves to `outcome_unknown`. The transition is stored, so a second restart reaches the same state and a late start event cannot revive the attempt.

This separates two cases that a single unknown exit code merges: an attempt a current worker still owns and reports as `running`, and an orphaned attempt whose execution may or may not have had an effect. Terminal records, an exit code or a refused dispatch, are never reinterpreted by recovery. The [recovery fixture](../../experiments/authorization/attempt_journal.py) and its [tests](../../experiments/authorization/test_attempt_journal.py) exercise a live attempt and an orphan side by side, and read both back through a separate process.

The transition is journalled with a kind of its own, `outcome_unknown`, so replaying the event stream reaches the same indeterminate receipt as the stored attempt. It happens exactly once: afterwards the stored state no longer matches the recovery predicate, so a second restart adds no event.

The live adapter applies the same distinction without a restart. Acceptance records the boot epoch of the worker, and the epoch names that worker's process. A lookup reports `running` while the process exists and `outcome_unknown` once it is gone without an exit code, and a boot sweep adopts the departed attempts durably so the receipt and the journal agree.

The read-only task record a requesting peer recovers carries the same state, so a requester that lost the acceptance reply is not told that a live attempt is already indeterminate. The [cross-check](../../experiments/authorization/test_task_record_recovery.py) compares the record with the receipt across the live, orphaned and exited cases.

The versioned record draft in [task-attempt-event-v1.json](../schemas/task-attempt-event-v1.json) fixes the identifiers, the cursor, the deadlines, the state enumerations and the signed 32-bit exit-code bound. Its [tests](../../experiments/authorization/test_schema_draft.py) validate fixture examples and show that every canonical and invalid receipt in [lookup-receipts-v1.json](../../experiments/authorization/lookup-receipts-v1.json) parses or is refused under the published grammar.

## Observed failure behavior

The worker fixture records cancellation before acceptance in the same database used to admit jobs. A later submission produces zero starts. If completion was recorded first, late cancellation returns the stored terminal receipt. After a child records its start and the worker exits before recording its status, a retry returns the same Task ID, an unknown exit code and one observed start.

The relay experiment at `65de81b` ran two Linux endpoints on one host through a separate allowlisted public relay with direct transport disabled. The executor disconnected after persisting the receipt. On reconnect, a read-only lookup returned the original Task ID and exit code with one recorded process start. Key rotation was exercised through resubmission. A subsequent two-host run used the `serve-peer` and `query-peer` modes. A remote Linux requester connected to a Linux worker across a private relay on the requester's host. After the forced disconnect, the requester recovered exit code zero by Request ID. The worker matched the complete receipt against the original and counted one process start. The same exchange at `38c4ccb` also ran with an Android API 35 x86_64 emulator as the requester, a Linux worker on the same physical host and a separate public relay. The Android shell probe recovered exit code zero and the worker matched the original receipt with one start. Physical-device and plugin-host execution remain open. A connection loss leaves the requester with its last confirmed observation until it can query again.

## Acceptance deadline and replay

A cancellation binds the exact acceptance deadline carried by the request it refuses, and the deadline must fall inside the five-minute acceptance window measured at the worker. The [replay-window tests](../../experiments/authorization/test_replay_window.py) fix the boundaries: the last valid deadline is the window edge, one tick beyond it is an invalid deadline, a submission carrying the bound deadline is refused as cancelled, and one tick later is a conflict. The binding survives a restarted worker.

### Refusal precedence

A submission is answered by the first rule that applies:

1. A recorded acceptance answers a retry. The identical fingerprint returns the stored receipt and a different fingerprint is a conflict; a receipt outlives every window.
2. A request delivered at or after its own acceptance deadline is too late to judge on its merits, and is refused as an invalid deadline whether or not a cancellation record exists.
3. A cancellation bound to a different deadline is a conflict.
4. A cancellation bound to the same deadline refuses the request as cancelled.
5. A deadline beyond the forward window is an invalid deadline.
6. A grant that cannot admit the request denies it.

Lateness precedes the recorded cancellation, so the reason for a late delivery
no longer depends on how old the record is.

### Retention and pruning

A cancellation record is kept for one acceptance window past the deadline it
binds, published as `x-cancellation-retention-seconds` in the
[record draft](../schemas/task-attempt-event-v1.json). A bounded sweep deletes
at most 64 deadline-bound records whose deadline plus retention is older than
the decision clock. Records without a bound deadline are kept because nothing
proves them expired, and accepted receipts are never pruned. Pruning cannot
re-enable an expired request: the window check refuses a late delivery on its
own, so only a genuinely new request whose deadline lies inside the window can
reuse the identifier. The executor runs the sweep during its boot recovery.

## Interpreting a replayed exit

For the single-attempt worker, exit code 125 records a numeric outcome. A requester can report a cooperative stop only when the same attempt's `exited` event carries `cooperative_stop` and its receipt records code 125. An older receipt with the same code leaves the reason unknown.

The Rust requester validates the complete event history before selecting events after the saved cursor. The JavaScript DSH host probe checks the task, attempt and contiguous cursors against its saved checkpoint. At the terminal cursor it requires an explicit matching attempt header. An empty suffix supplies no additional evidence about why the task exited.

The [shared replay vectors](../../crates/protocol/fixtures/terminal-replay-v1.json) cover ordinary completion, a legacy exit, a confirmed stop and three inconsistent placements or outcomes for the stop reason.

## Remaining gaps

- An attempt that was accepted but never started is reported as `outcome_unknown` when its worker is lost. No external effect occurred, so this over-approximates uncertainty; the wire vocabulary has no queued token to express the narrower claim.
- The live adapter proves liveness with the process table of one host, which suits a local executor. Rendering a receipt on another host would need an explicit worker lease instead of a PID, and the fixture does not model that case.
