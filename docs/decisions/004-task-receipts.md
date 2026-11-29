# 004. Request identity, task acceptance and durable receipts

Status — proposed. The worker fixture covers lost replies, early cancellation and a crash after an external effect. Attempt identity, restart recovery and the acceptance-deadline replay window have bounded evidence. The wire vocabulary does not yet represent every state the journal records.

## Decision

A requester generates a Request ID before transmission. The executor scopes that identifier to the authenticated requester and records the immutable submission fingerprint and assigned Task ID together. After a lost acceptance reply the requester can query by its original Request ID. The executor scopes this read-only lookup to the authenticated node. A miss leaves the execution queue untouched. The requester can also repeat its original submission. A matching fingerprint retrieves the original record. A different fingerprint signals a conflict. Assign a distinct Attempt ID to each actual execution.

Looking up only by Task ID would leave a requester unable to recover when the reply assigning that ID is lost. Starting another attempt on timeout could repeat an external effect. Persist acceptance before dispatch and preserve uncertainty when recovery cannot establish the outcome.

## Restart recovery

An attempt record carries the boot epoch of the worker that accepted it and a heartbeat once it starts. A restart mints a new epoch and supersedes the old one. An attempt owned by a superseded epoch, or one whose heartbeat is older than the lease interval, cannot be verified and moves to `outcome_unknown`. The transition is stored, so a second restart reaches the same state and a late start event cannot revive the attempt.

This separates two cases that a single unknown exit code merges: an attempt a current worker still owns and reports as `running`, and an orphaned attempt whose execution may or may not have had an effect. Terminal records, an exit code or a refused dispatch, are never reinterpreted by recovery. The [recovery fixture](../../experiments/authorization/attempt_journal.py) and its [tests](../../experiments/authorization/test_attempt_journal.py) exercise a live attempt and an orphan side by side, and read both back through a separate process.

The versioned record draft in [task-attempt-event-v1.json](../schemas/task-attempt-event-v1.json) fixes the identifiers, the cursor, the deadlines, the state enumerations and the signed 32-bit exit-code bound. Its [tests](../../experiments/authorization/test_schema_draft.py) validate fixture examples and show that every canonical and invalid receipt in [lookup-receipts-v1.json](../../experiments/authorization/lookup-receipts-v1.json) parses or is refused under the published grammar.

## Observed failure behavior

The worker fixture records cancellation before acceptance in the same database used to admit jobs. A later submission produces zero starts. If completion was recorded first, late cancellation returns the stored terminal receipt. After a child records its start and the worker exits before recording its status, a retry returns the same Task ID, an unknown exit code and one observed start.

The relay experiment at `65de81b` ran two Linux endpoints on one host through a separate allowlisted public relay with direct transport disabled. The executor disconnected after persisting the receipt. On reconnect, a read-only lookup returned the original Task ID and exit code with one recorded process start. Key rotation was exercised through resubmission. A subsequent two-host run used the `serve-peer` and `query-peer` modes. A remote Linux requester connected to a Linux worker across a private relay on the requester's host. After the forced disconnect, the requester recovered exit code zero by Request ID. The worker matched the complete receipt against the original and counted one process start. The same exchange at `38c4ccb` also ran with an Android API 35 x86_64 emulator as the requester, a Linux worker on the same physical host and a separate public relay. The Android shell probe recovered exit code zero and the worker matched the original receipt with one start. Physical-device and plugin-host execution remain open. A connection loss leaves the requester with its last confirmed observation until it can query again.

## Acceptance deadline and replay

A cancellation binds the exact acceptance deadline carried by the request it refuses, and the deadline must fall inside the five-minute acceptance window measured at the worker. The [replay-window tests](../../experiments/authorization/test_replay_window.py) fix the boundaries: the last valid deadline is the window edge, one tick beyond it is an invalid deadline, a submission carrying the bound deadline is refused as cancelled, one tick later is a conflict, and at the deadline itself the request is too late to submit unless a cancellation record answers first. The binding survives a restarted worker and a late delivery after the window still refuses the request.

## Remaining gaps

- The live worker renders every attempt without an exit code as `outcome_unknown`, so the canonical `running` receipt is unreachable there even while the process is demonstrably running. The recovery fixture reports `running`, but the earlier fixture must change before the two agree.
- The event journal has no kind for the transition into `outcome_unknown`. A consumer replaying events cannot observe the recovery decision, so the state and the journal disagree.
- An attempt that was accepted but never started is reported as `outcome_unknown` when its worker is lost. No external effect occurred, so this over-approximates uncertainty; the wire vocabulary has no queued token to express the narrower claim.
- Nothing prunes cancellation records. A Request ID stays refused long after its window, and a requester that legitimately reuses the identifier cannot obtain a new task. A pruning rule, and the reconciliation it requires, is missing.
- A recorded cancellation is answered before deadline validity, so a request past its own deadline is reported as cancelled rather than too late. That ordering is convenient for deduplication but hides why the request was refused.
