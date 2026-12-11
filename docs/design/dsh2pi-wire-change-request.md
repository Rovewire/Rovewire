# dsh2pi minimal wire/Core change request

Status: **approved and implemented on main**. The optional capability, Core
binding/import state, Gateway operations and the DSH requester landed in runtime
[#253](https://github.com/Rovewire/Rovewire/pull/253) through
[#257](https://github.com/Rovewire/Rovewire/pull/257). The Pi connector is in
[pi-Rovewire](https://github.com/Rovewire/pi-Rovewire). A WSL-hosted real chain
passed; Windows-native real-stack acceptance and publication remain open.

Related design: `docs/design/dsh2pi-pi-host-adapter.md`
(PR: `docs(dsh2pi): Pi host adapter design and interface review`).

## 1. Scope and non-expansion

Add an **optional, versioned host-session capability** so a Gateway can expose a
non-DSH host (Pi first) as a first-class session source. The working capability
name is `host_session_v1`; the name is an optional label and the operation names
are frozen in `dsh2pi-host-session-wiring.md`. It is not `dsh_session_v1`, because DSH's
loopback semantics are not Pi semantics.

This note is deliberately narrow:

- it does **not** modify the seven frozen Native API operation shapes;
- it does **not** modify the Hello `required`/`optional` name-list shape;
- it does **not** add a field to any existing operation, including
  `submit_turn`;
- it does **not** add a required capability, a Host field to
  `create_session`, or a profile-based host selector;
- every addition below is part of the optional capability and is unreachable
  unless that capability is negotiated.

`create_session`, `submit_turn`, `events_after`, `ack_cursor`,
`get_session_snapshot`, `get_detail`, and `lookup` are reused unchanged.

### 1.1 Review disposition

| Review point | Resolution in this revision | Remaining coordinator decision |
| --- | --- | --- |
| Keep the optional name `host_session_v1` without expanding the frozen surface by implication | The name is retained only as an optional capability label. The seven operation shapes and the Hello name-list shape are explicitly unchanged (section 2). All additions are gated and listed in section 4. | Operation names inside the capability. |
| Preserve the current Hello `required`/`optional` name-list shape | Hello remains exactly `{"revision":"...","required":[...],"optional":[...]}`. No per-capability object or metadata is put in Hello; per-host metadata is queried after negotiation (section 3). | Whether the optional name rides revision 1 or requires a new Hello revision under the freeze's change control. |
| Preserve existing `submit_turn` request fields | `submit_turn` keeps exactly `request_id`, `session_id`, and `prompt` (section 2). No profile digest, host field, or attestation is added. | None. |
| Query per-host operation metadata after negotiation | A gated `host_describe` operation returns host references, supported operations, import/live/busy constraints, and creation routing (section 3.1). | None. |
| Define how a new Session selects Pi; reuse `create_session` only when it routes unambiguously, otherwise propose an additive capability-gated operation and document old-peer behavior | Section 5 defines the routing rule: reuse `create_session` only when `host_describe` reports exactly one routable host overall with `create_session.routing: "unambiguous"` **and the node creates the native binding with it**; otherwise use gated `host_create_session`. A forced operation on an old peer is `unsupported_capability`; no fallback to an ambiguous `create_session`. | Whether to ship `host_create_session` in v1 or constrain dsh2pi nodes to a single host and rely only on `create_session`; the typed error for an ambiguous multi-host `create_session`. |
| Make bind idempotent and key it by an opaque native reference to a persistent host instance/profile plus native Session identity | `host_bind` is idempotent by `(requester, request_id)` and unique by `(host_ref, native_session_id)`. `host_ref` is opaque, stable across adapter restarts, and contains no path or credential (section 6). | None. |
| Core owns binding uniqueness, canonical cursor, and import dedup; adapter owns native paths, checkpoints, adoption, and process leases | The ownership split is explicit in section 6.2. Core never sees a native path; the adapter never owns a Core cursor. | None. |
| Define a bounded import cut and its handoff to live events; no requester-uploaded history or requester-supplied ownership assertion | Section 7 fixes a native import cut at first bind, imports in bounded pages up to that cut, and hands off live events after it. Request bodies contain no entries and no attestation. | Import page bounds and maximum partial-import time. |
| Separate read, existing-session continuation, and new-session creation; recheck authorization on history, detail, subscriptions, and submission | Section 8 defines three authority classes. Read mode needs a read grant; continuation needs execution access and local adoption, not the create grant; creation needs create + execution + local registration. Every history/detail/subscribe/submit call rechecks authorization. | Exact scope of continuation execution access (workspace-level versus per-session) and any default trust/grant change, which requires a separate proposal. |
| State where transient text/tool updates travel and how they reconcile with durable finals without duplicate messages | Section 9 defines the optional ephemeral `host_live` pull. It has no Core cursor, acknowledgement, or replay. Transient frames correlate with durable finals by `attempt_id` and `tool_call_id`; the client replaces the transient draft and never creates a second durable message. | Whether `host_live` ships in v1 or v1 is final-only over the durable wire; if not, the pre-settle visibility requirement is unmet, not skipped. |
| Unknown required semantics fail explicitly, not passed through as prompt text | Section 10.6 makes unknown required capability, operation, or host event fail explicitly. Unknown slash/reference/attachment text is never passed through as a prompt; typed interaction is follow-up. | A separate optional interaction capability. |
| Spell out acceptance, pre-dispatch failure, and ambiguous dispatch separately | Section 10 defines all three states with distinct evidence and recovery. Acceptance is not completion; a proven pre-dispatch failure is not `outcome_unknown`; an ambiguous dispatch is `outcome_unknown` and is never auto-resubmitted. | Busy typed error code. |
| Replay the durable outbox without rerunning prompts; mark unprovable outcomes unknown | Section 10.5 replays durable outbox entries with their original ingress identity; Core dedups and returns the original cursor. Prompt dispatch is never replayed. An unprovable receipt/completion is `outcome_unknown`. | None. |
| A disabled or unknown capability is not an empty catalog | Section 3.3 requires an explicit "host sessions unavailable" state. An absent capability or a forced operation is `unsupported_capability`; `hosts: []` means no host configured, not "disabled". No synthesized empty session list. | None. |
| Recommend a separate optional interaction capability for typed slash actions, references, and attachments once the base Pi Session path is proven | The separate optional capability is now specified in `dsh2pi-interaction-and-streaming.md` (attachments, live streaming, and remote slash/`@` pass-through). Unknown command/reference/attachment semantics are not part of `host_session_v1` and are never smuggled into prompt text. | Freeze the capability and operation names before implementation. |

## 2. Frozen surface check

The seven operations keep their exact request fields:

| `method` | Request fields besides `method` |
| --- | --- |
| `create_session` | `request_id`, `workspace_id`, `profile_json` |
| `submit_turn` | `request_id`, `session_id`, `prompt` |
| `events_after` | `session_id`, `saved_cursor`, `max_entries` |
| `ack_cursor` | `session_id`, `cursor` |
| `get_session_snapshot` | `session_id`, `after_cursor`, `max_entries` |
| `get_detail` | `session_id`, `detail_ref` |
| `lookup` | `request_id` |

The negotiation Hello keeps its current shape:

```json
{"revision":"1","required":["native_api","session_pull"],"optional":[]}
```

Rules:

- The only proposed Hello change is one **optional name**, `host_session_v1`.
  `required` is not changed; making the capability required is not proposed.
- There is no capability object, per-host metadata, operations array, or
  constraint block in Hello. Those are queried after negotiation.
- `submit_turn` does not gain a `profile_digest` field. The profile digest is
  Session state established by `create_session`/`host_create_session`.
- No existing event, receipt, snapshot, cursor, error code, or record format is
  retyped. Additions are new gated operations and additive Core state.
- Because the Native API freeze says a capability name, operation, or request
  field addition is a wire revision change, this note does **not** assert that
  `host_session_v1` can ride revision 1 without an explicit freeze decision. The
  revision mechanics are a coordinator decision (section 14).

## 3. Negotiation and per-host metadata

### 3.1 `host_describe`

After the optional capability is negotiated, the client queries the host set
rather than inferring operations from the capability name:

```text
host_describe {}
  -> {
       hosts: [{
         host_ref,                    // opaque, stable, no path
         display_name,
         operations: ["catalog", "bind", "create", "live", "cancel", ...],
         constraints: {
           import: { max_entries, max_bytes },
           live: { supported: true|false, mode: "ephemeral" },
           busy: { behavior: "reject"|"queue"|"unsupported" },
           cancel: { supported: true|false },
           create_session: { routing: "unambiguous"|"explicit_required" }
         }
       }]
     }
```

- `host_ref` identifies a persistent host instance/profile (for example an
  adapter-owned Pi agent directory and session-directory namespace). It is
  opaque, contains no filesystem path or credential, and is stable across
  adapter restarts.
- `operations` is the actual per-host operation set. A host may support
  `catalog`/`bind`/`create` but not `live` or `cancel`.
- A disabled or absent capability is not represented as an empty `hosts` list.
  `hosts: []` means the capability is present but no host is configured. An
  absent capability means "host sessions unavailable" (section 3.3).
- Metadata is queried after negotiation and refreshed when the client observes
  a host-topology change. It is not cached indefinitely, because adding or
  removing a host changes `create_session.routing`.

### 3.2 Old-peer behavior

Old-peer behavior depends on the revision decision in section 2:

- **Optional name under the current revision (freeze amendment):** a new dialer
  offering `host_session_v1` to an old acceptor gets an omission in the
  acceptor's selection; the client disables host-session discovery and does not
  call any gated operation. An old dialer never offers the capability; a new
  acceptor keeps the existing DSH-only behavior and does not expose host
  operations to that link.
- **New Hello revision:** an old peer rejects the new revision with
  `unsupported_capability`. Old-peer connectivity then requires an approved
  dual-revision transition; until that transition exists, a new dialer must not
  assume an old peer can negotiate the capability.
- If a client forces a gated operation on a peer that did not negotiate it, the
  peer returns `unsupported_capability`. It must not reinterpret the request as
  an existing operation or as empty results.
- If a host has no Pi bridge, the capability is omitted even if the Gateway
  otherwise supports the revision. The Hello list shape is unchanged in every
  case.

### 3.3 Disabled and unknown capabilities

| Situation | Required client-visible result |
| --- | --- |
| capability not offered / negotiation omitted it | host sessions unavailable; no catalog call; no empty session list |
| capability offered but no host configured (`hosts: []`) | host sessions available with zero hosts; distinct from unavailable |
| forced operation on a peer without the capability | `unsupported_capability` |
| operation not in that host's `operations` | `unsupported_capability`; do not guess or fall back to prompt text |
| capability disabled by local policy | not advertised; same unavailable state, never an empty catalog |

## 4. Proposed gated operations

All operations are authenticated and authorized per peer before any data is
returned. Discovery, history, detail, subscription, and submission cannot bypass
the same checks.

### 4.1 `host_catalog`

```text
host_catalog { host_refs?: string[], workspace_ids?: string[] }
  -> {
       workspaces: [{
         workspace_id, title,
         can_read, can_continue, can_create
       }],
       sessions: [{
         host_ref, native_session_id, workspace_id, title, busy,
         created_at, modified_at, message_count,
         binding?: { session_id, mode }     // requester-scoped only
       }]
     }
```

- Only authenticated, authorized workspaces are returned.
- No absolute host paths, credentials, raw prompts, extension metadata, native
  checkpoint values, or session-file names.
- `can_read`, `can_continue`, and `can_create` are the three authority classes
  of section 8, not a single "grant". A client must not treat `can_read` as
  permission to submit.
- `busy` is true only when the adapter owns the live runtime for that session;
  it is not a liveness claim about an external Pi process.
- `binding` is present only for the calling requester's own binding. It is not a
  cross-requester directory.
- The requester matches `binding.session_id` to the session row to learn the
  native Session identity; the catalog does not add a separate native binding
  object to the frozen Session record.
- Unregistered sessions are hidden or grouped without paths under host policy;
  the catalog never enables remote workspace registration.

### 4.2 `host_bind`

```text
host_bind {
  request_id,
  host_ref,
  native_session_id,
  mode: "read" | "continue",
  import_after?: string,       // opaque progress token, omitted on first call
  max_entries?: integer        // hint, clamped by the host
}
  -> {
       session_id,
       binding_id,
       mode,
       cursor,                 // canonical watermark, or 0 when no history was imported
       import?: {              // present only when the read grant allows import
         cut_native_entry_id,
         imported_through,
         has_more,
         next_import_after?
       },
       adaptation_complete: true|false,
       gaps: []
     }
```

Rules:

- `host_bind` is idempotent by `(requester, request_id)` and unique by
  `(host_ref, native_session_id)`. The immutable fingerprint is
  `(host_ref, native_session_id, mode)`; `import_after` and `max_entries` are
  progress/flow-control inputs, not part of the fingerprint.
- A repeated request with the same fingerprint and a later `import_after`
  resumes the same binding page; it never creates a second Core session.
- `import_after` is an opaque resume token minted by the adapter. The requester
  cannot choose an arbitrary native position, skip entries, or reuse a token
  from another binding; such a token is rejected as `invalid_request`, and a
  regressing token as `stale_cursor`.
- If `(host_ref, native_session_id)` is already bound to the same requester, the
  original `session_id`/`binding_id` is returned. A different requester gets
  `grant_denied`; a second Core session for the same native identity is
  `conflict`. Cross-requester sharing is out of scope in v1.
- `mode: "read"` imports history and creates a read-only binding. It requires a
  workspace read grant and no execution access. It never acquires a write lease.
- `mode: "continue"` creates or upgrades a binding for continuation. It requires
  execution access to the native session and a **local host-side adoption**.
  It does not require the workspace create grant. A mode upgrade uses a new
  `request_id`; reusing the read request ID with a different mode is `conflict`.
  Continuation does not imply read: importing history during a continue bind
  additionally requires the workspace read grant. Without that grant the
  binding is continuation-only and returns no imported entries.
- For a continuation-only binding without the workspace read grant, `import` is
  omitted, `cursor` is 0, and no native entry identity or checkpoint is
  returned. History, detail, and live remain closed; the continuation grant
  never leaks read metadata. An `import_after` supplied on such a binding is
  `grant_denied`.
- If the native cwd does not map to a locally registered workspace, bind is
  rejected. The requester never supplies a path or chooses the workspace.
- There is no `attestation` field. A requester cannot assert `operator_closed`,
  ownership, or an adapter-created status. Adoption is recorded by the adapter,
  not supplied by the wire.
- `host_bind` does not create a Task or Attempt and never executes a turn.
- `cursor` is the canonical Core watermark after the imported page; it is not a
  native position. `import.cut_native_entry_id` is fixed on the first bind and
  never advances during one import.
- `import.has_more` is true exactly when more native entries remain below the
  fixed cut. The client resumes with `import_after = next_import_after`.
- `adaptation_complete: false` means the adapter found a native history gap or
  unknown required entry; the imported prefix must not be presented as complete
  history. One durable `adaptation_gap` marker is emitted at a stable position.

### 4.3 `host_create_session`

This operation is used only when `create_session` is ambiguous or cannot create
the native binding (section 5).

```text
host_create_session {
  request_id,
  host_ref,
  workspace_id,
  profile_json
}
  -> {
       session_id,
       native_session_id,
       binding_id,
       cursor,
       state                    // accepted; no Attempt is created
     }
```

Rules:

- Requires a trusted device, the workspace create grant, execution access, and
  an already locally registered workspace. It never registers a workspace.
- Idempotent by `(requester, request_id)` with fingerprint
  `(host_ref, workspace_id, profile)`. A replay returns the original Session and
  native binding; a changed fingerprint is `conflict`.
- The adapter creates exactly one native session. If Pi supports a deterministic
  session ID, the adapter mints it from `(requester, host_ref, request_id)` so a
  lost reply can be resolved without a second native session. If it does not, the
  adapter journal is the recovery source; an unprovable creation is
  `outcome_unknown` and is never retried as a new native session.
- The operation creates no Task, Attempt, or model run. The returned `cursor`
  may be 0 (no history) or the canonical watermark of the created binding.
- On an old peer without the capability, this operation is
  `unsupported_capability`. A client must not fall back to an ambiguous
  `create_session`, because that could target DSH or another host.

### 4.4 `host_live` (optional)

```text
host_live {
  session_id,
  after_live_checkpoint?: string,
  max_frames?: integer
}
  -> {
       frames: [{
         kind: "text_delta" | "thinking_delta" |
               "tool_started" | "tool_updated" | "tool_finished" |
               "run_started" | "run_settled",
         attempt_id,
         tool_call_id?,
         native_checkpoint,
         transient: true,
         text?,
         status?,
         outcome?
       }],
       next_live_checkpoint?,
       has_more
     }
```

- `host_live` is an ephemeral, bounded pull, not a durable log stream. It is
  reachable only when the host advertises `live.supported`.
- Frames have no `session_cursor`, no acknowledgement, and no replay. They are
  lost on adapter restart and never enter the canonical Session Log or outbox.
- `native_checkpoint` is adapter-local progress, not a display cursor.
- Frames carry `attempt_id` and `tool_call_id` where available so the client can
  correlate them with the durable final. Text deltas are coalesced into an
  attempt-scoped draft; the durable assistant final for that Attempt supersedes
  the draft.
- If `live.supported` is false, the client renders final-only; this is a display
  degradation, not an execution failure.

### 4.5 `host_cancel` (optional)

```text
host_cancel { session_id, attempt_id, request_id }
  -> { cancelled: true, evidence: { agent_settled_aborted: true } }
```

- Cancellation targets only the matching active Attempt and rechecks
  authorization.
- `cancelled: true` requires host evidence that the matching run aborted
  (`agent_settled.aborted === true` and a terminal entry). A bare `abort` success
  is not evidence.
- Missing evidence is a typed error: `unsupported_capability` when the host has
  no cancellation primitive, `not_found` when the Attempt is not active,
  `conflict` when it does not match. No `cancelled: true` is returned without
  evidence.
- If the host does not advertise `cancel`, the operation is
  `unsupported_capability`.

### 4.6 Reused operations

- `submit_turn` is the existing submission contract. It requires a `continue`
  binding, execution access, and the same requester that owns the binding. An
  idle Session admits one Task/Attempt; a busy Session is rejected (v1) and does
  not double-write. Request-idempotency and conflict rules are unchanged.
- `events_after`, `get_session_snapshot`, `get_detail`, and `ack_cursor` keep
  their current shapes and semantics. They read the canonical Core log; native
  positions and live checkpoints are never accepted as display cursors.
- `lookup` remains the only lost-reply recovery path and never re-executes.
- Authorization is rechecked on every reused operation, including history pages,
  detail fetches, subscriptions, and submission (section 8).

## 5. New-session host selection

`create_session` has no Host field, and this note does not add one. The routing
rule is therefore explicit:

1. The client calls `host_describe` and reads
   `create_session.routing` for each host.
2. If the node has exactly one routable host **overall** (not merely one host in
   this capability) and that host reports `routing: "unambiguous"`, the client
   may reuse the frozen `create_session` with its existing fields. The node
   routes that Session to the reported host.

   Reuse is valid only if the node creates the native host binding as part of
   the same logical Session creation; that binding is in `continue` mode and the
   node enforces the create + execution authority of section 8. The frozen
   Session record is not extended with a native ID; the requester matches the
   returned `session_id` to its requester-scoped catalog row to learn the native
   identity. If the node cannot create the binding with `create_session`, the
   routing is not sufficient and the client must use `host_create_session`.
3. If the node has multiple routable hosts or reports
   `routing: "explicit_required"`, the client must use the gated
   `host_create_session` with the chosen `host_ref`.
4. A client must not guess the host from `profile_json`, a workspace name, a
   default profile, or the capability name. No such selector is defined.
5. If the topology changes, the client re-queries `host_describe`; a stale
   assumption is not a contract.

Old-peer behavior:

- An old peer does not advertise the capability. A forced
  `host_create_session` is `unsupported_capability`.
- An old client may still call `create_session`; it reaches the node's only host
  if the routing is unambiguous **and the node creates the binding**. If the
  node has more than one host, it must not guess. A forced `create_session`
  returns a typed ambiguity error; the exact code is an open coordinator
  decision (candidates: `unsupported_capability` or a new `ambiguous_host`
  code). It is never silently routed to Pi.
- A new client must not fall back from an absent capability to `create_session`
  when it specifically needs Pi and the routing is not known to be unambiguous.

## 6. Identity, binding, and ownership

### 6.1 Opaque host reference

- `host_ref` identifies a persistent host instance/profile. It is stable across
  adapter restarts, opaque to Core and the requester, and contains no native
  path, file name, credential, or user identifier.
- Native identity is `(host_ref, native_session_id)`, where
  `native_session_id` is Pi's header UUID. Paths are never sent; titles are
  presentation-only, untrusted plain text.
- `workspace_id` is stored for authorization and presentation, but it is not
  part of the native identity key. The adapter resolves the native cwd to a
  locally registered workspace; the requester does not choose the path.

### 6.2 Ownership split

| State or action | Owner | Rule |
| --- | --- | --- |
| binding uniqueness `(host_ref, native_session_id)` | Core | one canonical binding at a time; same requester replay returns it; another requester is denied; a second Core session conflicts |
| canonical `session_cursor` and log order | Core | gap-free, assigned and committed by Core only |
| native-entry import dedup | Core | unique by `(host_ref, native_session_id, native_entry_id)`; a redelivered entry returns the original cursor |
| native paths, session files, checkpoints | adapter | never sent to Core or the requester |
| adoption of a closed session | adapter, local host action | never accepted from the wire |
| process leases and exclusivity | adapter | per-state-directory advisory lease; external Pi occupancy is not claimed |
| transient/live buffering | adapter | ephemeral, no Core cursor, lost on restart |

- Core's additive state is: a host binding row (`session_id`, `host_ref`,
  `workspace_id`, `native_session_id`, `mode`, `binding_id`, profile digest,
  import watermark, binding state), an additive native-entry dedup index, and
  import progress. No existing Session row changes meaning.
- Rows without a host binding remain DSH-only. Existing cursors, receipts,
  snapshots, and events are untouched.
- There is no automatic migration and no rewrite. Removing the capability is a
  valid rollback; imported history stays canonical but is no longer advanced.

## 7. Bounded import cut and live handoff

1. On the first successful bind with read authorization, the adapter fixes
   `cut_native_entry_id` at the current native head. The cut is returned to the
   client and stored with the binding.
2. Core imports only entries at or before the cut, oldest first, in bounded
   pages (`import.max_entries`/`max_bytes` from `host_describe`). Each imported
   entry is deduplicated by `(host_ref, native_session_id, native_entry_id)` and
   receives a normal canonical cursor. `imported_through` and `has_more` report
   progress; `next_import_after` is an opaque adapter checkpoint.
3. Import creates no Task, Attempt, model run, or synthetic user message.
4. While import is incomplete, the adapter buffers live events but does not
   publish them into the canonical log. A live event at or before the cut is
   either the already-imported native entry (dedup, original cursor) or an
   explicit adaptation gap; it is never a second canonical event.
5. When `has_more` is false, the handoff is complete: live events after the cut
   are accepted, deduplicated by native identity, and assigned cursors in order.
   A later bind with the same fingerprint does not move the cut; it resumes the
   same import or returns the completed watermark.
6. If the native history was truncated, compacted, or otherwise cannot supply
   an entry below the cut, the adapter reports an `adaptation_gap` and
   `adaptation_complete: false`. It must not present the prefix as continuous.
7. No requester-uploaded history exists. Request bodies have no entry array and
   no ownership assertion. `import_after` is only the adapter-issued resume
   token; the requester cannot choose an arbitrary native checkpoint or skip
   unimported entries. Imported content is produced by the executor-side adapter
   and committed by Core.

## 8. Authorization model

### 8.1 Three authority classes

| Action | Authority | Local host requirement | Not sufficient |
| --- | --- | --- | --- |
| catalog, read history, detail, live subscription | trusted/paired device + workspace read grant | none; read-only, no write lease | execution grant, create grant |
| bind/continue an existing adopted session | trusted/paired device + execution access to that session | local adoption/approval + adapter lease; session closed or adapter-owned | workspace create grant alone; a read grant; a requester-supplied attestation |
| create a new native session | trusted/paired device + workspace create grant + execution access | workspace already locally registered; host routing unambiguous or explicit | read grant alone; remote workspace registration |
| submit into a bound session | continuation authority + binding mode `continue` | lease held by this adapter; session idle or explicit busy behavior | another requester's binding; a read-only binding |

- **Continuation is not creation.** A trusted device with execution access to a
  PC-adopted existing session can continue even when new-session creation in
  that workspace is denied. The create grant controls new Sessions only.
- **Workspace registration is local only.** No operation lets a peer register a
  workspace, add a path, or choose an unregistered directory.
- **No requester ownership assertion.** The adapter records adoption locally. A
  requester cannot promote a read binding to continue or assert
  `operator_closed`.
- **Explicit deny wins.** An explicit deny overrides any default or negotiated
  capability. Host adoption/approval is checked before continuation.
- **No default trust/grant change.** Any change to default device trust or
  implied grants is a separate proposal. This note makes none.

### 8.2 Recheck points

| Surface | Check on every call |
| --- | --- |
| `host_describe` | device trust; per-host metadata only, no workspace or session rows |
| `host_catalog` | device trust; per-workspace read grant; filter unauthorized rows |
| `host_bind` read | device trust; workspace read grant for the native cwd's registered workspace |
| `host_bind` continue | device trust; execution access; local adoption; binding owner; read grant only for history import |
| `host_create_session` | device trust; create + execution grants; local registration; profile validity |
| `events_after` / `get_session_snapshot` | device trust; read grant; binding owner; cursor validity |
| `get_detail` | device trust; read grant; detail belongs to the Session |
| `host_live` | device trust; read grant; owned adapter runtime |
| `submit_turn` | device trust; continue binding; execution access; binding owner; busy state |
| `host_cancel` | device trust; continue binding; matching active Attempt |
| `lookup` | requester scope; revoked/denied checks |

An observed revocation terminates live subscriptions and rejects subsequent
history/detail/submit calls. Already delivered Replica data is a local retention
concern; no remote-erasure claim is made.

## 9. Transient updates and durable finals

- **Durable**: canonical Session Log entries own `session_cursor`, are
  acknowledged, and are replayed after reconnect. Final assistant text and the
  terminal tool status are durable exactly once.
- **Transient**: `host_live` frames are ephemeral. They have no Core cursor, no
  acknowledgement, and no replay. They may be coalesced or dropped; losing them
  never fails an Attempt.
- Transient text is an attempt-scoped draft, not a message. The durable assistant
  final for that Attempt supersedes the draft. If Pi does not expose a stable
  text correlation, the client still correlates by `attempt_id`; it does not
  invent a second message.
- Transient tool progress correlates by `tool_call_id`. A `tool_started` frame
  shows running; the durable `tool_call` at the result is the terminal display.
  The client never creates a durable tool result from a transient frame.
- If a transient frame arrives after its durable final, it is dropped.
- On reconnect, the client discards transient state and pulls the durable suffix
  from its saved cursor (`events_after`) or installs a snapshot. It does not ask
  the server to replay transient frames.
- If `host_live` is absent, the client renders final-only. The durable rows of
  the slow fixture can still pass, but the pre-settle text/tool visibility
  requirement is **not met** and must be recorded as a display gap, not skipped.
  `host_live` is therefore required for the full Pi Session acceptance gate
  unless the coordinator changes that requirement.

## 10. Failure and evidence rules

### 10.1 Acceptance

- Core persists the request record, Task admission, and, when dispatch begins,
  an Attempt before any host side effect. The adapter persists the request
  intent in its journal before calling Pi. If a `handled` disposition proves no
  model run, any allocated Attempt is closed unproven; no Step or output is
  fabricated.
- `prompt` returning `success: true` with a disposition is **acceptance**, not
  completion. `accepted`/`running` are non-terminal.
- A duplicate request ID with the same fingerprint returns the original
  Session/Task/Attempt state; it never runs again. A different fingerprint is
  `conflict`.
- Two submissions with the same text and different request IDs are independent
  requests.

### 10.2 Pre-dispatch failure

A failure is pre-dispatch when it is proven before any `prompt` side effect:
profile rejection, unsupported capability, lease busy, missing model, spawn
failure, or another validation error. Then:

- there is no native user entry, no model round, and no Attempt allocation or
  execution;
- the request is reported as a typed failure, **not** `outcome_unknown`;
- no automatic retry occurs; a retry is a new request decision.

### 10.3 Ambiguous dispatch

A dispatch is ambiguous when the adapter cannot prove whether Pi received the
prompt, for example a crash after writing the prompt but before a durable native
user entry or acknowledgement. Then:

- the affected Task or allocated Attempt is left `outcome_unknown`; it is never
  automatically resubmitted;
- recovery reopens the same native session and looks for a persisted user entry
  matching the request intent;
- if found, the prompt is treated as received and reconciled from the native
  log; if not provably received, it remains `outcome_unknown`;
- a `handled` disposition with no model run is not `started` or `queued` and
  does not fabricate a model-run Attempt or output; if an Attempt was already
  allocated at dispatch, it is closed unproven (`outcome_unknown`/unsupported),
  never `completed`.

### 10.4 Host dispositions

| Disposition | Meaning | Required behavior |
| --- | --- | --- |
| `started` | a model run began | keep the Attempt, await `agent_settled`, project final text/tool result |
| `queued` | accepted for later execution | record a queued Task with no Attempt until the run actually starts; no model output yet |
| `handled` | consumed with no model run (for example an extension/slash command) | no model-run Step or output; if the disposition is known before Attempt allocation, no Attempt; if learned after dispatch, close the allocated Attempt as unproven (`outcome_unknown`/unsupported), never `completed` |

### 10.5 Replay and recovery

- On adapter restart, replay durable outbox entries first with their original
  ingress identity. Core dedups and returns the original cursor. Replay never
  calls `prompt` again.
- Then resume from the last acknowledged native checkpoint. A native entry found
  in the session log is imported idempotently; it is not re-executed.
- If the adapter cannot prove receipt or completion, the outcome is
  `outcome_unknown`. No automatic resubmission or prompt replay occurs.
- A Core restart closes an orphaned running Attempt as `outcome_unknown` exactly
  once. An interrupted import resumes from `next_import_after` without duplicate
  cursors.
- Late delivery after a terminal outcome cannot reopen the Attempt.

### 10.6 Unknown required semantics

| Unknown thing | Required behavior |
| --- | --- |
| required capability in Hello | negotiation fails with `unsupported_capability`; no link, no fallback |
| gated operation absent from `host_describe.operations` | `unsupported_capability`; no guess, no prompt fallback |
| required host event in history/live | stop incremental projection, emit `adaptation_gap`, mark adaptation incomplete / `outcome_unknown`; no synthetic continuation |
| unknown slash command, `@reference`, or attachment | do not pass it through as prompt text; report unsupported; typed interaction is a separate capability |
| disabled capability | host sessions unavailable, not an empty catalog |

Unknown **optional** host events may advance a cursor without display; they never
carry final answer text, tool status, terminal state, receipt, authorization, or
cancellation outcomes. Any such content makes an event required, not optional.

## 11. Acceptance matrix: slow fixture and restart/replay

This is the acceptance contract for the wire path. Rows marked **adapter-only**
have local portable-adapter coverage; rows marked **pending** require the
Gateway/DSH integration or the restart driver and are not claimed as verified.
Windows is the only real-Pi evidence platform; Linux/macOS runtime and DSH UI
integration remain pending. Rows 1-2 additionally require an approved ephemeral
`host_live` channel. If that channel is absent, the pre-settle visibility
requirement is unmet and those rows must not be marked green.

| # | Case | Expected durable/wire behavior | Expected transient behavior | Evidence status |
| --- | --- | --- | --- | --- |
| 1 | text streams, then Pi delays settlement | submit accepted; no durable assistant final before settlement; no cursor assigned to deltas | text delta visible in DSH; an attempt-scoped draft only | **to implement** (slow fixture; requires `host_live`) |
| 2 | tool starts, then Pi delays settlement | no durable tool result before settlement; tool is not yet terminal in the canonical log | `tool_started` visible; running status | **to implement** (slow fixture; requires `host_live`) |
| 3 | requester reconnects mid-run | durable suffix ends before the final; no synthetic final; no prompt rerun | transient state may be empty or re-established; no duplicate | **pending Gateway/DSH** |
| 4 | Pi settles with final text and one tool result | exactly one durable `agent_output` and one durable `tool_call` with the same `tool_call_id`; one verified detail | running hint replaced; late transient dropped | **to implement** (slow fixture) |
| 5 | requester reconnects after settlement | exactly one final message, one tool result, contiguous cursors; no transient replay | none | **pending Gateway/DSH** |
| 6 | duplicate delivery of an imported/live entry | Core dedups by native identity and returns the original cursor; no second event | not applicable | **pending Wire/Core** |
| 7 | adapter crash with ambiguous dispatch | `outcome_unknown`; zero automatic resubmits; reconcile from native user entry if present | transient lost; no durable duplicate | **pending restart driver** |
| 8 | adapter crash after durable final, before outbox ack | replay durable outbox; one final, one cursor; no prompt rerun | not applicable | **pending restart driver** |
| 9 | Core restart with orphaned running Attempt | exactly one `outcome_unknown`; no resurrection | not applicable | **pending Wire/Core** |
| 10 | import interrupted before the cut | resume from `next_import_after`; no duplicate native entries; explicit gap if unavailable | no live publication until handoff | **pending Core import** |
| 11 | live entry at/before the import cut during handoff | dedup to the imported cursor, or explicit gap; never a second canonical event | may be buffered/dropped | **pending Wire/Core** |
| 12 | capability absent/disabled | `unsupported_capability`; "host sessions unavailable"; no empty catalog | not applicable | **design** |
| 13 | unknown required host event | `adaptation_gap`; adaptation incomplete / `outcome_unknown`; no synthetic final | no fabricated display | **adapter-only** |
| 14 | read-only device tries to continue or submit | `grant_denied`; zero execution; no binding upgrade | not applicable | **adapter-only** |
| 15 | old peer receives a forced gated operation | `unsupported_capability`; no fallback to `create_session` or prompt text | not applicable | **design** |
| 16 | lost acceptance reply | `lookup` returns the original Task/Attempt; one execution | not applicable | **adapter-only** (local shape) |
| 17 | pre-dispatch failure proven before prompt | typed failure; zero prompts; no native user entry; no Attempt allocation/execution; not `outcome_unknown` | not applicable | **adapter-only** |
| 18 | `handled` disposition with no model run | no model-run Step or output; no Attempt if pre-allocation; a post-dispatch Attempt is closed unproven; never `completed` | no synthetic display | **adapter-only** |
| 19 | `host_live` absent | final-only durable path; no pre-settle text/tool visibility; not an execution failure | none | **design; pre-settle requirement unmet** |

Pass criteria for rows 1-5: the pre-settle text/tool start is visible, a
reconnect never produces a second final message or second tool result, durable
finals are exactly once, and no durable entry is synthesized from a transient
frame. Rows 1-2 require an approved `host_live` channel; without it the
pre-settle visibility requirement is unmet, not silently waived.

## 12. Non-goals and follow-up

### 12.1 Non-goals

- no DSH-to-Pi or Pi-to-DSH session migration;
- no attachment to a live external Pi process; Pi has no documented session
  lock, so the adapter fails closed and requires local adoption;
- no P3/R3/Mode 2/multi-agent orchestration;
- no token-level durable streaming over the Gateway;
- no remote workspace registration or remote repository creation;
- no cross-requester binding or sharing in v1;
- no typed slash actions, references, or attachments in `host_session_v1`; the
  separate interaction capability is defined in
  [`dsh2pi-interaction-and-streaming.md`](dsh2pi-interaction-and-streaming.md).

### 12.2 Follow-up interaction capability

Typed slash actions, `@references`, and attachments are not part of the base Pi
Session path. The separate optional interaction capability is **approved** in
[`dsh2pi-interaction-and-streaming.md`](dsh2pi-interaction-and-streaming.md),
which defines:

- an independent attachment data plane and a blocking input barrier with
  explicit timeout and failure-unlock boundaries;
- send-immediate optimistic rendering and live thinking/text/tool frames;
- remote slash-command and `@`-reference catalogs served by the host and passed
  through as structured input;
- how a requester declares a typed action without sending its text as a prompt;
- how a host returns a command result that is explicitly not a model turn;
- how references and attachments are authorized, bounded, and correlated with
  a Task/Attempt;
- how `handled` dispositions report command outcomes without fabricating a model
  round.

This capability is a design; it is not implemented, and `host_session_v1` keeps
unknown typed input as `unsupported` rather than smuggling it into `prompt`.

## 13. Rollout

1. Review completed; the decisions are frozen in
   [`dsh2pi-host-session-wiring.md`](dsh2pi-host-session-wiring.md).
2. Core/Gateway implementation landed in runtime #253, with the lifecycle and
   attach work in #255–#257.
3. The DSH requester and sidebar landed in plugin #31–#42; the Pi connector
   landed in `pi-Rovewire` #1–#5.
4. The WSL real chain passed catalog, bounded import, continue-vs-create
   authority, submit, busy, cancellation evidence, reconnect and a disabled
   host. Do not mark a Windows-native real-stack row green without that run.
5. The separate typed interaction capability is approved in
   `dsh2pi-interaction-and-streaming.md` and is not implemented; it remains
   outside `host_session_v1`.

## 14. Coordinator decisions (resolved)

| # | Decision | Resolution |
| --- | --- | --- |
| 1 | Hello revision mechanics | `host_session_v1` rides the existing revision-1 optional list under the freeze amendment; `required` stays `["native_api","session_pull"]`. |
| 2 | Operation names | `host_describe`, `host_catalog`, `host_bind`, `host_create_session`, `host_live`, `host_cancel`. |
| 3 | Busy | New typed error `session_busy`; no queueing. |
| 4 | Cancellation | Advertised per host; `unsupported_capability` without a host primitive; `cancelled` only with abort evidence. |
| 5 | `host_live` | In v1; required for the `dsh2pi` acceptance gate and optional for other hosts. |
| 6 | Attempt-scoped `step_id` | Not exposed; correlation uses `attempt_id`. |
| 7 | Continuation authority | Workspace-level `continue_peers` plus connector-local adoption and a live lease; requesters never assert adoption. |
| 8 | Create routing | Pi reports `routing: "explicit_required"`; new Pi Sessions use `host_create_session`; `create_session` stays DSH-only. |
| 9 | Import bounds | 64 entries, 1 MiB and 900000 ms. |
| 10 | Interaction capability | Out of scope for `host_session_v1`; unknown slash/reference/attachment input is `unsupported_capability`. The separate capability is specified in `dsh2pi-interaction-and-streaming.md`. |
| 11 | Ambiguous create | Pi has no ambiguous path; multi-host nodes use `host_create_session`; no new error code. |

These decisions are implemented in runtime #253–#257 and plugin #31–#42. Real
Windows-native acceptance and publication remain open.
