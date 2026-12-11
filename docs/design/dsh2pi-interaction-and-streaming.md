# dsh2pi interactive session design: attachments, live streaming, and typed input

Status: **approved design; not implemented.** This note records three
architecture decisions that extend the frozen `host_session_v1` contract in
[`dsh2pi-host-session-wiring.md`](dsh2pi-host-session-wiring.md). It does not
change that capability, the seven reused Native API operations, or the Hello
`required`/`optional` name list. The surfaces below belong to a **separate
optional capability**, working name `host_interaction_v1`. The capability name
and the operation names remain a freeze decision; no wire or runtime change is
claimed here.

| # | Decision | Surface |
| --- | --- | --- |
| 1 | Attachments use an independent data plane and a blocking input barrier. Attachment bytes never enter the control-plane prompt; the prompt carries only references. The turn is blocked until every attachment is uploaded, hash-verified, and available for the host to splice into context, with explicit timeout and failure-unlock boundaries. | Attachment channel and input barrier |
| 2 | Send is immediate and rendering is live. Pressing Send appends an optimistic message and enters the running state at once; the backend streams thinking status, text deltas, and tool-call state as they happen instead of waiting for a settled snapshot. | Requester UI and `host_live` |
| 3 | Remote slash commands and `@` references are wired through the host. In a remote session, the `/` panel and the `@` file/conversation panel load real capabilities and workspace entries from the Pi host, and the selected item is passed through to Pi execution in full. | Composer catalogs and typed submission |

`host_session_v1` keeps decision 10 of the parent note: unknown slash, reference,
or attachment input is `unsupported_capability`, never prompt text. This note
defines the separate capability that lifts that limit only after it is
negotiated.

## 1. Boundaries and negotiation

- The new surfaces are gated by a separate optional capability. Advertise it
  only when the host and the Gateway both support typed input, the attachment
  channel, and live frames. A Gateway that only implements `host_session_v1`
  never advertises it.
- The capability requires `host_session_v1` on the same link. It cannot be used
  to reach a session that was not bound through the host-session path.
- Absent capability: the composer shows local-only behavior for local sessions,
  and for a remote session shows the `/` and `@` panels as unavailable, offers no
  attachment picker, and refuses a forced typed submission with
  `unsupported_capability`. It never synthesizes a local command list for a
  remote host and never sends a literal `/command` or `@file` string as prompt
  text.
- The frozen `submit_turn` keeps its exact request fields. Typed submissions use
  the gated `host_interaction_submit` operation below; `submit_turn` remains the
  plain-prompt path and never carries an attachment or a typed segment.
- All authorization rechecks of the parent note apply unchanged: device trust,
  binding ownership, workspace read/continue grants, and adapter-local
  adoption/lease. Typed input adds no authority.

## 2. Attachment data plane

### 2.1 Principle

An attachment is transferred over a channel independent of the prompt. Bytes are
never serialized into `prompt`, into the control-plane JSON, or into the
canonical event log. The prompt carries only opaque references. The transfer
reuses the resumable, content-addressed artifact data plane of
[ADR 005](../decisions/005-artifact-publication.md): a single writer resumes at a
contiguous prefix, rejects overlapping, gapped, or oversized writes, checks the
declared byte length and SHA-256 before publication, and makes the verified
content available under its digest. Gateway staging is private. The adapter
materializes a committed attachment into the host workspace before the host runs
the turn.

### 2.2 Attachment descriptor and reference

```text
descriptor = { digest: "sha256:<hex>", byte_length, media_type, display_name }
reference  = { attachment_id, digest: "sha256:<hex>", byte_length, media_type,
               display_name }
```

- `digest` is SHA-256 over the exact bytes and is the identity used for
  deduplication and verification.
- `attachment_id` is opaque to the requester. A host filesystem path, staging
  path, or session-file name is never sent over the wire.
- `display_name` is untrusted presentation text. It does not select a path.
- An identical blob already committed under the same digest is reused; the
  upload becomes a no-op that returns the existing `attachment_id`.

### 2.3 Proposed gated operations (provisional names)

The byte stream itself uses the existing resumable artifact transfer. The
following JSON operations bracket and verify it; their names remain a freeze
decision.

```text
host_attachment_begin {
  request_id, session_id, barrier_id,
  descriptor
} -> { upload_id, resume_offset }

host_attachment_status { upload_id }
  -> { state: "uploading" | "verifying" | "committed" | "failed" | "expired",
       received, digest_verified }

host_attachment_commit { upload_id }
  -> { attachment_id, digest, byte_length, media_type, display_name }
```

- `host_attachment_begin` is idempotent by `(requester, request_id)`; a replay
  returns the same `upload_id` and current `resume_offset`.
- `host_attachment_commit` is the only point that mints an `attachment_id`. It
  re-reads the staged file, checks length and SHA-256, and publishes atomically.
  A mismatch, truncation, or oversize is a typed failure and leaves no partial
  attachment visible.
- Upload and commit require the same continue binding that would submit the
  turn. A read-only binding cannot upload.

### 2.4 Blocking input barrier

A barrier groups the attachments of one turn. It is created when the first
attachment is registered and is identified by `barrier_id`.

| State | Entered when | Submission allowed |
| --- | --- | --- |
| `collecting` | at least one attachment is registered, not all committed | no |
| `verifying` | all bytes are received and length/digest checks are running | no |
| `ready` | every attachment is committed and materialized for the host | yes, once |
| `failed` | any attachment fails verification, size, storage, or authorization | no; the turn fails typed |
| `expired` | a deadline in section 2.5 passes | no; the turn fails typed |

While a barrier is in `collecting` or `verifying`, the following are barred for
that session:

- `host_interaction_submit` for the pending turn;
- steering or interjection messages that would join that same turn.

The bar is per session. It does not block other sessions, reads, history, or
detail. At most one steering message is held behind a barrier; a further attempt
is `session_busy`. The held steering message inherits the barrier outcome and is
never silently sent.

### 2.5 Timeout and failure-unlock boundaries

The barrier must always terminate, so it can never lock a session permanently.

| Boundary | Value | Effect |
| --- | --- | --- |
| Per-attachment no-progress | 120000 ms without new bytes | that attachment becomes `failed` |
| Verification | 30000 ms for the final length/digest check | that attachment becomes `failed` |
| Absolute barrier deadline | 600000 ms from barrier creation | barrier becomes `expired` |

- `failed`: the first negative terminal event releases the barrier and the
  session lock immediately. The pending turn does not submit and fails with a
  typed error (`attachment_invalid`, `payload_too_large`, or `grant_denied`). No
  partial attachment is attached. The user may remove the failed item and start
  a new barrier; the session is idle and usable.
- `expired`: at the absolute deadline the barrier releases the lock and the
  pending turn fails with `attachment_barrier_timeout`. Queued steering behind
  the same barrier fails the same way. No partial attachment is attached.
- The barrier is all-or-nothing. If any member fails, nothing from that barrier
  is attached to the turn.
- A reconnect re-derives the barrier from durable upload records; an orphaned
  barrier with no live requester expires at its deadline instead of waiting
  forever.
- No terminal barrier state ever blocks a later, independent turn.

### 2.6 Durability and bounds

- Upload records and committed blobs are durable at the Gateway. A committed
  `attachment_id` stays valid across requester and Gateway reconnects until its
  retention policy expires it.
- A retry of the same `request_id` returns the original turn receipt; a retry
  with a new turn may reuse an existing committed blob by digest.
- Per-turn bounds are part of the capability constraints: a provisional default
  of 32 attachments and a 64 MiB total per turn, configurable by the host, with
  the artifact transfer limits of ADR 005 as the hard ceiling. The host enforces
  them before model execution, not after.

## 3. Send-immediate and live streaming

### 3.1 Optimistic send

- Pressing Send appends a provisional user row immediately, enters the running
  state, and clears the composer. The UI does not wait for a pull or a settled
  snapshot.
- If admission rejects the turn before dispatch, the provisional row is marked
  failed in place and the draft is restored. A rejected turn never leaves a
  phantom user message.
- The provisional row reconciles against the durable `user_input` cursor; the
  durable final reconciles against the assistant final. A transient frame is a
  draft and never creates a second durable message.

### 3.2 Live frames

The backend pushes transient frames over `host_live` for the life of the
Attempt: `run_started`, `thinking_delta` (or a thinking status when reasoning
text is not publishable), `text_delta`, `tool_started`, `tool_updated`,
`tool_finished`, and `run_settled`. The frame kinds and correlation rules are the
ones already defined in the parent note and
[`dsh2pi-wire-change-request.md`](dsh2pi-wire-change-request.md) section 4.4.

- Frames stay ephemeral: no Core cursor, no acknowledgement, no replay. Durable
  history remains final-only and exactly once.
- Reasoning text follows the host's existing reasoning-publish policy. When text
  is not publishable, the UI still shows a thinking status, never fabricated
  content.
- On reconnect the requester discards transient state and pulls the durable
  suffix from its saved cursor. A late frame after its durable final is dropped.
- A host that cannot stream is a display gap for this feature, not an execution
  failure; the capability advertises the streaming surface and the acceptance
  gate does not mark it green when frames are absent.

## 4. Remote slash commands and `@` references

### 4.1 Principle

In a remote session the composer panels are backed by the host, not by the local
DSH installation. The `/` panel lists the commands the Pi host actually exposes;
the `@` panel searches the host workspace files and sessions the requester is
authorized to reference. The selected item is passed through to Pi as structured
input, not flattened into prompt text, so Pi executes exactly what the user
chose.

### 4.2 Proposed gated operations (provisional names)

```text
host_commands { session_id, host_ref? }
  -> { commands: [{ command, title, description, args_schema?, source,
                    available }] }

host_references {
  session_id, query, kinds: ["file" | "session"], limit, cursor?
} -> { items: [{ ref_id, kind, label, detail?, source }], next_cursor? }

host_interaction_submit {
  request_id, session_id,
  segments: [
    { type: "text", text }
  | { type: "command", command, args? }
  | { type: "reference", ref_id }
  | { type: "attachment", attachment_id }
  ],
  barrier_id?
} -> { accepted: true, state }
```

- `host_commands` returns only commands the host will accept for this session
  and requester. `available: false` entries are shown disabled, not hidden
  silently, so the user sees that a host lacks a command.
- `host_references` is paginated and returns opaque `ref_id` values with plain
  text labels. Absolute paths, session-file names, and credentials never leave
  the host. A stale `ref_id` after a host change is `not_found` or
  `stale_cursor` and the panel refreshes.
- `host_interaction_submit` preserves segment order so a mixed turn (text, then
  command, then reference, then attachment) executes in the order composed.
- A command that does not run a model turn uses the existing `handled`
  disposition and reports its own command result without fabricating a model
  round. A command that does run a model turn is a normal Attempt.

### 4.3 Fallback

- Without the capability, both panels are unavailable for a remote session and
  the composer will not accept a typed segment. Local sessions keep their local
  behavior.
- A user-entered `/` or `@` that the host does not accept is a typed
  `unsupported_capability`; it is never reinterpreted as prompt text and never
  run locally on behalf of the remote host.

## 5. Relationship to `host_session_v1`

- `host_session_v1` is unchanged. Its decision 10 still makes unknown typed input
  `unsupported_capability`, and its non-goals still exclude typed slash,
  reference, and attachment handling from that capability.
- This note is the follow-up capability referenced by section 12.2 of the parent
  note. It reuses the same binding, authorization, cursor, detail, live, and
  recovery machinery.
- Rollback is removing the optional capability: remote sessions fall back to
  plain prompts with no attachment, command, or reference input, and existing
  `host_session_v1` behavior is untouched.

## 6. Failure, privacy, and evidence rules

| Area | Rule |
| --- | --- |
| Attachment integrity | Verify exact length and SHA-256 before commit; a mismatch publishes nothing and leaves any prior verified blob intact. |
| Attachment isolation | Private Gateway staging; host path resolution stays host-side; only an opaque `attachment_id` crosses the wire. |
| Barrier | Every barrier ends `ready`, `failed`, or `expired`; a crash or reconnect never leaves a session permanently locked. |
| Streaming | Transient frames carry no cursor and are never replayed; durable finals are exactly once and never synthesized from a frame. |
| Typed input | Unknown command, reference, or attachment is a typed failure, never prompt smuggling and never local execution for a remote host. |
| Authorization | Typed input and attachments require the same continue binding as a plain submission; read-only bindings cannot submit. |

### 6.1 Acceptance matrix (design; all rows to implement)

| # | Case | Expected behavior |
| --- | --- | --- |
| 1 | Attachment uploaded and verified before submit | submit is barred until `ready`; the prompt carries only the reference |
| 2 | Barrier absolute deadline passes | barrier `expired`; turn fails `attachment_barrier_timeout`; session stays usable |
| 3 | Attachment digest mismatch | attachment `failed`; turn not submitted; no partial attachment visible |
| 4 | Send pressed | provisional user row and running state appear before any settled snapshot |
| 5 | Slow model reply | thinking/text/tool frames are visible before settlement |
| 6 | Reconnect mid-run | no duplicate final; transient state is discarded and the durable suffix is pulled |
| 7 | Remote `/` panel | lists host commands, not local commands |
| 8 | Remote `@` panel | searches host files/sessions with opaque references |
| 9 | Mixed text + command + reference turn | segments execute in composed order |
| 10 | Host without the capability | panels and attachment picker unavailable; typed submit is `unsupported_capability` |

## 7. Non-goals

- no attachment bytes in the prompt, control plane, or canonical event log;
- no token-level durable streaming of assistant text;
- no local execution of a remote host's command or reference;
- no unbounded attachment buffer, queue, or barrier;
- no change to `host_session_v1` or to the seven frozen Native API operation
  shapes;
- the exact capability name, operation names, and default limits are a
  coordinator/freeze decision, not settled by this note.

