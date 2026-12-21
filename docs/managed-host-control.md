# Managed host control v1

## Ownership and framing

Start the Gateway with a private configuration file and `--owned` using
`OwnedGatewayProcess::spawn`. The parent retains both anonymous pipes.
The first stdout frame is the endpoint address. Use
`OwnedGatewayProcess::host_command` for subsequent request and response
pairs. Send one request at a time. Each frame consists of a four-byte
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
Qualification runs after selection. Revalidate resolved paths at launch
and when changing grants. Use the actual user environment for native history.

| Agent | Selected entry | Qualification boundary |
| --- | --- | --- |
| antigravity | agy.exe | Signed Windows executable for the current architecture, 1.x from 1.6.1 |
| claude-code | claude.exe | 2.x from 2.1.220, normal user configuration. Explicit API key mode requires ROVEWIRE_CLAUDE_API_KEY_MODE=1 and an API key in the inherited environment |
| dsh | @deepseek-ai/dsh/lib/bin.js | Windows x64, 0.2.2-rc.5 with Node 24.17.0 or 24.22.1 and a routable provider |
| pi | @earendil-works/pi-coding-agent/dist/index.js | Verified 1.8.0 package, matching bundled CLI and session manager |
| codex | codex.exe or a verified portable executable | Existing stores currently fail closed. A desktop running its own private stdio transport cannot be attached through this entry |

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
greater) and `workspaces`. An empty array revokes all access. The Gateway
withdraws routing first, unmounts the Pi runtime when applicable, forwards
the update without the owner envelope's agent_id, and requires an exact
acknowledgement of op, host_ref, generation and grants_revision. It checks the
host again before publishing the route. A failed change leaves access closed.
Inspect status, reconcile the revision and retry or replace the instance.

The private stop frame is an object with `op` equal to `stop`. The adapter
responds with `stopped: true` after shutdown. A stop acknowledgement alone
does not release the slot. A delayed child stays in releasing until reaped.
An unexpected exit observed by an owner command requires recovery.
Switching one agent leaves the other slots in place.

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
