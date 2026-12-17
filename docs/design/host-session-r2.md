# Host session revision 2

Normative target. Runtime availability is gated per profile. See [request](../schemas/host-session-r2-request.schema.json) and [response data](../schemas/host-session-r2-response.schema.json).

## 1. Implementation status

This is an experimental subset. Sections 2–4 describe the target. The [operation index](../schemas/host-session-r2/operations.json) identifies the available dispatch paths. Check actual grants, supported modes and limits on every call. A missing route is disabled. Production qualification remains open.

Build the Gateway with Node Core and configure its authenticated local adapters first. Set `ROVEWIRE_R2_BRIDGES` to `dsh`, `pi` or `dsh,pi` only for matching R2-capable connectors. This environment setting is an operator assertion until local capability discovery is available. Unset it for legacy operation. Legacy clients do not need the new capability. The R2 SQLite journal belongs to the node. Retain it across restarts and rollback. Resolve pending effects before switching writers. Do not open provisional development databases from another build without checking their schema.

The first reader must select both session capabilities and use the authenticated scope. R2 clients preserve decimal strings and request IDs. On a lost receipt, use `request.lookup` before retrying. Pending or ambiguous outcomes do not authorize automatic redispatch. The journal and the native side effect are separate transactions.

### Control paths in the current profile

- DSH accepts `message.submit` with `mode=queue` or `steer`. Both use the scoped prompt journal and verify the observed workspace. A single queued text without a time zone retains the legacy journal fingerprint. Admission is independent of generation.
- `state.read` and `state.wait` on DSH expose `queue` and `queue_revision`. Request `keys=["session.queue"]` for just this projection. A null queue means unavailable. The view contains only user RPC items composed entirely of text, with at most 256 items and a 256 KiB projection budget. Private context and mixed media stay out of this partial view. `truncated` remains true. Queue IDs are scoped to the binding. An item's `revision` follows the visible queue. `queued` maps to `next_turn` and `steering` to `next_step`.
- Send `queue.update` with `if_match.entity_revision`, `item_id` equal to the observed `queue_id` and an `action` of `edit`, `remove` or `steer`. Only edit takes `content` with ordered text blocks. The Gateway reads a fresh snapshot and compares its per-view revision. The local connector compares the private snapshot fingerprint just before `updateQueue`, serializes mutations per session and samples state again. The reply includes `receipt`, `action`, `queue` and `queue_revision`. A completed receipt covers the acknowledged mutation. The later sample may already reflect consumption. DSH provides no transactional revision parameter. External writers and an unobserved change followed by reversal remain a race.
- Pi accepts `mode=start` or one literal text block with `mode=steer` or `follow_up` and `if_match.attempt_id`. The latter require a live matching attempt, a write lease and a streaming runtime. The receipt identifies `target_attempt_id`, `mode` and native `disposition`. `handled` means an input handler consumed the instruction. `queued` leaves execution unproven. Neither creates a synthetic attempt. The native API has no conditional attempt token. Inspect durable history for actual consumption. The plain route refuses slash, bang and legacy reference expansion.
- On Pi, discover `input.candidates` of kind `command`. Supply the exact returned `command_id` and a string `arguments` in `command.invoke`. The checked profile accepts one line without surrounding whitespace, control characters, attachment blocks or reference expansion. A fresh directory check precedes Core admission. Pi checks availability again before prompting. Follow the task receipt via `request.lookup`. Command-only notification text is still outside the R2 branch projection.
- Pi `context.compact` takes optional `instructions`. Refuse `expected_range`. Check write ownership, an idle runtime, no pending messages and a branch head. Require a new compaction entry matching the RPC summary, parent, retained entry and token count before reporting completion. Match `receipt.entity_id` against `projection.changed` with key `compaction`. Keep the summary private. A slow provider may exceed the bridge deadline. Treat timeouts as unknown and reconcile history before another attempt.

### Additional controls and authority

Keep `ROVEWIRE_R2_CONTROL_GRANTS` unset until the selected bridge provides the corresponding services. It is a JSON array of exact requester identity, host reference, workspace ID and operation names. A minimal DSH example follows. Replace the two placeholders with values observed on the authorized connection.

```json
[{"peer":"<authenticated requester>","host":"dsh:local","workspace":"<workspace ID>","operations":["interaction.respond"]}]
```

Read the environment at Gateway startup. The grant complements the existing workspace permissions. A continuing binding is required even for privileged listings. Child creation also requires creation authority. The unbound profile omits restricted features. Inspect the binding's profile after opening. The granted subset has its own profile ID and opaque epoch. Echo that epoch in `if_match.profile_epoch` for controls and rebind after a stale revision. Reordering grants leaves the effective epoch unchanged. A Gateway restart, grant changes or plugin disposal can invalidate a live interaction. Never treat a previously received handle as authorization.

| Operation | Request and native behavior | Result and limits |
| --- | --- | --- |
| `interaction.respond` | Explicitly read `keys=["session.interactions"]` on the intended writer. Echo one pending `interaction_id` and `revision` with exactly one answer field. | Single-use live handle. DSH finishes a callback. Pi acknowledges the one-way response write. A repeated request ID can recover its receipt. A new request cannot reuse a consumed handle. |
| DSH `session.archive` | Boolean `archived`. Archive with `stopActivity=false` or unarchive. | Verify membership in the returned archive set. Never stop a running session to archive it. |
| DSH `session.clone` | Read `keys=["session.controls"]` and submit `controls.head` as `anchor`. Fork at the inclusive final native sequence with migration off. | Separate child, full inherited prefix at the selected cut. The host can append a seed marker and close open turns. Reject a stale head, title override or migration. |
| DSH `attempt.retry` | Submit `controls.retry_attempt_id` as `attempt_id` after a sequenced continuation projection. No reason override. | Empty queue prompt on the same attached session. A queued predecessor link makes no assertion about successor generation. |
| DSH `attempt.cancel` | Submit `controls.active_attempt_id`. Compare the current running turn and log length just before synchronous cancel with inbox preservation. | Require the same turn's user-abort ending. A mismatched, absent or late ending leaves the outcome unknown. Pi uses the original Core attempt as the adapter submission key, independently of the cancel request ID. |
| DSH `agent.list`, `agent.start`, `agent.send`, `agent.interrupt` | List direct continuable children. Start with `profile={label,name?}` and ordered text `content`. Send text to the listed `agent_id` or interrupt it. | Spawn provider and parent delivery only. Child admission, queued input and interrupt acceptance do not prove completion. |
| DSH `job.list`, `job.cancel` | Read owned jobs, cancel using the returned `job_id`. | A requested cancellation is pending. A job already finished can be reported independently. Lists return at most 64 rows per page. Pass `next` as `page`. A changed roster invalidates that cursor. |
| DSH `plan.update` | Read `controls.plan`. Echo its `revision` and submit `plan={plan_id,items}`. Items have unique trimmed `text` and `state` from `pending`, `in_progress` or `completed`. | Up to 128 items, at most one active. Append native `todo/write` and return the new visible revision. A new turn resets the plan. |
| Pi `extension.invoke` | Only `{"namespace":"rovewire.pi.stats","version":1,"action":"read","value":{}}`. | Match the runtime session before returning message and token counters as decimal strings. No raw RPC forwarding. |

DSH reserves the responder for one peer and binding on an explicit read for 60 seconds. Reads renew ownership. An existing question retains its original deadline. Timed claims and special intent cards remain with native listeners. Standard approvals accept `decision` equal to `allow_once`, `reject` or `cancel`. Standard questions accept `answers` with one `{id,selected_ids,custom?}` per question. Use the offered option IDs. An interrupted request, changed agent or expired lease cannot be answered. No permission is persisted.

Pi dialogs are limited to the live attempt and runtime, at most 32 pending with a local maximum lifetime of 60 seconds. Confirm uses a boolean `value`, select an offered choice ID, input and editor a text `value`. Explicit cancellation uses `decision="cancel"`. Native request IDs stay in the connector. A one-way write carries no proof of the extension's subsequent behavior.

### History and file recovery reference codecs

`rovewire_host_adapter::recovery` converts a validated, authorized request against a complete caller-owned snapshot. Require exact binding, session, head precondition, handle and revision. Only the `before` boundary is supported here. Codex 0.141.0 uses the removed suffix length and checks the returned turns. Version 0.177.3 names the first excluded turn and requires retained IDs rehydrated through `thread/turns/list`. Preview is local. Claude SDK 0.3.304 and 0.3.346 use `rewind_files` on a user-message checkpoint, with explicit `dry_run`. Only counts leave the result conversion. Native error, wrong correlation or incomplete readback cannot yield success.

These codecs have no execution authority. Neither pinned DSH nor Pi provides these two operations through the selected interfaces. Keep both disabled. A child fork, a context edit or a diff does not authorize changing stored history or writing the workspace.

### Validation and evidence

Run `cargo test --locked --workspace --test exchange` for focused checks and `cargo test --locked --workspace --all-targets` for regressions. Run `python docs/schemas/host-session-r2/verify.py` to validate the inventory. Capture each run in a separate uncoloured Node spec or TAP log with its own summary and named paired test results. Supply `--paired-logs <first.log> <second.log>` to check correlated success coverage against both versions of each connector. Each paired test also rejects an unknown input field per operation. The index describes those exercised profiles only. Add `--require-complete` for the operation evidence gate. The gate currently blocks rollout.

In each version graph the root tuple is group, name, node and source location. Each edge tuple is relation, key, presence, reference, disposition or candidate, type display and source location. Resolve references within the same graph and guard against cycles. Type displays may be shortened. Snapshot digests refer to the audit exports. Use the upstream release to verify a native shape. The graphs include SDK declarations outside session dispatch. Map shared behavior once and verify every active owner, direction, alias and side effect independently.

Unregistered write extensions and lossy input modes are refused. Optional future facts can be preserved by the replica. An unknown required fact blocks its watermark. The current implementation lacks a full extension registry, automatic policy epoch rotation, complete typed result validation and a transactional shared outbox for legacy and R2 writes. Treat the control and lineage features as separately gated.

## 2. Wire and negotiation

### Selection

1. Keep the current authenticated Gateway Hello, `revision:"1"`, `required:["native_api","session_pull"]`, existing framing and existing envelope limits. Offer `host_session_v1` and the new optional token `host_session_v1_r2`. Offer legacy native and attachment tokens when their compatibility paths are available. Never add a key to the old strict Hello.
2. Select R2 only when both session tokens were offered and selected. Verify the selection against the offer. A new provider can select the base token for an R2-capable native connector without requiring the legacy native presentation token on that path. Offering the base alone continues to mean the legacy contract. An R2-only endpoint must not advertise a usable legacy route to a legacy-only peer. Test Pi-only, DSH-only, both and no enabled host.
3. Send `host_exchange` only after R2 selection. With only the base selected, follow [legacy routing](dsh2pi-host-session-wiring.md). Missing required semantics yield `unsupported_capability` before dispatch. Invalid selection, failed authentication, malformed replies and timeouts never trigger a weaker retry.
4. The local Gateway-to-connector handshake independently selects an R2 bridge profile during attach. Keep `adapter_lifecycle_v1` and existing local authentication. No new operation may reach an old strict local reader. With a legacy connector the Gateway can translate only the verified legacy subset. Negotiation on one hop cannot upgrade the other.
5. `host.describe` returns versioned host profiles. `session.bind` narrows the selected profile to the workspace, session, read or continue mode, live grants, policy epoch and native state. Refresh on reconnect, grant or capability change. Recheck authorization and preconditions at dispatch, retrieval and answer time. Treat a capability declaration as an upper bound.

### Exchange

Use the existing four-byte big-endian length, UTF-8 JSON and FIN. Each request has one bounded reply. Five logical channels share this transport. Commands change state, committed events describe facts, live frames carry provisional work, projections describe current state and resources move bytes. Bounded pulls can wait for changes. No separate socket per channel is required.

| Record | Required and optional members |
| --- | --- |
| Request | `method="host_exchange", revision=2, request_id, op, target, body, requires?[], if_match?, accept_loss?[], extensions?[]` |
| Target | `{host_ref?,workspace_id?,session_id?,binding_id?}`. Empty for global discovery. Bind uses a host and a catalog-issued native handle in the body. Bound operations require session and binding. Validate all supplied IDs against the same authenticated route. |
| Success | `{status:"ok",body:{method:"host_exchange",data:{revision:2,request_id,op,result,gaps?,extensions?}}}` |
| Operation failure | Same R2 response header with `error` replacing `result`. Exactly one of result and error. The outer success means a decoded exchange. SDKs must surface an inner error as failure. Existing outer `{status:"error",body:{code,message}}` remains available for transport, negotiation, authentication and pre-decode failures. |
| Error | `{code,message,stage,retryable,effect,retry_after_ms?,request_id?,entity_id?,native_code?,detail_ref?,gaps?}`. Effect is `none`, `admitted`, `applied` or `unknown`. Use a safe message. Missing evidence after a write means unknown. |
| Gap | `{code,path,disposition,required,reason,source_ref?,entity_id?,from?,through?,recoverable,detail_ref?}`. Path is a JSON Pointer relative to the affected record. A source reference is opaque. Do not embed withheld data in diagnostics. |
| Capability profile | `{profile_id,epoch,host_ref,adapter_version,native_version,features[],limits}`. Each feature carries `{name,version,directions[],modes?,kinds?,limits?,depends_on?[]}`. Directions are `read,write,subscribe,respond`. A disabled feature may return an authorized reason. |
| Preconditions | `if_match={profile_epoch?,entity_revision?,head?,attempt_id?,interaction_revision?}`. Check the named object and revision atomically with admission and again before a delayed effect. Return conflict on change. |

Feature names use operation names and data families such as `content.image`, `content.interleaved`, `live.resume`, `interaction.approval` and `lineage.anchor.message`. Version is a positive integer. Select a common explicitly supported version for each required direction and all dependencies. Effective limits are the minimum of applicable limits. Unknown optional features are unavailable. Missing capabilities never imply a zero-valued result. Discovery cannot disclose ungranted workspaces.

All session and data operations require a bound target unless the table states otherwise. `host.describe` uses an empty target. Catalog requests select an authorized host. Create selects a host and workspace. Bind selects a host and native handle. Lookup uses the originating request scope. Discovery, creation and binding responses include the negotiated profile or an unambiguous lookup key. Accept a `requires` array only for feature names already present in that profile. An omitted `accept_loss` permits no write-side reductions.

An idle submission after successful binding illustrates the new shape. Values are synthetic.

```json
{
  "method": "host_exchange",
  "revision": 2,
  "request_id": "5e5572e4-e8b6-480e-87b8-679375e8394f",
  "op": "message.submit",
  "target": {"session_id": "s1", "binding_id": "b1"},
  "requires": ["content.text"],
  "if_match": {"profile_epoch": "4"},
  "body": {
    "mode": "start",
    "client_message_id": "echo1",
    "content": [{"id": "p1", "type": "text", "text": "Hello"}]
  }
}
```

```json
{
  "status": "ok",
  "body": {
    "method": "host_exchange",
    "data": {
      "revision": 2,
      "request_id": "5e5572e4-e8b6-480e-87b8-679375e8394f",
      "op": "message.submit",
      "result": {"receipt_id": "r1", "state": "accepted", "task_id": "t1", "client_message_id": "echo1"}
    }
  }
}
```

### Schema evolution and local bridge

R2 fixes the interpretation of mandatory members. A feature without an explicit version in `requires` denotes the negotiated version in the bound profile. The receiver derives mandatory requirements from the operation and body even if the sender omits the list. Capabilities can only narrow requested behavior. A missing required dependency is an error. Reserve new optional semantics for registered extension envelopes or explicitly selected feature variants. Reject unknown command fields, duplicate discriminators, unknown mandatory variants and unnegotiated mutations. Adding a required field, changing a default or reinterpreting an existing value needs a new negotiated revision. Cross-version identity and deduplication remain stable.

Keep connector discovery and attach local. Use the local lifecycle capability list or an explicitly configured R2 endpoint before using the new bridge. No speculative operation is sent to discover support. For an R2 bridge use the existing authenticated local request wrapper with `request.op="host_exchange"` and `request.exchange` carrying the validated exchange. Embed the R2 response data inside the existing Pi `ok/data` or DSH `status/body` success envelope. Preserve transport failures as local errors. The Gateway supplies authenticated peer context. Never copy the wrapper token into an exchange. A local connector cannot issue grants. The plan preserves separate platform-specific attach mechanics.

### Scalar and presence rules

- Field names use snake case. Discriminators are case-sensitive, stable strings. Type labels in this document describe wire objects. `?` allows omission, `[]` preserves array order. Unless explicitly optional, a member is required within its selected variant. Names, text, IDs, digests and references are strings. Flags are booleans. Reject duplicate JSON keys, invalid UTF-8, nonfinite numbers, out-of-range values and contradictory discriminators.
- IDs are opaque nonempty strings of at most 256 UTF-8 bytes. Generate request IDs as canonical lowercase UUIDs. Never parse business meaning from their spelling. Use decimal strings for u64 cursors, revisions, offsets, absolute Unix millisecond timestamps, byte sizes and token counts. No leading zeros except `"0"`. Compare numerically. Small bounded indexes, limits, durations in milliseconds and version numbers are nonnegative JSON integers within the JavaScript safe range. Native signed exit codes remain signed. Monetary amounts are decimal strings with explicit currency and precision.
- Preserve original native units and precision when normalization would round. Unknown units cannot be silently converted. Arbitrary JSON in tool input and extensions must be parsed losslessly or preserved as a typed byte reference. A number that cannot round-trip through a target numeric type is a conversion issue.
- Omitted means no value was supplied. Null is allowed only for an explicitly nullable source value or a nullable schema member. Use an explicit remove operation to clear a property. Empty, zero and false are real values. `availability[]` entries on records carry `{path,state,reason?,ref?}` for `unknown,unsupported,unavailable,redacted,truncated,offloaded`. A record missing a required identity or semantic value cannot be presented as complete.

## 3. Shared data model

### Identity and execution

The executor issues canonical identities. Persist bindings indexed by authenticated peer, host instance, native session, entity kind, native identity and generation. Store native aliases locally and expose only scoped opaque handles. The same native value in another account, session, branch or reused generation cannot resolve an earlier object. Use durable journal identities for sources lacking stable IDs. Reconcile a provisional handle with the authoritative ID atomically, keeping the alias. Never derive identity from text, display order or time alone.

| Type | Fields | Invariant |
| --- | --- | --- |
| Host | `host_ref,display_name,adapter_version,native_version,profile_id,availability?` | References resolve through the authenticated route. |
| Workspace | `workspace_id,title?,directions[],limits?,availability?` | Use a safe label. Paths require an explicit policy. |
| Session | `session_id,host_ref,workspace_id,revision,state,profile_id,title?,created_at?,updated_at?,message_count?,branch?,parent?,model?,availability?` | Creation starts no task. Session state includes idle, busy, waiting, closed and unknown. Counts declare scope. |
| Binding | `binding_id,session_id,mode,profile,import?,gaps?` | `read` and `continue` are distinct. Import tracks `cut,through?,next?,has_more,complete`. |
| Branch and anchor | `branch_id,source_session_id?,anchor?,inherited?,read_only?,reason?` and `{kind,ref,boundary,revision}` | Anchor kind is head, event, entry, turn or message. Boundary is before, through or at-head. A child agent and a fork are different relations. `at-head` requires the actual selected head. A completed-turn prefix that excludes live work requires an explicit anchor. |
| Task | `task_id,request_id,session_id,state,input_ids[],result_refs?,error?` | One admitted instruction. A queued task has no attempt yet. Native history lacking a task boundary stays unassigned. |
| Attempt | `attempt_id,task_id,state,resumes_attempt_id?,started_at?,ended_at?,reason?,error?` | Persist before an effect. A model retry inside an execution segment does not allocate another attempt. |
| Step | `step_id,attempt_id,state,model?,started_at?,ended_at?,finish?,usage_ids?` | One inference plus related calls and results when that boundary is known. Never force one step per tool. |
| Receipt | `receipt_id,state,task_id?,attempt_id?,client_message_id?,entity_id?,evidence?,error?` | Request lookup returns the original admission plus current outcome. The reply and the terminal observation are separate. |
| Queue item | `queue_id,revision,placement,content[],request_id?,task_id?,client_message_id?,state?` | Placement distinguishes next step, next turn and host-defined scheduling. Editing uses a fresh request ID and expected revision. |

`request_id` identifies a logical command. `client_message_id` reconciles local echo. A host turn ID is an alias to a demonstrated boundary, never automatically a task or attempt. `stream_id` identifies a provisional generation. Imported messages can have no execution IDs. Do not invent missing attempts or treat every native network retry as a new user instruction.

### Message and content

Message contains `message_id,revision,role,source,content[],status` and optional `client_message_id,request_id,parent_message_id,reply_to[],supersedes[],task_id,attempt_id,step_id,stream_id,created_at,model,usage_ids[],finish,availability[],extensions[]`. Roles are `user,assistant,tool,system,developer`. Source contains `kind` and permitted `actor_id,agent_id,model,call_id,request_id,synthetic,replay`. Distinguish authored input, model output, tool, agent, system, imported and unknown origins. A role alone cannot establish authorship. Private injections remain local. Status is provisional, committed, interrupted, withdrawn or superseded. A committed message may report an interrupted generation.

Each block has `id,type` plus variant fields, optional `availability[],extensions[]` and stable order in the message. A block index refers to its position in a specific message revision. References avoid repeating the object. Preserve zero-length text when meaningful, pure media, adjacent blocks, interleaving, parallel calls and result-only messages.

| Block type | Additional members |
| --- | --- |
| `text` | `text,format?,spans?[]`. Span offsets are UTF-8 byte boundaries into the original text with an exclusive end. Preserve native indexing metadata when needed. |
| `reasoning`, `reasoning_summary` | `text` or a withheld availability marker. Only explicit displayable content. Keep private reasoning, replay material and signatures private. |
| `image,file,audio,video` | `resource_id,caption?,alt?`. Preserve dimensions, duration and availability in the resource. |
| `tool_call,tool_result` | `call_id` and for results `result_id`. The referenced object owns the details. |
| `command,reference,citation` | `kind,target_ref,label?,arguments?,range?,source_ref?`. A citation is evidence. A command block requires explicit invocation intent to execute. |
| `structured_data,diff,artifact` | `schema?,value?` or `resource_id`. Preserve patch base, encoding and media type as applicable. |
| `extension` | One typed extension envelope under `extension`. No executable renderer or arbitrary host code. |

### Tools, resources and decisions

| Type | Fields and rules |
| --- | --- |
| ToolCall | `call_id,name,status,parent_call_id?,root_call_id?,namespace?,kind?,step_id?,arguments?,arguments_ref?,arguments_state?,started_at?,ended_at?,duration_ms?,summary?,extensions?`. Status distinguishes proposed, awaiting approval, running, completed, failed, cancelled and unknown. Arguments state is partial, valid, invalid or withheld. Preserve exact JSON text if lexical form matters. |
| ToolResult | `result_id,call_id,status,content[],error?,exit_code?,duration_ms?,summary?,detail_ref?,availability?`. Ordered content may contain text and resources. A tool failure need not fail the enclosing attempt. A result arriving before its call stays unresolved until reconciled or reported as a gap. |
| Progress | `entity_id,revision,mode,content?,current?,total?,unit?,elapsed_ms?`. Mode is append, replace or heartbeat. A partial snapshot replaces its predecessor. |
| Resource | `resource_id,kind,media_type,availability,name?,bytes?,sha256?,width?,height?,original_dimensions?,duration_ms?,encoding?,expires_at?,producer_id?,base_ref?`. A verified blob requires length and lowercase SHA-256. A remote URL or local path never grants read access. |
| Artifact | `artifact_id,kind,resource_id,producer_id?,title?,revision?,base_ref?`. Keep generated output, file change, diff and user upload distinguishable. |
| Interaction | `interaction_id,revision,kind,state,scope,choices?,questions?,call_id?,attempt_id?,reason?,display_reason?,input_digest?,deadline?,schema?,detail_ref?`. Kinds include approval, permission, question, confirm, select, input, editor, form and elicitation. Scope identifies subject, allowed actions and duration. |
| Question and answer | `{id,text,header?,detail?,options?[],multiple?,allow_custom?,intent?}` with `{id,label,description?}` options. Reply carries `interaction_id,revision` and exactly one of `decision`, `answers:[{id,selected_ids[],custom?}]` or validated `value`. Preserve order and choice identity even when labels repeat. |

A decision is bound to one live native request, peer, session, actor, scope, input digest where applicable and revision. Separate pending state from historical decisions. State moves from open to answered, rejected, expired, withdrawn, cancelled or unavailable. Persist the winning response by compare-and-set. Duplicate identical responses return the same receipt. Conflicting or stale responses fail. Withdrawal and timeout invalidate the responder. Revalidate at delivery. Never broaden a one-time answer to a session permission, apply a proposed policy amendment implicitly or infer approval from silence.

### Accounting and projections

| Type | Fields and interpretation |
| --- | --- |
| Model | `provider?,model_id?,effort?,preset?,parameters?,source?,reason?`. Separate requested, effective, next and fallback. Preserve host-specific effort scales. |
| Usage | `usage_id,scope,subject_id,aggregation,source,tokens,accounting,model?,cost?,duration_ms?,sample_revision?,period?,availability?`. Scope is model call, step, native turn, attempt, task, session or account. Aggregation is delta, last, total or snapshot. |
| Tokens | Optional `input,output,total,cache_read,cache_write,cache_write_1h,cache_write_5m,reasoning,image_output`. `accounting` declares input cache inclusion and output reasoning/image inclusion independently as included, excluded or unknown. Counters remain in their reported basis. |
| Cost | `amount,currency,basis,breakdown?` where basis is billed, catalog estimate, client estimate or unknown. Preserve service tier and model attribution if known. |
| Context | `window?,used?,projected?,pressure?,breakdown?,compaction?`. Breakdown separates system, tools and messages. Compaction records `id,phase,range?,affected_refs?,tokens_before?,tokens_after?,summary_ref?,error?`. |
| Agent, job and plan | `{agent_id,parent_agent_id?,child_session_id?,label?,role?,state,model?}`, `{job_id,kind,state,parent_job_id?,owner_id?,call_id?,progress?,output_refs?,reason?}` and `{plan_id,revision,items[],goal?,state?}`. Explicit relations connect workflows, teams and tasks. |
| Projection | `{key,revision,value,as_of_cursor?,freshness}`. A patch carries `key,base_revision,revision,changes[]` with ordered set/remove operations over JSON Pointers. Freshness is authoritative, cached or unknown. |

Deduplicate observations by usage identity and scope. Replace snapshots and cumulative totals only with a newer sample for that scope. Sum disjoint deltas once. Never add session totals to per-turn totals, last to total, cache subsets to inclusive input, reasoning to inclusive output or model cost to the same aggregate bill. Preserve disagreement as separate attributed observations. Missing accounting rules prohibit derived conversions that depend on them.

## 4. Operations and outcomes

The following registry fixes R2 operation names, body members and successful result types. Every write uses the request ledger. Lookup, discovery, subscription, reads and acknowledgement do not initiate native execution. A binding can start authorized import, never a new turn. Each operation requires its own capability, even if two map to a single vendor method.

| Operation | Body | Successful result and effect |
| --- | --- | --- |
| `host.describe` | `host_refs?[]` | `hosts[],profiles[]`. Empty target. |
| `catalog.list`, `catalog.search` | `workspace_ids?[],query?,page?,limit?` | `workspaces[],sessions[],next?,has_more`. Search requires query. Return authorized native handles with catalog entries. |
| `session.create` | `profile` under an explicit host and workspace | New Session and Binding. Profile carries optional `model,preset,tools,approval_policy,streaming,extensions`. Validate every requested setting. |
| `session.bind` | `native_handle,mode,import_after?,max_entries?` | Binding, Session and import checkpoint. Resume against the same cut. |
| `session.resume`, `session.rename`, `session.archive` | Respectively `{}`, `{title}`, `{archived}` | Receipt and refreshed session metadata. Resume never sends a prompt. |
| `history.page` | `before?,through?,limit?,max_bytes?,window?` | `records[],next?,has_more,cut`. Read a stable historical window. |
| `sync.snapshot` | `page?,limit?,max_bytes?` | `snapshot_id,view_id,snapshot_cursor,records[],next?,has_more`. Pages from one consistent cut. |
| `sync.pull` | `view_id,after,limit?,max_bytes?,wait_ms?` | `events[],latest_cursor,has_more`. Empty tail is a valid bounded reply. |
| `sync.ack` | `view_id,cursor` | `acknowledged`. Advisory only. |
| `live.baseline`, `live.pull` | `{}` or `{epoch,after,limit?,max_bytes?,wait_ms?}` | Baseline or `epoch,frames[],next,has_more`. Ephemeral profiles may require reconciliation against history. |
| `state.read`, `state.wait` | `keys?[],after?,timeout_ms?` | `projections[],pending[],queue?,reason?,output?,truncated?`. Wait distinguishes idle, changed, input required and timeout. |
| `message.submit` | `client_message_id,mode,content[],client_time_zone?,reply_to?[],profile_override?` | Receipt after durable admission. Modes are start, queue, follow_up or steer. Start rejects busy. Steer requires the expected execution. Never interpret user text as a command by accident. |
| `attempt.retry`, `attempt.cancel` | `attempt_id,reason?` | Receipt. Retry requires a resumable failure. Cancellation remains pending until matched evidence. |
| `request.lookup` | `original_request_id` | `found,receipt?,outcome?,evidence?` scoped to the requester. Works without a bound session for lost create or bind replies. |
| `queue.update` | `action,item_id?,content?[],placement?,position?` | Receipt and queue revision. Edit, remove, steer, reorder and clear require distinct supported actions and a matching revision. |
| `interaction.respond` | Answer from section 3 | Receipt tied to exactly one outstanding interaction. |
| `input.candidates`, `command.invoke` | `{kind,query,page?}` or `{command_id,arguments,content?[]}` | Typed candidate list with `id,kind,label,description?,target_ref?` and next page, or receipt. Separate session, skill, file, mention and slash command. |
| `model.list`, `model.select` | `{page?}` or `{model,scope}` | Model choices and failures or a receipt. Verify effective selection from a later observation. |
| `context.compact` | `instructions?,expected_range?` | Receipt. A successful command does not prove completion or imply a history deletion. |
| `session.fork`, `session.clone` | `anchor,allow_migration?,title?` | Receipt, then a distinct session and lineage on success. Clone requires a full-copy anchor. |
| `history.revert`, `workspace.restore` | `anchor,preview?` | Independent authorized actions with head precondition. Preview must have no effects. Return impact or a receipt. |
| `agent.list`, `agent.start`, `agent.send`, `agent.interrupt` | Page, start profile and content, or target agent ID plus action-specific input | Authorized agent list or receipt. Bind child sessions separately. |
| `job.list`, `job.cancel`, `plan.update` | Page, job ID or plan and expected revision | Job list or receipt. A child job cancellation cannot cancel its parent implicitly. |
| `resource.begin`, `resource.write`, `resource.finish` | Descriptor with size and digest, `{upload_id,offset,data,chunk_sha256}` or `{upload_id}` | Upload ID and expected offset, next offset or verified Resource. Never dereference a sender's path. |
| `resource.read` | `resource_id,offset,max_bytes,expected_sha256?` | `resource_id,offset,data,next_offset,eof,sha256`. Bytes are Base64. Large tool details and artifacts share this route. |
| `extension.invoke` | `namespace,version,action,value` | Explicitly negotiated, schema-validated action and receipt. It cannot tunnel arbitrary vendor requests. |

### Mutation rules

- Validate target, authorization, limits, required meanings and target representability before any host effect. Resolve immutable content references. Canonicalize the validated semantic request using deterministic JSON member order, exact scalar types and ordered arrays. Fingerprint with SHA-256 over UTF-8 [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) canonical JSON after moving non-I-JSON values to lossless references. Include operation, stable target, intent, content digests, overrides, preconditions and agreed reductions. Exclude framing, connection credentials, transport retries and ephemeral upload handles.
- Key by authenticated requester principal, executing node and request ID across operations, reconnects and protocol revisions. Same key and fingerprint returns the original receipt subject to current read authorization. A changed operation, target or fingerprint conflicts. Preserve original bindings and fingerprints across upgrades. Check the existing ledger before evaluating current state preconditions for a new dispatch. A stale epoch must not turn an identical lookup into a second mutation. A missing authoritative ledger never proves that an earlier effect did not occur.
- Commit intent, fingerprint, task if applicable, receipt and dispatch record atomically. Recheck grants and native state before dispatch. Match a native idempotency key or persisted dispatch correlation. If the process dies after a possible native effect, reconcile from native evidence. If reconciliation is impossible, return `outcome_unknown` and block automatic redispatch. Retain deduplication evidence for the lifetime of the addressed session and tombstones through the advertised retry horizon. An expired key cannot silently become a fresh retry.
- Task states are accepted, queued, running, waiting, completed, failed, cancelled or outcome_unknown. An attempt can run, wait, be interrupted or steered, fail, complete, cancel or have unknown outcome. Host finish, task result and delivery state are separate. Retry creates a new linked attempt only at a real execution boundary. A steer accepted at a step boundary ends the old segment as steered and links the successor with `resumes_attempt_id`. Record the incoming instruction and its origin task. Where a host exposes only an in-place steering update, preserve the instruction link and mark the boundary unavailable until observed.
- A late cancel cannot overwrite successful completion. Bind confirmation to attempt ID plus host evidence. Session-wide cancel is admissible only when the host can guarantee the selected generation is still the target. A boolean reply, a terminal text block and an aborted model call alone are insufficient. Resolve unknown outcomes only with later authoritative evidence, appending a correction.
- Keep existing Gateway errors. R2 adds `unsupported_semantics,adaptation_incomplete,stale_binding,stale_revision,interaction_expired,resource_unavailable,integrity_failure,rate_limited`. Map native failures to the closest established code, retaining safe native reason and retry metadata. Retry reads with bounded backoff and jitter. For writes with ambiguous effects, look up the original request first. Never automatically resubmit with a new ID.
