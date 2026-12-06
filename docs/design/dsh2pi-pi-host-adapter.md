# dsh2pi: Pi Agent as a Rovewire Host (Design and Minimal Interface Request)

Status: **design complete; wire/Core change pending review**
Scope: `dsh2pi` only. P3, R3, Mode 2, multi-agent orchestration, and cross-host session migration are out of scope.

## 1. Outcome and review boundary

The target is for a DSH user, through the existing `Rovewire Connect` conversation surface, to:

1. discover existing Pi sessions grouped by workspace;
2. open one by its stable Pi session ID, read its history, and subscribe to live events;
3. submit serial turns into that same native Pi session;
4. see Pi text and tool lifecycles as the canonical Rovewire event stream.

The existing Native API can carry **events, cursors, receipts, details, and submissions for a Core session**, but it has no operation to list external sessions, bind a Core session to a native Pi session ID, or import an existing native history prefix. `dsh_session_v1` is a DSH-specific loopback extension and must not be presented as Pi semantics. Therefore this document separates:

- **implemented without a wire change**: a portable Pi host adapter, its projection, durable outbox, request journal, lease, cancellation, and local contract tests;
- **requires review**: one additive, versioned host-session capability (working name `host_session_v1`; the name is not fixed here) and the minimal Core binding/import state.

No wire or Core contract change is implemented before that review.

## 2. Verified environment

| Item | Value |
| --- | --- |
| OS | Windows 10.0.26300.9818, x86_64, Asia/Shanghai |
| Runtime | Node.js v24.17.0 |
| Pi CLI | `pi --version` → `1.8.0` |
| Pi package | `@earendil-works/pi-coding-agent@1.8.0` |
| Pi bin | `dist/bundle/cli.js` |
| Git baselines | Rovewire `5960ecb6090254c0a16d3072aaec20b4c0f348b2`; dsh-Rovewire `08a603733bef0c68c36eff9f5b9c4c64fc51b356`; Rovewire-plan `4e183bad25899439c78db94ca3acd025b633d9a3` |
| Isolated probe | `.probe/pi-rpc-20261206` (synthetic workspace, agent dir, session dir, mock OpenAI provider) |

The probe ran with `--agent-dir`, `--session-dir`, `--no-extensions`, `--no-mcp`, `--no-skills`, `--no-prompt-templates`, `--no-context-files`, `--no-themes`, `--no-approve`, `--offline`, and a local mock provider. It did not read real Pi configuration, credentials, extensions, or user history.

## 3. Pi interface choice

| Interface | Can do | Limits | Decision |
| --- | --- | --- | --- |
| **RPC subprocess** (`pi --mode rpc`) | stable JSONL commands/responses, session events, prompt disposition, tool lifecycle, `abort`, `get_entries`, `get_state`, `switch_session` | no `list_sessions`; no durable event IDs for live deltas; stdout must be parsed as LF-delimited JSON only | **use for execution** |
| **SDK** (`SessionManager`, `AgentSession`) | list/open/find sessions, JSONL parsing, in-process events | binds the adapter to Pi's Node runtime; not needed for isolation | **use for discovery/history** |
| **Extension** | can intercept tools, append custom entries, UI requests | extension runs with host privileges; more surface than needed; not a stable remote contract | **not required in v1**; reserved for request correlation if review demands it |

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

- **takeover of a closed session**, with an adapter-owned exclusive lease and an explicit operator attestation that the session is not open elsewhere;
- **adapter-created sessions**, which are exclusive by construction;
- **read-only discovery/history** for any authorized session, without acquiring write ownership.

If an adapter lease is held by another live adapter process, submit/open-for-write is rejected as busy. If a session was never leased but is discovered, submit is rejected until the operator explicitly adopts it as closed. This fails closed because external Pi occupancy cannot be reliably observed with documented APIs.

Read authorization and execution authorization are separate: a read grant may discover, open read-only, page history, and fetch details; `open(write)` and `submit` additionally require the workspace create/execution grant and a write open by the same peer. A binding records that peer, so another read-grant peer cannot submit merely because the adapter process holds the lease.

## 4. Existing Native API fit

| Need | Existing surface | Verdict |
| --- | --- | --- |
| create a Core session | `create_session(request_id, workspace_id, profile_json)` | reusable for new sessions, but no native binding |
| submit a turn | `submit_turn(request_id, session_id, prompt)` | reusable after binding; no busy-specific code |
| read history/live | `events_after`, `get_session_snapshot`, `get_detail`, `ack_cursor` | reusable; canonical log is the display source |
| recover a lost reply | `lookup(request_id)` | reusable |
| list workspaces/sessions | none | **missing** |
| bind native Pi session ID | none (`profile_json.extensions` is not an identity or authorization source) | **missing** |
| import existing Pi history | none; only an admitted Attempt may append events | **missing** |
| cancel an active Attempt | none on the wire; `ConnectionTransport.cancel` returns `unsupported_capability` | **missing or explicitly unsupported** |
| report busy | `backpressure` exists but means executor capacity; no session-busy code | **ambiguous; review** |
| capability negotiation | Hello `required`/`optional`, revision `1` | adding a capability is a wire revision |

`dsh_session_v1` already offers catalog/create/read/submit through a loopback DSH adapter, but its name, authorization bridge, and projection are DSH-specific. Reusing it for Pi would falsely claim DSH semantics and is rejected.

## 5. Minimal interface request (review required)

### 5.1 Shape

Add one optional, versioned host-session capability. The capability **name is an open review decision**; `host_session_v1` is a working label, not a pre-commitment. It must not be `dsh_session_v1`.

```text
catalog  { workspace_id? }                         -> { workspaces: [...], sessions: [...] }
open     { workspace_id, native_session_id, request_id, profile_json }
                                                   -> { session_id, native_session_id, cursor, session }
read     { session_id, after_cursor, max_entries } -> { events, next_cursor, latest_cursor, has_more, busy? }
submit   { session_id, request_id, prompt, profile_digest }
                                                   -> { task_id, attempt_id, state, accepted_at? }
cancel   { session_id, attempt_id, request_id }    -> { cancelled: true } | unsupported_capability
lookup   { request_id }                            -> existing lookup record + native binding
```

Rules:

- `catalog` returns only authenticated, authorized workspaces; no absolute host paths, credentials, raw prompts, or extension metadata.
- `open` is idempotent by `(requester, request_id)` and by `(workspace_id, native_session_id)`. It creates or returns a Core session binding; it never executes a turn.
- `read` reuses the canonical cursor and snapshot rules. Native history is imported once, idempotently keyed by `(session_id, native_entry_id)`, before the first post-import event. It does not create a Task or Attempt.
- `submit` is the existing submission contract plus the binding. An idle session admits one Task/Attempt; a busy session is rejected or queued only if the host profile explicitly documents it. v1 chooses **reject as busy**.
- `cancel` is optional. If the host cannot provide documented abort evidence, it returns `unsupported_capability`; it must not report `cancelled` without evidence.
- `lookup` returns the original request record and binding; it never re-executes.

### 5.2 Compatibility and old-peer behavior

- Adding an **optional** capability is backward compatible at the Hello level: an old acceptor omits it, and a new dialer disables Pi discovery. An old dialer never offers it, so a new acceptor keeps DSH behavior unchanged.
- Making it **required** would close links to old peers; this is not proposed.
- Adding operations or request fields is a wire revision change per the Native API freeze. The seven existing Native API shapes remain untouched.
- A new Gateway with no Pi host bridge must omit the capability and return `unsupported_capability` for a forced request.
- Core needs an additive migration for native binding and native-entry dedup. Existing sessions, cursors, and receipts are unchanged. Old rows have no binding and remain DSH-only.
- Busy needs either a new typed code or a documented `backpressure` subtype. This document does not choose a code without review; the adapter maps its local `busy` to the reviewed wire code.

### 5.3 Who validates what

| Check | Owner |
| --- | --- |
| peer authentication, member revocation | Gateway / Core Authority |
| workspace grant for creation | Core `create_session` / `open` |
| existing-session read authorization | Core `check_read` on every read/detail/subscribe |
| profile schema, unknown required fields, escalation | Core profile validator before dispatch; adapter re-validates against Pi capabilities |
| native session ownership/exclusivity | Pi adapter lease; external occupancy is not claimed |
| request fingerprint / idempotency | Core request table; adapter journal is a recovery mirror |
| native event dedup | Core ingress identity; adapter mints `<attempt_id>/<sequence>` |
| cursor continuity | Core log; requester replica commits event+cursor atomically |
| detail digest/access | Core detail store + adapter digest; requester re-verifies |

## 6. Agent Software Profile

The Pi profile is an instance of `rovewire.agent-profile.v1`. Unknown required fields, permission escalation, or a field that Pi cannot enforce cause rejection before any Pi side effect.

| Field | Pi capability | Status | Enforcement |
| --- | --- | --- | --- |
| `workspace_id` | session `cwd` | executable | adapter maps registered ID to canonical path; no remote registration |
| `model.provider` / `model.id` | `--provider` / `--model`, `set_model` | executable | validate against installed model catalog; unsupported model rejected |
| `thinking` | `--thinking`, `set_thinking_level` | executable | allowed levels `off|minimal|low|medium|high|xhigh|max`; unknown rejected |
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

- Identity is `(host="pi", workspace_id, native_session_id)`, where `native_session_id` is the Pi header UUID. Paths and titles are presentation only.
- Workspace discovery maps Pi `SessionInfo.cwd` to a registered workspace; unregistered sessions appear only under an opaque `unregistered` group if policy allows, never with absolute paths.
- Title is `session_info.name` or a bounded first-user-message excerpt; it is untrusted plain text.
- `running`/`busy` comes from `get_state.isStreaming` only when the adapter owns the process. For closed sessions it is `false`; it is not a liveness proof for external Pi.

### 7.2 Open and history

- Opening a closed session spawns Pi RPC with `--session <id>` and the registered workspace.
- History is read from `get_entries` (or the JSONL) and projected into canonical events. Import is idempotent by native entry ID.
- If Pi cannot provide an entry needed for a complete history, the adapter emits an `adaptation_gap` host event and reports `adaptation-incomplete`; it does not claim a continuous cursor.
- Read authorization is checked on every page; revocation terminates the live subscription.

### 7.3 Busy and admission

- v1 rejects a second turn while `get_state.isStreaming` is true, before calling `prompt`.
- Pi's own `success:false` "already processing" response is mapped to busy.
- `steer`/`follow_up` are not used as an implicit fallback for ordinary continuation.
- Two submissions with the same text but different request IDs are two independent tasks.
- Same request ID + same fingerprint returns the original state; same ID + different fingerprint is `conflict`.

### 7.4 Completion evidence

| Claim | Evidence |
| --- | --- |
| request received | durable request journal entry written before the Pi call |
| host accepted | `prompt` response `success:true` with `disposition: started|queued|handled` |
| execution began | `agent_start` / `turn_start` / `message_start`, or a persisted user entry |
| final completion | `agent_end` + `agent_settled` + final assistant entry with a terminal `stopReason` |
| cancelled | `abort` success + `agent_settled.aborted:true` + final entry `stopReason:"aborted"` |
| failed | final assistant entry `stopReason:"error"` or Pi terminal error |
| outcome unknown | no durable proof of receipt/completion; never auto-resubmitted |

### 7.5 Crash and replay

- Persist request ID, fingerprint, device/requester, target session, and start intent before the first Pi call.
- If a crash occurs after Pi may have received the prompt but before local acknowledgement:
  - reopen the same native session and look for a persisted user entry matching the request intent;
  - if found, treat the prompt as received and reconcile from the native log;
  - if not provably received, mark `outcome_unknown`; do not resubmit automatically.
- Adapter restart replays unacknowledged outbox entries first, then resumes from the last acknowledged native position. Replay is not a prompt re-run. The local adapter stages and acknowledges outbox entries but leaves this restart driver to the wire implementation; its `recover()` is a stub.
- A Core restart closes an orphaned running Attempt as `outcome_unknown` exactly once.

### 7.6 Cancellation

- Cancellation targets only the matching active Attempt.
- `abort` is the only cancellation primitive. A success response without `agent_settled.aborted` is not cancellation evidence; report `outcome_unknown`.
- If the installed Pi lacks `abort` (or the adapter cannot prove the active run), return `unsupported_capability`.

## 8. Event projection

Projection happens in two layers:

1. **durable**: final native session entries are projected to canonical events and assigned `<attempt_id>/<sequence>` ingress IDs;
2. **live**: RPC deltas and tool updates are ephemeral UI hints, never assigned a display cursor and never replayed into history.

| Pi source | Canonical / host event | Details |
| --- | --- | --- |
| session header | session metadata | no cursor |
| `message` role `system` | host-only | never published |
| `message` role `user` | `user_input` | text only; no system/context injection |
| `message` role `assistant` text | `agent_output` | final text only; deltas are live-only |
| assistant thinking | `reasoning_text` | only if thinking publication is allowed; otherwise host-only |
| assistant `toolCall` | `tool_call` running/completed | pair with `toolResult` by `toolCallId`; start is a live hint, the single durable call event is positioned at the result |
| `message` role `toolResult` | `tool_call` completed/failed | same ID; summary bounded; raw content only behind detail |
| `turn_start` / `turn_end` | `step_state` started/completed | stable step ID from the user entry/turn index; completion follows all sub-events of the step |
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

## 9. Cursors

| Cursor | Owner | Meaning |
| --- | --- | --- |
| Pi native entry ID / index | Pi | replay position in the native JSONL; not a Rovewire display cursor |
| ingress ID `<attempt_id>/<sequence>` | adapter | stable outbox identity; Core dedups and returns the original cursor |
| Core `session_cursor` | Core | gap-free canonical log position; the only display cursor |
| requester confirmed cursor | DSH replica | last atomically committed event; used for `events_after` and reconnect |

Private/host-only events consume no Core cursor. Optional host events consume a cursor but may be skipped by the client. A gap is reported as an `adaptation_gap` host event, not as a silent hole.

## 10. Test plan

### Unit

- projection of user/assistant/tool/compaction/retry/abort/unknown events;
- tool-call/result pairing by `toolCallId`;
- summary length and detail digest/limit;
- private-marker filtering in system/context/custom events;
- busy rejection, request dedup/fingerprint, same-text independent requests;
- outbox stage/ack/replay, lost acknowledgement, stable ingress IDs;
- lease acquisition/stale lease/external occupancy refusal;
- profile validation: unknown required, escalation, unsupported MCP/approval/streaming.

### Local contract

- synthetic Pi JSONL entries through the adapter protocol;
- unknown optional event skipped with cursor advance;
- unknown required event stops with `adaptation_gap`;
- private marker absent from history, live, and detail;
- pagination, reconnect, duplicate delivery, no gaps/duplicates;
- two serial turns in the same native session;
- lost reply retry admits/executes once;
- adapter restart does not re-run a prompt;
- cancellation evidence or explicit unsupported.

### Real end-to-end (Windows isolated)

- pre-existing Pi session with a unique history marker appears by workspace;
- open and display history in DSH;
- two serial messages persist in the original Pi session;
- one real side-effect-free tool call shows a summary and a verified detail;
- authorized workspace can create; unauthorized cannot;
- lost receipt retry executes once; two same-text submissions execute twice;
- pagination/reconnect/restart produce no duplicate or gap;
- permission escalation and unknown required fields execute zero Pi turns;
- unpaired/revoked device sees no catalog/history/live and executes zero;
- busy session does not double-write;
- cancel or explicit unsupported.

### Local adapter status (no wire implemented)

The portable adapter in the `pi-Rovewire` workspace implements the local
contract tests for the items above. The following behaviours are enforced there
and are what the wire review should preserve:

- discovered-session writes require an explicit `operator_closed` attestation;
  `adapter_created` is never accepted from the wire. A read grant alone cannot
  write or submit: `submit` requires the workspace create/execution grant and a
  prior write open by the same peer; the binding records that peer;
- unknown required native entries stop projection, emit one durable
  `adaptation_gap`, and make `read` report `adaptation_complete: false` instead
  of presenting the durable prefix as continuous history;
- `context_edit` is published as a `pi.context_edit.v1` host event and never
  rewrites an already-published entry; `bashExecution` is skipped as a Pi 1.8.0
  host-only shape;
- positions come from the full native entry index, so branch switches and later
  metadata do not move an existing event. A tool call enters durable history at
  its result entry, so a reader whose cursor passed the call still receives the
  terminal status; an aborted/errored call without a result is published at the
  call position. Step completion is placed after the last published event of
  the step, including compaction/context-edit host events;
- request IDs are deduplicated before lease/runtime work, and journal terminal
  states are sticky; a concurrent create with a different fingerprint is
  rejected even while the first create is still running. `create` takes the
  session lease before spawning Pi, so a second adapter on the same state
  directory fails busy without a second child or an overwritten binding;
- runtime creation is single-flighted per session, a Pi child exit drops the
  cached runtime so the next submit respawns it, and `create` is single-flighted
  per deterministic session ID;
- cancellation records the settlement counter before the prompt and waits from
  that baseline, so a run that settles just before `abort` is reported from the
  observed record instead of timing out;
- read/submit return `detail_ref` only; raw tool data is fetched through the
  authorized, digest-verified `detail` operation;
- the adapter token is stripped from the Pi child environment (inherited and
  caller-supplied, case-insensitively on Windows), and a missing tool policy
  becomes `--no-tools`.

The local create path still cannot resolve a create whose receipt was lost
between Pi creating the session and the adapter persisting its binding. That
window is documented and belongs to the Core-side idempotent create operation,
not to the local adapter.

`PiHostService.recover()` is a deliberate stub in the local adapter: no journal
scan, no outbox replay driver, and no startup reconciliation. It fails closed by
leaving a request that cannot be proven complete as stored `outcome_unknown` or
`running`; the Gateway/Core driver must not resubmit it. Restart replay remains
part of the wire implementation, not of this portable adapter.

### Not covered

- real DSH UI E2E until the host-session capability is reviewed and implemented;
- Linux and macOS runtime acceptance; Linux was exercised under WSL2 with the
  non-Pi suites only, and macOS has not been built or run;
- attachment to a live external Pi process;
- token-level durable streaming over the Gateway.

## 11. Open decisions

1. capability name and operation names (generic vs Pi-specific);
2. whether busy uses an existing error code or a new typed code;
3. whether history import is a Core operation or an adapter-owned read-only side log;
4. whether cancellation is in v1 or explicitly unsupported;
5. the canonical `step_id` derivation for Pi turns;
6. whether Pi reasoning text is publishable by default.

Until these are reviewed, the adapter remains a local, versioned implementation with no wire/Core change.
