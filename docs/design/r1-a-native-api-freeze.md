# R1-A Native API freeze

> Superseded for session integration on 2026-12-18. Use [the R2 handshake and file service](host-session-r2.md) and [local launch instructions](../../scripts/local-agents/README.md). Earlier negotiation, session methods, feature switches and acceptance examples below have no runtime support.

<details><summary>Historical design record</summary>

Status: **freeze candidate** for the R1-A integration baseline
(`feat/r1-integration-baseline`). P2D, P2F and P2G build against this
document; see [Change control](#change-control) before altering any rule here.

This document is the normative contract for the seven Native API operations
exposed by `rovewire-gateway` and served by `rovewire-core`. It fixes wire
semantics only. Transport framing and flow-control details remain in
[the gateway wire document](r1-a-gateway-wire.md); storage, authority and
recovery internals remain in [the core hardening document](r1-a-core-hardening.md).
Where this document and an implementation disagree, the implementation and this
document are both wrong until one of them is fixed: no ambiguous middle state is
accepted.

## 1. Scope

Frozen surface:

| Layer | Crate | Enforces |
| --- | --- | --- |
| Wire encoding, dispatch, flow control | `crates/gateway` | framing, negotiation, requester propagation, error codes |
| Domain semantics, authorization, idempotency, log cursors | `crates/core` | admission, ingress de-duplication, cursors, snapshots |
| Requester-side persistence and replay | `crates/replica` | duplicate handling, snapshot bootstrap, ack discipline |
| Shared wire helpers and validators | `crates/protocol` | schemas, batched-increment and snapshot-page validators |

Explicitly **not** in this freeze (see [section 9](#9-not-included)): an
independent Attempt wire operation, steer/queue scheduling, attaching to an
existing Session, the `dsh2pi` bridge, MCP/A2A, and any UI.

## 2. Transport and framing

- ALPN: `rovewire/gateway/1`. One Iroh 1.5.0 endpoint per node; both sides of
  an established link may open calls.
- Every Native API call is one fresh bidirectional stream: a 4-byte unsigned
  big-endian body length, exactly one UTF-8 JSON object, then FIN in the request
  direction. The length excludes itself. The responder writes one length-
  prefixed JSON object and FIN.
- The whole request must arrive before authorization or dispatch. Trailing bytes
  after the request object are rejected with `invalid_request` and the request
  is never dispatched.
- Frame limits: 16 KiB for the negotiation Hello and its reply, 64 KiB for a
  request, 8 MiB for a reply. Serialized bodies are capped during encoding;
  exceeding a cap returns `payload_too_large`.
- Limits per endpoint: 16 links, 8 concurrent incoming and 8 concurrent outgoing
  calls per link, and 16 nonempty outstanding subscriptions per link. The Core
  worker queues up to 8 operations behind its running operation. Admission
  refusal is `backpressure`, never a silent drop.
- Deadline: 30 s per call, negotiation or shutdown wait, configurable per node.
  An expired call returns `timeout`; a closed link fails pending calls with
  `disconnected`.

## 3. Authentication and requester propagation

- Iroh authenticates the peer endpoint key. Both sides require the remote
  endpoint ID in their configured allowlist; the dialer also refuses
  non-allowlisted destinations locally.
- The acceptor refuses an unauthenticated Hello with `authentication`, writes
  that typed rejection, and closes the link before any RPC is admitted.
- The requester identity is the authenticated endpoint ID string
  (`EndpointId::to_string()`) captured once per link when the link is served.
  Every dispatched call carries that string; it is never read from the request
  body, and request bodies have no requester field.
- Core keys membership, workspace grants, requests and acknowledgements on that
  string. Every operation re-runs `Authority` checks on the current call,
  including idempotent replays, so a revocation takes effect on the next call
  rather than at grant time.
- Consequences of a requester mismatch are deliberate: an unknown requester is
  `authentication`, a withdrawn one is `revoked`, and a caller asking about
  a Session it does not own is `grant_denied` (owner is checked before the
  workspace binding so a stranger learns nothing).

## 4. Capability negotiation

The dialer writes the negotiation Hello on the first bidirectional stream:

```json
{"revision":"1","required":["native_api","session_pull"],"optional":[]}
```

The acceptor answers with the accepted names in offer order:

```json
{"status":"ok","body":["native_api","session_pull"]}
```

Rules, identical on both sides (`rovewire_protocol::negotiate`):

- Supported names in this baseline: `native_api` and `session_pull`.
- Empty, duplicated or repeated names, and an empty `revision`, are
  `invalid_request` (invalid Hello).
- A `revision` other than `1` is `unsupported_capability`.
- **Any unknown name in `required` is `unsupported_capability` and the link
  is closed without enabling RPC.** The offending name is reported in the error
  message.
- Unknown names in `optional` are omitted from the selection and do not fail
  the link.
- The dialer recomputes the selection locally and rejects a reply that is not
  exactly what it computed (`invalid_request`), so a peer cannot widen the
  negotiated surface.
- Every RPC requires `native_api`. `events_after` and `ack_cursor` also
  require `session_pull`; a negotiated link that lacks it answers those two
  methods with `unsupported_capability`.
- Capabilities describe the wire contract only. A Gateway-only node can make
  remote calls without a local Core; a node with Core but no executor serves
  every non-execution route and answers `submit_turn` with
  `gateway_unavailable`. A local service that is unavailable is always
  `gateway_unavailable`, never a fabricated success.

## 5. The seven operations

Requests are tagged by `method` in snake_case and reject unknown fields.
Successful replies are `{"status":"ok","body":{"method":...,"data":...}}`;
`ack_cursor` has no `data` member. Errors are
`{"status":"error","body":{"code":...,"message":...}}` and clients branch on
`code` only.

| `method` | Request fields besides `method` | Success `data` |
| --- | --- | --- |
| `create_session` | `request_id`, `workspace_id`, `profile_json` | Session record |
| `submit_turn` | `request_id`, `session_id`, `prompt` | `task_id`, `attempt_id` (nullable), `state` |
| `events_after` | `session_id`, `saved_cursor`, `max_entries` | `entries`, `latest_cursor` |
| `ack_cursor` | `session_id`, `cursor` | *(none)* |
| `get_session_snapshot` | `session_id`, `after_cursor`, `max_entries` | `session`, `tasks`, `log`, `next_cursor`, `snapshot_cursor`, `has_more` |
| `get_detail` | `session_id`, `detail_ref` | verified content string |
| `lookup` | `request_id` | `kind` + `record` |

Records on the wire:

- Session: `schema` (`"roverire.session.v1"`), `session_id`, `owner`,
  `workspace_id`, `profile_digest`, `created_at`, `busy`.
- Task/Attempt view: `task_id`, `state`, `attempts[]` of `attempt_id`,
  `outcome`, `resumes_attempt_id`.
- Task receipt (`lookup`): `schema` (`"roverire.agent-receipt.v1"`),
  `task_id`, `session_id`, `request_id`, `state`.
- Log entry: `schema` (`"roverire.session-event.v1"`), `session_id`,
  `session_cursor`, `event_kind`, `occurred_at`, optional
  `task_id`/`attempt_id`/`step_id`, `payload`.
- Task states: `accepted`, `queued`, `running`, `completed`, `failed`,
  `cancelled`, `outcome_unknown`. Attempt outcomes replace `accepted` and
  `queued` with `running` and add nothing else in v1.

### 5.1 `create_session`

Creates a logical Session only: no Task, no Attempt, no Agent execution.

- Requires an active requester, an active workspace grant, and a profile the
  host policy accepts. `profile_json` is the `roverire.agent-profile.v1`
  object as text; the effective profile is re-serialized canonically and
  SHA-256 hashed into `profile_digest`, so key order and whitespace in the
  submitted text cannot change the digest.
- The idempotency key is `(requester, request_id)` with a structured
  fingerprint over `(workspace_id, profile)`. A replay returns the original
  Session record unchanged. The same `request_id` with a different workspace
  or profile is `conflict`; it never silently retargets the Session.
- Refused profiles are typed, not downgraded: a profile asking for more than
  host policy allows, or an approval policy other than `never`, is
  `grant_denied` before any state is written.

### 5.2 `submit_turn`

Submits one instruction to an owned Session.

- Admission and acceptance are one serialized write. An idle Session gets
  exactly one Task and exactly one Attempt. Core hands the committed Attempt to
  a bounded executor runner and can serve other operations while the first
  submission waits for its terminal reply. A busy Session records one Task in
  state `queued` with no Attempt and **no execution**. R1-A leaves queued Tasks
  pending.
- Task acceptance is durable before any Agent side effect. The Session Log
  therefore always contains the `user_input` entry before host events.
- The idempotency key is `(requester, request_id)` with a fingerprint over
  `(session_id, prompt)`. A replay returns the stored `task_id`/`attempt_id`
  with the **current** state (read at reply time, not the state frozen at
  admission) and never runs the Agent again. The same `request_id` with a
  different Session or prompt is `conflict`.
- Authorization is re-checked on a replay: a revoked requester receives
  `revoked` instead of a stored outcome.
- Executor output reaches the log through authorized executor-side ingress.
  Core assigns and commits each cursor. Host-Only events consume no cursor.
- A failed Attempt is finalized as `failed` and the call returns the typed
  failure instead of a success record. An adaptation gap can also return a typed
  failure while the stored outcome is `outcome_unknown`. After a lost reply the
  client recovers with `lookup` using the same `request_id`.
- No exit code, exit status or process terminal suffix appears anywhere in this
  operation. Session Log semantics are not `project.test` per-attempt
  terminal-event semantics and never reuse them.

### 5.3 `events_after`

Bounded, pull-based increment of the Session Log.

- Entries are returned in ascending cursor order, contiguous, starting at
  `saved_cursor + 1`. `max_entries` is clamped to 1-256.
- `latest_cursor` is the watermark read in the same consistent read as the
  entries, so a client can distinguish "nothing new" from "more to come".
- A `saved_cursor` greater than the watermark, beyond the signed integer range
  of the store, or otherwise inconsistent is `stale_cursor`.
- A nonempty reply reserves one per-Session subscription slot on the link until
  a valid `ack_cursor` reaches that batch's last cursor or the link closes.
  Another pull for the same Session while the slot is held is `backpressure`.
  Empty replies reserve nothing.
- An entry with `event_kind = "host.event"` carries the versioned optional host
  envelope and may be ignored by a client, but its cursor must still be consumed
  so replay never wedges. A host envelope that is not optional is a protocol
  violation and is rejected by the shared validator.

### 5.4 `ack_cursor`

Advisory, monotone acknowledgement of a durably applied local prefix.

- Recording an acknowledgement never prunes the log, admits, cancels or
  re-executes a Task, and is never used to decide delivery safety.
- A `cursor` greater than the current watermark is `stale_cursor`; a
  `cursor` lower than the acknowledgement already stored for
  `(session, requester)` is `stale_cursor`. Repeating the same value is
  idempotent and succeeds.
- Acknowledging a batch that is still being written to the socket returns
  `backpressure`; the client retries after the reply is fully received.
- The stored acknowledgement is per requester, so two requesters on the same
  Session acknowledge independently.

### 5.5 `get_session_snapshot`

One bounded, resumable page of a Session's consistent snapshot. The full paging
contract is [section 7](#7-snapshot-paging).

- `after_cursor` is the resume position (0 for a fresh bootstrap);
  `max_entries` is a hint clamped to 1-256 and the server may return fewer.
- An `after_cursor` greater than the watermark is `stale_cursor`.
- Session metadata, Task/Attempt history, the log page and the watermark come
  from one read transaction, so a page can never mix two points in time.
- The reply is exactly the six members above; there is no separate snapshot
  schema tag on the wire. The Session record keeps its own `schema`.

### 5.6 `get_detail`

Read-only fetch of a lazily registered detail payload.

- No Task, no Attempt, no Step and no cursor movement; no Agent execution.
- The stored digest is recomputed on every read. A mismatch returns
  `gateway_unavailable` and never surfaces unverified content; a missing
  `detail_ref` is `not_found`.
- Payloads are capped at 1 MiB at registration.

### 5.7 `lookup`

Requester-scoped, read-only recovery by original `request_id`.

- Returns `{"kind":"session_created","record":...}`,
  `{"kind":"task","record":...}` with the **current** state, or
  `{"kind":"not_found"}`.
- Lookup is scoped to the requesting peer: another requester's `request_id` is
  `not_found`, never another requester's record.
- Authorization is re-checked: a revoked requester gets `revoked`, an owner
  mismatch gets `grant_denied`.
- Lookup is the only supported recovery path after a lost reply. It never
  creates, extends or re-executes anything.

## 6. Batch bounds, acknowledgement, duplicate delivery

- Pull and page bounds are both 256 entries (`MAX_BATCH_ENTRIES`,
  `SNAPSHOT_PAGE_ENTRIES`); a client asking for more is clamped, never
  refused, and never receives more.
- Reply frames are additionally bounded at 8 MiB. A multi-entry reply that
  cannot fit returns `payload_too_large`; the client retries with a smaller
  `max_entries`.
- A replica acknowledges only after its local transaction commits atomically. A
  crash before commit leaves the durable cursor untouched, so the next pull
  re-fetches the same range.
- Re-delivery is expected and must be idempotent:
  - `events_after` may return entries the client already stored after a lost
    acknowledgement. A stored entry with the same cursor and identical content
    is a duplicate; a stored entry with the same cursor and different content is
    a contract violation and is rejected.
  - `submit_turn` retried with the same `request_id` returns the original
    `task_id`/`attempt_id` and appends nothing.
  - Ingress events are de-duplicated by `(session_id, ingress_id)` inside
    Core. A re-delivered ingress identity returns the cursor assigned to the
    original delivery and appends no second entry. The adapter mints the
    identity (`<attempt_id>/<sequence>`) before the event reaches Core, so it
    is stable across transport retries and adapter restarts.
- Core keeps a single writer: the store is opened once on the Core worker thread
  and every state change is one serialized transaction.

## 7. Snapshot paging

A snapshot is assembled from `get_session_snapshot` pages. Each page carries
`session`, `tasks`, `log`, `next_cursor`, `snapshot_cursor` and
`has_more`, all from one consistent read.

Invariants, checked by `rovewire_protocol::session::validate_snapshot_page` on
both ends of the wire and by the replica before installing a page:

1. `log` is exactly the cursors `(after_cursor, next_cursor]`, contiguous and
   ascending, each entry belonging to the requested Session with a valid payload.
2. `next_cursor` equals the last returned entry's cursor, or `after_cursor`
   when the page is empty. It never exceeds `snapshot_cursor`.
3. `has_more` is true exactly when `next_cursor < snapshot_cursor`. That is
   the resume rule: the next request uses `after_cursor = next_cursor`.
4. `snapshot_cursor` is the watermark of the same read. It may advance between
   pages (the Session is live) but never regress.
5. `tasks` is the complete Task/Attempt history of the Session and is repeated
   identically on every page of one bootstrap; only `log`, `next_cursor` and
   `has_more` vary. A handler that changes the history mid-bootstrap is
   rejected.
6. A page that reports `has_more = true` without advancing `next_cursor` is
   invalid - continuation must make progress.
7. When the last page reports `has_more = false`, the assembled log is the
   complete retained prefix: contiguous from cursor 1, and its newest entry
   equals `snapshot_cursor` (this is `validate_snapshot`).
8. The server never emits a page that violates 1-3: the Gateway re-validates
   Core's page and fails closed with `gateway_unavailable` instead.

Client obligations:

- A bootstrap installs the first page as a replacement of that Session's saved
  prefix, in one serialized transaction, and only then applies continuation
  pages in order. An interrupted bootstrap therefore leaves a contiguous prefix
  whose confirmed cursor is the last installed entry, never a hole and never a
  half-installed page.
- The confirmed cursor of a Session may not be moved backwards by a snapshot. A
  page sequence whose watermark is below the replica's confirmed cursor is
  rejected before anything is written.
- A replica does not acknowledge an intermediate prefix: only the last page of
  the sequence leaves an acknowledgement pending, so a partially bootstrapped
  Session is never reported to the server as caught up.
- After installation the replica pulls the suffix from `snapshot_cursor` with
  the normal `events_after` path. Bootstrap and pull never interleave for one
  Session; one in-flight operation per Session is enforced locally.
- The replica requests at most 256 entries per page, mirroring Core's bound, so
  one page always fits one reply frame.

## 8. Error codes and mapping

Codes on the wire (`code` is stable, `message` is human-readable and not a
branching input):

| Code | Meaning |
| --- | --- |
| `disconnected` | the link closed before the reply arrived |
| `timeout` | the configured deadline expired |
| `authentication` | the peer is not an allowed/known requester |
| `revoked` | the requester was authorized before and is now withdrawn |
| `grant_denied` | authorization refused: workspace, profile, policy ceiling or Session owner |
| `stale_cursor` | a cursor is ahead of the watermark, behind an acknowledgement, or outside the store's range |
| `unsupported_capability` | unknown required capability or unsupported Hello revision |
| `gateway_unavailable` | no local Core/executor, storage or integrity failure, or a refused contract-violating page |
| `backpressure` | link/call/subscription/core-queue admission refused |
| `invalid_request` | malformed message, trailing bytes, invalid Hello |
| `payload_too_large` | a request, reply or negotiated frame exceeded its cap |
| `not_found` | the record does not exist for this requester |
| `conflict` | `request_id` reused with different content |
| `execution_failed` | the admitted Attempt failed, including adaptation gaps and rejected ingress identities |

Core errors map as follows (`crates/gateway/src/api.rs`):

| `CoreError` | Wire code |
| --- | --- |
| `MemberUnknown` | `authentication` |
| `Revoked` | `revoked` |
| `WorkspaceDenied`, `ProfileRejected`, `ProfileEscalated`, `Forbidden` | `grant_denied` |
| `IngressRejected` | `execution_failed` |
| `InvalidCursor` | `stale_cursor` |
| `SessionNotFound`, `NotFound` | `not_found` |
| `Conflict` | `conflict` |
| `AdaptationGap`, `HostFailed` | `execution_failed` |
| `Integrity`, `Storage` | `gateway_unavailable` |

Notes:

- `Revoked` is distinct from `grant_denied` on purpose: clients must be able
  to distinguish "never allowed" from "withdrawn after the fact". Data already
  delivered to a Persistent Replica is out of Core's reach; Core makes no
  remote-erasure claim.
- `IngressRejected` means the adapter used an unusable ingress identity or
  attempted to append to a closed Attempt. A rejected active execution can
  finalize as `failed`. Rejected late delivery leaves the stored outcome intact.
- `Forbidden` deliberately collapses into `grant_denied` so a stranger cannot
  probe for the existence of another requester's Session.

## 9. Not included

The following are intentionally absent from this freeze. P2D/P2F/P2G must not
assume them by inventing local variants:

1. **Independent Attempt wire operations.** Admission, append and finalization
   are executor-side operations. P2D implements them through
   [the Host Adapter lifecycle](r1-a-host-adapter.md) and keeps all seven Native
   API operations and their wire fields unchanged. A Gateway with no local
   executor still returns `gateway_unavailable` for `submit_turn`.
2. **steer/queue.** `submit_turn` on a busy Session records a `queued` Task
   and stops. No draining, preemption, steering, cancellation or reordering is
   defined here.
3. **Attaching to an existing Session.** A Session is owned by the requester that
   created it. There is no operation that lets a different requester join,
   observe or continue someone else's Session.
4. **`dsh2pi`.** No DSH-to-Pi bridge, host-specific tool surface or host event
   vocabulary is part of the wire contract.
5. **MCP/A2A.** No MCP or A2A adapter, task identity or message mapping is
   included; the Agent Session model is not `project.test` and not an A2A task.
6. **UI.** No rendering, layout, view state or Host Adapter UX is specified.

## 10. Conformance points

Every rule above has an executable check; a change to this document must name the
check it updates.

| Area | Check |
| --- | --- |
| Increment and page validators | `crates/protocol/src/session.rs` unit tests, `crates/protocol/fixtures/agent-session-v1.json` |
| Core admission, idempotency, revocation, ingress de-duplication, paged snapshot | `crates/core/tests/session.rs`, `crates/core/tests/hardening.rs` |
| Wire contract, capability refusal, backpressure, paging, shutdown | `crates/gateway/tests/contract.rs`, `crates/gateway/tests/gateway_only.rs` |
| Executor admission while running, terminal recovery and projection gaps | `crates/host-adapter/tests/gateway.rs`, `crates/host-adapter/tests/lifecycle.rs` |
| Replica duplicate handling, bootstrap, ack discipline | `crates/replica/tests/conformance.rs`, `crates/replica/fixtures/replica-sync-v1.json` |

## Change control

This is a freeze candidate, not a frozen API: P2D may consume it as-is. Any
change must (a) update this document and the implementation in the same change,
(b) keep every rule in [section 7](#7-snapshot-paging) and the error mapping in
[section 8](#8-error-codes-and-mapping) internally consistent, and (c) extend the
conformance points above rather than weaken them. Adding a capability name, an
operation, or a field to a request is a wire revision change and requires a new
Hello `revision`.

</details>
