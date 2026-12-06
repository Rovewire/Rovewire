# dsh2pi minimal wire/Core change request

Status: **review only**. Nothing in this note is implemented on the wire or in
Core. The portable adapter and its local contract tests can proceed without it.

Related design: `docs/design/dsh2pi-pi-host-adapter.md`
(PR: `docs(dsh2pi): Pi host adapter design and interface review`).

## 1. Scope

Add an **optional, versioned host-session capability** so a Gateway can expose a
non-DSH host (Pi first) as a first-class session source. Existing operations and
message shapes stay unchanged.

Working capability name: `host_session_v1`. The name is an open decision; it is
not `dsh_session_v1`, because DSH's loopback semantics are not Pi semantics.

The capability carries:

1. `catalog` — list workspaces and native host sessions visible to the paired
   device;
2. `bind` — bind a Core session to a native host session and import its durable
   history prefix once, idempotently;
3. an optional `cancel` operation with explicit evidence. If absent, clients
   report cancellation as unsupported;
4. capability metadata in Hello: operations, constraints, and whether history
   import is Core-owned or adapter-owned.

`create_session`, `submit_turn`, `events_after`, `ack_cursor`,
`get_session_snapshot`, `get_detail`, and `lookup` are reused unchanged.

## 2. Proposed wire surface (minimal)

All operations are authenticated and authorized per peer before any data is
returned. Discovery, history, detail, subscription, and submit cannot bypass the
same checks.

```text
hello
  capabilities: [{ name: "host_session_v1", version: 1,
                    operations: ["catalog", "bind", "cancel"],
                    constraints: {...} }]

host_catalog { workspace_ids?: string[] }
  -> { workspaces: [...], sessions: [{ native_session_id, workspace_id,
        title, busy, created_at, modified_at, message_count }] }

host_bind { workspace_id, native_session_id, mode: "read" | "write",
            attestation?: "operator_closed" }
  -> { session_id, cursor, imported_until, has_more, gaps: [] }
```

`host_bind` imports the native history prefix into the canonical log before the
first post-import event. Imported events use a stable ingress identity derived
from `(host, native_entry_id)`, so a retry returns the original cursor instead of
duplicating events. It does not create a Task or Attempt.

`submit_turn` continues to carry `request_id`, prompt, and profile digest. The
native binding is Core state, not a prompt field. `cancel` is
`host_cancel { session_id, attempt_id, request_id } -> { cancelled, evidence }`.

## 3. Additive Core state

| State | Purpose | Migration |
| --- | --- | --- |
| `session_host_binding` | `session_id`, `host`, `workspace_id`, `native_session_id`, native file/path hint, `mode`, `attestation`, `profile_digest`, `imported_until`, `binding_state` | additive table/columns; no backfill |
| native event dedup | unique `(session_id, host, native_entry_id)` for imported/durable events | additive index |
| import progress | last imported native entry and cursor watermark | additive |

No existing session row changes meaning. Rows without a host binding remain
DSH-only. Existing cursors, receipts, and snapshots are untouched.

## 4. Compatibility and old-peer behaviour

- The capability is optional. A peer that does not advertise it keeps the
  current DSH-only behaviour.
- An old Core that receives these operations returns its existing unsupported
  operation error; clients must treat that as "host sessions unavailable", not
  as an empty catalog.
- An old peer that receives the new capability ignores it.
- No format change is made to existing events, receipts, or snapshots.
- There is no automatic migration and no rewrite of existing sessions. Removing
  the capability is a valid rollback; imported history stays in the canonical
  log but is no longer advanced.
- Making the capability required is not proposed.

## 5. Validation responsibilities

| Check | Owner |
| --- | --- |
| device authentication and revocation | Gateway/Core |
| workspace read/create grants and workspace-path match | Gateway/Core, with adapter re-check before execution |
| native session ID, header `id`/`cwd`, file containment | adapter |
| native binding uniqueness and conflict (`workspace_id`, `native_session_id`) | Core |
| import idempotency, cursor allocation, event dedup | Core |
| profile shape, unknown required fields, permission escalation, capability adherence | Core contract, adapter enforcement before any Pi side effect |
| busy detection and lease/attestation | adapter, surfaced as a typed busy/ownership error |
| private-data filtering, tool summary bounds, detail digest | adapter before publish; Core also enforces publication policy |
| detail authorization | Core, plus adapter ownership metadata |
| cancellation evidence | adapter; Core reports unsupported when absent |

## 6. Failure and evidence rules

- A request ID is persisted with the requester, target session, immutable
  fingerprint, and profile digest **before** the first host call.
- Same ID + same fingerprint returns the original state. Same ID + different
  fingerprint is rejected. Two submissions with the same text and different IDs
  are independent requests.
- A lost admission receipt is resolved by reading the original admission record.
- If the adapter cannot prove whether the host received the prompt, the attempt
  becomes `outcome_unknown` and is not automatically submitted again.
- Restart replays unacknowledged outbox events only; replay is not a prompt
  re-run. This is a wire-implementation rule; the local `pi-Rovewire` adapter
  stages and acknowledges outbox entries but its `recover()` restart driver is
  still a stub.
- Cancellation is reported only with host evidence that the matching run
  aborted. Missing evidence is `outcome_unknown`; an unsupported host returns
  `unsupported`.
- Unknown optional events may advance the cursor without display. Unknown
  required events stop incremental delivery and report an explicit gap; no
  synthetic continuation is allowed.

## 7. Evidence already collected

- Pi `1.8.0` (`@earendil-works/pi-coding-agent@1.8.0`) in an isolated
  agent/session/workspace with synthetic data and a mock provider:
  session listing, reopen by native ID, two serial turns persisted in one JSONL,
  a real `bash` tool call paired by `toolCallId`, busy rejection, abort with
  `agent_settled.aborted`, and stable session ID across restart.
- The portable adapter in `pi-Rovewire` implements projection, outbox
  staging/acknowledgement, request journal, lease, cancellation evidence,
  history/read/submit and local contract tests. The local frame shapes are
  adapter-specific and differ from this proposal as listed in the adapter's
  `docs/implementation.md`; they are not a conformance suite for the wire
  capability. It does not yet implement the restart replay driver.
- The adapter does **not** implement this wire capability and must not be
  described as Gateway/DSH-integrated before review.

## 8. Non-goals

- no DSH-to-Pi or Pi-to-DSH session migration;
- no attachment to a live external Pi process (Pi has no documented session
  lock; the adapter fails closed and requires explicit adoption);
- no P3/R3/Mode 2/multi-agent orchestration;
- no token-level durable streaming over the Gateway;
- no remote repository creation for the adapter as part of this change.

## 9. Rollout

1. Review this note and the design note; settle names and ownership.
2. Implement the capability behind an optional flag in Core/Gateway; keep the
   adapter local and separately tested.
3. Enable for one paired device and one workspace; verify catalog, import,
   submit, busy, cancellation evidence, reconnect, and revocation end to end.
4. Only then add the DSH requester path.

Merge order: design note first, this change request second, then the Core/Gateway
implementation and the DSH requester. The local adapter has no wire dependency.
