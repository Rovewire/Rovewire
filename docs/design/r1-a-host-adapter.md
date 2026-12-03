# R1-A P2D Host Adapter

## Attempt lifecycle

The Gateway admits an instruction on the Core worker. Core commits the Task,
the request fingerprint and the user input in a single transaction. An idle
Session also gets one running Attempt and one dispatch context. A busy Session
gets a queued Task without an Attempt. An identical submission returns the
current receipt and never dispatches again.

The Gateway reserves capacity on a separate, bounded executor thread before
admitting a new idle turn. A full executor mailbox returns `backpressure`
before writing that Task. Replays and busy admissions need no runner slot. The initial Native API call can await the terminal receipt
while Core serves other calls. Losing the client reply does not cancel the
Attempt. Replays return the current stored state, including while the initial
call is pending. The seven Native API request and response shapes stay fixed.

Node Core exposes three executor-side operations:

- Admit and return an optional dispatch context after commit.
- Append an event against that context under the current requester and workspace
  grant. The adapter uses a stable, positive decimal native position in
  `<attempt_id>/<sequence>`. Core verifies the binding, rechecks access before
  de-duplication and returns the original committed cursor on replay. Version 3
  Core stores record a projection fingerprint for new scoped receipts. A reused
  identity with a different projection conflicts. Older receipts retain their
  committed cursors.
- Finalize with `completed`, `failed`, `cancelled` or `outcome_unknown`. A durable
  terminal delivery commits the outcome, Task state, busy flag, log entries and
  ingress acknowledgement together. Its acknowledgement is the last cursor of
  that transaction. A late new event cannot reopen an Attempt.

The runner checks authorization before starting the host. Ingress checks it
again before every append or detail registration. Core can settle a lost
runner even after revocation. An executor error with an uncertain
outcome leaves the Attempt `outcome_unknown`. Opening a Core store adopts
orphaned running Attempts into that state exactly once. In both cases the
original Attempt remains closed.

## Projection and recovery

The adapter persists one outbound delivery per Attempt before sending it. It
replays the pending entry before reading the next native position and advances
its durable checkpoint only on a committed Core acknowledgement. A host-only
event consumes a native position and no Session cursor. Optional extensions
occupy a cursor as `host.event` using a versioned event name and
`optional: true`. The canonical projection uses existing event kinds.

Unknown events that carry required content produce an explicit `AdaptationGap`.
A native source marks host-specific required content when it constructs an
unknown event. The adapter also checks known top-level semantic keys.
The marker is stored in an existing `host.event` envelope with a versioned
Rovewire namespace so existing replicas can consume its cursor. The adapter
continues reading the host, then records `outcome_unknown` and reports the gap
through the first submission reply. A host terminal event cannot resolve the
missing content. Callers can inspect the Session Log for the persisted marker.

The generic tool summary is a bounded plain-text description of tool name and
status. Full arguments and results use a SHA-256 content address and the
authorized lazy detail path, capped at 1 MiB. A payload above that cap produces
an AdaptationGap. Detail reads leave the Session Log and execution history alone.

An adapter-only restart can resume against the active Core Attempt and its
durable native source. The owner reopens the same outbox after the old driver
stops. The outbox persists start intent before the host call so recovery can
handle a crash in that interval without a second start. A Core restart closes an
orphaned Attempt as `outcome_unknown`. A non-replayable host cannot recover a missing event through
this interface. The Fake Host keeps an independent start ledger and a durable
native fixture log so recovery can be tested without executing the host twice.
