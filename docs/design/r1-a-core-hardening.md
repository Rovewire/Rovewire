# R1-A P2H: Node Core Portability and Shared-Contract Hardening

Status: implementation record for `feat/r1-core-hardening`, baseline `cb03de1`.
Scope: crates/core only. No Gateway, Replica or Host Adapter implementation.
Approved contracts that this document extends, but does not replace:
`docs/design/r1-a-session-design.md` sections 4, 5 and 9 and
`docs/design/r1-a-ack-snapshot-contract.md`.

## 1. Why this phase exists

The Phase 2A Core carried two transitional dependencies that made the crate
unbuildable outside one specific Windows configuration and unreproducible
everywhere else:

1. `sqlite.rs` resolved `winsqlite3.dll` at runtime through kernel32 FFI and
   declared `#[link(name = "kernel32")]` unconditionally. On any non-Windows
   target the link step fails; on Windows the engine version is whatever the OS
   ships.
2. `ids.rs` derived UUIDs from `std::collections::hash_map::RandomState`
   mixed with pid, wall clock and a counter.

Both are replaced with mainstream, license-compatible crates so that one
SQLite source and one entropy source are used on every target.

## 2. Storage engine (sqlite.rs)

- `rusqlite = "=0.29.0"` with `features = ["bundled"]`, which compiles the
  vendored SQLite amalgamation (`libsqlite3-sys 0.26.0`, SQLite 3.42) from
  source on every target. MIT license; the amalgamation itself is public
  domain.
- No raw FFI, no `#[link]` attributes, no OS-provided engine, no per-OS code
  path in the crate.
- Connection setup: `busy_timeout = 5s`, `journal_mode = WAL` (best effort; a
  file that cannot switch keeps its current journal), `synchronous = FULL`,
  `foreign_keys = ON`.
- The statement surface keeps the existing value model (NULL / INTEGER / UTF-8
  TEXT). REAL and BLOB results are refused instead of being coerced, so a
  schema drift cannot silently corrupt a read.
- Transactions are explicit: `Connection::begin(Read | Write)` issues
  `BEGIN DEFERRED` or `BEGIN IMMEDIATE` and returns a guard that rolls back on
  drop unless committed. Nested `begin` is refused via `is_autocommit()`
  instead of silently joining the outer transaction.

Dependency and license pinning:

| crate | version | license |
| --- | --- | --- |
| rusqlite | `=0.29.0` | MIT |
| libsqlite3-sys | `0.26.0` (transitive, locked) | MIT, SQLite public domain |
| uuid | `=1.29.3` (feature `v4`) | Apache-2.0 OR MIT |
| getrandom | `0.4.x` (transitive, locked) | MIT OR Apache-2.0 |

No copyleft, no proprietary, no single-OS-exclusive dependency was added.

## 3. Identifiers (ids.rs)

`uuid::Uuid::new_v4()` (OS CSPRNG through `getrandom`) formatted as the
canonical lowercase hyphenated UUID. Identifiers are opaque strings on the wire
and in storage, so identifiers minted by the earlier generator remain valid
data and need no migration; `canonical_uuid` accepting them is unchanged.

## 4. Store schema migration (v1 -> v2)

The pre-hardening store and the hardened store share the same tables and the
same SQLite file format, so migration is **additive and in place**:

1. `PRAGMA user_version` is the store version. Version 0 without tables is a
   fresh store; version 0 with tables is a version 1 (pre-hardening) store.
2. `CREATE TABLE IF NOT EXISTS` adds the new `ingress` table.
3. If `requests` has no `scheme` column, it is added with
   `ALTER TABLE ... ADD COLUMN scheme INTEGER NOT NULL DEFAULT 1`; existing
   rows are therefore marked *legacy fingerprint* and new rows are written
   with scheme 2.
4. `PRAGMA user_version` is stamped to 2.
5. A store whose `user_version` is greater than 2 is refused with
   `CoreError::Storage` rather than opened and downgraded.

Nothing is deleted, rewritten or re-created. `NodeCore::adopted_legacy_store()`
reports that an in-place adoption happened; `store_schema_version()` reports
the version in force.

Idempotency records keep working across the upgrade: a scheme 1 row is compared
against the pre-hardening string-concatenation digest
(`operation|field|field`), accepted on the identity match, and then re-stamped
with the canonical fingerprint and scheme 2 exactly once. After that first
replay the row uses strict canonical comparison, so a changed payload is a
conflict again.

Rebuild policy: there is none, and none is needed. If a file is not a readable
SQLite store, opening fails closed; Core never recreates a database over an
existing path, so a damaged store cannot be silently replaced by an empty one.

## 5. Transaction consistency

| operation | atomic unit |
| --- | --- |
| `create_session` | Session row + idempotency record |
| `submit_turn` | busy re-read, Task row, `user_input` log entry, Attempt row, `busy = 1`, `attempt_state` log entry, idempotency record |
| `finalize` | Attempt outcome, Task state, `busy = 0`, `attempt_state` + `task_state` log entries |
| one host ingress event | state change (Step insert/update, Tool Call upsert) + log entry + ingress de-duplication record |
| crash adoption | conditional Attempt outcome, Task state, `busy = 0`, two log entries |
| `ack_cursor` | monotonic ack validation + write |
| `events_after` | entries + `latest_cursor` in one read transaction |
| `get_snapshot_page` | Session metadata + Task/Attempt history + one log page + watermark in one read transaction |

Cursor assignment is part of the append itself
(`INSERT ... VALUES (..., (SELECT COALESCE(MAX(session_cursor), 0) + 1 ...),
... RETURNING session_cursor`), so the cursor and the entry always commit
together, and `BEGIN IMMEDIATE` serializes writers on the same Session.

Admission ordering: the busy flag is read *inside* the write transaction. A
submission therefore either observes an idle Session and owns the Attempt, or
observes `busy = 1` and is queued. Two concurrent submissions cannot both
claim the Attempt.

## 6. Snapshot contract: bounded and resumable

The 256-entry hard failure is removed. `get_session_snapshot` and
`get_snapshot_page` return a `SnapshotPage`:

```
SnapshotPage {
  session,                          // metadata of the same read
  tasks,                            // Task/Attempt history of the same read
  log,                              // exactly cursors (after_cursor, next_cursor]
  next_cursor,                      // resume point, == last entry cursor
  snapshot_cursor,                  // watermark of the retained log
  has_more,                         // next_cursor < snapshot_cursor
}
```

Rules:

1. A page never exceeds `max_entries`, clamped to `SNAPSHOT_PAGE_ENTRIES`
   (256). A log of any size is delivered by repeated pulls.
2. Pages are contiguous: page `i + 1` is requested with
   `after_cursor = page_i.next_cursor`, so its first entry is
   `page_i.next_cursor + 1`. A resume cursor greater than the watermark is
   refused with `InvalidCursor` instead of being silently clamped.
3. `has_more` is exactly `next_cursor < snapshot_cursor`. When it is false the
   assembled log ends at the watermark, so the installer may treat
   `snapshot_cursor` as the installed watermark and resume with
   `events_after(session, snapshot_cursor, ...)` exactly as approved in
   `r1-a-ack-snapshot-contract.md` section 2.
4. An intermediate page's `snapshot_cursor` is a read watermark, **not** an
   installed watermark; a resuming client must use `next_cursor`. This keeps
   the approved "watermark equals the newest included entry" invariant for
   complete snapshots (still validated with `validate_snapshot` on the
   single-page path) without ever requiring an unbounded read.
5. Because the log is append-only and cursor-contiguous, a later page can only
   extend an earlier one; assembling pages can never produce a gap or a
   reordering.

## 7. Durable ingress idempotency

A Host Adapter must be able to re-deliver an event after a lost acknowledgement
or after its own restart. Every projected event therefore carries an
adapter-minted `ingress_id`:

- `IngressEvent { ingress_id, projection }`; the sink is
  `FnMut(Result<IngressEvent, CoreError>) -> Result<u64, CoreError>` and the
  returned `u64` is the Session cursor assigned to that event (`0` for an
  omitted host-only event).
- Core stores `(session_id, ingress_id) -> session_cursor` in the `ingress`
  table, written in the same transaction as the log append.
- Re-delivery of a known `(session_id, ingress_id)` returns the stored cursor
  and appends nothing: no second entry, no cursor movement, no duplicated Step
  or Tool Call state.
- The identity is Session-scoped, not Attempt-scoped, so a replay survives a
  new Attempt or a new process.
- An empty, control-character or over-128-byte identity is refused with
  `CoreError::IngressRejected`; a malformed identity is a programming error in
  the adapter, never silently accepted.
- Host-only events are recorded with cursor 0 so a replay of an omitted event
  is also idempotent.

The adapter owns minting and persisting the identity; Core only enforces
uniqueness. A lost ingress ack therefore costs at most a repeated no-op
delivery, never a duplicated Session Log entry.

## 8. Current-authorization reads and revocation

`Authority` now exposes an observable revocation state:

- `revoke_member(requester) -> revision` and
  `revoke_workspace(requester, workspace_id) -> revision` append a
  `RevocationRecord` and bump `revocation_revision()`; `revocations()`
  returns the append-only history.
- `access(requester)` and `workspace_access(requester, workspace_id)` return
  `Access::Unknown | Active | Revoked`.
- `restore_member` / `restore_workspace` re-admit after review without
  erasing the historical record.

`events_after`, `get_session_snapshot`, `get_snapshot_page`, `get_detail`,
`lookup`, `last_ack`, `ack_cursor` and `submit_turn` all take the current
`Authority` and re-check it on **every** call:

1. unknown requester -> `MemberUnknown`
2. revoked requester -> `Revoked`
3. Session owner mismatch -> `Forbidden` (checked before the workspace check,
   so a stranger learns nothing about the Session's workspace binding)
4. revoked or missing workspace grant -> `Revoked` / `WorkspaceDenied`

A revocation is therefore observed by the next request, not only at grant time.

**No remote-erasure claim.** Revocation stops Core from serving further reads
and writes for that requester. Session Log entries already delivered to a
Persistent Replica remain on that device; Core has no recall channel and does
not pretend otherwise. The regression test asserts exactly this: after
revocation the local replica copy is still renderable, and restoring access
returns byte-identical authoritative data with the same cursors.

## 9. Canonical fingerprints

`canonical.rs` provides a canonical JSON encoder (object keys sorted, no
insignificant whitespace, array order preserved) and
`fingerprint(operation, payload) = SHA-256(canonical_json({"operation",
"payload"}))`.

- `create_session` fingerprints `{workspace_id, profile}` where `profile` is
  the parsed profile value, so key order, whitespace and the serializer that
  produced the request cannot change the identity.
- `submit_turn` fingerprints `{session_id, prompt}` through the same
  structured envelope, ready for future fields.
- `profile_digest` is SHA-256 over the canonical effective profile.
- The pre-hardening concatenation digest is retained only as a read-only
  compatibility path for store version 1 rows (section 4).

## 10. Concurrency and crash semantics

- Two concurrent submissions on one idle Session (two `NodeCore` instances,
  two SQLite connections, separate threads) produce exactly one Attempt and
  one queued Task; the execution journal contains exactly one line.
- Crash recovery adopts a `running` Attempt into `outcome_unknown` with a
  conditional update (`... WHERE outcome = 'running'`). A second worker that
  observes zero changed rows journals nothing, so the transition happens
  exactly once even across concurrent recoveries, and nothing is revived or
  retried.
- All regression tests still count real side effects in the independent
  `executions.log` journal, never in Core's own state.

## 11. Test map

| hardening item | test |
| --- | --- |
| bundled SQLite, portable build | `sqlite::tests::*`, whole suite on Linux; no Windows-only code path remains |
| UUID v4 identifiers | `store::tests::corrupted_detail_never_reads_as_verified` (id minting), whole suite |
| store migration | `hardening::legacy_store_upgrades_in_place_without_losing_data_or_idempotency` |
| append/state atomicity | `session::one_attempt_contains_multiple_steps_and_tool_calls`, `hardening::snapshot_pages_are_bounded_resumable_and_gap_free` |
| events_after one read | `hardening::events_after_reads_entries_and_watermark_from_one_snapshot` |
| snapshot one read | `hardening::snapshot_pages_are_bounded_resumable_and_gap_free`, `session::snapshot_watermark_chains_with_increments_without_gaps` |
| no 256 failure | `hardening::snapshot_pages_are_bounded_resumable_and_gap_free` |
| ingress idempotency | `hardening::duplicate_ingress_identity_returns_the_original_cursor`, `hardening::lost_ingress_ack_then_adapter_restart_does_not_duplicate_cursors` |
| revocation | `hardening::revocation_is_observed_by_every_read_and_does_not_erase_delivered_data` |
| canonical fingerprint | `hardening::canonical_fingerprint_ignores_serialization_order`, `canonical::tests::*` |
| concurrency | `hardening::concurrent_submit_admits_exactly_one_attempt` |
| crash once | `hardening::crash_recovery_journals_outcome_unknown_exactly_once`, `session::crashed_attempt_becomes_outcome_unknown_and_never_revives_or_retries` |

## 12. Protocol crate requests (not implemented here)

The wire layer (`crates/protocol`) needs, from the main agent:

1. A `roverire.session-snapshot-page.v1` schema/struct mirroring
   `SnapshotPage` (`session`, `tasks`, `entries`, `next_cursor`,
   `snapshot_cursor`, `has_more`) plus a validator equivalent to
   `validate_snapshot` that accepts `after_cursor > 0` pages.
2. A documented error code for `CoreError::Revoked` ("authorization revoked")
   distinct from `forbidden`, so a replica can surface "access withdrawn"
   without implying remote erasure.
3. Optionally, an `ingress_id` field in the host-adapter binding description
   (adapter-internal, not a wire field).

No wire type was invented or changed in this phase.
