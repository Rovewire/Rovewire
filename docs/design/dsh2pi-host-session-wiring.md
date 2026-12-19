# dsh2pi host-session wiring (approved contract)

> Superseded for session integration on 2026-12-18. Use [the R3 handshake and file service](host-session-r3.md) and [local launch instructions](../../scripts/local-agents/README.md). Earlier negotiation, session methods, feature switches and acceptance examples below have no runtime support.

<details><summary>Historical design record</summary>

Status: **approved and implemented on main**. This note froze the decisions
needed to wire the optional `host_session_v1` capability into Core, the Gateway,
the Pi connector, and the DSH requester. The implementation landed in runtime
[#253](https://github.com/Rovewire/Rovewire/pull/253) through
[#257](https://github.com/Rovewire/Rovewire/pull/257), the DSH requester and
sidebar in plugin [#31](https://github.com/Rovewire/dsh-Rovewire/pull/31) through
[#42](https://github.com/Rovewire/dsh-Rovewire/pull/42), and the Pi connector in
[pi-Rovewire](https://github.com/Rovewire/pi-Rovewire). It implements the change
request in `docs/design/dsh2pi-wire-change-request.md` (PR #251) on top of the
adapter design in `docs/design/dsh2pi-pi-host-adapter.md` (PR #250). The local
Gateway configuration is described in `docs/design/dsh2pi-pi-host-config.md`.

See [interactive Pi Sessions](dsh2pi-interaction-and-streaming.md) for the
implemented attachment channel and admission barrier, optimistic send with
live streaming, and remote slash/`@` input.

Nothing here changes the seven frozen Native API operation shapes, the Hello
`required`/`optional` name-list shape, or any existing field of any operation.
`host_session_v1` is additive and unreachable unless negotiated.

## 1. Coordinator decisions

The open decisions in #251 section 14 are resolved as follows.

| # | Decision | Resolution |
| --- | --- | --- |
| 1 | Hello revision mechanics | `host_session_v1` rides **revision 1** as an optional name under an explicit freeze amendment. `required` stays `["native_api","session_pull"]`. No new revision, no dual-revision transition. |
| 2 | Operation names | `host_describe`, `host_catalog`, `host_bind`, `host_create_session`, `host_live`, `host_cancel`. |
| 3 | Busy | A new typed error code **`session_busy`**. No queueing, no `backpressure` reuse. |
| 4 | Cancellation | In v1, advertised per host. `unsupported_capability` when the host has no primitive; `cancelled: true` only with host abort evidence. |
| 5 | `host_live` | **In v1 and required for the dsh2pi acceptance gate.** Optional for other hosts; the client degrades to final-only when absent. |
| 6 | Attempt-scoped `step_id` | Not exposed. Attempt correlation uses `attempt_id` only. |
| 7 | Continuation authority scope | Workspace-level `continue_peers` in the Gateway configuration **plus** adapter-local adoption and a live adapter lease. A requester never asserts adoption. |
| 8 | Create routing | The Pi host always reports `create_session.routing = "explicit_required"`. `create_session` never routes to Pi; new Pi Sessions use `host_create_session` with an explicit `host_ref`. The frozen `create_session` keeps its DSH-only meaning. |
| 9 | Import bounds | `max_entries = 64`, `max_bytes = 1048576`, `max_partial_ms = 900000` (see section 6). |
| 10 | Interactive Pi Sessions | Bound remote slash and `@` candidates use the Pi input discovery operation below. Verified file uploads use the optional `host_attachments_v1` channel. |
| 11 | Ambiguous `create_session` | Cannot occur for Pi because routing is `explicit_required`. A node with more than one routable host still uses `host_create_session`; no new error code is added. |

### Pi input discovery

`host_input_candidates` is an additive `host_session_v1` operation. It
takes a bound Core `session_id`, a `kind` of `command`, `file`, or
`session`, and a search `query` of at most 512 UTF-8 bytes. Its data is
an array of candidates with `id`, `label`, and optional `description`.
The Gateway checks membership, the binding, and workspace read and
continue grants before forwarding the query with the authenticated peer
and adapter binding ID. The Pi adapter rechecks the writable binding.

Selections use the established `submit_turn` admission and receipt path.
The adapter resolves references on the Pi host before invoking Pi RPC.
A command handled without a model run returns its Pi notification as a
durable turn result.

## 2. Negotiation and availability

- A Gateway advertises `host_session_v1` in `optional` **only** when a validated
  `pi_host` configuration is present and `enabled` is true at start-up.
- No configuration or `enabled: false` means the name is absent. The client
  then reports "host sessions unavailable" and never calls a gated operation.
  An empty `hosts` list is a different state: available with zero hosts.
- Because the name is optional, an old acceptor simply omits it from its
  selection and the link proceeds exactly as before. An old dialer never offers
  it and sees the unchanged DSH-only Gateway.
- A gated operation on a link that did not select `host_session_v1` is
  `unsupported_capability`. Old Gateways that predate the capability fail to
  decode the unknown `method` and answer `invalid_request`; a new client never
  provokes that because it checks the negotiated selection first.
- A host that does not implement an operation listed in `host_describe` is
  `unsupported_capability`; no fallback to `create_session` or prompt text.

## 3. Wire surface

### Pi attachment channel

The optional `host_attachments_v1` capability extends Pi continuation sessions.
It is negotiated alongside `host_session_v1`. The authenticated requester sends
`host_attachment_chunk { session_id, attachment, offset, data }` on separate
request streams, where `data` is at most 16 KiB of bytes encoded in base64.
`attachment` contains `sha256`, `bytes`, `media_type`, and `name`.
The reply is the acknowledged end offset. On a lost reply the requester may
repeat the same offset and bytes on a new link using the same peer identity.

The Gateway scopes storage to the peer and Core session, checks the current
continue grant, verifies size and SHA-256, decodes declared images within a
4096-pixel per-side limit, and
publishes the completed file by rename. Incomplete uploads cannot be
resolved by `host_submit_attached { request_id, session_id, prompt, attachments }`.
The submit request contains references and supports up to eight objects,
8 MiB per object and 16 MiB total. The ordered manifest participates in
the idempotency fingerprint. The Core receipt and busy semantics are the
same as for plain text.

The Gateway passes verified local references to the Pi connector through
its token-authenticated `submit_attached` operation. Configure the Gateway and
connector to use the same Pi host data directory. Images reach Pi RPC as
`prompt.images`, while other files are referenced by name and local path for
Pi's read tool. The storage directory holds up to 256 MiB or 4096 objects.
Expired partial uploads are removed on a subsequent write after one hour.
Completed files remain available for file references in Pi's native history.

All gated operations require the negotiated capability, a trusted device, and
the per-surface recheck in #251 section 8.2.

Native DSH also uses revision 1. An enabled DSH host selects the optional
`host_native_session_v1` extension only when the requester offers it together
with `host_session_v1`. DSH participates in `host_describe`, `host_catalog`,
`host_bind`, and `host_create_session`. Requesters select one `host_ref`
when requesting a catalog on a Gateway with both host types.

A native host can retain its own queue, presentation log, and admission
journal. The DSH binding gives paired devices the same presentation identity
for the native session. The paired-device allowlist applies independently to
each device and workspace creation still requires the explicit creation grant.
Core-backed Pi bindings retain their own authority and executor rules.

| Native extension operation | Request | Response |
| --- | --- | --- |
| `host_read` | `host_ref`, `native_session_id`, optional `after` | `segments`, `cursor`, `more`, `running` |
| `host_admit` | `host_ref`, `native_session_id`, `request_id`, `prompt` | `accepted` |

`host_read` starts at cursor zero when `after` is omitted. Its response
cursor is null before the first segment. Every segment carries a `cursor`,
a namespaced `kind`, and a JSON `payload`. A client advances its cursor
across unrecognized kinds. DSH currently emits `dsh.presentation.event`
using its existing privacy-filtered event projection.

`host_admit` preserves DSH's requester-scoped native journal. After a lost
receipt, retrying the same ID for the same native session and prompt returns
the original admission verdict. A native error or ambiguous result is never
an admission verdict. The legacy `dsh_session_v1` acceptor remains available
for older installed requesters during coordinated upgrades. New requesters
use the Host Session extension for all DSH session operations.

```text
host_describe {}
  -> hosts: [{ host_ref, display_name, operations, constraints }]
```

`host_ref` is `"<instance_id>:<opaque-adapter-identity>"`, stable across adapter
and Gateway restarts, and contains no path or credential. If `instance_id`
changes, the identity changes and old bindings stay bound to the old identity.

```text
host_catalog { host_refs?, workspace_ids? }
  -> workspaces: [{ workspace_id, title, can_read, can_continue, can_create }]
     sessions:   [{ host_ref, native_session_id, workspace_id, title, busy,
                    created_at, modified_at, message_count, binding? }]
```

```text
host_bind { request_id, host_ref, native_session_id, mode, import_after?, max_entries? }
  -> { session_id, binding_id, mode, cursor,
       import?: { cut_native_entry_id, imported_through, has_more, next_import_after? },
       adaptation_complete, gaps }
```

```text
host_create_session { request_id, host_ref, workspace_id, profile_json }
  -> { session_id, native_session_id, binding_id, cursor, state }
```

```text
host_live { session_id, after_live_checkpoint?, max_frames? }
  -> { frames: [{ kind, attempt_id, tool_call_id?, native_checkpoint,
                  transient: true, text?, status?, outcome? }],
       next_live_checkpoint?, has_more }
```

```text
host_cancel { session_id, attempt_id, request_id }
  -> { cancelled: true, evidence: { agent_settled_aborted: true } }
```

`submit_turn`, `events_after`, `ack_cursor`, `get_session_snapshot`,
`get_detail`, and `lookup` keep their exact request fields. `submit_turn`
requires a `continue` binding owned by the calling requester; a busy Session is
`session_busy` and never double-writes.

### 3.1 Core is host-agnostic

Core stores generic host binding state and never names Pi. Pi-specific
framing, native entry parsing, prompts, tool names, and metadata stay in the
adapter and the Gateway bridge.

## 4. Core additive state (store schema version 4)

Additive tables only; rows without a binding are unchanged DSH sessions.

```sql
CREATE TABLE IF NOT EXISTS host_bindings(
    session_id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL,
    host_ref TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    mode TEXT NOT NULL,                -- 'read' | 'continue'
    profile_digest TEXT NOT NULL,
    cut_native_entry_id TEXT,
    imported_through TEXT,
    import_complete INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS host_bindings_native
    ON host_bindings(host_ref, native_session_id);
CREATE TABLE IF NOT EXISTS host_binding_requests(
    requester TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    PRIMARY KEY(requester, request_id)
);
CREATE TABLE IF NOT EXISTS native_entries(
    host_ref TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    native_entry_id TEXT NOT NULL,
    cursor INTEGER NOT NULL,
    PRIMARY KEY(host_ref, native_session_id, native_entry_id)
);
```

Core owns: binding uniqueness `(host_ref, native_session_id)`, the canonical
`session_cursor`, import dedup by native identity, and the requester-scoped
request fingerprint. The adapter owns: native paths, session files,
checkpoints, adoption, leases, and transient buffering.

Core API additions (all generic, no host-specific types):

- `host_bind(requester, request_id, binding_id, host_ref, workspace_id, native_session_id, mode, profile_digest)`
  → creates the Session row (observe-only, no Task), the binding row, and the
  request row atomically; replay returns the original `session_id`; a changed
  fingerprint is `Conflict`; a second requester on the same native identity is
  denied and a second Core Session conflicts.
- `host_import_entries(session_id, host_ref, native_session_id, entries)` →
  appends each entry once, deduplicated by
  `(host_ref, native_session_id, native_entry_id)`, assigning normal cursors;
  a redelivered entry returns its original cursor and appends nothing. Imported
  entries create no Task, Attempt, Step, or model run.
- `host_binding(session_id)` / `host_binding_by_native(host_ref, native_session_id)`
  → the binding row.
- `host_set_import(session_id, cut, imported_through, complete)` → idempotent
  progress update; a cut never moves once fixed.

`NodeCore::open` applies these additively and bumps `PRAGMA user_version` to 4.
Reopening a version 3 store keeps every existing row and cursor.

## 5. Gateway ↔ Pi adapter local RPC v1

The adapter is reached over loopback only, with the 64-hex credential from
`pi_host.token_file`. Framing is the existing local framing: a 4-byte big-endian
length, then UTF-8 JSON, one request per connection, bounded by 256 KiB request
and 8 MiB response.

Request `{ "token": "<64 hex>", "peer": "<endpoint-id>", "request": { ... } }`
Reply `{ "ok": true, "data": { ... } }` or
`{ "ok": false, "error": { "code": "<code>", "message": "..." } }`.

Error codes: `invalid_request`, `authentication`, `grant_denied`, `not_found`,
`conflict`, `session_busy`, `stale_cursor`, `unsupported_capability`,
`payload_too_large`, `gateway_unavailable`, `execution_failed`,
`outcome_unknown`.

The Gateway bridge uses a **blocking** client (`std::net::TcpStream`) because
the executor runs on a dedicated thread; the existing async `DshHost` client is
not reused.

| `request.op` | Request fields | `data` |
| --- | --- | --- |
| `describe` | — | `instance_id`, `host_ref`, `display_name`, `operations`, `constraints` |
| `catalog` | — | `workspaces` (`can_read`/`can_continue`/`can_create`), `sessions` |
| `open` | `workspace_id?`, `native_session_id`, `mode: "read"｜"continue"`, `import_after?`, `max_entries?` | `binding_id`, `workspace_id`, `native_session_id`, `native_head`, `imported_through`, `has_more`, `next_import_after?`, `adaptation_complete`, `gaps` |
| `create` | `workspace_id`, `request_id`, `profile_json?` | as `open` |
| `read` | `session_id`, `after_native_position`, `max_entries` | `events[]` (`native_entry_id`, `native_position`, `event`, `detail?`), `next_native_position`, `has_more`, `adaptation_complete`, `gaps` |
| `submit` | `session_id`, `request_id`, `prompt`, `profile_json?` | `state`, `cursor`, `events`, `gaps`, `outcome?` |
| `live` | `session_id`, `after_live_checkpoint?`, `max_frames?` | `frames[]`, `next_live_checkpoint?`, `has_more` |
| `cancel` | `session_id`, `attempt_id`, `request_id` | `cancelled`, `evidence` |
| `detail` | `reference`, `expected_digest?` | `reference`, `content`, `digest` |
| `lookup` | `session_id`, `request_id` | request record or `null` |

`session_id` in this table is the **adapter's** binding identity. The Gateway
maps it to its own Core `session_id` and never sends a Core identifier to the
adapter.

### 5.1 Execution path

`submit_turn` follows the existing Core admission and Attempt machinery. The
Gateway reserves executor capacity, Core commits the Task/Attempt and the
dispatch context, and the executor thread drives a bridge `NativeHost`:

1. `start` calls adapter `submit` once with `request_id = attempt_id`. The
   adapter persists intent before calling Pi. A repeat is the same request.
2. `next(position)` calls adapter `read` and returns the entry at `position+1`;
   a page buffer keeps the RPC count bounded. Native positions are contiguous
   per binding.
3. Projection, tool-detail digests, adaptation gaps, outbox staging, Core
   acknowledgement, and `outcome_unknown` stay in the existing
   `rovewire-host-adapter` driver. The Gateway bridge only transports.
4. A crash or lost reply leaves the Attempt `outcome_unknown` exactly once and
   never resubmits the prompt.

## 6. Bounded import

- On the first authorized `host_bind` the adapter fixes `native_head` as
  `cut_native_entry_id`. The cut never moves for that binding.
- Pages are at most **64 entries** and **1 MiB** of serialized projected
  content. `has_more` is true exactly while entries at or below the cut remain.
- `next_import_after` is the adapter's opaque resume token. It cannot skip an
  entry, cannot be reused across bindings, and a regressing token is
  `stale_cursor`.
- One import may stay partially complete for at most **15 minutes** from the
  first page. After that the adapter answers `stale_cursor` and mints a new
  resume token re-anchored at the current head; the client reports the explicit
  gap and `adaptation_complete: false` instead of a continuous history.
- Live events at or below the cut are deduplicated to the imported cursor or
  become an explicit adaptation gap; they are never a second canonical entry.

## 7. Configuration and lifecycle

`pi_host` from #252 is the only configuration source; `instance_id` is the
stable host identity. Behaviour is restart-applied:

- **Enabled, attach**: the Gateway connects to an operator-run adapter and
  never starts, restarts, or stops it. The removed `spawn` mode fails at startup
  with a migration message; see `docs/design/dsh2pi-pi-host-config.md`.
- **Adapter unreachable**: the Gateway keeps running and reports
  `pi: unavailable`. It never waits for the adapter before becoming ready.
- **Disabled or absent**: no connect, no attach, no reconnect, and no
  advertisement. Cached host references stay unusable: `host_catalog`,
  `host_bind`, `host_live`, `get_detail` and `submit_turn` for a bound host
  session answer `unsupported_capability` because the capability is no longer
  negotiated. The Gateway never kills a Pi process.
- **Lifecycle**: normal shutdown sends `gateway_stopped` to registered,
  enabled, authorized adapters; a restart sends `gateway_recovered` so the
  adapter re-handshakes. Neither message authenticates the adapter and neither
  replays a prompt (see `docs/design/adapter-lifecycle.md`).
- **Re-enabled with the same `instance_id`**: the original host identity,
  bindings, native sessions, and imported history are found again.

Remote peers cannot edit the configuration, enable a host, widen a grant, or
register a workspace. Grants are read from `workspaces.<id>.read_peers`,
`continue_peers`, and `create_peers` and rechecked on every call.

## 8. Transient updates

`host_live` frames are ephemeral: no Core cursor, no acknowledgement, no
replay, lost on adapter restart. Text deltas are an attempt-scoped draft;
`tool_started` correlates with the durable `tool_call` by `tool_call_id`. The
durable final supersedes the draft, and a late transient frame is dropped. On
reconnect the client discards transient state and pulls the durable suffix with
`events_after`.

The DSH requester uses these frames for
[optimistic send and live rendering](dsh2pi-interaction-and-streaming.md#send-and-live-rendering),
including Pi thinking, text deltas, and tool state.

Private host context, credentials, approval details, and full tool payloads
never leave the adapter. Tool details are available only through the authorized
detail path and carry a SHA-256 digest that the reader verifies.

## 9. Acceptance mapping

| # | Case | Where it is proven |
| --- | --- | --- |
| 1–2 | Slow text/tool visible before settlement | `host_live`, real Pi, DSH UI |
| 3, 5 | Reconnect mid-run and after settlement | durable cursor reconciliation |
| 4 | Exactly one final message and tool result | Core log |
| 6, 11 | Duplicate imported/live entry | native-entry dedup |
| 7, 8 | Crash before/after durable final | adapter outbox replay |
| 9 | Core restart with orphaned Attempt | `outcome_unknown` once |
| 10 | Interrupted import | resume token, no duplicates |
| 12, 15, 19 | Capability absent/disabled, forced op, live absent | negotiation tests |
| 13, 14, 16–18 | Gap, grants, lost reply, pre-dispatch failure, `handled` | adapter and Core tests |

A contract test or a scripted fake Gateway does not stand in for the real
DSH → real Gateway → isolated real Pi run.

The WSL-hosted real chain passed the catalog, bounded import, continue-vs-create
authority, submit, busy, cancellation evidence, reconnect and disabled-host
rows against the real DSH requester, Rust Gateway, Node connector and isolated
Pi 1.8.0. A Windows-native real-stack run is not recorded; the Windows browser
lab uses a scripted in-process gateway. The full restart matrix remains an
acceptance contract until dedicated release evidence is recorded.

</details>
