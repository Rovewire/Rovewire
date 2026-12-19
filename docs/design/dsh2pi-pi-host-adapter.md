# dsh2pi: Pi Agent as a Rovewire Host (Design and Minimal Interface Request)

> Superseded for session integration on 2026-12-18. Use [the R2 handshake and file service](host-session-r2.md) and [local launch instructions](../../scripts/local-agents/README.md). Earlier negotiation, session methods, feature switches and acceptance examples below have no runtime support.

<details><summary>Historical design record</summary>

Status: **design approved; connector and wire implemented on main.** The optional
`host_session_v1` capability, Core binding/import state, Gateway operations and
the DSH requester landed in runtime [#253](https://github.com/Rovewire/Rovewire/pull/253)
through [#257](https://github.com/Rovewire/Rovewire/pull/257). The Pi connector is
implemented in [pi-Rovewire](https://github.com/Rovewire/pi-Rovewire). A
WSL-hosted real chain passed; Windows-native real-stack acceptance and package
publication remain open.

Scope: `dsh2pi` only. P3, R3, Mode 2, multi-agent orchestration, and cross-host session migration are out of scope.

## 1. Outcome and review boundary

The target is for a DSH user, through the existing `Rovewire Connect` conversation surface, to:

1. discover existing Pi sessions grouped by workspace;
2. open one by its stable Pi session ID, read its history, and subscribe to live events;
3. submit serial turns into that same native Pi session;
4. see Pi text and tool lifecycles as the canonical Rovewire event stream.

The existing Native API can carry **events, cursors, receipts, details, and submissions for a Core session**, but it has no operation to list external sessions, bind a Core session to a native Pi session ID, or import an existing native history prefix. `dsh_session_v1` is a DSH-specific loopback extension and must not be presented as Pi semantics. Therefore this document separates:

- **implemented without a wire change**: a portable Pi connector, its projection,
  durable outbox, request journal, lease, cancellation, and local contract tests;
- **reviewed and implemented**: one additive, versioned host-session capability
  (`host_session_v1`) and the minimal Core binding/import state.

The review completed and the change is implemented. The **seven Native API
operation shapes and the Hello `required`/`optional` name-list shape remain
unchanged** (section 4.1). The host-session surface is additive, optional, and
reachable only after negotiation; the companion change request is PR
[#251](https://github.com/Rovewire/Rovewire/pull/251).

### 1.1 Review disposition

The disposition below is the historical review record. The remaining
coordinator decisions were resolved in
[`dsh2pi-host-session-wiring.md`](dsh2pi-host-session-wiring.md) and
implemented in runtime PR [#253](https://github.com/Rovewire/Rovewire/pull/253).

| Review point | Resolution in this revision | Remaining coordinator decision |
| --- | --- | --- |
| Keep documented SDK/RPC and explicit host-side adoption of closed Pi sessions | SDK is used only for discovery/history; RPC only for execution. A closed session is adopted by a **local host action** and an adapter lease; the adapter still never attaches to a running external Pi process. | None. |
| Keep native session identity separate from the Core durable binding | Native identity is `(host_ref, native_session_id)`. Core owns the Core session, binding, canonical cursor, and import deduplication; the adapter owns native paths, checkpoints, adoption, and process leases. | None. |
| Separate continuation from creation | Read, existing-session continuation, and new-session creation are three authority classes (section 5.1). A trusted device with execution access to a PC-adopted existing session can continue even when the workspace create grant is denied. | Exact grant scope: workspace-level execution grant versus per-session continuation grant. Any change to default trust/grants requires a separate proposal. |
| Do not accept requester-supplied ownership attestation | No wire request carries `operator_closed`, an ownership claim, or an adoption token. Adoption is recorded host-side by the adapter; requester input can never upgrade a session to write/continue. | None. |
| Workspace registration is local only | Remote peers never register, create, or map workspaces. Catalog exposes only already-registered workspaces; an unregistered session is hidden or shown without a path under host policy. | None. |
| Preserve explicit denies and host approvals; do not widen defaults | Explicit deny wins over any default or negotiated capability. Host adoption/approval is checked before every continuation; capability negotiation never bypasses it. | Any default trust/grant change needs a separate proposal; this note makes none. |
| Draw the line between a user Turn/Attempt, an observable model/tool round, and one ToolCall | Section 7.3 defines the four layers. Tool start/result correlate by the same stable `toolCallId`; a round is durable only when the host exposes a durable boundary. | Whether to expose an Attempt-scoped `step_id` label when Pi does not persist round boundaries. |
| Do not infer internal reasoning or round boundaries the host does not expose | Pi 1.8.0 `turn_start`/`turn_end` are live-only; durable history does not fabricate per-round `step_state`. Thinking deltas come from Pi's published RPC events. | Publication default for historical reasoning text. |
| Pi `handled`, `queued`, and `started` dispositions are not interchangeable | Section 7.5 maps each disposition separately. `handled` means the prompt was consumed without a model run; it creates no model-run Attempt/Step and no output. If the disposition is learned after an Attempt was provisionally allocated, that Attempt is closed unproven rather than completed. `queued` has no Attempt yet. `started` begins an Attempt. | Typed command semantics, if `handled` is to carry a command result, are follow-up design. |
| An extension command consumed without a model run must not fabricate one | `handled` is recorded as host-handled with no model round. Without a typed interaction contract it is reported as an unproven host-handled outcome (`unsupported`), not as a completed turn; it is never converted into a synthetic assistant message. | Separate optional interaction capability for slash actions/references/attachments. |
| Slow fixture: text and tool start visible before settle; reconnect shows one final message and one tool result | Section 10.3 defines the slow fixture acceptance matrix. Durable finals are separate from transient updates; reconnect pulls only the durable suffix. The pre-settle live rows require `host_live`; without it that criterion is unmet, not silently skipped. | Fixture implementation, `host_live` v1 decision, and DSH/Gateway execution. |
| Keep durable finals separate from transient updates | Durable entries own cursor/replay; transient text/tool hints have no cursor, no acknowledgement, and no replay. Live hints are reconciled by stable correlation keys and replaced by the durable final. | Whether the optional ephemeral `host_live` channel ships in v1 or final-only display is acceptable. |
| Windows adapter-only evidence; Gateway/DSH integration and restart outbox replay are pending | Section 10.6 records exactly what is verified and marks Gateway/DSH integration and restart replay as pending. No integration or restart success is claimed. | Verification after the wire capability is approved. |
| Typed command/reference/attachment semantics are follow-up design | They are explicit non-goals here and are not required for base Pi Session integration. Unknown command/reference text is never passed through as a prompt. | Separate optional interaction capability after the base path is proven. |

## 2. Verified environment

| Item | Value |
| --- | --- |
| OS | Windows 10.0.26300.9818, x86_64, Asia/Shanghai |
| Runtime | Node.js v24.17.0 |
| Pi CLI | `pi --version` -> `1.8.0` |
| Pi package | `@earendil-works/pi-coding-agent@1.8.0` |
| Pi bin | `dist/bundle/cli.js` |
| Git baselines | Rovewire `5960ecb6090254c0a16d3072aaec20b4c0f348b2`; dsh-Rovewire `08a603733bef0c68c36eff9f5b9c4c64fc51b356`; Rovewire-plan `4e183bad25899439c78db94ca3acd025b633d9a3` |
| Isolated probe | `.probe/pi-rpc-20261206` (synthetic workspace, agent dir, session dir, mock OpenAI provider) |

The probe ran with `--agent-dir`, `--session-dir`, `--no-extensions`, `--no-mcp`, `--no-skills`, `--no-prompt-templates`, `--no-context-files`, `--no-themes`, `--no-approve`, `--offline`, and a local mock provider. It did not read real Pi configuration, credentials, extensions, or user history.

**Evidence status:** the adapter has Windows local-contract evidence. The
WSL-hosted real chain exercised the real DSH requester, Rust Gateway, Node
connector and an isolated real Pi runtime. A Windows-native real-stack run is
not recorded; the separate Windows browser lab uses a scripted in-process
gateway. Section 10.6 records the connector status and the remaining boundary.

## 3. Pi interface choice

| Interface | Can do | Limits | Decision |
| --- | --- | --- | --- |
| **RPC subprocess** (`pi --mode rpc`) | stable JSONL commands/responses, session events, prompt disposition, tool lifecycle, `abort`, `get_entries`, `get_state`, `switch_session` | no `list_sessions`; no durable event IDs for live deltas; stdout must be parsed as LF-delimited JSON only | **use for execution** |
| **SDK** (`SessionManager`, `AgentSession`) | list/open/find sessions, JSONL parsing, in-process events | binds the adapter to Pi's Node runtime; not needed for isolation | **use for discovery/history** |
| **Extension** | can intercept tools, append custom entries, UI requests | extension runs with host privileges; more surface than needed; not a stable remote contract | **not required in v1**; reserved for request correlation or typed interaction only if separately reviewed |

Pi RPC has no list command. `SessionManager.list(cwd, sessionDir)` and `SessionManager.listAll(sessionDir)` are the documented discovery APIs. Opening by `--session <path|id>` preserves the native session ID and file. `get_entries` exposes append-only entry IDs that are stable across restarts and usable as native replay positions.

### 3.1 Probe results

The isolated probe created `rovewire-probe-1` and verified:

- `SessionManager.list(workspace, sessionDir)` returns the session with `id`, `cwd`, `path`, `messageCount`, and `firstMessage`;
- `SessionManager.findById(workspace, fullOrPartialId, sessionDir)` resolves the same session;
- restarting Pi with `--session rovewire-probe-1` keeps `sessionId` and `sessionFile` unchanged;
- two serial prompts persisted as two user/assistant message pairs in the same file;
- a real `bash` tool call produced `tool_execution_start/update/end` and a `toolResult` entry with the same `toolCallId`;
- a normal `prompt` while `get_state.isStreaming === true` is **rejected** with `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.` Pi does not silently queue by default;
- `abort` returned success in 23 ms, emitted `agent_settled.aborted === true`, and the final assistant entry had `stopReason: "aborted"`;
- `get_entries({since: lastId})` returned no entries; an unknown `since` failed with `Entry not found`;
- `get_entries` also returned a system message containing absolute workspace/package paths and raw tool arguments/results. These must be filtered before publication.

Evidence: `.probe/pi-rpc-20261206/evidence.jsonl`, `.probe/pi-rpc-20261206/summary.json`.

### 3.2 Session ownership

Pi has no session-file lock. A second Pi process can open the same file. The adapter therefore **does not claim safe attachment to an already-running external Pi process**. It supports:

- **read-only discovery/history** for any authorized session, without acquiring write ownership;
- **continuation of a closed session**, with an adapter-owned exclusive lease and a **local host-side adoption**. The operator marks the closed session adoptable in the host environment; this is not a requester assertion and no wire request carries it;
- **adapter-created sessions**, which are exclusive by construction.

If an adapter lease is held by another live adapter process, submit/continue is rejected as busy. If a session was never leased but is discovered, continuation is rejected until the operator explicitly adopts it as closed. This fails closed because external Pi occupancy cannot be reliably observed with documented APIs.

Read authorization and execution authorization are separate: a read grant may discover, open read-only, page history, and fetch details; continuation additionally requires execution access and a host-side adoption/lease, but **not** the workspace create grant. A binding records the peer and mode, so another read-grant peer cannot submit merely because the adapter process holds the lease.

## 4. Existing Native API fit

| Need | Existing surface | Verdict |
| --- | --- | --- |
| create a Core session | `create_session(request_id, workspace_id, profile_json)` | reusable for new sessions only when the node routes creation unambiguously to one host **and creates the native binding with it**; otherwise an additive capability-gated operation is required |
| submit a turn | `submit_turn(request_id, session_id, prompt)` | reusable after binding; no busy-specific code and no host field |
| read history/live | `events_after`, `get_session_snapshot`, `get_detail`, `ack_cursor` | reusable; canonical log is the display source |
| recover a lost reply | `lookup(request_id)` | reusable |
| list workspaces/sessions | none | **missing** |
| bind native Pi session ID | none (`profile_json.extensions` is not an identity or authorization source) | **missing** |
| import existing Pi history | none; only an admitted Attempt may append events | **missing** |
| cancel an active Attempt | none on the wire; `ConnectionTransport.cancel` returns `unsupported_capability` | **missing or explicitly unsupported** |
| report busy | `backpressure` exists but means executor capacity; no session-busy code | **ambiguous; review** |
| capability negotiation | Hello `required`/`optional`, revision `1` | adding an optional capability is a wire revision question; the shape is unchanged |
| transient text/tool progress | none; durable events only | **missing; optional ephemeral channel proposed** |

`dsh_session_v1` already offers catalog/create/read/submit through a loopback DSH adapter, but its name, authorization bridge, and projection are DSH-specific. Reusing it for Pi would falsely claim DSH semantics and is rejected.

### 4.1 Frozen surface unchanged

This note does not add, remove, reorder, or retype a field in any of the seven Native API operations:

| `method` | Request fields besides `method` |
| --- | --- |
| `create_session` | `request_id`, `workspace_id`, `profile_json` |
| `submit_turn` | `request_id`, `session_id`, `prompt` |
| `events_after` | `session_id`, `saved_cursor`, `max_entries` |
| `ack_cursor` | `session_id`, `cursor` |
| `get_session_snapshot` | `session_id`, `after_cursor`, `max_entries` |
| `get_detail` | `session_id`, `detail_ref` |
| `lookup` | `request_id` |

The Hello shape remains exactly `{"revision":"...","required":[...],"optional":[...]}`. No per-capability object, metadata, or host field is added to Hello. `submit_turn` does **not** gain a `profile_digest` field: the profile digest is Session state. A host-session capability, if approved, is only an optional name plus separately gated operations.

## 5. Minimal interface request (review required)

### 5.1 Authority model: read, continuation, creation

| Action | Required authority | Host-side requirement | Explicitly not sufficient |
| --- | --- | --- | --- |
| discover, read history, fetch detail, subscribe | trusted/paired device + workspace read grant | none; read-only, no lease | execution or create grant |
| continue an existing adopted session | trusted/paired device + execution access to that session | local host adoption/approval + adapter lease; session must be closed or adapter-owned | workspace **create** grant alone; a read grant; a requester-supplied attestation |
| create a new session | trusted/paired device + workspace create grant + execution grant | workspace already registered locally; host selection unambiguous or explicit | read grant alone; remote workspace registration |
| submit into a bound session | continuation authority + binding mode `continue` | lease held by this adapter; session idle or explicit busy behavior | another peer's binding; a read-only binding |

Rules:

- **Continuation is not creation.** A trusted device with execution access to a PC-adopted existing session can continue even when new-session creation in that workspace is denied. The create grant controls new Sessions only.
- **Workspace registration is local only.** No operation lets a peer register a workspace, add a path, or choose an unregistered directory. Discovery only reports already-registered workspaces.
- **No requester ownership assertion.** The request never carries an adoption token, `operator_closed`, or an ownership claim. The adapter records host-side adoption; a requester cannot assert it.
- **Explicit denies and host approvals survive.** An explicit deny overrides any default; a negotiated optional capability cannot widen it. Host adoption/approval is rechecked before every continuation.
- **No default trust/grant change.** Any change to which devices are trusted by default or which grants are implied by pairing is a separate proposal. This note only defines checks for existing grants.

### 5.2 Conceptual operations and mapping

The companion wire request normalizes these into the optional capability. The local adapter's `open`/`create` names map to `bind`/`create`.

| Need | Conceptual operation | Wire surface if approved |
| --- | --- | --- |
| list workspaces/sessions | `catalog` | gated `host_catalog` |
| bind a discovered session read-only | `bind(mode: read)` | gated `host_bind` with `mode: "read"` |
| bind/adopt for continuation | `bind(mode: continue)` | gated `host_bind` with `mode: "continue"` |
| create a new native session | `create` | unambiguous `create_session` that also creates the native binding, or gated `host_create_session` |
| read canonical history | `read` | existing `events_after`/`get_session_snapshot` |
| submit a turn | `submit` | existing `submit_turn` |
| cancel an active Attempt | `cancel` | optional gated `host_cancel` |
| fetch lazy detail | `detail` | existing `get_detail` |
| recover a lost reply | `lookup` | existing `lookup` |
| transient text/tool progress | `live` | optional gated `host_live`; no cursor |

Rules:

- `catalog` returns only authenticated, authorized workspaces; no absolute host paths, credentials, raw prompts, or extension metadata.
- `bind` is idempotent by `(requester, request_id)` and by `(host_ref, native_session_id)`. It creates or returns a Core session binding; it never executes a turn.
- `create_session` is reused for Pi only when the node routes it unambiguously **and** creates the native host binding in `continue` mode as part of the same logical creation, enforcing the create + execution authority. The frozen Session record is not extended with a native ID; the requester recovers the native identity by matching the returned Core `session_id` to its requester-scoped catalog row. If the node cannot create the binding in that operation, it must use the gated `host_create_session`.
- `read` reuses the canonical cursor and snapshot rules. Native history is imported once, idempotently keyed by `(host_ref, native_session_id, native_entry_id)`, before the first post-import event. It does not create a Task or Attempt.
- `submit` is the existing submission contract plus the binding. An idle session admits one Task/Attempt; a busy session is rejected or queued only if the host capability metadata explicitly documents it. v1 chooses **reject as busy**.
- `cancel` is optional. If the host cannot provide documented abort evidence, it returns `unsupported_capability`; it must not report `cancelled` without evidence.
- `lookup` returns the original request record and binding; it never re-executes.
- `live` is optional, ephemeral, and bounded. It never enters the canonical log and never owns a cursor.

### 5.3 Binding, host reference, and import cut

- `host_ref` is an **opaque adapter-issued reference** to a persistent Pi instance/profile (agent directory + session directory namespace). It is stable across adapter restarts, contains no path or credential, and is the only host identity Core stores.
- Core's binding uniqueness key is `(host_ref, native_session_id)`. `workspace_id` is stored for authorization and presentation, not as part of native identity. The adapter resolves the native cwd to a locally registered workspace; the requester does not choose the workspace path.
- Core owns binding uniqueness, the canonical cursor, and import deduplication. The adapter owns native paths, native checkpoints, adoption/lease state, and process lifecycle.
- Import is bounded: the first bind fixes a **native import cut** at the current native head. Core imports only up to that cut, in bounded pages, deduplicating each native entry identity. Live delivery begins after the cut; a live entry at or before the cut is either a deduplicated import or an explicit gap, never a second canonical entry.
- A requester cannot upload history or supply an ownership assertion. Imported entries come from the executor-side adapter; `host_bind` is only a control request.

The exact request/response fields, page bounds, and live handoff are specified in the companion wire request.

### 5.4 Compatibility and old-peer behavior

- If the coordinator admits the optional name under the current Hello revision (a freeze amendment), an old acceptor omits it and a new dialer disables Pi discovery. An old dialer never offers it, so a new acceptor keeps DSH behavior unchanged. If a new Hello revision is required instead, an old peer rejects the new revision with `unsupported_capability`; an approved dual-revision transition is then required for old-peer links, and this note does not assume it. The Hello shape itself is unchanged either way.
- Making it **required** would close links to old peers; this is not proposed.
- A disabled or unknown capability is **not an empty catalog**. The client reports "host sessions unavailable", not "no sessions"; a forced operation is `unsupported_capability`.
- A new Gateway with no Pi host bridge must omit the capability and return `unsupported_capability` for a forced request.
- Adding a capability name, operation, or request field is a wire revision change per the Native API freeze. This note keeps the Hello **shape** and seven operation shapes unchanged; whether the optional name rides revision 1 or a new revision is a coordinator decision.
- Core needs an additive migration for native binding and native-entry dedup. Existing sessions, cursors, and receipts are unchanged. Old rows have no binding and remain DSH-only.
- Busy needs either a new typed code or a documented `backpressure` subtype. This document does not choose a code without review; the adapter maps its local `busy` to the reviewed wire code.

### 5.5 Who validates what

| Check | Owner |
| --- | --- |
| peer authentication, member revocation | Gateway / Core Authority |
| workspace read grant for history/detail/live | Core, rechecked on every call |
| continuation execution access and host adoption | Core grant check + adapter local adoption/lease |
| workspace create grant for new sessions | Core `create_session` / `host_create_session` |
| profile schema, unknown required fields, escalation | Core profile validator before dispatch; adapter re-validates against Pi capabilities |
| host selection (`create_session` unambiguous vs explicit) | Gateway metadata + Core |
| native session ownership/exclusivity | Pi adapter lease; external occupancy is not claimed |
| `host_ref` issuance and persistence | adapter; opaque to Core and requester |
| request fingerprint / idempotency | Core request table; adapter journal is a recovery mirror |
| native event dedup | Core ingress identity; adapter mints `<attempt_id>/<sequence>` |
| import cut and native-entry dedup | Core cursor/dedup; adapter native checkpoint |
| cursor continuity | Core log; requester replica commits event+cursor atomically |
| detail digest/access | Core detail store + adapter digest; requester re-verifies |
| transient filtering, tool summary bounds | adapter before publish |

## 6. Agent Software Profile

The Pi profile is an instance of `rovewire.agent-profile.v1`. Unknown required fields, permission escalation, or a field that Pi cannot enforce cause rejection before any Pi side effect. A profile never selects a host; host selection is separate (section 5.2) so that `create_session` is not overloaded by implication.

| Field | Pi capability | Status | Enforcement |
| --- | --- | --- | --- |
| `workspace_id` | session `cwd` | executable | adapter maps registered ID to canonical path; no remote registration |
| `model.provider` / `model.id` | `--provider` / `--model`, `set_model` | executable | validate against installed model catalog; unsupported model rejected |
| `thinking` | `--thinking`, `set_thinking_level` | executable | allowed levels `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; unknown rejected |
| `tools` | `--tools`, `--exclude-tools` | executable | allowlist; MCP tools only if explicitly enabled |
| `mcp` | `--no-mcp` or configured servers | **unsupported by default** | required MCP -> reject; no silent enable |
| `approval_policy` | none per turn; Pi runs tools without interactive approval | **read-only/never** | only `never` accepted; interactive approval is unsupported |
| `streaming` | token deltas on RPC | **final-only over durable wire** | live deltas are ephemeral; canonical history uses final messages |
| `extensions` | `--no-extensions` by default | **unsupported unless adapter-owned** | no global extensions; adapter-owned extension would be reviewed separately |
| `skills` / prompt templates / themes | Pi discovery | **disabled** | not part of remote profile |
| `context_files` | Pi discovery | **disabled** | no host AGENTS/CLAUDE injection |
| `sandbox` | host OS/shell | **not isolatable by Rovewire** | workspace whitelist is not a sandbox; document residual risk |

The adapter will not disable Pi approvals or widen defaults to make a test pass.

## 7. Session and turn lifecycle

### 7.1 Discovery and identity

- Identity is `(host_ref, native_session_id)`, where `host_ref` is the opaque persistent host-instance/profile reference and `native_session_id` is the Pi header UUID. Paths are never sent; titles are presentation-only, untrusted plain text.
- Workspace discovery maps Pi `SessionInfo.cwd` to a locally registered workspace; unregistered sessions appear only under an opaque `unregistered` group if host policy allows, never with absolute paths.
- Title is `session_info.name` or a bounded first-user-message excerpt; it is untrusted plain text.
- `running`/`busy` comes from `get_state.isStreaming` only when the adapter owns the process. For closed sessions it is `false`; it is not a liveness proof for external Pi.

### 7.2 Open and history

- Read mode opens a closed session read-only and projects its history without a write lease.
- Continue mode requires the local adoption/lease; opening spawns Pi RPC with `--session <id>` and the registered workspace.
- History is read from `get_entries` (or the JSONL) and projected into canonical events. Import is idempotent by native entry ID and bounded by the import cut.
- If Pi cannot provide an entry needed for a complete history, the adapter emits an `adaptation_gap` host event and reports `adaptation-incomplete`; it does not claim a continuous cursor.
- Read authorization is checked on every page; revocation terminates the live subscription. Continuation authorization is rechecked before every submission.

### 7.3 Turn, Attempt, observable round, and ToolCall

Four layers are kept distinct:

| Layer | Definition | Pi evidence | Durable projection |
| --- | --- | --- | --- |
| **User Turn / Task** | one submitted instruction | request journal + persisted user entry | one `user_input` plus Task record |
| **Attempt** | one admitted execution segment | `agent_start` ... `agent_settled` for that admission | Attempt lifecycle; terminal outcome |
| **Observable model/tool round** | one model inference plus the tool batch it directly triggers, **only if the host exposes a boundary** | live `turn_start`/`turn_end`; not persisted by Pi 1.8.0 | live-only hint in v1; no durable per-round `step_state` is fabricated |
| **ToolCall** | one tool invocation | assistant `toolCall` block and matching `toolResult` | exactly one durable `tool_call` event at the result (or terminal call), correlated by `toolCallId` |

An Attempt for a post-dispatch `handled` admission is a dispatch record only: it has no `agent_start` and is closed unproven, as shown in the disposition table below.

Rules:

- Tool start and result correlate by the **same stable `toolCallId`**. A start alone is a transient "running" hint; the durable event is written once, at the result, with `completed`/`failed`. An aborted/errored call with no result is published once at the call position with an explicit terminal status.
- Do not infer internal reasoning, hidden sub-agent turns, or round boundaries the host does not expose. Pi 1.8.0 persists messages, not `turn_start`/`turn_end`; therefore v1 does not claim a durable Step per model round. If a future Pi version persists a documented round boundary, it may be mapped then.
- An Attempt-scoped correlation label (for example `pi-attempt-<attempt_id>`) may be exposed as `step_id` for UI grouping, but it must be documented as a correlation label, not as evidence of a model round. Whether to expose it is an open decision.
- Pi `disposition` values are separate host facts:

| Disposition | Meaning | Adapter behavior |
| --- | --- | --- |
| `started` | a model run began | create/keep the Attempt, wait for settlement, project output/tools |
| `queued` | the prompt was accepted for later execution | record a queued Task with no Attempt until the run actually starts; do not project model output yet |
| `handled` | consumed without starting a model run (for example an extension/slash command) | no model-run Step or output; if the disposition is known before Attempt allocation, no Attempt; if learned after dispatch, close the allocated Attempt as unproven (`outcome_unknown`/unsupported), never `completed` |

- `handled`, `queued`, and `started` are not interchangeable. A `handled` prompt must never be described as "started" or "queued", and must never synthesize an assistant message.
- Two submissions with the same text but different request IDs are two independent tasks.
- Same request ID + same fingerprint returns the original state; same ID + different fingerprint is `conflict`.

### 7.4 Busy and admission

- v1 rejects a second turn while `get_state.isStreaming` is true, before calling `prompt`.
- Pi's own `success:false` "already processing" response is mapped to busy.
- `steer`/`follow_up` are not used as an implicit fallback for ordinary continuation.
- A busy session does not double-write. Queueing is not implemented in v1; a host that advertises queueing must expose it as an explicit capability constraint and a reviewed busy behavior.

### 7.5 Completion evidence and dispositions

| Claim | Evidence |
| --- | --- |
| request received | durable request journal entry written before the Pi call |
| host accepted | `prompt` response `success:true` with a disposition; the disposition selects the row below |
| `started` | execution began; `agent_start` / `turn_start` / `message_start`, or a persisted user entry |
| `queued` | accepted for later; no Attempt and no model evidence yet |
| `handled` | consumed with no model run; no model-run Step or assistant output; a post-dispatch Attempt is closed unproven, never `completed` |
| final completion | `agent_end` + `agent_settled` + final assistant entry with a terminal `stopReason` |
| cancelled | `abort` success + `agent_settled.aborted:true` + final entry `stopReason:"aborted"` |
| failed | final assistant entry `stopReason:"error"` or Pi terminal error |
| pre-dispatch failure | proven failure before `prompt`; no native side effect and no Attempt |
| outcome unknown | no durable proof of receipt/completion; never auto-resubmitted |

### 7.6 Crash and replay

- Persist request ID, fingerprint, device/requester, target session, and start intent before the first Pi call.
- A proven pre-dispatch failure (validation, lease busy, spawn failure) is a typed failure with zero Pi side effects; it does not become `outcome_unknown`.
- If a crash occurs after Pi may have received the prompt but before local acknowledgement:
  - reopen the same native session and look for a persisted user entry matching the request intent;
  - if found, treat the prompt as received and reconcile from the native log;
  - if not provably received, mark `outcome_unknown`; do not resubmit automatically.
- Adapter restart replays unacknowledged outbox entries first, then resumes from the last acknowledged native position. Replay is not a prompt re-run. The connector implements an operator-triggered journal, outbox and binding scan; a future control-plane driver can supply its own replay sink. The Gateway/Core host-session path is implemented, but the full restart matrix remains an acceptance contract rather than a recorded release result.
- A Core restart closes an orphaned running Attempt as `outcome_unknown` exactly once.
- The restart matrices in section 10.4 are the acceptance contract. The code
  paths exist; a complete Windows-native real-stack run has not been recorded.

### 7.7 Cancellation

- Cancellation targets only the matching active Attempt.
- `abort` is the only cancellation primitive. A success response without `agent_settled.aborted` is not cancellation evidence; report `outcome_unknown`.
- If the installed Pi lacks `abort` (or the adapter cannot prove the active run), return `unsupported_capability`.

## 8. Event projection

Projection happens in two layers:

1. **durable**: final native session entries are projected to canonical events and assigned `<attempt_id>/<sequence>` ingress IDs;
2. **transient**: RPC deltas, round hints, and tool progress are ephemeral UI hints, never assigned a display cursor and never replayed into history.

| Pi source | Canonical / host event | Details |
| --- | --- | --- |
| session header | session metadata | no cursor |
| `message` role `system` | host-only | never published |
| `message` role `user` | `user_input` | text only; no system/context injection |
| `message` role `assistant` text | `agent_output` | final text only; deltas are live-only |
| assistant thinking | `reasoning_text` | only if thinking publication is allowed; otherwise host-only |
| assistant `toolCall` | transient `tool_started`/`tool_updated` | no durable event at start; correlate by `toolCallId` |
| `message` role `toolResult` | `tool_call` completed/failed | exactly one durable event, same `toolCallId`; summary bounded; raw content only behind detail |
| `turn_start` / `turn_end` | live round hint only | not persisted by Pi 1.8.0; no durable Step is inferred |
| `context_edit` | `host.event pi.context_edit.v1` | optional; never rewrites a published entry |
| `agent_start` / `agent_end` | attempt lifecycle | terminal comes from `agent_settled` + final entry |
| `agent_settled` | terminal outcome | completed / failed / cancelled / outcome_unknown |
| `compaction_start` / `compaction_end` | `host.event pi.compaction.v1` | optional; summary only |
| `auto_retry_start` / `auto_retry_end` | `host.event pi.retry.v1` | optional; no prompt retry |
| `branch_summary` | `host.event pi.branch_summary.v1` | optional; summary only |
| `model_change` / `thinking_level_change` | host-only | metadata |
| `usage`, `label`, `session_info` | host-only | metadata |
| `custom`, `custom_message` | host-only by default | never publish extension data |
| unknown optional | skip or optional envelope | advance cursor; never display payload |
| unknown required | adaptation gap | stop incremental projection; emit gap + `outcome_unknown` |

Rules:

- Final text and final tool status are required content; they cannot be silently dropped.
- A tool summary is bounded plain text (`Tool call <name>: <status>`, <= 1 KiB). Arguments/results are never inline.
- Detail content is `{arguments, result}` JSON, SHA-256 addressed, <= 1 MiB, access-checked on every read. A detail reference is not an access grant.
- A streaming `message_update` delta is never also a durable `agent_output`; only the final message entry enters history.
- Unknown optional events advance the cursor; unknown required events stop and report an explicit gap.
- History and live use the same filter; a private synthetic marker must not appear in history, live, or detail.

### 8.1 Durable finals and transient updates

- Durable entries are the only content that enters the canonical Session Log, owns a `session_cursor`, is acknowledged, and is replayed after reconnect.
- Transient text/tool updates travel through an optional ephemeral channel (adapter live buffer locally, or a gated bounded `host_live` pull if the wire capability is approved). They have no `session_cursor`, no acknowledgement, and no replay.
- Transient frames carry stable correlation keys: `attempt_id` plus `tool_call_id` for tools, and an attempt-scoped text correlation for text. The durable final carries the same keys where the host exposes them. The client replaces the transient draft with the durable final; it never creates a second durable message from a transient frame.
- On reconnect, the client discards transient state and pulls the durable suffix from its saved cursor. It does not ask the server to replay transient frames.
- If Pi settles without a transient frame, the final still displays. If a transient frame arrives after the final, it is dropped.
- A transient tool start is not a tool result: it shows running, and the durable result remains required for terminal display.

## 9. Cursors

| Cursor | Owner | Meaning |
| --- | --- | --- |
| Pi native entry ID / index | Pi | replay position in the native JSONL; not a Rovewire display cursor |
| native import checkpoint | adapter | bounded import position up to the fixed cut |
| ingress ID `<attempt_id>/<sequence>` | adapter | stable outbox identity; Core dedups and returns the original cursor |
| Core `session_cursor` | Core | gap-free canonical log position; the only display cursor |
| requester confirmed cursor | DSH replica | last atomically committed event; used for `events_after` and reconnect |
| live checkpoint | adapter | ephemeral pull position; may be lost on restart; never a display cursor |

Private/host-only events consume no Core cursor. Optional host events consume a cursor but may be skipped by the client. A gap is reported as an `adaptation_gap` host event, not as a silent hole.

## 10. Test plan

### 10.1 Unit

- projection of user/assistant/tool/compaction/retry/abort/unknown events;
- tool-call/result pairing by `toolCallId`, including duplicate and orphan results;
- summary length and detail digest/limit;
- private-marker filtering in system/context/custom events;
- disposition mapping: `started` creates execution evidence, `queued` creates no Attempt, `handled` creates no model round;
- no durable per-round Step is inferred from live `turn_start`/`turn_end`;
- busy rejection, request dedup/fingerprint, same-text independent requests;
- outbox stage/ack/replay, lost acknowledgement, stable ingress IDs;
- lease acquisition/stale lease/external occupancy refusal;
- profile validation: unknown required, escalation, unsupported MCP/approval/streaming.

### 10.2 Local contract

- synthetic Pi JSONL entries through the adapter protocol;
- unknown optional event skipped with cursor advance;
- unknown required event stops with `adaptation_gap`;
- private marker absent from history, live, and detail;
- pagination, reconnect, duplicate delivery, no gaps/duplicates;
- two serial turns in the same native session;
- lost reply retry admits/executes once;
- adapter restart does not re-run a prompt;
- cancellation evidence or explicit unsupported.

### 10.3 Slow end-to-end fixture acceptance matrix

The WSL real chain ran this fixture against the real DSH requester, Rust
Gateway, Node connector and isolated real Pi runtime. The Windows browser lab
is a separate scripted-gateway run. `Passed (WSL)` below means the real chain;
`not recorded` means no Windows-native real-stack run exists.

| Phase | Action | Expected durable observation | Expected transient observation | Status |
| --- | --- | --- | --- | --- |
| P0 | create/import the isolated session | one bound Core session; imported prefix has contiguous cursors and no duplicates | no live frames before submit | Passed (WSL): discovery, binding and import marker |
| P1 | submit one prompt; provider streams text and starts one tool, then waits before settling | one accepted Task/Attempt; **no** durable assistant final and **no** durable tool result yet | text delta and tool start visible in DSH; tool shows running; no cursor | Passed (WSL): live text and tool start before settlement |
| P2 | reconnect while Pi is still streaming | durable log ends before the final; no synthetic final; no prompt rerun | transient state may be re-established or empty; no durable duplicate | Passed (WSL): reconnect produced no duplicate final or tool result |
| P3 | Pi settles: final assistant message and one tool result | exactly one durable `agent_output` and one durable `tool_call` with the same `toolCallId`; exactly one detail reference | running hint replaced by terminal status; late transient dropped | Passed (WSL): one final and one tool result |
| P4 | reconnect after settlement | exactly one final message and one tool result; cursors contiguous; no duplicate; no transient replay | none | Passed (WSL): reconnect kept one of each |
| P5 | redeliver the same ingress IDs / retry read | Core returns the original cursor; no second message or tool result | not applicable | Passed (WSL) for same-ID replay; the full Core crash matrix is not recorded |

Pass criteria: the transient phase is visible before settlement, a reconnect
never produces a second final message or a second tool result, durable finals
are exactly once, and no durable entry is synthesized from a transient frame.
`host_live` is in v1, so the pre-settle visibility requirement is met in the
WSL run.

### 10.4 Restart and replay acceptance matrix

The implementation exists; the status column records whether a dedicated
current-release acceptance run exists. `Not recorded` is not a claim that the
code path is absent.

| Scenario | Expected behavior | Status |
| --- | --- | --- |
| Crash before `prompt` is called, failure proven | typed pre-dispatch failure; zero prompts; no Attempt/model round; no automatic retry | Connector logic implemented; dedicated run not recorded |
| Crash after the prompt may have been written, no native user entry | `outcome_unknown`; zero automatic resubmits; reconcile from the native log | Connector recovery implemented (pi [#1](https://github.com/Rovewire/pi-Rovewire/pull/1)); dedicated run not recorded |
| Crash after Pi persisted the user entry, before final | reopen native session, find the entry, reconcile; total prompts exactly one; final once | Connector recovery implemented; dedicated run not recorded |
| Crash after the durable final but before outbox acknowledgement | replay durable outbox with the same ingress identity; Core dedups; one final, one cursor | Connector replay and Core dedup implemented; dedicated run not recorded |
| Adapter restart with pending outbox | replay outbox first, resume native checkpoint; never re-run the prompt | Connector recovery implemented; dedicated run not recorded |
| Core restart with an orphaned running Attempt | exactly one `outcome_unknown`; no resurrection | Core rule and Pi wire path implemented; dedicated run not recorded |
| Import interrupted before the cut | resume bounded import from `next_import_after`; no duplicate native entries; explicit gap if native history is unavailable | Core import implemented ([#253](https://github.com/Rovewire/Rovewire/pull/253)); dedicated run not recorded |
| Adapter restart loses transient live frames | durable history unaffected; client pulls durable suffix; no duplicate | Implemented; dedicated run not recorded |
| Cancellation evidence lost across restart | report `outcome_unknown` or `unsupported`; never claim `cancelled` without `agent_settled.aborted` | Connector behavior implemented; wire path implemented; dedicated run not recorded |

### 10.5 Real end-to-end (WSL real stack)

The WSL-hosted run exercised the real DSH requester, Rust Gateway, Node
connector and isolated real Pi 1.8.0. It is not a Windows-native Gateway run;
the Windows browser lab is a separate scripted-gateway evidence set.

The following rows passed in that run. A Windows-native real-stack run must
repeat them before that scope is claimed.

- pre-existing Pi session with a unique history marker appears by workspace;
- open and display history in DSH;
- two serial messages persist in the original Pi session;
- one real side-effect-free tool call shows a summary and a verified detail;
- authorized workspace can create; unauthorized cannot;
- a trusted device with continuation access can continue an adopted existing session when creation in that workspace is denied, and a read-only device cannot;
- lost receipt retry executes once; two same-text submissions execute twice;
- pagination/reconnect/restart produce no duplicate or gap;
- the slow fixture in section 10.3 passes, including the mid-stream reconnect;
- permission escalation and unknown required fields execute zero Pi turns;
- unpaired/revoked device sees no catalog/history/live and executes zero;
- busy session does not double-write;
- cancel or explicit unsupported;
- no remote workspace registration is possible.

### 10.6 Connector and wire status

The portable connector in `pi-Rovewire` implements the local contract tests and
the frozen `host_session_v1` local subset. The Gateway/Core path is implemented
in runtime #253–#257. The following behaviours are enforced in the connector:

- discovered-session writes require an explicit host-side `operator_closed` adoption; `adapter_created` is never accepted from the wire. A read grant alone cannot write or submit: `submit` requires execution access and a prior continue-mode open by the same peer; the binding records that peer;
- unknown required native entries stop projection, emit one durable `adaptation_gap`, and make `read` report `adaptation_complete: false` instead of presenting the durable prefix as continuous history;
- `context_edit` is published as a `pi.context_edit.v1` host event and never rewrites an already-published entry; `bashExecution` is skipped as a Pi 1.8.0 host-only shape;
- positions come from the full native entry index, so branch switches and later metadata do not move an existing event. A tool call enters durable history at its result entry, so a reader whose cursor passed the call still receives the terminal status; an aborted/errored call without a result is published at the call position. Correlation-label completion is placed after the last published event of the group, including compaction/context-edit host events;
- request IDs are deduplicated before lease/runtime work, and journal terminal states are sticky; a concurrent create with a different fingerprint is rejected even while the first create is still running. `create` takes the session lease before spawning Pi, so a second adapter on the same state directory fails busy without a second child or an overwritten binding;
- runtime creation is single-flighted per session, a Pi child exit drops the cached runtime so the next submit respawns it, and `create` is single-flighted per deterministic session ID;
- cancellation records the settlement counter before the prompt and waits from that baseline, so a run that settles just before `abort` is reported from the observed record instead of timing out;
- read/submit return `detail_ref` only; raw tool data is fetched through the authorized, digest-verified `detail` operation;
- the adapter token is stripped from the Pi child environment (inherited and caller-supplied, case-insensitively on Windows), and a missing tool policy becomes `--no-tools`.

Local boundaries that remain:

- the local adapter's step ID is a user-entry-derived correlation label, not evidence of a Pi model round; the wire projection must not claim per-round Step fidelity;
- `disposition: "handled"` is currently recorded as an unproven `outcome_unknown` request because no typed command contract exists; the design treats this as a host-handled command with no model round, not as a completed turn;
- the local create path cannot resolve a create whose receipt was lost between Pi creating the session and the connector persisting its binding. The Core-side idempotent binding now covers the reopen case ([#257](https://github.com/Rovewire/Rovewire/pull/257)); the connector still keeps its local binding;
- `PiHostService.recover()` is implemented as an operator-triggered startup scan over the journal, bindings, native session files and outbox. It never re-sends a prompt and marks unproven requests `outcome_unknown`. It is not called automatically and has no periodic reconciliation; a control-plane driver can supply its own replay sink.

`pi-Rovewire` is a connector implementation, not a conformance suite for every
wire edge. The Gateway/Core implementation in runtime #253–#257 is the reference
for the wire path.

### 10.7 Not covered

- Windows-native real-stack DSH-to-Pi acceptance. The Windows browser lab uses a
  scripted in-process gateway and is not this chain;
- the full restart and crash matrix as a recorded release result; the connector
  and Core implementation exist;
- macOS runtime acceptance. Linux was exercised under WSL2 with the real chain;
- attachment to a live external Pi process;
- token-level durable streaming over the Gateway;
See [interactive Pi Sessions](dsh2pi-interaction-and-streaming.md) for
implemented remote input discovery, command and reference resolution, and
attachment handling.

## 11. Resolved decisions and remaining follow-ups

The coordinator decisions were resolved in
[`dsh2pi-host-session-wiring.md`](dsh2pi-host-session-wiring.md) and implemented
in runtime #253. The binding resolutions are:

1. `host_session_v1` rides the existing revision-1 optional name list;
   `required` stays `["native_api","session_pull"]`.
2. Operation names are `host_describe`, `host_catalog`, `host_bind`,
   `host_create_session`, `host_live` and `host_cancel`.
3. Busy uses the typed error `session_busy`; there is no queueing.
4. Cancellation is advertised per host; `cancelled` requires host abort
   evidence, otherwise the operation is `unsupported_capability`.
5. `host_live` ships in v1 and is required for the `dsh2pi` acceptance gate.
6. No Attempt-scoped `step_id` is exposed; correlation uses `attempt_id`.
7. Continuation uses workspace-level `continue_peers` plus connector-local
   adoption and a live lease; a requester never asserts adoption.
8. The Pi host reports `create_session.routing = "explicit_required"`; new Pi
   Sessions use `host_create_session`, while `create_session` keeps its DSH-only
   meaning.
9. Import bounds are 64 entries, 1 MiB and 900000 ms.
10. Pi input discovery extends `host_session_v1`. The optional
    `host_attachments_v1` capability adds the verified attachment upload and
    submit path. See [interactive Pi Sessions](dsh2pi-interaction-and-streaming.md).
11. A node with more than one routable host uses `host_create_session`; Pi has
    no ambiguous create path and no new error code is added.

Authorized session readers receive Pi's `thinking_delta` events through
`host_live` alongside text and tool updates. Historical reasoning projection
remains a host policy choice.

</details>
