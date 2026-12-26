# Host Session revision 3

## Negotiation and deployment

The transport Hello stays at revision 1. Require `host_session_v1_r3` in both directions. The sole session method is `host_exchange` with numeric revision 3. Authenticate the local installation before session discovery. Keep [local lifecycle notifications](adapter-lifecycle.md) separate. Coordinate protocol upgrades across both peers, their adapters and the workbench. Stop previous writers and keep their pending ledgers offline. Never replay an old write into another store.

An R3 manifest has **52 mandatory operation entries**. Each declares whether the host enables it. Two additional entries, `mode.list` and `mode.select`, are optional. A manifest with only the original 52 entries remains valid. Treat an absent or disabled operation as unavailable. Check each operation and its dependencies in the bound manifest before use.

Start from the [operation table](../schemas/host-session-r3/operations.json) and [records](../schemas/host-session-r3/types.json). The table describes target requirements. A value of 1 requires support, S requires a registered native service, V and E need separate native qualification, and 0 disables that direction. The [request](../schemas/host-session-r3-request.schema.json) and [reply](../schemas/host-session-r3-response.schema.json) schemas are standalone. Run `schema.py` and `fixtures.py` after changing records. Run `verify.py` to compare generated and tracked schemas, source digests and reachable edge counts. Use `--require-r3-core` with `--paired-logs` for execution evidence. `--require-complete` also blocks on deferred operations and unresolved field dispositions.

## Authority and routing

The authenticated installation reference selects a connector. Configure static loopback installations under `session_hosts` keyed by reference. Each entry supplies `address`, `token_file`, `workspaces` and `creation_grants`. The two grant maps associate workspace identifiers with authorized endpoint identifiers. Static control grants in `ROVEWIRE_R3_CONTROL_GRANTS` are a JSON array of records containing `peer`, `host`, `workspace` and `operations`. For [managed hosts](../managed-host-control.md), the Gateway uses the live registration and the peer's current workspace grants. A name or reference alone grants no access.

Call `host.describe` and inspect `failures` even when `hosts` is nonempty. Select a catalog entry by its scoped handle. Bind with the workspace, access mode (`read` or `continue`) and discovery `profile_epoch`. Use the resulting `{session_id, binding_id}` together. The bound manifest can expose controls omitted at discovery. Refresh capabilities, `profile_epoch`, controls and occupancy from session state when they change.

Control directories and pending question details require a `continue` binding and workspace write access, even for list and read calls. A `read` binding or loss of write access leaves authorized history and summary reads available. The Gateway omits unauthorized `model`, `mode`, `permissions` and `pending` fields from `state.read` and `state.wait`. Requesting their state keys explicitly cannot bypass the corresponding directory or interaction grant. Revoking read access closes the workspace route for that peer.

Managed activity and cooling describe execution owned by this instance.
Automatic retirement waits for work, interactions and queues to settle.
A nonblocking Kimi background form may remain open between turns. The
owning peer can send a follow-up or explicitly release the idle session,
which closes the form. A successful handoff requires process exit evidence.
External locks are read-only. Unknown occupancy permits explicit revalidation.
Never infer an interruption from a cold read. Detached idle still requires
continuation authority.

Discovery presents the capabilities observed for the installation. A bound
session can expose a narrower set based on its current native configuration.
Read the manifest again when a selector changes. The write precondition uses
the discovery epoch under the binding's grants. A mode selection only changes
the permission revision if the agent also changes its permission state.

## Native controls and scope

The agent supplies the available settings. Keep execution mode, permission preset and model independent. Each selection uses a fresh request ID and `if_match` with the bound `profile_epoch` and the corresponding `entity_revision`.

| Control | Directory and state | Selection |
| --- | --- | --- |
| Execution mode | `mode.list`, `session.mode` → `State.mode` | `mode.select` with `{"scope":"session","mode_id":"<id>"}` and the mode revision |
| Permission preset | `permission.list`, `session.permissions` → `State.permissions` | `permission.select` with `{"scope":"session","selection":{"preset_id":"<id>"}}` and the permission revision |
| Model and reasoning | `model.list`, `session.model` → `State.model` | `model.select` or `reasoning.select` with the provider, model, advertised scope and model revision |

`mode.list` takes an optional `page` and `limit`. It returns `items`, `has_more`, an optional `next` cursor and `current`. The `SessionMode` record carries `revision`, a nullable `mode_id` and `source` (`effective`, `cached` or `unknown`). Preserve these distinctions. Never infer a mode from a permission preset, a plan, the binding mode or the message submission mode.

Use only an advertised scope. The wire format for `mode.select` accepts only `session`. For other selectors, `current_turn` requires both `attempt_id` and `turn_id` in `if_match`. Omit both for `next_turn`, `session` and `session_and_host_default`.

Managed selections use `session` except for the existing DSH `model.select` operation when it advertises `session_and_host_default`. That explicit choice also changes the host's default model. Never widen a session request to that scope. The reply's `scope_effect` must equal the request's `scope`, and `revision` must equal `current.revision`. A successful `mode.select` also requires a `completed` receipt and the requested `current.mode_id`.

A model directory can arrive after the first session snapshot. Read the current model revision after listing the choices. The desktop service checks it in the background and allows up to one second for the check. It keeps the original precondition if the check fails, the model or effort changed, or the session advanced. A stale selection requires a new observation and a fresh user action.

## Native approvals

Expose every native permission preset with its ID, label, description and `selectable` flag. The agent decides which tools run and when approval is required. Rovewire adds no tool policy, preset filter or automatic answer. Changing a preset never answers a pending question.

Browsing the pending summary never claims a question. Access to `session.interactions` requires `interaction.read`. On user action, use `interaction.claim` when the host requires an explicit claim, then `interaction.read`. Relay the original question, choices, scope and available decisions unchanged. Send the user's exact answer through `interaction.respond` with the interaction ID, matching `revision` and `if_match.interaction_revision`, the bound profile epoch and any required claim ID. A timeout or disconnection supplies no answer.

## Forking and lineage

`session.fork_latest` forks the source session at its last completed turn. Its target is `{session_id, binding_id}`, its body is empty, and `if_match` carries only `profile_epoch`. A successful result contains the Open fields plus the required `parent_session_id`. The host advertises availability with the `session.fork_latest` manifest feature.

A fork excludes any in-progress turn and does not require the caller to choose an anchor. It is an ordinary fork, not an attached or auxiliary thread, and it leaves the source session and its history unchanged. It does not acquire the source writer lock: a fork remains available while the source session is `external_locked` by another application.

`Entry` and `State` may carry `forked_from: {title, native_id?}` for a forked session. `title` is a display title of the source session and `native_id` is the optional native identifier of that source. Later catalog and state reads retain the same origin.

## Recovery and flow control

Reserve a request identity and intent fingerprint before admission. For a lost response use `request.lookup` with the original request ID. Accepted, queued and completed represent different effects. An ambiguous result prohibits automatic replay. Match attempts and turns before accepting cancellation evidence. Refresh state to confirm model, reasoning, permission and execution mode selections. Never log native credentials, raw approvals or private transcripts.

A history page is a recent window. Stage full snapshots by generation. Apply contiguous deltas and acknowledge only a durable prefix. On resync_required withdraw the old generation, discard late responses and reload history, state and live baseline. The baseline covers through its after index. An expired ring or changed epoch requires a new baseline. A live frame is never a durable event.

Limits are defined in the [manifest schema](../schemas/host-session-r3/manifest.schema.json). The lower bound across layers wins. A live turn retains at most 512 KiB of blocks and 1 MiB of frames. Tool parameters and output each have separate 32 KiB limits. Truncation must be visible. Settlement releases the window regardless of subscribers. File transfers retain independent ownership, digest, offset and per-session grants.

The desktop service reserves one of its eight dispatch slots for cancellation and limits long polls to six. A queued poll leaves the queue when its last subscriber disconnects. A dispatched poll keeps its slot through completion. A visible subscriber can read the validated live frame that triggered its notification while the service refreshes committed history. A manual snapshot request still synchronizes with the host.

After an explicit request for pending questions, the desktop service refreshes that list in the background. A delayed refresh cannot restore a question after the user answered it or left the session. The original answer receipt remains usable even when a later card read stalls.

## Message attachments

Before uploading, check the bound manifest's content, writable resource operations, allowed kinds and submit mode. Each attachment is limited to the smaller of `limits.transfer_bytes` and 8 MiB. Count every non-text part, including repeated references. A message may contain up to eight attachments totaling at most 16 MiB before base64 encoding. Preserve the draft if the selection exceeds these limits.

The manifest describes the transport. `Current.image_input` is an optional
boolean describing the selected model in this session. If false, clients
must omit image input and the adapter rejects an image prompt before
dispatch. A missing field means the model has not supplied this information.
Recheck it after a model switch or resume. It does not change another
session's capabilities or the installation's profile epoch.

The Gateway verifies resource ownership, digest, type and image decoding before reserving a submission. PNG, JPEG, GIF and WebP images are limited to 4096 pixels per side. The framed route delivers images by unique part ID within its 24 MiB local frame. Executor attachments require start mode and follow the initial text, with images before files. Two attachment batches can be prepared or dispatched concurrently per Gateway. Additional batches receive retryable backpressure without admission. Plain text does not consume a media slot. Look up a lost receipt by the original request ID.
