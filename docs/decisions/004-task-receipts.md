# 004. Request identity, task acceptance and durable receipts

Status — proposed. The worker fixture covers lost replies, early cancellation and a crash after an external effect. Attempt identity, bounded replay and interoperable outcome reporting remain open.

## Decision

A requester generates a Request ID before transmission. The executor scopes that identifier to the authenticated requester and records the immutable submission fingerprint and assigned Task ID together. After a lost acceptance reply the requester can query by its original Request ID. The executor scopes this read-only lookup to the authenticated node. A miss leaves the execution queue untouched. The requester can also repeat its original submission. A matching fingerprint retrieves the original record. A different fingerprint signals a conflict. Assign a distinct Attempt ID to each actual execution.

Looking up only by Task ID would leave a requester unable to recover when the reply assigning that ID is lost. Starting another attempt on timeout could repeat an external effect. Persist acceptance before dispatch and preserve uncertainty when recovery cannot establish the outcome.

## Observed failure behavior

The [worker fixture](../../experiments/authorization/test_single_use.py) records cancellation before acceptance in the same database used to admit jobs. A later submission produces zero starts. If completion was recorded first, late cancellation returns the stored terminal receipt. After a child records its start and the worker exits before recording its status, a retry returns the same Task ID, an unknown exit code and one observed start.

The [relay experiment](../../experiments/peer-connectivity/examples/relayed_grants.rs) at `65de81b` ran two Linux endpoints on one host through a separate allowlisted public relay with direct transport disabled. The executor disconnected after persisting the receipt. On reconnect, a read-only lookup returned the original Task ID and exit code with one recorded process start. Key rotation was exercised through resubmission. A subsequent two-host run used the `serve-peer` and `query-peer` modes. A remote Linux requester connected to a Linux worker across a private relay on the requester’s host. After the forced disconnect, the requester recovered exit code zero by Request ID. The worker matched the complete receipt against the original and counted one process start. The same exchange at `38c4ccb` also ran with an Android API 35 x86_64 emulator as the requester, a Linux worker on the same physical host and a separate public relay. The Android shell probe recovered exit code zero and the worker matched the original receipt with one start. Physical-device and plugin-host execution remain open. A connection loss leaves the requester with its last confirmed observation until it can query again.

## Evidence required for acceptance

Define versioned Task, Attempt and Event records and compare their serialized receipts in independent implementations. Distinguish a live attempt with no exit status from an abandoned attempt with an indeterminate outcome. Exercise both cases across a restart. Record delivery of a cancellation separately from termination of the managed processes.

Bind the last acceptance deadline into the original request and its early cancellation. Exercise late and reordered delivery through the replay window, including clock skew, before pruning deduplication records. Require reconciliation before repeating an operation with an uncertain external effect.
