# R1-A Minimal Core + Gateway Vertical Slice: Session Design (v2)

Status: implemented on main in [runtime #228](https://github.com/Rovewire/Rovewire/pull/228),
with the P2 follow-ups recorded in the planning repository.
Historical design baseline: 8278c1a. Historical branch:
feat/r1-core-gateway-new-session.
Supersedes the v1 checkpoint ("one turn = one Task = one Attempt", per-attempt
cursor only); those requirements were withdrawn by the main agent review.

## 1. Placement and host neutrality

- **Node Core** is a per-execution-node library co-located with the node's
  bundled Gateway and the host Agent Core (DSH, Pi Agent, others). It is not a
  centralized server. Rovewire-server (coordinator, relay, membership, infra)
  is out of this slice and by default never owns or stores user Session Logs.
- Core is host-neutral: no Cordis, DSH UI, ReAct assumptions, or MCP-specific
  types. Every host maps onto the shared domain model through its own
  **Host Adapter** (see §2.5).

## 2. Glossary

1. **Session** — a durable conversation spanning many instructions and many
   network connections. Owns: workspace binding, effective Agent Software
   Profile, Authoritative Session Log, Task/Attempt history, busy/idle state.
   `create_session` creates only the logical Session and returns `session_id`.
   It is not a Task, creates no Attempt, and starts no Agent execution.
2. **Task** — the persistent submission record of one user/Agent instruction.
   The prompt is the Task input; the Task also records authorization,
   admission, processing state, and result references. A Task is neither a
   network request nor a model run. An idle-time submission normally yields
   exactly one Attempt, but neither the domain model nor the database ever
   enforces a permanent 1:1 Task:Attempt constraint.
3. **Attempt** — one continuous actual execution segment between two
   boundaries at which the host accepts new instructions into the context. An
   Attempt contains multiple Steps. An Attempt is created only when an
   instruction is actually admitted for execution; a queued instruction has no
   Attempt. Future steer splits at a Step boundary: the current Attempt ends
   `steered`, and a successor Attempt links back via `resumes_attempt_id`
   and carries the new user instruction in its context. R1-A reserves Session-
   scoped independent Task/Attempt IDs, a nullable `resumes_attempt_id`, and
   an extensible admission policy, without implementing steer/queue.
4. **Step** — one model inference plus the tool calls and tool results it
   directly triggers. Parallel tool calls belong to the same Step. The next
   model invocation after tool results starts the next Step. Steps are model
   round-trips inside an Attempt; neither individual tool calls nor network
   retries are Attempts.
5. **Host Adapter** — maps a host Agent Core's native runs and events (DSH,
   Pi Agent, others) onto the concepts above. Core never references host
   internals.

## 3. Relationship model

```
Session (1) ──< Task (n)            instruction submissions
Task (1) ──< Attempt (0..n)         0 while queued; 1 in R1-A; n after steer
Attempt (1) ──< Step (n)
Attempt (0..1) ── resumes_attempt_id ──> Attempt (predecessor, steered)
Step (1) ──< ToolCall (n)           parallel calls share one Step
Session (1) ──< SessionLogEntry (n) strictly monotonic session_cursor
```

Database rules: Task IDs and Attempt IDs are Session-scoped but globally
unique; no UNIQUE constraint ties a Task to one Attempt forever.

## 4. Native client API (via Gateway, minimal set)

All calls carry the authenticated requester identity and a requester-scoped
Request ID for mutating operations.

- `create_session(workspace_id, agent_profile, request_id) -> { session_id }`
  Idempotent by Request ID; no Task/Attempt/execution.
- `submit_turn(session_id, prompt, request_id) -> { task_id, attempt_id? }`
  Idle-only admission in R1-A. Queued submissions create no Attempt.
- `events_after(session_id, saved_cursor) -> stream<SessionLogEntry>`
  Incremental catch-up plus live tail; the routine reconnect path.
- `get_session_snapshot(session_id) -> SessionSnapshot`
  Authoritative Session metadata and Task/Attempt history plus the log prefix
  watermark. Used only for first recovery, a too-old cursor, log pruning, or a
  corrupt replica — never as the default reconnect path.
- `get_detail(session_id, detail_ref) -> bytes` (read-only, bounded, digest-
  verified; creates no Task/Attempt/Step and advances no cursor).
- `lookup(request_id) -> TaskReceipt | not_found` (requester-scoped).

The existing project.test per-attempt operations keep working unchanged; the
session API is additive under the negotiated feature `agent.session`.

## 5. Session Log and Persistent Replica data flow

1. The executor's Host Adapter projects host events into three classes
   (§6). Canonical Session Events are appended to the Authoritative Session
   Log: `session_id`, strictly monotonic gap-free `session_cursor`,
   `event_kind`, `occurred_at`, optional `task_id/attempt_id/step_id`,
   and a typed payload. The cursor is assigned and committed in the same
   SQLite transaction as the entry.
2. The Gateway forwards log entries to subscribed requesters, ordered by
   `session_cursor`. Batching of reasoning/output deltas by time or size is
   allowed; replay must reproduce identical text, order, and state. No
   per-token transport requirement.
3. The requester's Persistent Replica atomically commits
   (event content + confirmed cursor) in one local transaction before
   acknowledging progress. Offline, the replica still renders saved history.
4. Reconnect: `events_after(session_id, saved_cursor)` yields only the
   suffix. No full reload.
5. Snapshot recovery: `get_session_snapshot` returns the authoritative view
   and a `snapshot_cursor` watermark; the replica installs the snapshot and
   then resumes `events_after(snapshot_cursor)`. Snapshot and increments
   chain without gaps or duplicates because both are addressed by the same
   session cursor.

## 6. Host event compatibility policy (three classes)

1. **Canonical Session Events** — user input, publishable reasoning
   text/summary, Agent output text, Task/Attempt/Step state changes, Tool Call
   summaries, artifact/detail references. These enter the shared Session Log,
   get cursors, persist, and replay.
2. **Optional Host Extension Events** — diagnostic/display value, no public
   semantics. If transported, wrapped in a versioned, namespaced optional
   envelope `host.event`: host type, native event name, safe summary or
   detail_ref, `optional: true`, optional `render_hint` (notice|omit).
   A requester that does not recognize one may ignore its payload, must not
   fail the Session/Attempt, and if the entry occupies a shared cursor it
   must still advance that cursor so replay never wedges. Diagnostic counters
   allowed; no dedicated UI required.
3. **Host-Only Internal Events** — e.g. DSH `context.injected` (user-approval,
   AGENTS.md, runtime-context, skill-catalog, time-context), dynamic tool
   loading, runtime initialization. The adapter omits them at projection time
   before cursor assignment, so the replica never sees unexplained cursor
   gaps. Omission never affects the host's own native log or execution.

Decoupling: unknown optional host events, missing renderers for dynamic
tools, not displaying context injections, and uncached/unloadable detail_refs
never fail the Agent execution; the requester only degrades display.

**Never safely omittable**: if an unknown host event actually carries final
answer text, Tool Call status, Task/Attempt terminal state, a Receipt, or an
authorization/cancellation outcome, the adapter must map it to a Canonical
Session Event or explicitly report an adaptation gap for that host version;
it must not silently drop it while claiming the replica is complete. This is
consistent with fail-closed unknown required protocol control semantics:
unnegotiated required protocol capabilities are rejected; optional host
informational events are skippable; display failures never kill an Attempt.

## 7. Generic Tool Call projection and lazy details

Operations without dedicated Rovewire semantics use one generic Tool Call
projection; no per-MCP/software/plugin Core types. Minimal fields:
`tool_call_id`, `name`, optional `operation`, `status`, a size-bounded
safe `summary`, optional `detail_ref`, and `task_id/attempt_id/step_id`.
Unknown ordinary tool names render generically ("tool: server_connect;
operation: connect; target: 127.0.0.1"). Contract:

1. The executor-side adapter generates the summary safely; raw full arguments
   are not broadcast by default.
2. The requester renders names and summaries as plain text — no HTML, script,
   or command execution.
3. Generic Tool Calls never bypass host authorization, workspace, or profile
   checks.
4. Unknown protocol control semantics, Receipt, or authorization extensions
   remain fail-closed and may not masquerade as ordinary Tool Calls.

Lazy details (full args/results, long stdout/stderr, file bodies, large
diagnostics) load via `detail_ref`/`artifact_ref`: requester cache first;
on miss a read-only `get_detail`; requester authorization, size limits, and
digest verification enforced; then cached and rendered. `get_detail` creates
no Task/Attempt/Step, advances no cursor, and triggers no Agent execution.
Offline + uncached renders "reconnect required" without breaking history
browsing. Inline summaries have a hard size cap and are never silently
truncated; workspace files display as relative paths, not host absolute
paths.

## 8. Task / Attempt outcome semantics

Agent Sessions do not reuse project.test `exited` + `exit_code`. A
versioned outcome/receipt extension defines at least:
non-terminal `accepted/queued/running`, terminal `completed`, `failed`,
`cancelled`, and `outcome_unknown` (no automatic retry). Future Attempts
may add `steered` with continuation links; not implemented in R1-A.

- **Task Receipt** answers "how was this instruction ultimately handled".
- **Attempt outcome** answers "how did this execution segment end".
R1-A ordinary submissions are 1:1, but the IDs and semantics stay distinct.
`exit_code=0` never stands in for Agent `completed`.

## 9. Persistence and crash recovery order

1. `create_session`: requester persists intent before sending; executor
   records the idempotency record `(peer, request_id, fingerprint,
   session_id)` durably before replying. No execution.
2. Task acceptance (authorization checked first, fail-closed) is committed
   before any Agent side effect.
3. An Attempt is allocated and persisted at actual dispatch (epoch, started
   state), never for merely queued instructions.
4. Every Step/Tool/Message/Lifecycle canonical event enters the Session Log
   when the adapter projects it, before it is forwarded.
5. Session cursor and entry commit in one transaction.
6. Requester event + local confirmed cursor commit atomically before ack.
7. On host/worker crash, an active Attempt owned by a superseded epoch or
   past its heartbeat lease transitions exactly once to `outcome_unknown`
   (journalled, unrevivable); nothing auto-retries.
8. Snapshot/increment chaining per §5.5.

Recovery boot order: mint new worker epoch → adopt orphaned active Attempts
into `outcome_unknown` → acceptance-window retention sweep → resume
listeners. Authorization always precedes execution; requester, session,
task, attempt, cursor, and detail_ref access are all bound to the
authenticated requester.

## 10. Workspace, profile, negotiation

Clients submit only `workspace_id`, never executor-local paths. Canonical
path + prefix checks are boundary validation, not a sandbox claim; real
filesystem isolation depends on host capability and fails closed when the
host cannot enforce it. The executor validates the complete Agent Software
Profile; `profile_digest` is the fingerprint of the canonical effective
profile. Unknown required fields and permission escalations are rejected.

The required feature `agent.session` covers: Session creation, Task
submission, Session Log, cursor incremental recovery, Tool Call projection,
and Agent outcome/receipt. Unknown required features reject negotiation
(existing protocol vectors apply).

## 11. Versioned schema and v1 compatibility

`docs/schemas/task-attempt-event-v1.json` and the project.test per-attempt
event/replay semantics are untouched. The Agent Session model ships as a
separate versioned extension schema
`docs/schemas/agent-session-event-v1.json` (Session, SessionLogEntry,
SessionSnapshot, TaskReceipt extension, Attempt outcome extension, generic
ToolCall projection, `host.event` optional envelope). The
`roverire.protocol` crate gains additive decode/validate helpers plus shared
fixtures; existing receipt/task-record/terminal-replay vectors remain
authoritative for project.test.

## 12. Minimal file plan (no implementation yet)

```
Cargo.toml                                  # +2 workspace members
docs/design/r1-a-session-design.md          # this document
docs/schemas/agent-session-event-v1.json    # new versioned extension schema
crates/core/Cargo.toml
crates/core/src/{lib,authority,journal,session}.rs
crates/gateway/Cargo.toml
crates/gateway/src/{lib,transport,api,ingress,wire,replica}.rs
crates/protocol/src/session.rs              # additive helpers + fixtures
crates/protocol/fixtures/agent-session-v1.json
crates/gateway/tests/e2e.rs                 # end-to-end + fault matrix
```

Crates: `rovewire-core` (idempotency, Session/Task/Attempt/Step state,
Session Log cursor engine, fail-closed authority + workspace/profile checks,
lookup/replay, outcome_unknown recovery) and `rovewire-gateway` (iroh
transport, native API routing, Delivery Ingress, streaming with backpressure,
Persistent Replica client). No private Gateway state machine; all state flows
through Core. Dependencies pinned as in the experiments (iroh =1.5.0).

## 13. Test matrix (side effects counted by an independent execution journal,
never by API return values)

1. Two serial instructions → two Tasks, two Attempts.
2. First Attempt contains multiple Steps and multiple Tool Calls.
3. Reconnect syncs only entries after saved_cursor.
4. Requester reads its saved Replica while offline.
5. Replayed reasoning/output text and Tool summaries match content and order.
6. An unknown generic tool renders without a dedicated type.
7. Expanding a detail issues only a read-only request; no cursor or execution
   count changes.
8. Large fields are not inlined; a failed detail/artifact digest is never
   displayed as verified.
9. Another requester cannot read the Session Log or details.
10. Unauthorized workspace / profile escalation → zero executions.
11. Active Attempt crash → `outcome_unknown`; reconnect never auto-retries.
12. Same Request ID retry does not re-execute; different payload conflicts.
13. Snapshot + incremental chaining leaves no event gaps.
14. Unknown required control semantics fail closed.
15. Host compatibility: fake host emits context.injected, dynamic tool
    loading, one unrecognized optional host event, normal model output, one
    ordinary Tool Call, Attempt completed. With the first three unrecognized:
    the Attempt completes normally, output and Tool summary sync completely,
    cursors keep advancing, reconnect replay never wedges, execution count
    does not increase, and no "unsupported host event" failure appears.
16. A fixture whose unknown host event carries final answer text: the adapter
    must not silently drop it while reporting the replica complete.

Plus the original fault cases (lost acceptance reply; requester crash after
event, before cursor commit; cursor discontinuity / attempt mismatch rejects
recovery), all asserting actual execution counts.

## 14. Explicit R1-A non-goals

Steer/queue scheduling; existing-Session discovery, attach, history sharing;
concurrent local+remote submission; dsh2pi; MCP/A2A; SSH-like Mode 2; full
DSH UI; Rovewire-server deployment/accounts; multi-client Gateway scheduling.
