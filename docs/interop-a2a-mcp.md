# A2A and MCP interoperability mapping

Status — draft for R1 qualification. These mappings and rejection rules are design requirements, not observed behavior. No A2A or MCP peer has been exercised yet. R1 implements the vectors in this document and records the observation that qualifies each one.

## Scope

[ADR 006](decisions/006-protocol-adapters.md) requires a mapping for peer capabilities, request IDs, terminal receipts and artifact references before an adapter is accepted. This document supplies that mapping for A2A and MCP and defines how an adapter rejects semantics it cannot carry.

Two adapters are in scope. The **A2A adapter** presents one Rovewire node as an A2A agent and calls remote A2A agents. The **MCP adapter** presents Rovewire capabilities as MCP tools and resources to an MCP host. Both adapters keep the Rovewire boundary unchanged: an authenticated peer identity, idempotent admission, a durable receipt, a verified artifact and a two-phase cancellation, as recorded in [ADR 003](decisions/003-execution-authority.md), [ADR 004](decisions/004-task-receipts.md) and [ADR 005](decisions/005-artifact-publication.md). Where a rule here repeats one of those decisions, the decision record is authoritative.

An adapter is not a second execution path. It translates an external request into one Rovewire exchange, or refuses the request. It never evaluates a grant itself, never starts work on behalf of an unreachable executor and never invents a receipt.

## Mapping classes

| Class | Meaning | Adapter obligation |
| --- | --- | --- |
| 1:1 | The external primitive carries the Rovewire semantic without a loss the receiver can observe. | Translate directly. |
| constrained | The external primitive carries part of the semantic; the remainder travels in a declared extension field. | Declare the extension field. Refuse the operation when the peer cannot return it. |
| unmapped | The external protocol has no primitive for the semantic. | Reject deterministically. Never approximate, emulate or infer the semantic. |

A constrained mapping is a defined mapping, not a lossy one in the accidental sense. The lost part is named, the field that carries it is named, and a conformance vector observes both. An unmapped semantic is never filled in by adapter behavior.

## Revision pinning

An adapter pins one revision per external protocol and publishes the set. It does not negotiate across revisions at operation time and does not translate an operation name from another revision.

| Protocol | Pinned revision for R1 | Rationale |
| --- | --- | --- |
| Rovewire | Hello revision `1`, feature vocabulary from [the shared vectors](../experiments/protocol-negotiation/vectors.json) | The only revision with two implementations agreeing on fixture outcomes. |
| A2A | `v1.0.x` abstract operations (`SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask`, `SubscribeToTask`) | `v1.0` renamed the operation set and the lifecycle enumeration; `v0.3` method names differ and cannot be translated silently. |
| MCP | `2026-07-28` | This revision removed protocol sessions, the initialization handshake and SSE resumability. An adapter written against an earlier revision assumes primitives that no longer exist. |

Protocol version and extension names are protocol facts, not Rovewire terms. The mappings below name the abstract operation; the transport spelling is a per-revision detail recorded in the fixtures. The pinned A2A revision enumerates interruption states with underscores, which is why the earlier hyphenated spelling must not be accepted as a synonym.

## Adapter positions

The adapter participates in two independent negotiations. Upstream it is a Rovewire peer: it exchanges a hello with required and optional features and applies the rejection rules of [the shared vectors](../experiments/protocol-negotiation/vectors.json). Downstream it publishes what it can carry, as an A2A Agent Card or an MCP server capability set.

The two negotiations join on one rule. An external request is admitted only when both sides admit it. The adapter must not advertise upstream a feature the downstream peer did not accept, and must not claim downstream a semantic the upstream peer cannot deliver. A feature that appeared in `optional` and is absent from the accepted list is absent for the whole exchange; an operation that needs it is rejected rather than performed without it.

## Rovewire to A2A

A2A models an agent call: a client sends a message, a server materializes a task, and the client reads, streams or cancels that task. The adapter owns the join between the A2A task and the Rovewire request.

| Rovewire concept | A2A primitive | Class | Rule |
| --- | --- | --- | --- |
| Request ID idempotency, scoped to the authenticated requester ([ADR 004](decisions/004-task-receipts.md)) | message correlation fields; the adapter's admission record for idempotency | constrained | A2A defines correlation, not idempotent admission. The adapter records the submission fingerprint and admits at most one execution per authenticated peer and Request ID. |
| Lookup by Request ID after a lost reply | `GetTask` | constrained | A2A addresses tasks only. The adapter mints the A2A Task ID from the Rovewire Request ID, so lookup and cancellation work before any Rovewire Task exists. A miss returns `request_missing` and creates nothing. |
| Task identity | `Task.id` | 1:1 | Equal to the canonical Request ID (lowercase UUID). A peer-supplied Task ID is never trusted. |
| Requester grouping | `Task.contextId` | constrained | The adapter derives the context from the authenticated peer, not from client input. Client-supplied contexts are ignored. |
| Attempt identity ([ADR 004](decisions/004-task-receipts.md)) | `Task.metadata` field `rovewire.attemptId` | constrained | A2A has no attempt. Attempts are read-only metadata; a client cannot select, fork or resume one. |
| `running` — live attempt without an exit status | state `working` | 1:1 | Elapsed time is not progress. The adapter must not synthesize events to keep the task looking alive. |
| Exit code zero | state `completed`, artifacts from the verified manifest | 1:1 | Artifacts appear only after digest and length verification. |
| Exit code in `[-2^31, 2^31-1]`, including a negative signal value | state `failed`, metadata `rovewire.exitCode` as a canonical decimal | constrained | A2A has no exit code and no signal. A negative value records signal death (`-9` in [the receipt fixtures](../experiments/authorization/lookup-receipts-v1.json)). The adapter never reformats or clamps the value; a receipt outside the canonical grammar is `receipt_malformed`. |
| `outcome_unknown` — abandoned attempt, indeterminate result | state `failed`, `rovewire.receiptState = "outcome_unknown"`, no `exitCode`, no artifacts | constrained | A2A lacks an indeterminate terminal state. The adapter terminates polling by reporting `failed`, flags the record, and publishes no artifact. A retry under the same Request ID returns the same record and starts nothing. |
| `dispatch_denied` — deterministic local refusal, zero starts | state `rejected` at creation | 1:1 | `rejected` is terminal at creation, which matches the refusal. The adapter must not use `auth_required`, which promises a resumable authentication path that Rovewire does not provide. |
| `not_found` — no record for the authenticated peer | `request_missing` | constrained | [ADR 004](decisions/004-task-receipts.md) does not treat a miss as evidence that a task will never arrive. The adapter creates no state and makes no admission decision. |
| Cursor-based event streaming | `SendStreamingMessage` and `SubscribeToTask` event streams | constrained | A2A events carry no cursor and cannot replay from an arbitrary position. The adapter attaches `rovewire.cursor` to each event and refuses a resume request whose cursor is outside the retained window instead of sending a partial history. |
| Early cancellation before a Rovewire Task exists | `CancelTask` on the Request ID | constrained | Only addressable because the Task ID equals the Request ID. The adapter persists the cancellation record before acknowledging it, and a delayed submission then starts nothing. |
| Cancellation delivered versus execution stopped | `CancelTask` returning a `Task` | constrained | Rovewire records delivery of a cancellation separately from confirmation that execution stopped. `canceled` is published only after the executor confirms the stop; until then the state stays `working` with `rovewire.cancelPending = true`. A completion that wins the race keeps the original receipt and artifacts. |
| Acceptance deadline bound into the submission | `rovewire.acceptanceDeadline` in message metadata, checked before forwarding | constrained | A2A has no deadline. An expired submission returns `deadline_expired` and starts nothing. A resubmission cannot extend a deadline already bound to a cancellation record. |
| Artifact manifest with length and SHA-256 | `Artifact` with URL parts and metadata `rovewire.digestSha256`, `rovewire.byteLength`, `rovewire.name` | constrained | A2A artifacts have no digest or length. The adapter publishes an artifact only after verifying both against the executor receipt and serves it from a content-addressed URL. An unverified artifact is `artifact_unverified` and absent from `Task.artifacts`. |
| Live updates to a disconnected requester | push notification configuration | constrained | A webhook delivery is a hint, not a receipt. The adapter fetches the task before acting and keeps the Rovewire record authoritative. |
| Capability advertisement | Agent Card skills and capability booleans | 1:1 | One skill per granted capability, and the advertised set equals the features the hello accepted. The adapter must not advertise a capability the local grant cannot serve. |
| Capability grant and membership ([ADR 003](decisions/003-execution-authority.md)) | Agent Card skills and authentication schemes | unmapped | A card advertises what a node offers, not whom it authorizes. The adapter still resolves the peer and evaluates the local grant at dispatch. No card entry confers execution rights. |
| Resumable mid-attempt input | `input_required` and `auth_required` interruption states | unmapped | Rovewire has no resumable input mid-attempt. The adapter must not emit either state for a Rovewire task, and must not convert one into a new submission. |
| Required and optional feature negotiation | Agent Card capability booleans; extension declarations where the pinned revision provides them | constrained | A2A publishes optional capabilities. The adapter marks its extension as required where the revision permits and otherwise enforces the requirement per operation, refusing any request whose peer did not declare it. |

## Rovewire to MCP

MCP models a call on a server primitive: a host invokes a tool or reads a resource, and the result is bound to that request. The adapter's central decision is that an MCP tool call carries Rovewire acceptance, not completion.

| Rovewire concept | MCP primitive | Class | Rule |
| --- | --- | --- | --- |
| Granted capability | one tool per capability, name equal to the capability string advertised upstream | constrained | The tool list is derived from the capability set that the hello accepted. A capability absent from the accepted list is absent from the tool list; its call is refused with `unsupported_feature`. |
| Admission and Task identity | `tools/call` result `structuredContent` with `requestId`, `taskId`, `receiptState` | constrained | A call returns once acceptance is persisted, matching a Rovewire acceptance reply. Completion is read through the receipt tool, not inferred from the call returning. |
| Request ID idempotency | `_meta` key `rovewire.requestId` | constrained | MCP has no idempotency semantics, and the pinned revision instructs a client to re-issue a lost request under a new request ID. The adapter maps every effectful call through its admission record and requires the key; a call without it is `idempotency_key_missing`. |
| Duplicate submission with a different fingerprint | the call result carrying the adapter's rejection record | constrained | The adapter refuses the second call and leaves the original record untouched. A repeat with an identical fingerprint returns the original record. |
| Receipt lookup | a lookup tool that takes `requestId` and returns the receipt record | constrained | MCP has no `GetTask`. The lookup tool is the only durable read path and replaces stream resumption. |
| `running` | acceptance record with `receiptState = "running"` | 1:1 | No progress value is claimed unless the executor produced a cursor. |
| Exit code in range | `isError = false`, `structuredContent.exitCode` as a canonical decimal | constrained | A completed execution is a successful call even when the program failed. Setting `isError` for a nonzero exit would report a transport-level tool failure and invite a retry. |
| `dispatch_denied` | `isError = true`, `receiptState = "dispatch_denied"`, no exit code | constrained | The call did not run. The record states the refusal and the start count remains zero. |
| `outcome_unknown` | `isError = true`, `receiptState = "outcome_unknown"`, `reconcileRequired = true` | constrained | The adapter must not report success, must not attach artifacts and must refuse an automatic retry under a new key until the executor reconciles. |
| Cursor-based events | `notifications/progress` with the client's progress token | constrained | Progress values are opaque and monotonic; the pinned revision removed SSE event IDs and `Last-Event-ID`, so a broken stream cannot be resumed. The adapter counts emitted cursors as the progress value and never claims gap-free delivery. |
| Cancellation, delivered and stopped | `notifications/cancelled` with the request ID and reason | constrained | Cancellation in MCP is best-effort and unacknowledged. The adapter forwards it, records pending delivery, and reports `cancelPending` on the receipt; it never reports `canceled` without executor confirmation. |
| Artifact manifest with SHA-256 | a resource at `rovewire://artifact/sha256/<hex>` | constrained | MCP resources expose no content digest, a read performs no verification, and the interface has no ranged read. The adapter registers a resource only after verifying the manifest, so a transfer is all-or-nothing on the MCP side. |
| Partial or resumed artifact transfer | none | unmapped | Ranged reads do not exist in the resource interface. Resumption stays on the Rovewire path; the adapter must not emulate it with repeated resource reads. |
| Acceptance deadline | `_meta` key `rovewire.acceptanceDeadline`, checked before forwarding | constrained | `deadline_expired` is returned without forwarding, and nothing starts. |
| Long-running task lifecycle | `io.modelcontextprotocol/tasks` extension (`tasks/get`, `tasks/update`, `tasks/cancel`) | constrained | The nearest analogue to a Rovewire task: handle-based, pollable, cancellable. It carries no attempt identity, no digest contract and no required-feature negotiation, and its status notifications are optional, so the receipt tool remains the durable read path whether or not the extension exists. |
| Required features | `server/discover` capability and extension lists | unmapped | MCP extensions are optional by construction, so no MCP client can express a requirement. The adapter carries the Rovewire required set itself and refuses an operation whose needed semantic the host cannot carry. |
| Protocol revision | per-request `protocolVersion` and `server/discover` | constrained | A version outside the published set is rejected with the protocol's own version error before any tool runs. The adapter does not fall back to an older revision. |

### Where the MCP model diverges

MCP is a stateless call interface in the pinned revision: no protocol session, no initialization handshake, no stream resumption, and a lost response means a lost request that the client must re-issue. A tool result is bound to the call that produced it.

Rovewire is a peer session with a durable record: acceptance is persisted before dispatch, the requester can look the request up by its own ID after a lost reply, events replay from a cursor, cancellation has a recorded delivery state distinct from its effect, and an indeterminate outcome survives a restart as `outcome_unknown`.

Three consequences follow, and each is a testable rule.

1. **The call result is the acceptance reply.** Holding an MCP call open until completion would tie a durable task to one request, and the pinned revision cannot resume that request. The adapter returns the admission record and exposes a lookup tool for the terminal state.
2. **The idempotency key replaces the session.** Because the protocol tells clients to re-issue with a new request ID, the adapter must derive the Rovewire Request ID from `rovewire.requestId` and nothing else. A retry is a replay only if the key is stable.
3. **Delivery is not effect.** A progress notification, a cancellation notification and a webhook delivery are all best-effort observations. None of them can establish a terminal receipt, which is why every read path terminates at the lookup tool.

## Rejection rules

Rejection is part of the contract. An adapter that cannot carry a semantic refuses the request, states which semantic was missing, and leaves the executor untouched: zero starts, no partial receipt, no artifact.

### Canonical codes

The first three codes are the existing negotiation outcomes from [the shared vectors](../experiments/protocol-negotiation/vectors.json) and are reused verbatim. The remaining codes extend the same lowercase vocabulary at the adapter boundary. The transport binding (JSON-RPC numeric code, gRPC status or MCP error shape) is pinned per revision in R1; the symbolic code is canonical and appears in every rejection.

| Code | Condition | Observable response |
| --- | --- | --- |
| `invalid_hello` | Malformed offer: missing or non-array feature list, empty feature name, duplicate or overlapping name, non-string revision, unpaired surrogate | The hello is rejected before capability evaluation. No exchange state is created. |
| `unsupported_revision` | The offered revision is not the pinned revision | Rejection names no features. No downgrade attempt follows. |
| `unsupported_feature` | A feature in `required` is absent from the supported set | The first missing feature in offer order is named. No work starts. |
| `feature_absent_at_operation` | The hello was accepted, the feature only appeared in `optional`, and this operation needs it | The operation is refused; earlier operations in the exchange are unaffected. |
| `idempotency_key_missing` | An effectful call arrives without a stable admission key | Refused before forwarding. Zero starts. |
| `request_conflict` | The same admission key carries a different submission fingerprint | Refused. The original record and its receipt are unchanged. |
| `request_missing` | No record exists for this authenticated peer and key | Refused. Nothing is created, and the refusal is not an admission decision. |
| `receipt_malformed` | A receipt falls outside the v1 grammar: uppercase UUID, leading zero, `+1`, `-0`, exponent, decimal, value outside the signed 32-bit range, or an unknown state word | The record is refused. The adapter never coerces it into a valid-looking state. |
| `deadline_expired` | The submission is past its bound acceptance deadline | Refused. Zero starts, including for a resubmission. |
| `artifact_unverified` | Digest or length missing, mismatched, or the bytes were altered | Not published, not registered, not attached to a task. Previously verified content stays reachable under its own digest. |
| `unrepresentable_state` | A peer requires a terminal state the adapter cannot substantiate | Refused. The task keeps its last confirmed state and the refusal is reported. |
| `peer_identity_unbound` | The caller resolves to no enrolled node identity | Refused before any lookup, so a guessed identifier reveals nothing. |
| `cancel_window_closed` | A cancellation arrives after the retention window for that request | Refused as a cancellation. The stored terminal receipt, if any, is still returned to an authorized lookup. |

### Negotiation rejection

The adapter applies the existing negotiation order exactly: well-formedness, then revision, then required features in offer order. Feature names compare by exact scalar sequence, case-sensitively; a canonically equivalent spelling does not satisfy a requirement, as [the unicode vectors](../experiments/protocol-negotiation/unicode-offers.json) record. Unsupported features in `optional` are omitted from the accepted list, and their absence is the only permitted omission. Omitting an unsupported `required` feature is never permitted.

An adapter adds its own features to the same namespace rather than negotiating them out of band. The proposed set is `receipt.replay`, `attempt.identity`, `artifact.digest.sha256`, `cancel.two_phase` and `deadline.acceptance`. Each is `required` in every hello whose exchange relies on it, so a peer that cannot provide the semantic fails the exchange instead of receiving a degraded one. Feature names must continue to satisfy the existing grammar; the adapter must not introduce a name that only it understands as an implicit default.

### Forbidden downgrades

1. Do not retry an exchange with a lower revision, or translate an operation name from another revision.
2. Do not treat an optional feature as available, claim it in the accepted list, or emulate it in the adapter.
3. Do not replace a missing semantic with a default: no skipped digest verification, no synthesized exit code, no inferred completion.
4. Do not turn a non-idempotent retry into a new execution by minting a fresh admission key.
5. Do not report a cancellation as stopped, or a running task as complete, without a receipt from the executor.
6. Do not publish or mutate a content-addressed artifact whose digest has not been verified.
7. Do not widen authority: an Agent Card skill or a listed MCP tool never replaces the grant evaluation at dispatch.
8. Do not answer a lookup miss with an invented record, and do not let a miss authorize a resubmission.

## R1 conformance vectors

Each row is one automated test. Precondition and input describe the fixture; the observation is the assertion. Vectors reuse the existing fixtures where possible: [the worker fixture](../experiments/authorization/test_single_use.py) already counts starts and races cancellation, [the relay fixture](../experiments/peer-connectivity/examples/relayed_grants.rs) recovers a receipt by Request ID, and [the receipt fixtures](../experiments/authorization/lookup-receipts-v1.json) fix the receipt grammar.

| ID | Axis | Precondition and input | Required observation |
| --- | --- | --- | --- |
| A2A-01 | Admission | `SendMessage` for `project.test` with a canonical Request ID, valid grant | One Task whose ID equals the Request ID, state `submitted`, one worker start |
| A2A-02 | Replay | Repeat A2A-01 with an identical fingerprint | Same Task and receipt, start count still one |
| A2A-03 | Conflict | Repeat with the same Request ID and a changed input digest | `request_conflict`, no new start, original record unchanged |
| A2A-04 | Lost reply | Drop the acceptance reply, then `GetTask` by Request ID | Original Task and terminal receipt recovered, one start |
| A2A-05 | Unknown key | `GetTask` for a Request ID never submitted | `request_missing`, Rovewire queue untouched |
| A2A-06 | Exit zero | Fixture exits 0 | `completed`; artifacts equal the verified manifest |
| A2A-07 | Exit nonzero | Fixture exits 17 | `failed`, `rovewire.exitCode = "17"` |
| A2A-08 | Signal death | Fixture killed by signal 9 | `failed`, `rovewire.exitCode = "-9"` |
| A2A-09 | Indeterminate | Worker stops after an external effect, before persisting the outcome | `failed` with `receiptState = "outcome_unknown"`, no exit code, no artifact; same-ID retry starts nothing |
| A2A-10 | Denied | Submit without a grant, or after revocation reaches the executor | `rejected`, zero starts, no `auth_required` state emitted |
| A2A-11 | Early cancel | `CancelTask` before the delayed submission arrives | Cancellation persisted first, later submission starts nothing, `canceled` only after executor confirmation |
| A2A-12 | Cancel race | Cancel while the fixture is running and completion wins | `cancelPending` while running, original terminal receipt and artifacts preserved at the end |
| A2A-13 | Deadline | Submit with an acceptance deadline already passed | `deadline_expired`, zero starts |
| A2A-14 | Artifact damage | Deliver a report whose final byte is altered | `artifact_unverified`, artifact absent from the Task, earlier verified content still readable |
| A2A-15 | Revision | Peer speaks the `v0.3` operation spelling against a `v1.0` adapter | `unsupported_revision`, no task materialized |
| A2A-16 | Required feature | Peer never declares the adapter's required extension | `unsupported_feature` naming the first missing feature, no task |
| MCP-01 | Tool admission | `tools/call` for `project.test` with `rovewire.requestId` | `structuredContent` carries the matching IDs and `receiptState = "running"`; one start |
| MCP-02 | Replay | Repeat MCP-01 with identical arguments and the same key | Identical `structuredContent`, start count still one |
| MCP-03 | Conflict | Repeat with the same key and different arguments | `request_conflict`, zero new starts |
| MCP-04 | Missing key | Effectful call without `rovewire.requestId` | `idempotency_key_missing`, refused before forwarding |
| MCP-05 | Tool success semantics | Fixture exits 17 | `isError = false` with `exitCode = "17"`, not reported as a tool failure |
| MCP-06 | Denied | Call without a grant | `isError = true` with `dispatch_denied`, zero starts |
| MCP-07 | Indeterminate | Same condition as A2A-09 | `isError = true` with `outcome_unknown` and `reconcileRequired = true` |
| MCP-08 | Retry after lost stream | Client re-issues after a broken response stream under the same key | Replay of the original execution, one start in total |
| MCP-09 | Lookup | Receipt tool called with the admission key | Stored receipt returned; a miss returns `request_missing` |
| MCP-10 | Cancellation | `notifications/cancelled` for an in-flight call | `cancelPending` reported, never `canceled` without executor confirmation |
| MCP-11 | Artifact registration | Read the content-addressed resource before verification completes | Resource not registered, read refused with `artifact_unverified` |
| MCP-12 | Revision | Client declares a protocol version outside the published set | Version rejection before any tool runs |
| MCP-13 | Requirement | Client needs digest verification the host surface cannot carry | `unsupported_feature`, no execution |
| NEG-01 | Required feature | Hello requires `artifact.digest.sha256`, adapter lacks it | `unsupported_feature` with that name, zero worker starts |
| NEG-02 | Optional omission | Hello offers an unknown feature only as `optional` | Accept with the feature absent from the accepted list; no operation uses it |
| NEG-03 | Deferred requirement | Hello accepted with the feature optional, then an operation needs it | `feature_absent_at_operation` for that operation only |

Two properties are assertions in their own right and belong in every row above. First, the recorded worker start count is measured outside the adapter, so a passing receipt cannot hide a duplicate execution. Second, no vector may pass by omitting an artifact check: a receipt without a verified artifact is an incomplete observation.

## Traceability

| Source | Mapped here | Vectors that qualify it |
| --- | --- | --- |
| [ADR 003](decisions/003-execution-authority.md) — grant evaluated at dispatch | Agent Card and tool listing never confer authority | A2A-10, MCP-06 |
| [ADR 004](decisions/004-task-receipts.md) — admission, lookup, attempts, cancellation phases | A2A task identity; MCP admission record and lookup tool | A2A-01 to A2A-13, MCP-01 to MCP-10 |
| [ADR 005](decisions/005-artifact-publication.md) — verified publication only | A2A artifact metadata; MCP content-addressed resource | A2A-14, MCP-11 |
| [ADR 006](decisions/006-protocol-adapters.md) — negotiation and adapter boundaries | Pinned revisions, feature set, rejection codes | A2A-15, A2A-16, MCP-12, MCP-13, NEG-01 to NEG-03 |
| [Receipt fixtures](../experiments/authorization/lookup-receipts-v1.json) | Receipt grammar and state vocabulary | A2A-07 to A2A-09, MCP-05 to MCP-07 |

The negotiation rows extend the existing shared vectors rather than restating them. Revision mismatch, unknown requirements, optional handling, duplicate names and malformed offers are already covered there; NEG-01 to NEG-03 add the adapter feature set and the deferred-requirement case.

## Open questions

1. **A2A extension declaration.** `v0.3` Agent Cards declared extensions with a `required` flag. Confirm whether the pinned `v1.0` revision keeps an equivalent declaration. Without one, the adapter must enforce requirements per operation, which turns every requirement into an `unsupported_feature` at call time instead of at discovery.
2. **Task ID reuse.** Minting the A2A Task ID from the Request ID is what makes early cancellation addressable. Confirm that no A2A client assumes task IDs are server-generated and unguessable, and that the adapter's peer scoping is sufficient isolation.
3. **MCP revision for the partner host.** The pinned revision removes sessions and stream resumption. Confirm the DSH Mobile host implements `server/discover` and per-request version negotiation before R1 pins it, or the adapter needs a compatibility path that the specification no longer describes.
4. **MCP tasks extension.** Decide whether an effectful call may rely on `io.modelcontextprotocol/tasks` at all, or whether the lookup tool alone must support every host. The extension is optional, so a host without it cannot cancel a task it does not poll.
5. **Indeterminate state in A2A.** Reporting `failed` for `outcome_unknown` terminates polling but conflates an unknown outcome with a failed one for a client that ignores metadata. Decide whether the adapter may instead hold the task non-terminal, and what that does to client timeouts.
6. **Attempt visibility.** The v1 receipt does not carry an Attempt ID, so `rovewire.attemptId` is only populated once [ADR 004](decisions/004-task-receipts.md)'s versioned records exist. Decide whether the mapping waits for that record or ships with the field absent.
7. **Error binding.** The adapter codes need a numeric or status binding per transport, and the A2A `v1.0` error taxonomy differs from `v0.3`. Confirm the binding before R1 fixtures encode it.
