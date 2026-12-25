# Managed host control v1

## Ownership and framing

Start the Gateway with a private configuration file and `--owned` using
`OwnedGatewayProcess::spawn`. The parent retains both anonymous pipes.
The first stdout frame is the endpoint address. Use
`OwnedGatewayProcess::host_command` for subsequent request and response
pairs. Untagged callers send one request at a time. The desktop service
assigns each request a unique positive integer `control_id`. The owner
removes this field before dispatch and echoes it in the reply. Replies from
different agents can arrive out of order. A timeout expires the individual
waiter and leaves the pipe available for status checks and rollback.

Each frame consists of a four-byte
unsigned big-endian length and UTF-8 JSON. The owner request limit is
1 MiB. EOF requests shutdown. An oversized or malformed frame ends the
owner loop. Reserve stdout for frames.

The parent must run under the same user and keep the pipe handles private.
Only the process that launched the Gateway should hold these handles.
There is no owner command on the lifecycle listener or R3. Treat the owner
as trusted to choose executables. Verify the installed ZIP against its
catalog, restrict write access to the user's private state and keep the
installation tree read-only. Never expose this interface to a WebView or
forward arbitrary peer input to it.

## Windows installation discovery

The Windows x64 launcher uses [local discovery rules](../apps/desktop/shared/launcher/rules/)
to identify candidate installations. A scan reads files and metadata without
running agents, package managers or shell shims. A desktop executable can
locate a bundled CLI. Only the resolved CLI entry goes to the connector.
The ten additional candidates use these agent IDs.

| Agent ID | Example discovery target |
| --- | --- |
| `zcode` | ZCode console executable or bundled `resources/glm/zcode.cjs` |
| `kimi-code` | Kimi Code `kimi.exe` or `@moonshot-ai/kimi-code` |
| `opencode` | OpenCode CLI, desktop CLI bundle, WinGet or npm installation |
| `copilot` | GitHub Copilot CLI via `copilot.exe`, WinGet or `@github/copilot` |
| `hermes` | `hermes.exe` with its Hermes Agent project |
| `minimax-code` | Managed or npm `@minimax-ai/code` package with the `mcode` entry |
| `cline` | `cline.exe` or the Windows CLI from the `cline` package |
| `kilo` | `kilo.exe` or the Windows CLI from `@kilocode/cli` |
| `qoder` | Qoder CLI, including a Qoder CN installation only when verified as a Qoder variant |
| `cursor` | `cursor-agent.exe` or a versioned Cursor Agent `index.js` with its Node runtime |

Qoder editions share one agent ID and can have distinct installation IDs.
Discovery alone establishes neither adapter availability nor native support.
Before registration, revalidate the selected agent, file identity and entry
path. Verify the matching archive, including `launch.mjs`, the complete
`session-host/` directory beside it for these ten candidates, and the
bundled common package. Determine capabilities from the live R3 manifest.

## Registering an installation

The owner sends `op` equal to `host.register`, an `agent_id`, the absolute
path of the selected Node runtime in `node`, the absolute path of the
extracted `launch.mjs` in `adapter`, and a `launch` object. Use these fields
in the launch object.

| Field | Meaning |
| --- | --- |
| schema_version, runtime_env | 1 and `native` |
| agent_id, installation_id | Same agent as the envelope and a stable local selection ID |
| installation | Object with `kind` (native, appx, npm or managed_package), `entry_path` and optional `package_root` |
| state_dir | Precreated private directory for this installation under the user's local Rovewire data root |
| token_file | Absolute path to an owner-only file with a fresh 32-byte random value encoded as 64 hex characters |
| listen | Object with `host` equal to `127.0.0.1` and integer `port` from 0 to 65535. Prefer 0 |
| workspaces | Complete array of grants, initially empty for an unscoped connection |

On Windows the data root is `%LOCALAPPDATA%\Rovewire`. Keep the token
under that root. Use distinct private paths per installation. Credential
roots, state and authorized projects must remain separate. Never grant
the user's home directory or an ancestor. Discovery reads metadata only.
On Windows, a user can select an installed CLI or a project folder below
a UNC share root, including a WSL distribution. The state directory and
token file remain local. Never use a history entry to discover an unknown
SMB share. A disconnected project can be dropped from the grant snapshot
without reopening that directory.

Qualification runs after selection. Revalidate resolved paths at launch
and when changing grants. Use the actual user environment for native history.

| Agent | Selected entry | Qualification boundary |
| --- | --- | --- |
| antigravity | agy.exe | Signed Windows executable for the current architecture, 1.x from 1.6.1 |
| claude-code | claude.exe | 2.x from 2.1.220, normal user configuration. Explicit API key mode requires ROVEWIRE_CLAUDE_API_KEY_MODE=1 and an API key in the inherited environment |
| dsh | @deepseek-ai/dsh/lib/bin.js | Windows x64, 0.2.2-rc.5 with Node 24.17.0 or 24.22.1 and a routable provider |
| pi | @earendil-works/pi-coding-agent/dist/index.js | Verified 1.8.0 package, matching bundled CLI and session manager |
| codex | codex.exe or a verified portable executable | Verify the kernel and database families. A running desktop is not by itself a blocker for qualification, registration or catalog reads; continuation is decided per thread by its native writer lock |

The Gateway allocates a fresh instance ID with a random suffix and passes
it to Node as the first argument after the script path. It fills in
`host_ref` and `generation` on the launch object and sends that object as
the first frame over a second pair of private pipes. This is LaunchContract
v1. The optional `control_pipe` field is reserved and unused. The adapter
validates the request and replies with `ready: true`, `instance_id`,
`installation_id`, `host_ref`, `generation`, the actual nonzero `port` and
native `version`. Pi also returns `agent_dir` and `session_dir`. The Gateway
checks identity, probes the listener and verifies the R3 host manifest
before publishing the route. Pi uses a Core executor and a separate outbox
per instance. Its Gateway implements binding, creation, synchronization,
resource transfer and request lookup over the dedicated adapter interface.

## Commands and state transitions

Every owner command carries `agent_id`. For a live slot include the last
returned `host_ref` and `generation` on all mutations, including replacement.
Never synthesize them from an installation ID. Read status again after a
lost response. Only one slot per agent can be current.

| Operation | Behavior |
| --- | --- |
| host.status | Returns stopped for a vacant slot. A live reply contains state, host_ref, generation, installation_id, port, version, grants_revision, chat_ready and blockers |
| host.register | Checks the incoming selection, drains and releases the prior slot if present, starts a new process, qualifies it and publishes connected. A failed start after release leaves the slot vacant |
| host.drain | Removes the route before checking outstanding work. A quiet slot reports draining |
| host.resume | Republishes an intact drained slot after validation. Cannot undo a failed revocation or a completed release |
| host.update_grants | Replaces the complete workspace snapshot after the revision check and drain described below |
| host.unregister | Drains, sends a private stop request, requires process exit, disposes the supervisor and reports stopped |

An empty grant set allows host description and empty catalog reads.
The connected status has `chat_ready: false` and blocker
`workspace_required`. Chat readiness means at least one peer holds read
and write access to the same workspace. Provider billing, quota and model
availability are checked independently at execution time.

Each grant has a stable `workspace_id`, an absolute `path`, and three arrays
of 64-character lowercase endpoint IDs named `read`, `write` and `create`.
Do not reuse an ID for another directory during the lifetime of the slot.
Send `expected_grants_revision` (initially 0), `grants_revision` (exactly one
greater) and `workspaces`. An empty array revokes all access. Additions preserve the current route until the
new snapshot is ready. A busy Pi host may defer additions until the turn
settles. For revocations the Gateway withdraws routing first and unmounts
the Pi runtime when applicable. The Gateway forwards
the update without the owner envelope's agent_id, and requires an exact
acknowledgement of op, host_ref, generation and grants_revision. It checks the
host again before publishing the route. A failed revocation leaves access closed.
Inspect status, reconcile the revision and retry or replace the instance.

The private stop frame is an object with `op` equal to `stop`. The adapter
responds with `stopped: true` after shutdown. A stop acknowledgement alone
does not release the slot. A delayed child stays in releasing until reaped.
An unexpected exit observed by an owner command requires recovery.
Switching one agent leaves the other slots in place.

## Disable and recovery

The [desktop service](../apps/desktop/shared/service/README.md) distinguishes
the saved selection, its `enabled` flag and a live connection. To disable a
live selection, drain and unregister its exact generation before saving
`enabled: false`. Busy work can prevent the change. Disabling retains the
selection. Removing the adapter also clears the selection and requests
removal of verified package files from the desktop cache. Native installs,
session records and project files are outside that cache.
Startup restores only committed,
enabled selections with a matching installation that the user has not ignored.

A timeout alone does not prove exit. If `host.status` confirms `stopped` or
`recovery_required`, retire the affected route. The service may try one
restart per explicit activation for the same enabled, idle selection and
adapter version. A replacement gets a fresh registration. Rediscover and
bind again before using controls. Never replay a turn, approval response
or unfinished installation switch during recovery.

## Managed session controls

Use the [bound R3 capabilities](design/host-session-r3.md#native-controls-and-scope)
for a workspace writer with a `continue` binding. A read-only binding allows
history and summaries without access to control directories, pending question
details or mutations. A native permission preset cannot expand a workspace
grant. The agent supplies all presets and decides tool execution.

Model, reasoning, native permission and optional execution mode selections
apply to the session. Only the existing DSH model selector can also change
the host default when it explicitly advertises `session_and_host_default`.
Relay native approval questions and user answers independently of these
settings. Never infer consent or refusal from a connection state.

## Errors

Errors have a single `error` field with a stable code. Never include provider
diagnostics, user paths, native messages or credentials in the reply.

| Code | Owner action |
| --- | --- |
| invalid_request, invalid_host_binary, incompatible_kernel | Recheck the descriptor, identity, architecture and supported versions |
| authentication_required | The agent explicitly reported no login |
| auth_timeout, auth_unavailable | Login status could not be determined. Retry the probe |
| unauthorized, provider_denied, credentials_required | Check provider credentials, access or routing |
| incompatible_store, attachment_unverified | Leave the original data and desktop process untouched. No trusted attachment or storage provenance was established |
| stale_generation, stale_revision, conflict | Refresh status and discard stale mutations |
| wait_confirmation | An in-flight call, active turn or pending work blocks settlement. Wait for completion or resume an intact drain |
| release_pending | Keep the current selection until actual exit. Retry unregister |
| bad_ready, disconnected, adapter_failed, spawn_failed, timeout | Check installation health and recover through status and re-registration |
| gateway_unavailable, core_required, core_unavailable | Check Gateway features, Core availability and static host conflicts |

Use the native Codex shared relay only with an authenticated endpoint owned
by its original server. A relay exit never authorizes termination of another
desktop. Empty-store tests track creation only during the controlled process
lifetime. There is no persistent proof for reopening an arbitrary store.

## Codex coexistence and writer locks

Rovewire manages its own Codex process and never attaches to a desktop
application's private stdio app-server. A running desktop is not by itself a
blocker for qualification, registration or catalog reads. Rovewire never
signals, stops or terminates another Codex process.

Writer ownership is per thread. Codex represents it as an operating-system
lock on `<codex-home>/thread-writer-locks/<threadId>.lock`. The lock file is
zero bytes and can remain after its owner exits, so its presence alone proves
nothing. Probe it without writing to it: try a non-blocking exclusive lock,
record whether another holder has it, then release and close. The probe never
creates, truncates, deletes or modifies the lock file.

| Probe result | Occupancy | Behavior |
| --- | --- | --- |
| Held by another process | `external_locked` | Keep the session read-only and reject continuation with `external_locked` and no effect; do not queue or wait for the holder |
| Acquired and released, or no lock file | `detached_idle` | The thread is free to continue |
| Probe failed or unavailable | `external_unknown` | Do not report idle; allow an explicit recheck or a continuation attempt, whose native acceptance still decides |

A later state read after the external owner releases its lock reports
`detached_idle` and a retry can continue. A native refusal because another
writer is active maps to the same `external_locked` result.

`session.fork_latest` creates an ordinary fork at the source thread's last
completed turn without acquiring the source writer lock. It can run while the
source is `external_locked`; it does not signal or stop the source owner. An
in-progress turn is not included, no attached or auxiliary thread is created,
and the source session is left unchanged. The new thread is owned by Rovewire
and its Entry and state carry `forked_from`. A source with no completed turn
is refused without changing it.

The launcher checks the executable identity, generated API schemas and
initialize response in a private qualification directory. A pre-existing
store also requires stable file identities, a consistent database and WAL
copy, SQLite checks, and an isolated kernel handshake with unchanged schema.
Only the selected native home serves sessions. The private state directory
must persist across restarts. Its source record binds the home, kernel and
database identities and is updated after controlled initialization or
recognized lazy creation. A source record alone cannot authorize a store.
Keep the directory private and protect it from replacement.

Stop on `store_busy` or `store_changed` and check for another writer. On
`store_copy_failed`, check private storage and permissions. Investigate
`store_corrupt`, `store_schema_mismatch` and `source_mismatch` before retrying.
Never edit a database or supply a writer assertion to force admission. Process
discovery is not an ownership check, and a lock probe is a point-in-time
observation; the native host still enforces its writer lock when the thread is
resumed.
