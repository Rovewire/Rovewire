# A2A and MCP interoperability mapping

Status — draft for R1 qualification. The [A2A task read](#reading-an-assigned-task) and [MCP receipt lookup](#read-only-receipt-interoperability) have local client checks. The remaining mappings describe requirements until their vectors have recorded observations.

## Scope

[ADR 006](decisions/006-protocol-adapters.md) requires a mapping for peer capabilities, request IDs, terminal receipts and artifact references before an adapter is accepted. This document supplies that mapping for A2A and MCP and defines how an adapter rejects semantics it cannot carry.

Two adapters are in scope. The **A2A adapter** presents one Rovewire node as an A2A agent and calls remote A2A agents. The **MCP adapter** presents Rovewire capabilities as MCP tools and resources to an MCP host. Both adapters keep the Rovewire boundary unchanged: an authenticated peer identity, idempotent admission, a durable receipt, a verified artifact and a two-phase cancellation, as recorded in [ADR 003](decisions/003-execution-authority.md), [ADR 004](decisions/004-task-receipts.md) and [ADR 005](decisions/005-artifact-publication.md). Where a rule here repeats one of those decisions, the decision record is authoritative.

An adapter is not a second execution path. It translates an external request into one Rovewire exchange, or refuses the request. It never evaluates a grant itself, never starts work on behalf of an unreachable executor and never invents a receipt.

## Native path and external adapters

The native Core/Gateway API is Rovewire's first-class path. Rovewire's own unified client and the first-class host plugins — Pi Agent and DeepSeek Harness / DSH Mobile — speak it directly, and it carries the full Rovewire semantic: authenticated peer identity, idempotent admission, a durable receipt, cursor-addressed events, two-phase cancellation and verified artifacts. No external protocol primitive sits between a first-class host and the Gateway.

MCP and A2A are parallel, optional adapters. They exist so that ecosystems with their own clients can reach a Rovewire node and so that Rovewire can call their agents. They are not the native path, they are not a requirement on any native host, and they never force Core or a native host to degrade a semantic to fit an MCP session, a synchronous call result or an A2A task lifecycle. A node that offers only the native path is a complete node; a node that publishes the adapters adds two external surfaces over the same boundary.

The dependency runs one way. An adapter translates an external request into a native exchange and applies the rejection rules below. The native path never translates itself into an external protocol, and a native operation does not depend on an adapter being present.

## Result delivery on the native path

The native path separates execution from delivery, and delivery is deterministic:

- **Downstream dispatch.** The Gateway delivers an authorized request into the target host or runner.
- **Upstream delivery ingress.** A host plugin or runtime lifecycle hook intercepts a host event that terminates the unit of work — turn completion, process exit, error or cancellation — and pushes the Request ID, the outcome and the payload or artifact reference to the local Gateway Delivery Ingress.
- **Core durability.** The Gateway and Core persist the receipt, deduplicate by Request ID, verify and publish artifacts, and retry across disconnected transports. If the host dies before its hook fires, the attempt is marked `outcome_unknown` for deterministic reconciliation instead of being reported as complete.

Task completion delivery must not rely on an LLM-initiated MCP tool call. A model-mediated report is probabilistic: the call may be omitted, the Request ID may be lost after context compaction, tokens are spent producing it, and the process may die before any call executes. An adapter may offer a lookup tool to an external client, but that tool reads the receipt the ingress already persisted; it is never how a native worker reports its result.

An intercepting plugin forwards only sessions or turns bound to an active Gateway-dispatched Request ID. Unrelated host conversations are not captured, and that binding is the whitelist that makes interception acceptable.

## Mapping classes

| Class | Meaning | Adapter obligation |
| --- | --- | --- |
| 1:1 | The external primitive carries the Rovewire semantic without a loss the receiver can observe. | Translate directly. |
| constrained | The external primitive carries part of the semantic; the remainder travels in a declared extension field. | Declare the extension field. Refuse the operation when the peer cannot return it. |
| unmapped | The external protocol has no primitive for the semantic. | Reject deterministically. Never approximate, emulate or infer the semantic. |

A constrained mapping is a defined mapping, not a lossy one in the accidental sense. The lost part is named, the field that carries it is named, and a conformance vector observes both. An unmapped semantic is never filled in by adapter behavior.

## Revision pinning

An adapter pins one revision per external protocol and publishes the set. It does not negotiate across revisions at operation time and does not translate an operation name from another revision. The table separates the protocol shape this mapping depends on from the pin R1 freezes.

| Protocol | Target baseline | Pin status |
| --- | --- | --- |
| Rovewire | Hello revision `1`, feature vocabulary from [the shared vectors](../crates/protocol/fixtures/vectors.json) | Pinned. The only revision with two implementations agreeing on fixture outcomes. |
| A2A | `v1.0` abstract operations (`SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask`, `SubscribeToTask`) | Target baseline, frozen at R1 against the published specification. If the published line still spells operations the `v0.3` way, the vector pins `v0.3` rather than assuming renamed operations. |
| MCP | The stateless call line: no protocol session, no initialization handshake, no SSE resumability | Target baseline, frozen at R1. The revision identifier is copied verbatim from the published specification and stored with the conformance vectors. |

An external revision identifier records what R1 qualified; it is not a prediction. This document therefore does not assert a specification date that has not been published and exercised, and the exact identifier joins the table when the adapter is frozen, together with the fixture run that qualifies it. What is asserted here is the protocol shape the mapping depends on: the MCP line is stateless, and the A2A line enumerates interruption states with underscores, so the earlier hyphenated spelling must not be accepted as a synonym. Protocol version and extension names are protocol facts, not Rovewire terms; the mappings below name the abstract operation and leave the transport spelling to the fixtures.

## Adapter positions

The adapter participates in two independent negotiations. Upstream it is a Rovewire peer: it exchanges a hello with required and optional features and applies the rejection rules of [the shared vectors](../crates/protocol/fixtures/vectors.json). Downstream it publishes what it can carry, as an A2A Agent Card or an MCP server capability set.

The two negotiations join on one rule. An external request is admitted only when both sides admit it. The adapter must not advertise upstream a feature the downstream peer did not accept, and must not claim downstream a semantic the upstream peer cannot deliver. A feature that appeared in `optional` and is absent from the accepted list is absent for the whole exchange; an operation that needs it is rejected rather than performed without it.

## Rovewire to A2A

A2A models an agent call: a client sends a message, a server materializes a task, and the client reads, streams or cancels that task. The adapter owns the join between the A2A task and the Rovewire request.

| Rovewire concept | A2A primitive | Class | Rule |
| --- | --- | --- | --- |
| Request ID idempotency, scoped to the authenticated requester ([ADR 004](decisions/004-task-receipts.md)) | message correlation fields; the adapter's admission record for idempotency | constrained | A2A defines correlation, not idempotent admission. The adapter records the submission fingerprint and admits at most one execution per authenticated peer and Request ID. |
| Lookup by Request ID after a lost reply | [Request lookup v1](#request-lookup-v1), then `GetTask` | constrained | Resolve the original Request ID within the authenticated peer's scope. Return the persisted A2A Task ID on a hit. A miss returns `request_missing` and creates nothing. |
| Task identity | `Task.id` | constrained | The A2A server assigns the task identifier. Persist its mapping to the peer and Request ID before acknowledging acceptance or dispatching work. Enforce peer scope on later task reads and cancellation. |
| Requester grouping | `Task.contextId` | constrained | The adapter derives the context from the authenticated peer, not from client input. Client-supplied contexts are ignored. |
| Attempt identity ([ADR 004](decisions/004-task-receipts.md)) | `Task.metadata` field `rovewire.attemptId` | constrained | A2A has no attempt. The value is read from `Attempt.attempt_id` in the v1 record set (`x-record-version: 1`, the Task, Attempt, Receipt and Event records at `docs/schemas/task-attempt-event-v1.json`). Attempts stay read-only metadata; a client cannot select, fork or resume one. |
| `running` — live attempt without an exit status | state `working` | 1:1 | Elapsed time is not progress. The adapter must not synthesize events to keep the task looking alive. |
| Exit code zero | state `completed`, artifacts from the verified manifest | 1:1 | Artifacts appear only after digest and length verification. |
| Exit code in `[-2^31, 2^31-1]`, including a negative signal value | state `failed`, metadata `rovewire.exitCode` as a canonical decimal | constrained | A2A has no exit code and no signal. A negative value records signal death (`-9` in [the receipt fixtures](../experiments/authorization/lookup-receipts-v1.json)). The adapter never reformats or clamps the value; a receipt outside the canonical grammar is `receipt_malformed`. |
| `outcome_unknown` — abandoned attempt, indeterminate result | state `failed`, `rovewire.receiptState = "outcome_unknown"`, no `exitCode`, no artifacts | constrained | A2A lacks an indeterminate terminal state. The adapter terminates polling by reporting `failed`, flags the record, and publishes no artifact. A retry under the same Request ID returns the same record and starts nothing. |
| `dispatch_denied` — deterministic local refusal, zero starts | state `rejected` at creation | 1:1 | `rejected` is terminal at creation, which matches the refusal. The adapter must not use `auth_required`, which promises a resumable authentication path that Rovewire does not provide. |
| `not_found` — no record for the authenticated peer | `request_missing` | constrained | [ADR 004](decisions/004-task-receipts.md) does not treat a miss as evidence that a task will never arrive. The adapter creates no state and makes no admission decision. |
| Cursor-based event streaming | `SendStreamingMessage` and `SubscribeToTask` event streams | constrained | A2A events carry no cursor and cannot replay from an arbitrary position. The adapter attaches `rovewire.cursor` to each event and refuses a resume request whose cursor is outside the retained window instead of sending a partial history. |
| Early cancellation before a Rovewire Task exists | [Early cancellation v1](#early-cancellation-v1) keyed by Request ID | constrained | Persist the authenticated requester's cancellation and its acceptance deadline before acknowledging it. A delayed matching submission starts nothing. Standard `CancelTask` applies once the client knows the server-issued Task ID. |
| Cancellation delivered versus execution stopped | `CancelTask` returning a `Task` | constrained | Rovewire records delivery of a cancellation separately from confirmation that execution stopped. `canceled` is published only after the executor confirms the stop; until then the state stays `working` with `rovewire.cancelPending = true`. A completion that wins the race keeps the original receipt and artifacts. |
| Acceptance deadline bound into the submission | `rovewire.acceptanceDeadline` in message metadata, checked before forwarding | constrained | A2A has no deadline. An expired submission returns `deadline_expired` and starts nothing. A resubmission cannot extend a deadline already bound to a cancellation record. |
| Artifact manifest with length and SHA-256 | `Artifact` with URL parts and metadata `rovewire.digestSha256`, `rovewire.byteLength`, `rovewire.name` | constrained | A2A artifacts have no digest or length. The adapter publishes an artifact only after verifying both against the executor receipt and serves it from a content-addressed URL. An unverified artifact is `artifact_unverified` and absent from `Task.artifacts`. |
| Live updates to a disconnected requester | push notification configuration | constrained | A webhook delivery is a hint, not a receipt. The adapter fetches the task before acting and keeps the Rovewire record authoritative. |
| Capability advertisement | Agent Card skills and capability booleans | 1:1 | One skill per granted capability, and the advertised set equals the features the hello accepted. The adapter must not advertise a capability the local grant cannot serve. |
| Capability grant and membership ([ADR 003](decisions/003-execution-authority.md)) | Agent Card skills and authentication schemes | unmapped | A card advertises what a node offers, not whom it authorizes. The adapter still resolves the peer and evaluates the local grant at dispatch. No card entry confers execution rights. |
| Resumable mid-attempt input | `input_required` and `auth_required` interruption states | unmapped | Rovewire has no resumable input mid-attempt. The adapter must not emit either state for a Rovewire task, and must not convert one into a new submission. |
| Required and optional feature negotiation | Agent Card capability flags and `capabilities.extensions[]` | constrained | Advertise each extension URI and set `required` for extensions that clients must implement. At request time, verify the activation of required extensions before dispatch. |

### Reading an assigned task

The [GetTask adapter](../adapters/receipt-lookup/src/a2a.rs) accepts the [A2A 1.0 JSON-RPC operation](https://a2a-protocol.org/v1.0.0/specification/#943-gettask). The host resolves a server-assigned Task ID to its context, the original Request ID and the native Task ID inside one authenticated scope. A miss at either lookup returns `-32001`. A stale binding or an inconsistent receipt returns `-32006` without a Task. Missing or incompatible versions fail with `-32009` before lookup.

For a published report, the adapter matches the Task, Attempt and exit code to the receipt, then reads the entire snapshot to check length and SHA-256. The host must serve those verified bytes from the digest URL and enforce access on every download. The display name is metadata only.

The [independent client](../adapters/receipt-lookup/tests/a2a-client.mjs) uses the A2A SDK over loopback HTTP and the local authorization worker. Both exit 0 and exit 17 retained the original attempt and produced a single workload start. The retrieved report matched the worker's bytes. Changing its final byte rejected a later lookup while the previously published snapshot remained readable. Run from the workspace root on Linux with Python 3 and Node.js 22 or later.

```sh
cargo test --locked -p rovewire-receipt-adapter --all-targets
cargo build --locked --example a2a_worker
client=$(mktemp -d)
npm install --prefix "$client" --ignore-scripts --no-audit --no-fund @a2a-js/sdk@1.3.0
cp adapters/receipt-lookup/tests/a2a-client.mjs "$client/"
node --test "$client/a2a-client.mjs"
```

The client recovers an existing assignment from a discarded native reply before calling `GetTask`. The harness checks A2A-04 and A2A-05, plus the read path of A2A-06, A2A-07 and A2A-14. A2A admission, remote authentication and cancellation after admission remain separate qualifications.

### Request lookup v1

A host with a requester-scoped reverse index can advertise this optional [A2A extension](https://a2a-protocol.org/v1.0.0/specification/#46-extensions) in `capabilities.extensions`. Set `required` to `false` and use the following URI verbatim. Clients send it in the comma-separated list on each recovery request.

```http
A2A-Version: 1.0
A2A-Extensions: https://github.com/Rovewire/Rovewire/blob/main/docs/interop-a2a-mcp.md#request-lookup-v1

{"jsonrpc":"2.0","id":"recover","method":"rovewire.LookupRequest","params":{"requestId":"lookup.9"}}
```

`rovewire.LookupRequest` is specific to this JSON-RPC extension. The RPC correlation ID is independent of the original Request ID. The sole parameter is a string of 1–128 ASCII letters, digits or `._:-`. The host supplies the peer scope. A hit returns only the existing A2A Task ID.

```json
{"jsonrpc":"2.0","id":"recover","result":{"taskId":"server-task"}}
```

The host persists the assignment at admission. Recovery checks both directions of the mapping, then verifies the native receipt and submission fingerprint. Only a subsequent standard `GetTask` can publish a verified report. The adapter never resubmits on a miss.

| Condition | JSON-RPC error |
|---|---|
| Host support or per-request activation absent | `-32601` |
| Missing, invalid or extra parameters | `-32602` |
| Unknown request or a different requester's assignment | `-32001 request_missing` |
| Storage or worker unavailable | `-32603 lookup_unavailable` |
| Inconsistent binding or receipt | `-32006 receipt_malformed` |

### Early cancellation v1

An acceptance reply can be missing because the task has not arrived yet. A host may opt into [early cancellation](../adapters/receipt-lookup/src/a2a/early_cancel.rs) separately from read access. Advertise the following URI with `required: false`. Route only this method to a cancellation handle for the authenticated peer. A read handle cannot record cancellations.

```http
A2A-Version: 1.0
A2A-Extensions: https://github.com/Rovewire/Rovewire/blob/main/docs/interop-a2a-mcp.md#early-cancellation-v1

{"jsonrpc":"2.0","id":"cancel","method":"rovewire.CancelBeforeAcceptance","params":{"requestId":"lookup.9","acceptanceDeadline":1900000000}}
```

Use the original Request ID and the exact acceptance deadline from the submission. The deadline is a positive integer in Unix seconds within the JSON safe integer range. The executor checks membership, prior admission, its clock and the bound deadline in the admission transaction under [ADR 004](decisions/004-task-receipts.md). A new cancellation must be within the next 300 seconds. A matching retry before expiry returns the saved decision.

```json
{"jsonrpc":"2.0","id":"cancel","result":{"requestId":"lookup.9","acceptanceDeadline":1900000000,"receiptState":"cancelled_before_acceptance"}}
```

This result records a refusal before a Task exists. It creates no Task ID and cannot report that a running process stopped. A late cancellation leaves an existing receipt unchanged. Use [request lookup](#request-lookup-v1) to recover the assignment.

| Condition | JSON-RPC error |
|---|---|
| Method unavailable or extension inactive | `-32601` |
| Extra or invalid fields, including a caller-supplied peer | `-32602` |
| Deadline invalid at the executor | `-32602 invalid_deadline` |
| Deadline conflict or admission in progress | `-32002 request_conflict` |
| Accepted task with an existing outcome | `-32002 task_already_accepted` |
| Membership denied | `-32010 membership_denied` |
| Missing executor confirmation | `-32603 cancellation_unconfirmed` |

The [independent client](../adapters/receipt-lookup/tests/a2a-cancel-client.mjs) exercises A2A-11 through the local JSON-RPC bridge. After a worker restart, the delayed matching submission is refused before any cancellation retry. A separate submission can still use the grant. Additional cases cover peer scope, membership expiry, invalid deadlines and prior completion.

```sh
cargo build --locked --example a2a_worker
node --test adapters/receipt-lookup/tests/a2a-cancel-client.mjs
```

The fixture supplies the peer and membership deadline locally. Remote authentication and standard `CancelTask` for accepted work remain separate qualifications.

## Rovewire to MCP

MCP models a call on a server primitive: a host invokes a tool or reads a resource, and the result is bound to that request. The adapter's central decision is that an MCP tool call carries Rovewire acceptance, not completion.

| Rovewire concept | MCP primitive | Class | Rule |
| --- | --- | --- | --- |
| Granted capability | one tool per capability, name equal to the capability string advertised upstream | constrained | The tool list is derived from the capability set that the hello accepted. A capability absent from the accepted list is absent from the tool list; its call is refused with `unsupported_feature`. |
| Admission and Task identity | `tools/call` result `structuredContent` with `requestId`, `taskId`, `receiptState` | constrained | A call returns once acceptance is persisted, matching a Rovewire acceptance reply. Completion is read through the receipt tool, not inferred from the call returning. |
| Request ID idempotency | `_meta` key `rovewire.requestId` | constrained | MCP has no idempotency semantics, and the target revision instructs a client to re-issue a lost request under a new request ID. The adapter maps every effectful call through its admission record and requires the key; a call without it is `idempotency_key_missing`. |
| Duplicate submission with a different fingerprint | the call result carrying the adapter's rejection record | constrained | The adapter refuses the second call and leaves the original record untouched. A repeat with an identical fingerprint returns the original record. |
| Receipt lookup | a lookup tool that takes `requestId` and returns the receipt record | constrained | MCP has no `GetTask`. The lookup tool is the only durable read path and replaces stream resumption. |
| `running` | acceptance record with `receiptState = "running"` | 1:1 | No progress value is claimed unless the executor produced a cursor. |
| Exit code in range | `isError = false`, `structuredContent.exitCode` as a canonical decimal | constrained | A completed execution is a successful call even when the program failed. Setting `isError` for a nonzero exit would report a transport-level tool failure and invite a retry. |
| `dispatch_denied` | `isError = true`, `receiptState = "dispatch_denied"`, no exit code | constrained | The call did not run. The record states the refusal and the start count remains zero. |
| `outcome_unknown` | `isError = true`, `receiptState = "outcome_unknown"`, `reconcileRequired = true` | constrained | The adapter must not report success, must not attach artifacts and must refuse an automatic retry under a new key until the executor reconciles. |
| Cursor-based events | `notifications/progress` with the client's progress token | constrained | Progress values are opaque and monotonic; the target revision removed SSE event IDs and `Last-Event-ID`, so a broken stream cannot be resumed. The adapter counts emitted cursors as the progress value and never claims gap-free delivery. |
| Cancellation, delivered and stopped | `notifications/cancelled` with the request ID and reason | constrained | Cancellation in MCP is best-effort and unacknowledged. The adapter forwards it, records pending delivery, and reports `cancelPending` on the receipt; it never reports `canceled` without executor confirmation. |
| Artifact manifest with SHA-256 | a resource at `rovewire://artifact/sha256/<hex>` | constrained | MCP resources expose no content digest, a read performs no verification, and the interface has no ranged read. The adapter registers a resource only after verifying the manifest, so a transfer is all-or-nothing on the MCP side. |
| Partial or resumed artifact transfer | none | unmapped | Ranged reads do not exist in the resource interface. Resumption stays on the Rovewire path; the adapter must not emulate it with repeated resource reads. |
| Acceptance deadline | `_meta` key `rovewire.acceptanceDeadline`, checked before forwarding | constrained | `deadline_expired` is returned without forwarding, and nothing starts. |
| Long-running task lifecycle | `io.modelcontextprotocol/tasks` extension (`tasks/get`, `tasks/update`, `tasks/cancel`) | constrained | The nearest analogue to a Rovewire task: handle-based, pollable, cancellable. It carries no attempt identity, no digest contract and no required-feature negotiation, and its status notifications are optional, so the receipt tool remains the durable read path whether or not the extension exists. |
| Required features | `server/discover` capability and extension lists | unmapped | MCP extensions are optional by construction, so no MCP client can express a requirement. The adapter carries the Rovewire required set itself and refuses an operation whose needed semantic the host cannot carry. |
| Protocol revision | per-request `protocolVersion` and `server/discover` | constrained | A version outside the published set is rejected with the protocol's own version error before any tool runs. The adapter does not fall back to an older revision. |

### Read-only receipt interoperability

The [lookup adapter](../adapters/receipt-lookup/src/mcp.rs) implements one stateless tool, `rovewire.lookup`, against the [2026-07-28 version rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) and [tool protocol](https://modelcontextprotocol.io/specification/2026-07-28/server/tools). The host authenticates the caller, completes native feature negotiation and supplies a requester-scoped read handle. A tool argument or client metadata cannot select an identity. Each hit must match the saved submission digest, the worker's task record and the canonical lookup receipt. Read failures return `lookup_unavailable`. An inconsistent response returns `receipt_malformed`. Neither failure discloses a Task ID.

The [stdio example](../adapters/receipt-lookup/examples/mcp_worker.rs) binds one requester and one saved submission to the local authorization fixture. Its command-line arguments are trusted fixture inputs. It has no listener or enrollment flow. The [independent SDK check](../adapters/receipt-lookup/tests/stdio-client.mjs) discards the native submission response, reconnects with a fresh client and compares concurrent reads with the worker's record. It also counts workload starts and checks the report digest and length directly at the worker. Run from the workspace root on Linux with Python 3 and Node.js 22 or later.

```sh
cargo test --locked -p rovewire-receipt-adapter --all-targets
cargo build --locked --example mcp_worker
client=$(mktemp -d)
npm install --prefix "$client" --ignore-scripts --no-audit --no-fund @modelcontextprotocol/client@2.5.0
cp adapters/receipt-lookup/tests/stdio-client.mjs "$client/"
node --test "$client/stdio-client.mjs"
```

Both exit codes (0 and 17) returned the original task and attempt, with one start each. A different requester received `request_missing`. The two checks cover the read path of MCP-05 and MCP-09. MCP-12 rejects an unsupported revision before reading the worker in the Rust suite. Tool admission, native enrollment, cancellation and resource delivery require separate qualification.

### Where the MCP model diverges

MCP is a stateless call interface in the target revision: no protocol session, no initialization handshake, no stream resumption, and a lost response means a lost request that the client must re-issue. A tool result is bound to the call that produced it.

Rovewire is a peer session with a durable record: acceptance is persisted before dispatch, the requester can look the request up by its own ID after a lost reply, events replay from a cursor, cancellation has a recorded delivery state distinct from its effect, and an indeterminate outcome survives a restart as `outcome_unknown`.

Four consequences follow, and each is a testable rule.

1. **The call result is the acceptance reply.** Holding an MCP call open until completion would tie a durable task to one request, and the target revision cannot resume that request. The adapter returns the admission record and exposes a lookup tool for the terminal state.
2. **The idempotency key replaces the session.** Because the protocol tells clients to re-issue with a new request ID, the adapter must derive the Rovewire Request ID from `rovewire.requestId` and nothing else. A retry is a replay only if the key is stable.
3. **Delivery is not effect.** A progress notification, a cancellation notification and a webhook delivery are all best-effort observations. None of them can establish a terminal receipt, which is why every read path terminates at the lookup tool.
4. **A tool call is not the delivery path.** On the native path the receipt reaches the Gateway through deterministic host-hook delivery, not through a model choosing to call a tool. A host that reports its result only by invoking an MCP tool has made completion probabilistic. The lookup tool and the tasks extension are read surfaces for external clients; a native host needs neither to complete a task.

## Rejection rules

Rejection is part of the contract. An adapter that cannot carry a semantic refuses the request, states which semantic was missing, and leaves the executor untouched: zero starts, no partial receipt, no artifact.

### Canonical codes

The first three codes are the existing negotiation outcomes from [the shared vectors](../crates/protocol/fixtures/vectors.json) and are reused verbatim. The remaining codes extend the same lowercase vocabulary at the adapter boundary. The transport binding (JSON-RPC numeric code, gRPC status or MCP error shape) is pinned per revision in R1; the symbolic code is canonical and appears in every rejection.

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

The adapter applies the existing negotiation order exactly: well-formedness, then revision, then required features in offer order. Feature names compare by exact scalar sequence, case-sensitively; a canonically equivalent spelling does not satisfy a requirement, as [the unicode vectors](../crates/protocol/fixtures/unicode-offers.json) record. Unsupported features in `optional` are omitted from the accepted list, and their absence is the only permitted omission. Omitting an unsupported `required` feature is never permitted.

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
| A2A-01 | Admission | `SendMessage` for `project.test` with a canonical Request ID, valid grant | One server-issued Task ID durably bound to the request, state `submitted`, one worker start |
| A2A-02 | Replay | Repeat A2A-01 with an identical fingerprint | Same Task and receipt, start count still one |
| A2A-03 | Conflict | Repeat with the same Request ID and a changed input digest | `request_conflict`, no new start, original record unchanged |
| A2A-04 | Lost reply | Drop the acceptance reply, look up the Request ID through the extension, then call `GetTask` with the returned Task ID | Original Task and terminal receipt recovered, one start |
| A2A-05 | Unknown key | Look up an unknown Request ID or one owned only by another peer through the extension | Identical `request_missing` result, zero new starts, no disclosure of another peer's task |
| A2A-06 | Exit zero | Fixture exits 0 | `completed`; artifacts equal the verified manifest |
| A2A-07 | Exit nonzero | Fixture exits 17 | `failed`, `rovewire.exitCode = "17"` |
| A2A-08 | Signal death | Fixture killed by signal 9 | `failed`, `rovewire.exitCode = "-9"` |
| A2A-09 | Indeterminate | Worker stops after an external effect, before persisting the outcome | `failed` with `receiptState = "outcome_unknown"`, no exit code, no artifact; same-ID retry starts nothing |
| A2A-10 | Denied | Submit without a grant, or after revocation reaches the executor | `rejected`, zero starts, no `auth_required` state emitted |
| A2A-11 | Early cancel | Send a request-scoped cancellation through the extension before the delayed submission arrives | Cancellation persisted first, later submission starts nothing, `canceled` only after executor confirmation |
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
| [ADR 006](decisions/006-protocol-adapters.md) — negotiation and adapter boundaries | Target revisions, feature set, rejection codes | A2A-15, A2A-16, MCP-12, MCP-13, NEG-01 to NEG-03 |
| [Receipt fixtures](../experiments/authorization/lookup-receipts-v1.json) | Receipt grammar and state vocabulary | A2A-07 to A2A-09, MCP-05 to MCP-07 |

The native path is not an external mapping and needs no adapter vector. Its delivery contract is qualified by the existing receipt-recovery fixtures: the worker fixture's externally measured start count, the relay fixture's recovery by Request ID and the plugin fixture's recovered exit code all show a receipt recovered without a model-initiated report.

The negotiation rows extend the existing shared vectors rather than restating them. Revision mismatch, unknown requirements, optional handling, duplicate names and malformed offers are already covered there; NEG-01 to NEG-03 add the adapter feature set and the deferred-requirement case.

## Open questions

### Resolved

1. **MCP surface for a first-class host.** DSH Mobile and DeepSeek Harness do not implement MCP `server/discover` and do not implement `io.modelcontextprotocol/tasks`, and they do not need to. Both are first-class hosts on the native path: the plugin binds the Gateway API and reports through delivery ingress. MCP remains an independent external adapter, so discovery and version negotiation apply to external MCP clients only, and no compatibility path is owed inside the host.
2. **MCP tasks extension.** The lookup tool is the durable read path on every host, and the tasks extension is an optional accelerator for a host that already polls it. An effectful call may advertise the extension, but no conformance vector may require it, and no completion may be reported through it alone.

3. **A2A extension declaration.** A2A 1.0 supports the optional boolean `AgentExtension.required`. A client can inspect the card before submitting a task. The HTTP binding carries the selected extension URIs in `A2A-Extensions`. The executor still evaluates the local grant independently. [A2A 1.0 extension declaration](https://a2a-protocol.org/v1.0.0/specification/#461-extension-declaration)

### Open

4. **Cancellation after acceptance.** A2A 1.0 cancels by server-assigned Task ID. Qualify the A2A-12 completion race and confirmation of a stopped attempt before advertising `CancelTask`. Early cancellation applies only before admission. [A2A 1.0 protocol definitions](https://github.com/a2aproject/A2A/blob/v1.0.0/specification/a2a.proto)
5. **Indeterminate state in A2A.** Reporting `failed` for `outcome_unknown` terminates polling but conflates an unknown outcome with a failed one for a client that ignores metadata. Decide whether the adapter may instead hold the task non-terminal, and what that does to client timeouts.
6. **Attempt visibility.** The v1 receipt does not carry an Attempt ID. The versioned record set at `docs/schemas/task-attempt-event-v1.json` (`x-record-version: 1`) defines `Task`, `Attempt`, `Receipt` and `Event`, and `attempt_id` appears on all four. Decide whether `rovewire.attemptId` stays absent for a peer that exchanges only v1 receipts, or whether the record set becomes the precondition for populating it.
7. **Error binding.** The adapter codes need a numeric or status binding per transport, and the A2A `v1.0` error taxonomy differs from `v0.3`. Confirm the binding before R1 fixtures encode it.
