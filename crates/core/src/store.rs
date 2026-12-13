//! Durable Session/Task/Attempt/Step store with a session-scoped contiguous
//! cursor log. All mutating operations persist before dispatch; replay and
//! detail reads never execute anything.
//!
//! Transaction rules (R1-A hardening, docs/design/r1-a-core-hardening.md):
//! - a Session Log append commits in the same transaction as the Task, Attempt
//!   or Step state change it describes;
//! - `events_after` reads the entries and the watermark in one read transaction;
//! - `get_snapshot_page` reads Session metadata, Task/Attempt history, one log
//!   page and its watermark in one read transaction;
//! - admission decisions are taken inside the write transaction, so two
//!   concurrent submissions cannot both claim an idle Session;
//! - host ingress is de-duplicated by (session_id, ingress_id) inside the same
//!   transaction that appends the entry, so a re-delivery returns the original
//!   cursor and appends nothing.

use crate::CoreError;
use crate::authority::Authority;
use crate::canonical::{fingerprint, legacy_fingerprint, sha256_hex};
use crate::host::{
    AttemptContext, CanonicalEvent, HostAdapter, IngressEvent, Projection, ToolCallProjection,
};
use crate::ids::{new_uuid, now_seconds};
use crate::sqlite::{Connection, SqlValue, TxMode};
use rovewire_protocol::session::{
    AgentAttemptOutcome, AgentTaskState, MAX_BATCH_ENTRIES, SESSION_EVENT_SCHEMA, SessionLogEntry,
    validate_increment, validate_snapshot,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::RefCell;

pub const MAX_DETAIL_BYTES: usize = 1024 * 1024;

/// Current store schema version, recorded in `PRAGMA user_version`.
///
/// Version 1 is the pre-hardening store (identical tables, no
/// `requests.scheme`, no `ingress`). Version 3 adds a projection digest to
/// the ingress table. Version 4 adds generic host binding, requester-scoped
/// binding requests and native-entry import deduplication. Every upgrade is
/// additive.
pub const STORE_SCHEMA_VERSION: u32 = 4;

/// Maximum entries returned by one snapshot page.
pub const SNAPSHOT_PAGE_ENTRIES: usize = 256;

const LEGACY_FINGERPRINT_SCHEME: i64 = 1;
const CANONICAL_FINGERPRINT_SCHEME: i64 = 2;

/// How a submission treats a busy Session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AdmissionPolicy {
    /// Existing Native API behaviour: a busy Session gets a queued Task.
    QueueBusy,
    /// Host-session v1: a busy Session is refused, never queued.
    HostContinue,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS requests(
    peer TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL,
    response_json TEXT NOT NULL,
    scheme INTEGER NOT NULL DEFAULT 2,
    PRIMARY KEY(peer, request_id)
);
CREATE TABLE IF NOT EXISTS sessions(
    session_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    profile_json TEXT NOT NULL,
    profile_digest TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    busy INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks(
    task_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    requester TEXT NOT NULL,
    request_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts(
    attempt_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch TEXT NOT NULL,
    outcome TEXT NOT NULL,
    resumes_attempt_id TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS steps(
    attempt_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY(attempt_id, step_id)
);
CREATE TABLE IF NOT EXISTS tool_calls(
    attempt_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    step_id TEXT,
    name TEXT NOT NULL,
    operation TEXT,
    status TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    detail_ref TEXT,
    PRIMARY KEY(attempt_id, tool_call_id)
);
CREATE TABLE IF NOT EXISTS session_log(
    session_id TEXT NOT NULL,
    session_cursor INTEGER NOT NULL,
    event_kind TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    task_id TEXT,
    attempt_id TEXT,
    step_id TEXT,
    payload_json TEXT NOT NULL,
    PRIMARY KEY(session_id, session_cursor)
);
CREATE TABLE IF NOT EXISTS acks(
    session_id TEXT NOT NULL,
    peer TEXT NOT NULL,
    cursor INTEGER NOT NULL,
    PRIMARY KEY(session_id, peer)
);
CREATE TABLE IF NOT EXISTS details(
    session_id TEXT NOT NULL,
    detail_ref TEXT NOT NULL,
    digest TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY(session_id, detail_ref)
);
CREATE TABLE IF NOT EXISTS ingress(
    session_id TEXT NOT NULL,
    ingress_id TEXT NOT NULL,
    session_cursor INTEGER NOT NULL,
    projection_digest TEXT,
    PRIMARY KEY(session_id, ingress_id)
);
CREATE TABLE IF NOT EXISTS host_bindings(
    session_id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL,
    host_ref TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    mode TEXT NOT NULL,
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
";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SessionRecord {
    pub schema: String,
    pub session_id: String,
    pub owner: String,
    pub workspace_id: String,
    pub profile_digest: String,
    pub created_at: u64,
    pub busy: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TurnOutcome {
    pub task_id: String,
    pub attempt_id: Option<String>,
    pub state: AgentTaskState,
}

// Keep the old response shape readable by older Cores. Only the persisted
// record carries the submitting service's correlation, never the wire receipt.
#[derive(Serialize, Deserialize)]
struct StoredTurn {
    #[serde(flatten)]
    outcome: TurnOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin_digest: Option<String>,
}

/// A receipt and the one-shot dispatch context, if this call admitted an Attempt.
pub struct TurnAdmission {
    pub outcome: TurnOutcome,
    pub dispatch: Option<AttemptContext>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EventBatch {
    pub entries: Vec<SessionLogEntry>,
    pub latest_cursor: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AgentTaskReceipt {
    pub schema: String,
    pub task_id: String,
    pub session_id: String,
    pub request_id: String,
    pub state: AgentTaskState,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AttemptView {
    pub attempt_id: String,
    pub outcome: AgentAttemptOutcome,
    pub resumes_attempt_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TaskView {
    pub task_id: String,
    pub state: AgentTaskState,
    pub attempts: Vec<AttemptView>,
}

/// One bounded, resumable snapshot page.
///
/// The four parts of a page (Session metadata, Task/Attempt history, log
/// entries and `snapshot_cursor`) come from one consistent read. The log
/// entries are exactly the cursors `(after_cursor, next_cursor]`; continue with
/// `after_cursor = next_cursor` until `has_more` is false, at which point
/// `next_cursor == snapshot_cursor` and the assembled log is the complete
/// retained prefix required by the approved snapshot contract.
#[derive(Clone, Debug, PartialEq)]
pub struct SnapshotPage {
    pub session: SessionRecord,
    pub tasks: Vec<TaskView>,
    pub log: Vec<SessionLogEntry>,
    /// Cursor of the last entry in this page, or `after_cursor` for an empty page.
    pub next_cursor: u64,
    /// Watermark of the retained log observed by the same consistent read.
    pub snapshot_cursor: u64,
    /// True when entries after `next_cursor` still exist.
    pub has_more: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LookupResult {
    SessionCreated(SessionRecord),
    Task(AgentTaskReceipt),
    NotFound,
}

/// Access class of a bound native host session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostBindMode {
    Read,
    Continue,
}

impl HostBindMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Continue => "continue",
        }
    }

    fn parse(value: &str) -> Result<Self, CoreError> {
        match value {
            "read" => Ok(Self::Read),
            "continue" => Ok(Self::Continue),
            other => Err(CoreError::Storage(format!(
                "unknown host binding mode {other}"
            ))),
        }
    }
}

/// Host-agnostic binding between one Core Session and one native host session.
#[derive(Clone, Debug, PartialEq)]
pub struct HostBinding {
    pub session_id: String,
    pub binding_id: String,
    pub host_ref: String,
    pub workspace_id: String,
    pub native_session_id: String,
    pub mode: HostBindMode,
    pub profile_digest: String,
    pub cut_native_entry_id: Option<String>,
    pub imported_through: Option<String>,
    pub import_complete: bool,
    pub created_at: u64,
}

/// One already-projected native entry waiting for a canonical cursor.
#[derive(Clone, Debug, PartialEq)]
pub struct HostImportEntry {
    pub native_entry_id: String,
    pub kind: String,
    pub payload: Value,
}

/// Profile JSON stored for a host-bound Session. Host sessions have no
/// Agent Software Profile of their own.
const HOST_BINDING_PROFILE_JSON: &str = r#"{"schema":"rovewire.host-binding.v1"}"#;

fn parse_state(state: &str) -> Result<AgentTaskState, CoreError> {
    Ok(match state {
        "accepted" => AgentTaskState::Accepted,
        "queued" => AgentTaskState::Queued,
        "running" => AgentTaskState::Running,
        "completed" => AgentTaskState::Completed,
        "failed" => AgentTaskState::Failed,
        "cancelled" => AgentTaskState::Cancelled,
        "outcome_unknown" => AgentTaskState::OutcomeUnknown,
        other => return Err(CoreError::Storage(format!("unknown task state {other}"))),
    })
}

fn parse_outcome(outcome: &str) -> Result<AgentAttemptOutcome, CoreError> {
    Ok(match outcome {
        "running" => AgentAttemptOutcome::Running,
        "completed" => AgentAttemptOutcome::Completed,
        "failed" => AgentAttemptOutcome::Failed,
        "cancelled" => AgentAttemptOutcome::Cancelled,
        "outcome_unknown" => AgentAttemptOutcome::OutcomeUnknown,
        other => {
            return Err(CoreError::Storage(format!(
                "unknown attempt outcome {other}"
            )));
        }
    })
}

fn binding_from_row(row: Vec<SqlValue>) -> Result<HostBinding, CoreError> {
    if row.len() != 11 {
        return Err(CoreError::Integrity);
    }
    let text = |value: &SqlValue| value.as_text().map(str::to_string);
    let mode = HostBindMode::parse(
        row[5]
            .as_text()
            .ok_or_else(|| CoreError::Storage("bad host binding mode".into()))?,
    )?;
    Ok(HostBinding {
        session_id: text(&row[0]).ok_or(CoreError::Integrity)?,
        binding_id: text(&row[1]).ok_or(CoreError::Integrity)?,
        host_ref: text(&row[2]).ok_or(CoreError::Integrity)?,
        workspace_id: text(&row[3]).ok_or(CoreError::Integrity)?,
        native_session_id: text(&row[4]).ok_or(CoreError::Integrity)?,
        mode,
        profile_digest: text(&row[6]).ok_or(CoreError::Integrity)?,
        cut_native_entry_id: text(&row[7]),
        imported_through: text(&row[8]),
        import_complete: row[9].as_int() == Some(1),
        created_at: row[10]
            .as_int()
            .and_then(|value| u64::try_from(value).ok())
            .ok_or(CoreError::Integrity)?,
    })
}

fn state_name(state: AgentTaskState) -> &'static str {
    match state {
        AgentTaskState::Accepted => "accepted",
        AgentTaskState::Queued => "queued",
        AgentTaskState::Running => "running",
        AgentTaskState::Completed => "completed",
        AgentTaskState::Failed => "failed",
        AgentTaskState::Cancelled => "cancelled",
        AgentTaskState::OutcomeUnknown => "outcome_unknown",
    }
}

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, CoreError> {
    let rows = conn
        .run(
            "SELECT name FROM pragma_table_info(?) WHERE name = ?",
            &[SqlValue::text(table), SqlValue::text(column)],
        )
        .map_err(CoreError::Storage)?;
    Ok(!rows.is_empty())
}

pub struct NodeCore {
    conn: Connection,
    epoch: String,
    adopted_legacy_store: bool,
}

impl NodeCore {
    /// Open the store, apply additive schema migration and adopt orphaned
    /// active attempts exactly once into outcome_unknown. Nothing is retried.
    pub fn open(path: &str) -> Result<Self, CoreError> {
        let conn = Connection::open(path).map_err(CoreError::Storage)?;
        let adopted_legacy_store = migrate(&conn)?;
        let core = Self {
            conn,
            epoch: new_uuid(),
            adopted_legacy_store,
        };
        core.recover_orphans()?;
        Ok(core)
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    /// Schema version the store was opened at.
    pub fn store_schema_version(&self) -> u32 {
        STORE_SCHEMA_VERSION
    }

    /// True when the file already contained a pre-hardening store that was
    /// upgraded in place by this open.
    pub fn adopted_legacy_store(&self) -> bool {
        self.adopted_legacy_store
    }

    fn one(&self, sql: &str, params: &[SqlValue]) -> Result<Option<Vec<SqlValue>>, CoreError> {
        let mut rows = self.conn.run(sql, params).map_err(CoreError::Storage)?;
        Ok(rows.pop())
    }

    fn none(&self, sql: &str, params: &[SqlValue]) -> Result<(), CoreError> {
        self.conn.run(sql, params).map_err(CoreError::Storage)?;
        Ok(())
    }

    /// One consistent read. Every query inside the closure observes the same
    /// database snapshot.
    fn read<T>(&self, body: impl FnOnce() -> Result<T, CoreError>) -> Result<T, CoreError> {
        let tx = self.conn.begin(TxMode::Read).map_err(CoreError::Storage)?;
        let value = body()?;
        tx.commit().map_err(CoreError::Storage)?;
        Ok(value)
    }

    /// One serialized write. Any error rolls the whole unit back.
    fn write<T>(&self, body: impl FnOnce() -> Result<T, CoreError>) -> Result<T, CoreError> {
        let tx = self.conn.begin(TxMode::Write).map_err(CoreError::Storage)?;
        let value = body()?;
        tx.commit().map_err(CoreError::Storage)?;
        Ok(value)
    }

    /// Append one entry, assigning the next Session cursor inside the caller's
    /// transaction. Cursor assignment and the entry commit together.
    fn append_log(
        &self,
        session_id: &str,
        kind: &str,
        task_id: Option<&str>,
        attempt_id: Option<&str>,
        step_id: Option<&str>,
        payload: Value,
    ) -> Result<u64, CoreError> {
        let row = self.one(
            "INSERT INTO session_log (session_id, session_cursor, event_kind, occurred_at, task_id, attempt_id, step_id, payload_json)
             VALUES (?, (SELECT COALESCE(MAX(session_cursor), 0) + 1 FROM session_log WHERE session_id = ?), ?, ?, ?, ?, ?, ?)
             RETURNING session_cursor",
            &[
                SqlValue::text(session_id),
                SqlValue::text(session_id),
                SqlValue::text(kind),
                SqlValue::Int(now_seconds() as i64),
                task_id.map(SqlValue::text).unwrap_or(SqlValue::Null),
                attempt_id.map(SqlValue::text).unwrap_or(SqlValue::Null),
                step_id.map(SqlValue::text).unwrap_or(SqlValue::Null),
                SqlValue::text(payload.to_string()),
            ],
        )?;
        row.and_then(|row| row[0].as_int())
            .map(|cursor| cursor as u64)
            .ok_or_else(|| CoreError::Storage("cursor assignment failed".into()))
    }

    fn session(&self, session_id: &str) -> Result<SessionRecord, CoreError> {
        let row = self
            .one("SELECT owner, workspace_id, profile_digest, created_at, busy FROM sessions WHERE session_id = ?", &[SqlValue::text(session_id)])?
            .ok_or(CoreError::SessionNotFound)?;
        Ok(SessionRecord {
            schema: "roverire.session.v1".into(),
            session_id: session_id.into(),
            owner: row[0].as_text().unwrap_or_default().into(),
            workspace_id: row[1].as_text().unwrap_or_default().into(),
            profile_digest: row[2].as_text().unwrap_or_default().into(),
            created_at: row[3].as_int().unwrap_or(1) as u64,
            busy: row[4].as_int() == Some(1),
        })
    }

    /// Current-authorization check for one Session on the current call.
    fn authorize_read(
        &self,
        requester: &str,
        session_id: &str,
        authority: &Authority,
    ) -> Result<SessionRecord, CoreError> {
        let session = self.session(session_id)?;
        authority.check_read(requester, &session.owner, &session.workspace_id)?;
        Ok(session)
    }

    /// Requester-scoped idempotency read. A pre-hardening row is recognized by
    /// its legacy fingerprint, then re-stamped with the canonical one exactly
    /// once so later calls use strict canonical comparison.
    fn idempotent<T: for<'de> Deserialize<'de>>(
        &self,
        requester: &str,
        request_id: &str,
        canonical: &str,
        legacy: &str,
    ) -> Result<Option<T>, CoreError> {
        let row = self.one(
            "SELECT fingerprint, response_json, scheme FROM requests WHERE peer = ? AND request_id = ?",
            &[SqlValue::text(requester), SqlValue::text(request_id)],
        )?;
        let Some(row) = row else {
            return Ok(None);
        };
        let stored = row[0].as_text().unwrap_or_default();
        let scheme = row[2].as_int().unwrap_or(LEGACY_FINGERPRINT_SCHEME);
        let matches = if scheme == CANONICAL_FINGERPRINT_SCHEME {
            stored == canonical
        } else {
            stored == legacy
        };
        if !matches {
            return Err(CoreError::Conflict);
        }
        let value = serde_json::from_str(row[1].as_text().unwrap_or_default())
            .map_err(|_| CoreError::Storage("stored response is invalid".into()))?;
        if scheme != CANONICAL_FINGERPRINT_SCHEME {
            self.none(
                "UPDATE requests SET fingerprint = ?, scheme = ? WHERE peer = ? AND request_id = ?",
                &[
                    SqlValue::text(canonical),
                    SqlValue::Int(CANONICAL_FINGERPRINT_SCHEME),
                    SqlValue::text(requester),
                    SqlValue::text(request_id),
                ],
            )?;
        }
        Ok(Some(value))
    }

    /// Persist the idempotency record inside the caller's transaction. A
    /// concurrent duplicate makes the whole unit roll back instead of leaving
    /// a half-created Session or Task behind.
    fn record_request(
        &self,
        requester: &str,
        request_id: &str,
        fingerprint: &str,
        kind: &str,
        response: &impl Serialize,
    ) -> Result<(), CoreError> {
        let encoded = serde_json::to_string(response)
            .map_err(|_| CoreError::Storage("response encoding failed".into()))?;
        self.none(
            "INSERT INTO requests (peer, request_id, fingerprint, kind, response_json, scheme)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(peer, request_id) DO NOTHING",
            &[
                SqlValue::text(requester),
                SqlValue::text(request_id),
                SqlValue::text(fingerprint),
                SqlValue::text(kind),
                SqlValue::text(encoded),
                SqlValue::Int(CANONICAL_FINGERPRINT_SCHEME),
            ],
        )?;
        if self.conn.changes() == 0 {
            return Err(CoreError::Conflict);
        }
        Ok(())
    }

    /// Create a logical Session only: no Task, no Attempt, no Agent execution.
    pub fn create_session(
        &self,
        requester: &str,
        request_id: &str,
        workspace_id: &str,
        profile_json: &str,
        authority: &Authority,
    ) -> Result<SessionRecord, CoreError> {
        // Structured canonical fingerprint: key order, whitespace and the
        // serializer that produced profile_json cannot change the identity.
        let profile_value: Value =
            serde_json::from_str(profile_json).map_err(|_| CoreError::ProfileRejected)?;
        let fingerprint = fingerprint(
            "create_session",
            &json!({"workspace_id": workspace_id, "profile": profile_value}),
        );
        let legacy = legacy_fingerprint("create_session", &[workspace_id, profile_json]);
        if let Some(record) =
            self.idempotent::<SessionRecord>(requester, request_id, &fingerprint, &legacy)?
        {
            return Ok(record);
        }
        authority.check_member(requester)?;
        authority.resolve_workspace(requester, workspace_id)?;
        let (_, profile_digest) = authority.validate_profile(profile_json)?;
        let record = SessionRecord {
            schema: "roverire.session.v1".into(),
            session_id: new_uuid(),
            owner: requester.into(),
            workspace_id: workspace_id.into(),
            profile_digest,
            created_at: now_seconds(),
            busy: false,
        };
        let created = record.clone();
        let fingerprint = fingerprint.clone();
        self.write(|| -> Result<(), CoreError> {
            self.none(
                "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0)",
                &[
                    SqlValue::text(&created.session_id),
                    SqlValue::text(requester),
                    SqlValue::text(workspace_id),
                    SqlValue::text(profile_json),
                    SqlValue::text(&created.profile_digest),
                    SqlValue::Int(created.created_at as i64),
                ],
            )?;
            self.record_request(requester, request_id, &fingerprint, "session", &created)
        })?;
        Ok(record)
    }

    fn host_binding_row(&self, session_id: &str) -> Result<Option<HostBinding>, CoreError> {
        let row = self.one(
            "SELECT session_id, binding_id, host_ref, workspace_id, native_session_id, mode,
                    profile_digest, cut_native_entry_id, imported_through, import_complete, created_at
             FROM host_bindings WHERE session_id = ?",
            &[SqlValue::text(session_id)],
        )?;
        row.map(binding_from_row).transpose()
    }

    /// Create a Core Session and its native host binding atomically. Replay is
    /// idempotent by `(requester, request_id)`; native identity uniqueness is
    /// `(host_ref, native_session_id)`. No Task, Attempt or Step is created.
    #[allow(clippy::too_many_arguments)]
    pub fn host_bind(
        &self,
        requester: &str,
        request_id: &str,
        binding_id: &str,
        host_ref: &str,
        workspace_id: &str,
        native_session_id: &str,
        mode: HostBindMode,
        profile_digest: &str,
        authority: &Authority,
    ) -> Result<HostBinding, CoreError> {
        authority.check_member(requester)?;
        authority.check_workspace(requester, workspace_id)?;
        let fingerprint = Self::host_bind_fingerprint(host_ref, native_session_id, mode);
        self.write(|| {
            if let Some((row, replay)) = self.resolve_host_bind(requester, request_id, host_ref, native_session_id, mode, &fingerprint)? {
                if row.binding_id != binding_id || row.workspace_id != workspace_id {
                    return Err(CoreError::Conflict);
                }
                if replay {
                    return Ok(row);
                }
                if row.mode != mode {
                    self.none(
                        "UPDATE host_bindings SET mode = ?, profile_digest = ? WHERE session_id = ?",
                        &[SqlValue::text(mode.as_str()), SqlValue::text(profile_digest), SqlValue::text(&row.session_id)],
                    )?;
                }
                self.none(
                    "INSERT INTO host_binding_requests VALUES (?, ?, ?, ?)",
                    &[SqlValue::text(requester), SqlValue::text(request_id), SqlValue::text(&fingerprint), SqlValue::text(&row.binding_id)],
                )?;
                return self.host_binding_row(&row.session_id)?.ok_or(CoreError::Integrity);
            }
            let session = SessionRecord {
                schema: "roverire.session.v1".into(),
                session_id: new_uuid(),
                owner: requester.into(),
                workspace_id: workspace_id.into(),
                profile_digest: profile_digest.into(),
                created_at: now_seconds(),
                busy: false,
            };
            self.none(
                "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0)",
                &[
                    SqlValue::text(&session.session_id),
                    SqlValue::text(requester),
                    SqlValue::text(workspace_id),
                    SqlValue::text(HOST_BINDING_PROFILE_JSON),
                    SqlValue::text(profile_digest),
                    SqlValue::Int(session.created_at as i64),
                ],
            )?;
            self.none(
                "INSERT INTO host_bindings VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)",
                &[
                    SqlValue::text(&session.session_id),
                    SqlValue::text(binding_id),
                    SqlValue::text(host_ref),
                    SqlValue::text(workspace_id),
                    SqlValue::text(native_session_id),
                    SqlValue::text(mode.as_str()),
                    SqlValue::text(profile_digest),
                    SqlValue::Int(session.created_at as i64),
                ],
            )?;
            self.none(
                "INSERT INTO host_binding_requests VALUES (?, ?, ?, ?)",
                &[
                    SqlValue::text(requester),
                    SqlValue::text(request_id),
                    SqlValue::text(&fingerprint),
                    SqlValue::text(binding_id),
                ],
            )?;
            self.host_binding_row(&session.session_id)?
                .ok_or(CoreError::Integrity)
        })
    }

    fn host_bind_fingerprint(
        host_ref: &str,
        native_session_id: &str,
        mode: HostBindMode,
    ) -> String {
        fingerprint(
            "host_bind",
            &json!({
                "host_ref": host_ref,
                "native_session_id": native_session_id,
                "mode": mode.as_str()
            }),
        )
    }

    /// Check ownership and idempotency before opening the native session.
    #[allow(clippy::too_many_arguments)]
    pub fn check_host_bind(
        &self,
        requester: &str,
        request_id: &str,
        host_ref: &str,
        workspace_id: &str,
        native_session_id: &str,
        mode: HostBindMode,
        authority: &Authority,
    ) -> Result<(), CoreError> {
        authority.check_member(requester)?;
        authority.check_workspace(requester, workspace_id)?;
        let fingerprint = Self::host_bind_fingerprint(host_ref, native_session_id, mode);
        self.read(|| {
            let existing = self.resolve_host_bind(
                requester,
                request_id,
                host_ref,
                native_session_id,
                mode,
                &fingerprint,
            )?;
            if existing.is_some_and(|(row, _)| row.workspace_id != workspace_id) {
                return Err(CoreError::Conflict);
            }
            Ok(())
        })
    }

    fn resolve_host_bind(
        &self,
        requester: &str,
        request_id: &str,
        host_ref: &str,
        native_session_id: &str,
        mode: HostBindMode,
        fingerprint: &str,
    ) -> Result<Option<(HostBinding, bool)>, CoreError> {
        if let Some(row) = self.one(
            "SELECT fingerprint, binding_id FROM host_binding_requests
             WHERE requester = ? AND request_id = ?",
            &[SqlValue::text(requester), SqlValue::text(request_id)],
        )? {
            if row[0].as_text() != Some(fingerprint) {
                return Err(CoreError::Conflict);
            }
            let binding_id = row[1].as_text().ok_or(CoreError::Integrity)?;
            let session_id = self
                .one(
                    "SELECT session_id FROM host_bindings WHERE binding_id = ?",
                    &[SqlValue::text(binding_id)],
                )?
                .and_then(|row| row[0].as_text().map(str::to_string))
                .ok_or(CoreError::Integrity)?;
            let binding = self
                .host_binding_row(&session_id)?
                .ok_or(CoreError::Integrity)?;
            return Ok(Some((binding, true)));
        }
        if let Some(existing) = self.one(
            "SELECT session_id FROM host_bindings WHERE host_ref = ? AND native_session_id = ?",
            &[SqlValue::text(host_ref), SqlValue::text(native_session_id)],
        )? {
            let session_id = existing[0]
                .as_text()
                .ok_or(CoreError::Integrity)?
                .to_string();
            let row = self
                .host_binding_row(&session_id)?
                .ok_or(CoreError::Integrity)?;
            let owner = self
                .one(
                    "SELECT owner FROM sessions WHERE session_id = ?",
                    &[SqlValue::text(&session_id)],
                )?
                .and_then(|row| row[0].as_text().map(str::to_string))
                .ok_or(CoreError::Integrity)?;
            if owner != requester {
                return Err(CoreError::Forbidden);
            }
            if row.mode != mode
                && !(row.mode == HostBindMode::Read && mode == HostBindMode::Continue)
            {
                return Err(CoreError::Conflict);
            }
            return Ok(Some((row, false)));
        }
        Ok(None)
    }

    /// Binding row for one Core Session, without authorization.
    pub fn host_binding(&self, session_id: &str) -> Result<Option<HostBinding>, CoreError> {
        self.read(|| self.host_binding_row(session_id))
    }

    /// Binding row for one native identity, without authorization.
    pub fn host_binding_by_native(
        &self,
        host_ref: &str,
        native_session_id: &str,
    ) -> Result<Option<HostBinding>, CoreError> {
        self.read(|| {
            let session_id = self
                .one(
                    "SELECT session_id FROM host_bindings WHERE host_ref = ? AND native_session_id = ?",
                    &[
                        SqlValue::text(host_ref),
                        SqlValue::text(native_session_id),
                    ],
                )?
                .and_then(|row| row[0].as_text().map(str::to_string));
            session_id
                .map(|session_id| self.host_binding_row(&session_id))
                .transpose()
                .map(Option::flatten)
        })
    }

    /// Binding row for a requester that still holds the Session.
    pub fn host_binding_checked(
        &self,
        requester: &str,
        session_id: &str,
        authority: &Authority,
    ) -> Result<HostBinding, CoreError> {
        self.read(|| {
            self.authorize_read(requester, session_id, authority)?;
            self.host_binding_row(session_id)?
                .ok_or(CoreError::NotFound)
        })
    }

    /// Append already-projected native entries once, assigning canonical
    /// cursors. Redelivery returns the original cursor and appends nothing.
    /// Imported entries create no Task, Attempt or Step.
    pub fn host_import_entries(
        &self,
        session_id: &str,
        host_ref: &str,
        native_session_id: &str,
        entries: &[HostImportEntry],
    ) -> Result<Vec<u64>, CoreError> {
        self.write(|| {
            let binding = self
                .host_binding_row(session_id)?
                .ok_or(CoreError::NotFound)?;
            if binding.host_ref != host_ref || binding.native_session_id != native_session_id {
                return Err(CoreError::Integrity);
            }
            let mut cursors = Vec::with_capacity(entries.len());
            for entry in entries {
                if entry.native_entry_id.is_empty() || entry.kind.is_empty() {
                    return Err(CoreError::Integrity);
                }
                let existing = self.one(
                    "SELECT cursor FROM native_entries
                     WHERE host_ref = ? AND native_session_id = ? AND native_entry_id = ?",
                    &[
                        SqlValue::text(host_ref),
                        SqlValue::text(native_session_id),
                        SqlValue::text(&entry.native_entry_id),
                    ],
                )?;
                if let Some(row) = existing {
                    cursors.push(
                        row[0]
                            .as_int()
                            .and_then(|cursor| u64::try_from(cursor).ok())
                            .ok_or(CoreError::Integrity)?,
                    );
                    continue;
                }
                let cursor = self.append_log(
                    session_id,
                    &entry.kind,
                    None,
                    None,
                    None,
                    entry.payload.clone(),
                )?;
                self.none(
                    "INSERT INTO native_entries VALUES (?, ?, ?, ?)",
                    &[
                        SqlValue::text(host_ref),
                        SqlValue::text(native_session_id),
                        SqlValue::text(&entry.native_entry_id),
                        SqlValue::Int(cursor as i64),
                    ],
                )?;
                cursors.push(cursor);
            }
            Ok(cursors)
        })
    }

    /// Record bounded import progress. The cut is fixed on first set; a later
    /// different cut is a conflict. Repeating the same values is idempotent.
    pub fn host_set_import(
        &self,
        session_id: &str,
        cut: Option<&str>,
        imported_through: Option<&str>,
        complete: bool,
    ) -> Result<HostBinding, CoreError> {
        self.write(|| {
            let binding = self
                .host_binding_row(session_id)?
                .ok_or(CoreError::NotFound)?;
            // Older adapters reported an empty string for a session with no import cut.
            let existing_cut = binding
                .cut_native_entry_id
                .as_deref()
                .filter(|id| !id.is_empty());
            let cut = cut.filter(|id| !id.is_empty());
            if let (Some(existing), Some(proposed)) = (existing_cut, cut)
                && existing != proposed
            {
                return Err(CoreError::Conflict);
            }
            let cut = existing_cut.or(cut).map(str::to_owned);
            let imported_through = imported_through
                .map(str::to_string)
                .or(binding.imported_through.clone());
            let complete = binding.import_complete || complete;
            self.none(
                "UPDATE host_bindings SET cut_native_entry_id = ?, imported_through = ?,
                 import_complete = ? WHERE session_id = ?",
                &[
                    cut.clone().map(SqlValue::text).unwrap_or(SqlValue::Null),
                    imported_through
                        .clone()
                        .map(SqlValue::text)
                        .unwrap_or(SqlValue::Null),
                    SqlValue::Int(i64::from(complete)),
                    SqlValue::text(session_id),
                ],
            )?;
            self.host_binding_row(session_id)?
                .ok_or(CoreError::Integrity)
        })
    }

    /// Canonical watermark of one authorized Session.
    pub fn host_watermark(
        &self,
        requester: &str,
        session_id: &str,
        authority: &Authority,
    ) -> Result<u64, CoreError> {
        self.read(|| {
            self.authorize_read(requester, session_id, authority)?;
            self.latest_cursor(session_id)
        })
    }

    /// Confirm that the identifier names a still-running Attempt of this
    /// Session. A settled or unknown Attempt is `NotFound` for cancellation.
    pub fn check_active_attempt(
        &self,
        requester: &str,
        session_id: &str,
        attempt_id: &str,
        authority: &Authority,
    ) -> Result<(), CoreError> {
        self.read(|| {
            self.authorize_read(requester, session_id, authority)?;
            let outcome = self
                .one(
                    "SELECT outcome FROM attempts WHERE session_id = ? AND attempt_id = ?",
                    &[SqlValue::text(session_id), SqlValue::text(attempt_id)],
                )?
                .and_then(|row| row[0].as_text().map(parse_outcome))
                .transpose()?
                .ok_or(CoreError::NotFound)?;
            if outcome == AgentAttemptOutcome::Running {
                Ok(())
            } else {
                Err(CoreError::NotFound)
            }
        })
    }

    /// Persist admission without executing the host. Only a fresh idle
    /// submission returns a dispatch context.
    pub fn admit_turn(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        authority: &Authority,
    ) -> Result<TurnAdmission, CoreError> {
        self.admit_turn_with_capacity(requester, request_id, session_id, prompt, authority, true)?
            .ok_or(CoreError::Integrity)
    }

    /// Refuse a fresh idle submission when no runner slot is available.
    /// Replays and busy Sessions need no slot and can still be served.
    pub fn admit_turn_with_capacity(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        authority: &Authority,
        dispatch_available: bool,
    ) -> Result<Option<TurnAdmission>, CoreError> {
        self.admit_turn_inner(
            requester,
            request_id,
            session_id,
            prompt,
            authority,
            dispatch_available,
            AdmissionPolicy::QueueBusy,
            None,
            None,
        )
    }

    /// Host-session v1 admission: the Session must carry a continue binding
    /// owned by the requester and a busy Session is refused instead of queued.
    pub fn admit_host_turn_with_capacity(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        authority: &Authority,
        dispatch_available: bool,
    ) -> Result<Option<TurnAdmission>, CoreError> {
        self.admit_turn_inner(
            requester,
            request_id,
            session_id,
            prompt,
            authority,
            dispatch_available,
            AdmissionPolicy::HostContinue,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn admit_attached_host_turn(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        attachment_fingerprint: &str,
        authority: &Authority,
        dispatch_available: bool,
    ) -> Result<Option<TurnAdmission>, CoreError> {
        self.admit_turn_inner(
            requester,
            request_id,
            session_id,
            prompt,
            authority,
            dispatch_available,
            AdmissionPolicy::HostContinue,
            Some(attachment_fingerprint),
            None,
        )
    }

    /// Persist an outer service's immutable request correlation in the same
    /// transaction as host admission, without replacing the Core fingerprint.
    #[allow(clippy::too_many_arguments)]
    pub fn admit_correlated_host_turn(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        attachment_fingerprint: Option<&str>,
        origin_digest: &str,
        authority: &Authority,
        dispatch_available: bool,
    ) -> Result<Option<TurnAdmission>, CoreError> {
        self.admit_turn_inner(
            requester,
            request_id,
            session_id,
            prompt,
            authority,
            dispatch_available,
            AdmissionPolicy::HostContinue,
            attachment_fingerprint,
            Some(origin_digest),
        )
    }

    /// Read the original admission, not a new dispatch or a guessed terminal
    /// state. A matching request ID alone is not evidence of the same mutation.
    pub fn correlated_host_receipt(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        origin_digest: &str,
        authority: &Authority,
    ) -> Result<Option<TurnOutcome>, CoreError> {
        authority.check_member(requester)?;
        self.read(|| {
            let Some(row) = self.one(
                "SELECT r.response_json FROM requests r
                 JOIN tasks t ON t.task_id = json_extract(r.response_json, '$.task_id')
                 WHERE r.peer = ? AND r.request_id = ? AND r.kind = 'task'
                   AND t.requester = r.peer AND t.request_id = r.request_id AND t.session_id = ?",
                &[
                    SqlValue::text(requester),
                    SqlValue::text(request_id),
                    SqlValue::text(session_id),
                ],
            )?
            else {
                return Ok(None);
            };
            self.authorize_read(requester, session_id, authority)?;
            let record: StoredTurn = serde_json::from_str(row[0].as_text().unwrap_or_default())
                .map_err(|_| CoreError::Integrity)?;
            Ok((record.origin_digest.as_deref() == Some(origin_digest)).then_some(record.outcome))
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn admit_turn_inner(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        authority: &Authority,
        dispatch_available: bool,
        policy: AdmissionPolicy,
        attachment_fingerprint: Option<&str>,
        origin_digest: Option<&str>,
    ) -> Result<Option<TurnAdmission>, CoreError> {
        let (fingerprint, legacy) = match attachment_fingerprint {
            Some(attachments) => (
                fingerprint(
                    "host_submit_attached",
                    &json!({"session_id": session_id, "prompt": prompt, "attachments": attachments}),
                ),
                legacy_fingerprint("host_submit_attached", &[session_id, prompt, attachments]),
            ),
            None => (
                fingerprint(
                    "submit_turn",
                    &json!({"session_id": session_id, "prompt": prompt}),
                ),
                legacy_fingerprint("submit_turn", &[session_id, prompt]),
            ),
        };
        self.write(|| {
            let session = self.authorize_read(requester, session_id, authority)?;
            if policy == AdmissionPolicy::HostContinue {
                let binding = self
                    .host_binding_row(session_id)?
                    .ok_or(CoreError::Forbidden)?;
                if binding.mode != HostBindMode::Continue {
                    return Err(CoreError::Forbidden);
                }
            }
            if let Some(record) =
                self.idempotent::<StoredTurn>(requester, request_id, &fingerprint, &legacy)?
            {
                if origin_digest.is_some() && record.origin_digest.as_deref() != origin_digest {
                    return Err(CoreError::Conflict);
                }
                let outcome = record.outcome;
                let state = self.task_state(&outcome.task_id)?;
                return Ok(Some(TurnAdmission {
                    outcome: TurnOutcome { state, ..outcome },
                    dispatch: None,
                }));
            }
            if session.busy && policy == AdmissionPolicy::HostContinue {
                return Err(CoreError::SessionBusy);
            }
            let queued = session.busy;
            if !queued && !dispatch_available {
                return Ok(None);
            }
            let task_id = new_uuid();
            let attempt_id = if queued { None } else { Some(new_uuid()) };
            let state = if queued {
                AgentTaskState::Queued
            } else {
                AgentTaskState::Running
            };
            let outcome = TurnOutcome {
                task_id: task_id.clone(),
                attempt_id: attempt_id.clone(),
                state,
            };
            self.none(
                "INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)",
                &[
                    SqlValue::text(&task_id),
                    SqlValue::text(session_id),
                    SqlValue::text(requester),
                    SqlValue::text(request_id),
                    SqlValue::text(prompt),
                    SqlValue::text(state_name(state)),
                    SqlValue::Int(now_seconds() as i64),
                ],
            )?;
            // Task acceptance is durable before any Agent side effect.
            self.append_log(
                session_id,
                "user_input",
                Some(&task_id),
                attempt_id.as_deref(),
                None,
                json!({"text": prompt}),
            )?;
            if let Some(attempt) = &attempt_id {
                self.none(
                    "INSERT INTO attempts (attempt_id, task_id, session_id, epoch, outcome, resumes_attempt_id, started_at, ended_at) VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL)",
                    &[
                        SqlValue::text(attempt),
                        SqlValue::text(&task_id),
                        SqlValue::text(session_id),
                        SqlValue::text(&self.epoch),
                        SqlValue::Int(now_seconds() as i64),
                    ],
                )?;
                self.none(
                    "UPDATE sessions SET busy = 1 WHERE session_id = ?",
                    &[SqlValue::text(session_id)],
                )?;
                self.append_log(
                    session_id,
                    "attempt_state",
                    Some(&task_id),
                    Some(attempt),
                    None,
                    json!({"outcome": "running"}),
                )?;
            } else {
                self.append_log(
                    session_id,
                    "task_state",
                    Some(&task_id),
                    None,
                    None,
                    json!({"state": "queued"}),
                )?;
            }
            let record = StoredTurn {
                outcome: outcome.clone(),
                origin_digest: origin_digest.map(str::to_owned),
            };
            self.record_request(requester, request_id, &fingerprint, "task", &record)?;
            let dispatch = attempt_id.map(|attempt_id| AttemptContext {
                session_id: session_id.into(),
                task_id,
                attempt_id,
                prompt: prompt.into(),
                attachments: Vec::new(),
            });
            Ok(Some(TurnAdmission { outcome, dispatch }))
        })
    }

    /// Synchronous convenience for local hosts using the original event sink.
    pub fn submit_turn(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        authority: &Authority,
        host: &mut dyn HostAdapter,
    ) -> Result<TurnOutcome, CoreError> {
        let TurnAdmission { outcome, dispatch } =
            self.admit_turn(requester, request_id, session_id, prompt, authority)?;
        let Some(context) = dispatch else {
            return Ok(outcome);
        };
        let projection_error: RefCell<Option<CoreError>> = RefCell::new(None);
        let run_result = {
            let mut sink = |projected: Result<IngressEvent, CoreError>| -> Result<u64, CoreError> {
                // A failed attempt stops accepting further projections, so a
                // host that ignores the error cannot partially apply the rest
                // of the batch after an adaptation gap.
                if projection_error.borrow().is_some() {
                    return Err(CoreError::HostFailed("ingress already rejected".into()));
                }
                let result = projected.and_then(|event| {
                    self.ingest_attempt(requester, &context, event, authority, false)
                });
                match result {
                    Ok(cursor) => Ok(cursor),
                    Err(error) => {
                        let mut slot = projection_error.borrow_mut();
                        if slot.is_none() {
                            *slot = Some(error);
                        }
                        Err(CoreError::HostFailed("ingress rejected".into()))
                    }
                }
            };
            host.run(&context, &mut sink)
        };
        let failure = projection_error.into_inner().or(run_result.err());
        let state = if self.attempt_outcome(&context)? == AgentAttemptOutcome::Running {
            let terminal = if failure.is_some() {
                AgentAttemptOutcome::Failed
            } else {
                AgentAttemptOutcome::Completed
            };
            self.finish_attempt(requester, &context, terminal, authority)?
        } else {
            self.task_state(&context.task_id)?
        };
        match failure {
            Some(error) => Err(error),
            None if state == AgentTaskState::Failed => {
                Err(CoreError::HostFailed("host reported failure".into()))
            }
            None => Ok(TurnOutcome { state, ..outcome }),
        }
    }

    fn task_state(&self, task_id: &str) -> Result<AgentTaskState, CoreError> {
        self.one(
            "SELECT state FROM tasks WHERE task_id = ?",
            &[SqlValue::text(task_id)],
        )?
        .and_then(|row| row[0].as_text().map(parse_state))
        .transpose()?
        .ok_or(CoreError::NotFound)
    }

    fn attempt_outcome(&self, context: &AttemptContext) -> Result<AgentAttemptOutcome, CoreError> {
        let row = self.one(
            "SELECT outcome FROM attempts WHERE session_id = ? AND attempt_id = ? AND task_id = ?",
            &[
                SqlValue::text(&context.session_id),
                SqlValue::text(&context.attempt_id),
                SqlValue::text(&context.task_id),
            ],
        )?.ok_or(CoreError::NotFound)?;
        parse_outcome(row[0].as_text().ok_or(CoreError::Integrity)?)
    }

    /// Confirm dispatch is still authorized immediately before calling the host.
    pub fn check_attempt(
        &self,
        requester: &str,
        context: &AttemptContext,
        authority: &Authority,
    ) -> Result<(), CoreError> {
        self.authorize_read(requester, &context.session_id, authority)?;
        if self.attempt_outcome(context)? != AgentAttemptOutcome::Running {
            return Err(CoreError::IngressRejected);
        }
        Ok(())
    }

    /// Settle an Attempt without a native position, for executors that return
    /// their terminal state directly and for runner failure recovery.
    pub fn finish_attempt(
        &self,
        requester: &str,
        context: &AttemptContext,
        outcome: AgentAttemptOutcome,
        authority: &Authority,
    ) -> Result<AgentTaskState, CoreError> {
        self.write(|| {
            self.authorize_read(requester, &context.session_id, authority)?;
            let previous = self.attempt_outcome(context)?;
            if previous == AgentAttemptOutcome::Running {
                self.finalize(context, outcome)?;
            } else if previous != outcome {
                return Err(CoreError::Conflict);
            }
            self.task_state(&context.task_id)
        })
    }

    /// Close a dispatch whose runner can no longer report a trustworthy outcome.
    /// The node owns this transition even if the requester has been revoked.
    pub fn abandon_attempt(&self, context: &AttemptContext) -> Result<AgentTaskState, CoreError> {
        self.write(|| {
            if self.attempt_outcome(context)? == AgentAttemptOutcome::Running {
                self.finalize(context, AgentAttemptOutcome::OutcomeUnknown)?;
            }
            self.task_state(&context.task_id)
        })
    }

    fn finalize(
        &self,
        context: &AttemptContext,
        outcome: AgentAttemptOutcome,
    ) -> Result<u64, CoreError> {
        let (outcome_name, state) = match outcome {
            AgentAttemptOutcome::Completed => ("completed", AgentTaskState::Completed),
            AgentAttemptOutcome::Failed => ("failed", AgentTaskState::Failed),
            AgentAttemptOutcome::Cancelled => ("cancelled", AgentTaskState::Cancelled),
            AgentAttemptOutcome::OutcomeUnknown => {
                ("outcome_unknown", AgentTaskState::OutcomeUnknown)
            }
            AgentAttemptOutcome::Running => {
                return Err(CoreError::IngressRejected);
            }
        };
        self.none(
            "UPDATE attempts SET outcome = ?, ended_at = ? WHERE attempt_id = ?",
            &[
                SqlValue::text(outcome_name),
                SqlValue::Int(now_seconds() as i64),
                SqlValue::text(&context.attempt_id),
            ],
        )?;
        self.none(
            "UPDATE tasks SET state = ? WHERE task_id = ?",
            &[
                SqlValue::text(state_name(state)),
                SqlValue::text(&context.task_id),
            ],
        )?;
        self.none(
            "UPDATE sessions SET busy = 0 WHERE session_id = ?",
            &[SqlValue::text(&context.session_id)],
        )?;
        self.append_log(
            &context.session_id,
            "attempt_state",
            Some(&context.task_id),
            Some(&context.attempt_id),
            None,
            json!({"outcome": outcome_name}),
        )?;
        self.append_log(
            &context.session_id,
            "task_state",
            Some(&context.task_id),
            Some(&context.attempt_id),
            None,
            json!({"state": state_name(state)}),
        )
    }

    /// Authorize and append one event. The cursor acknowledges a committed
    /// transaction, including the original transaction on authorized replay.
    pub fn append_attempt(
        &self,
        requester: &str,
        context: &AttemptContext,
        event: IngressEvent,
        authority: &Authority,
    ) -> Result<u64, CoreError> {
        self.ingest_attempt(requester, context, event, authority, true)
    }

    fn ingest_attempt(
        &self,
        requester: &str,
        context: &AttemptContext,
        event: IngressEvent,
        authority: &Authority,
        scoped_id: bool,
    ) -> Result<u64, CoreError> {
        self.write(|| {
            self.authorize_read(requester, &context.session_id, authority)?;
            if !IngressEvent::is_valid_id(&event.ingress_id)
                || (scoped_id && !event.belongs_to(&context.attempt_id))
            {
                return Err(CoreError::IngressRejected);
            }
            let outcome = self.attempt_outcome(context)?;
            let projection_digest = if scoped_id {
                let payload =
                    serde_json::to_value(&event.projection).map_err(|_| CoreError::Integrity)?;
                Some(fingerprint("attempt_ingress", &payload))
            } else {
                None
            };
            if let Some(row) = self.one(
                "SELECT session_cursor, projection_digest FROM ingress
                 WHERE session_id = ? AND ingress_id = ?",
                &[
                    SqlValue::text(&context.session_id),
                    SqlValue::text(&event.ingress_id),
                ],
            )? {
                if let Some(stored_digest) = row[1].as_text()
                    && projection_digest.as_deref() != Some(stored_digest)
                {
                    return Err(CoreError::Conflict);
                }
                if let Projection::Terminal(requested) = event.projection
                    && (requested == AgentAttemptOutcome::Running || requested != outcome)
                {
                    return Err(CoreError::Conflict);
                }
                return row[0]
                    .as_int()
                    .and_then(|cursor| u64::try_from(cursor).ok())
                    .ok_or(CoreError::Integrity);
            }
            if outcome != AgentAttemptOutcome::Running {
                return Err(CoreError::IngressRejected);
            }
            let cursor = self.apply_projection(context, event.projection)?;
            self.none(
                "INSERT INTO ingress (session_id, ingress_id, session_cursor, projection_digest)
                 VALUES (?, ?, ?, ?)",
                &[
                    SqlValue::text(&context.session_id),
                    SqlValue::text(&event.ingress_id),
                    SqlValue::Int(cursor as i64),
                    projection_digest
                        .map(SqlValue::text)
                        .unwrap_or(SqlValue::Null),
                ],
            )?;
            Ok(cursor)
        })
    }

    /// Apply one classified projection. Runs inside the caller's transaction;
    /// returns the assigned cursor, or 0 for an omitted host-only event.
    fn apply_projection(
        &self,
        context: &AttemptContext,
        projection: Projection,
    ) -> Result<u64, CoreError> {
        let task = Some(context.task_id.as_str());
        let attempt = Some(context.attempt_id.as_str());
        match projection {
            Projection::HostOnly => Ok(0),
            Projection::Terminal(outcome) => self.finalize(context, outcome),
            Projection::OptionalHost(ref envelope) if !envelope.optional => {
                Err(CoreError::IngressRejected)
            }
            Projection::OptionalHost(envelope) => self.append_log(
                &context.session_id,
                "host.event",
                task,
                attempt,
                None,
                serde_json::to_value(envelope)
                    .map_err(|_| CoreError::Storage("envelope encoding failed".into()))?,
            ),
            Projection::Canonical(event) => {
                match event {
                    CanonicalEvent::Input { text } => self.append_log(
                        &context.session_id,
                        "user_input",
                        task,
                        attempt,
                        None,
                        json!({"text": text}),
                    ),
                    CanonicalEvent::Reasoning { text } => self.append_log(
                        &context.session_id,
                        "reasoning_text",
                        task,
                        attempt,
                        None,
                        json!({"text": text}),
                    ),
                    CanonicalEvent::Output { text } => self.append_log(
                        &context.session_id,
                        "agent_output",
                        task,
                        attempt,
                        None,
                        json!({"text": text}),
                    ),
                    CanonicalEvent::StepStarted { step_id } => {
                        self.none(
                            "INSERT INTO steps VALUES (?, ?, 'running')",
                            &[
                                SqlValue::text(&context.attempt_id),
                                SqlValue::text(&step_id),
                            ],
                        )?;
                        self.append_log(
                            &context.session_id,
                            "step_state",
                            task,
                            attempt,
                            Some(&step_id),
                            json!({"state": "running"}),
                        )
                    }
                    CanonicalEvent::StepCompleted { step_id } => {
                        self.none("UPDATE steps SET state = 'completed' WHERE attempt_id = ? AND step_id = ?", &[SqlValue::text(&context.attempt_id), SqlValue::text(&step_id)])?;
                        self.append_log(
                            &context.session_id,
                            "step_state",
                            task,
                            attempt,
                            Some(&step_id),
                            json!({"state": "completed"}),
                        )
                    }
                    CanonicalEvent::ToolCall(call) => self.record_tool_call(context, &call),
                    CanonicalEvent::ArtifactRef { name, detail_ref } => self.append_log(
                        &context.session_id,
                        "artifact_ref",
                        task,
                        attempt,
                        None,
                        json!({"name": name, "detail_ref": detail_ref}),
                    ),
                }
            }
        }
    }

    fn record_tool_call(
        &self,
        context: &AttemptContext,
        call: &ToolCallProjection,
    ) -> Result<u64, CoreError> {
        let summary = call.summary.to_string();
        if summary.len() > rovewire_protocol::session::INLINE_SUMMARY_MAX_BYTES {
            // Never silently truncate: oversized inline summaries are refused.
            return Err(CoreError::ProfileRejected);
        }
        self.none(
            "INSERT OR REPLACE INTO tool_calls (tool_call_id, attempt_id, step_id, name, operation, status, summary_json, detail_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlValue::text(&call.tool_call_id),
                SqlValue::text(&context.attempt_id),
                call.step_id.clone().map(SqlValue::text).unwrap_or(SqlValue::Null),
                SqlValue::text(&call.name),
                call.operation.clone().map(SqlValue::text).unwrap_or(SqlValue::Null),
                SqlValue::text(&call.status),
                SqlValue::text(&summary),
                call.detail_ref.clone().map(SqlValue::text).unwrap_or(SqlValue::Null),
            ],
        )?;
        self.append_log(
            &context.session_id,
            "tool_call",
            Some(&context.task_id),
            Some(&context.attempt_id),
            call.step_id.as_deref(),
            serde_json::to_value(call)
                .map_err(|_| CoreError::Storage("tool call encoding failed".into()))?,
        )
    }

    fn row_to_entry(
        &self,
        row: &[SqlValue],
        session_id: &str,
    ) -> Result<SessionLogEntry, CoreError> {
        Ok(SessionLogEntry {
            schema: SESSION_EVENT_SCHEMA.into(),
            session_id: session_id.into(),
            session_cursor: row[0]
                .as_int()
                .ok_or_else(|| CoreError::Storage("bad cursor".into()))?
                as u64,
            event_kind: row[1].as_text().unwrap_or_default().into(),
            occurred_at: row[2].as_int().unwrap_or(1) as u64,
            task_id: row[3].as_text().map(str::to_string),
            attempt_id: row[4].as_text().map(str::to_string),
            step_id: row[5].as_text().map(str::to_string),
            payload: serde_json::from_str(row[6].as_text().unwrap_or("null"))
                .map_err(|_| CoreError::Storage("bad log payload".into()))?,
        })
    }

    /// Pull-based bounded increment. saved_cursor = 0 means nothing received.
    /// The entries and the watermark come from one consistent read.
    pub fn events_after(
        &self,
        requester: &str,
        session_id: &str,
        saved_cursor: u64,
        max_entries: usize,
        authority: &Authority,
    ) -> Result<EventBatch, CoreError> {
        let limit = max_entries.clamp(1, MAX_BATCH_ENTRIES);
        self.read(|| {
            self.authorize_read(requester, session_id, authority)?;
            let rows = self.conn.run(
                "SELECT session_cursor, event_kind, occurred_at, task_id, attempt_id, step_id, payload_json FROM session_log WHERE session_id = ? AND session_cursor > ? ORDER BY session_cursor ASC LIMIT ?",
                &[SqlValue::text(session_id), SqlValue::Int(saved_cursor as i64), SqlValue::Int(limit as i64)],
            ).map_err(CoreError::Storage)?;
            let mut entries = Vec::new();
            for row in rows {
                entries.push(self.row_to_entry(&row, session_id)?);
            }
            validate_increment(&entries, session_id, saved_cursor)
                .map_err(|_| CoreError::InvalidCursor)?;
            let latest_cursor = self.latest_cursor(session_id)?;
            Ok(EventBatch {
                entries,
                latest_cursor,
            })
        })
    }

    fn latest_cursor(&self, session_id: &str) -> Result<u64, CoreError> {
        Ok(self
            .one(
                "SELECT COALESCE(MAX(session_cursor), 0) FROM session_log WHERE session_id = ?",
                &[SqlValue::text(session_id)],
            )?
            .and_then(|row| row[0].as_int())
            .unwrap_or(0) as u64)
    }

    /// Advisory acknowledgement after the replica's atomic local commit.
    /// Never used to drive execution, pruning or delivery safety.
    pub fn ack_cursor(
        &self,
        requester: &str,
        session_id: &str,
        cursor: u64,
        authority: &Authority,
    ) -> Result<(), CoreError> {
        self.write(|| -> Result<(), CoreError> {
            self.authorize_read(requester, session_id, authority)?;
            if cursor > self.latest_cursor(session_id)? {
                return Err(CoreError::InvalidCursor);
            }
            let existing = self
                .one(
                    "SELECT cursor FROM acks WHERE session_id = ? AND peer = ?",
                    &[SqlValue::text(session_id), SqlValue::text(requester)],
                )?
                .and_then(|row| row[0].as_int())
                .unwrap_or(0) as u64;
            if cursor < existing {
                return Err(CoreError::InvalidCursor);
            }
            self.none(
                "INSERT OR REPLACE INTO acks VALUES (?, ?, ?)",
                &[
                    SqlValue::text(session_id),
                    SqlValue::text(requester),
                    SqlValue::Int(cursor as i64),
                ],
            )
        })
    }

    pub fn last_ack(
        &self,
        requester: &str,
        session_id: &str,
        authority: &Authority,
    ) -> Result<u64, CoreError> {
        self.read(|| {
            self.authorize_read(requester, session_id, authority)?;
            Ok(self
                .one(
                    "SELECT cursor FROM acks WHERE session_id = ? AND peer = ?",
                    &[SqlValue::text(session_id), SqlValue::text(requester)],
                )?
                .and_then(|row| row[0].as_int())
                .unwrap_or(0) as u64)
        })
    }

    /// First page of a snapshot. Bounded and resumable: a log larger than one
    /// page never fails, the caller continues with the returned
    /// `next_cursor` until `has_more` is false.
    pub fn get_session_snapshot(
        &self,
        requester: &str,
        session_id: &str,
        authority: &Authority,
    ) -> Result<SnapshotPage, CoreError> {
        self.get_snapshot_page(requester, session_id, 0, SNAPSHOT_PAGE_ENTRIES, authority)
    }

    /// One bounded, resumable snapshot page read from a single consistent
    /// snapshot: Session metadata, Task/Attempt history, the log page and the
    /// watermark all come from the same read transaction.
    pub fn get_snapshot_page(
        &self,
        requester: &str,
        session_id: &str,
        after_cursor: u64,
        max_entries: usize,
        authority: &Authority,
    ) -> Result<SnapshotPage, CoreError> {
        let limit = max_entries.clamp(1, SNAPSHOT_PAGE_ENTRIES);
        self.read(|| {
            let session = self.authorize_read(requester, session_id, authority)?;
            let tasks = self.history(session_id)?;
            let watermark = self.latest_cursor(session_id)?;
            if after_cursor > watermark {
                return Err(CoreError::InvalidCursor);
            }
            let rows = self.conn.run(
                "SELECT session_cursor, event_kind, occurred_at, task_id, attempt_id, step_id, payload_json FROM session_log WHERE session_id = ? AND session_cursor > ? ORDER BY session_cursor ASC LIMIT ?",
                &[SqlValue::text(session_id), SqlValue::Int(after_cursor as i64), SqlValue::Int(limit as i64)],
            ).map_err(CoreError::Storage)?;
            let mut log = Vec::new();
            for row in rows {
                log.push(self.row_to_entry(&row, session_id)?);
            }
            for (index, entry) in log.iter().enumerate() {
                if entry.session_cursor != after_cursor + index as u64 + 1 {
                    return Err(CoreError::InvalidCursor);
                }
            }
            let next_cursor = log.last().map(|entry| entry.session_cursor).unwrap_or(after_cursor);
            let has_more = next_cursor < watermark;
            if !has_more && after_cursor == 0 {
                // A complete single-page snapshot must satisfy the approved
                // contract: contiguous from cursor 1 and watermark equal to the
                // newest included entry.
                validate_snapshot(&log, watermark).map_err(|_| CoreError::InvalidCursor)?;
            }
            Ok(SnapshotPage {
                session,
                tasks,
                log,
                next_cursor,
                snapshot_cursor: watermark,
                has_more,
            })
        })
    }

    fn history(&self, session_id: &str) -> Result<Vec<TaskView>, CoreError> {
        let mut tasks = Vec::new();
        for row in self.conn.run("SELECT task_id, state FROM tasks WHERE session_id = ? ORDER BY created_at, task_id", &[SqlValue::text(session_id)]).map_err(CoreError::Storage)? {
            let task_id = row[0].as_text().unwrap_or_default().to_string();
            let mut attempts = Vec::new();
            for attempt in self.conn.run("SELECT attempt_id, outcome, resumes_attempt_id FROM attempts WHERE task_id = ? ORDER BY started_at, attempt_id", &[SqlValue::text(&task_id)]).map_err(CoreError::Storage)? {
                attempts.push(AttemptView {
                    attempt_id: attempt[0].as_text().unwrap_or_default().into(),
                    outcome: parse_outcome(attempt[1].as_text().unwrap_or_default())?,
                    resumes_attempt_id: attempt[2].as_text().map(str::to_string),
                });
            }
            tasks.push(TaskView { task_id, state: parse_state(row[1].as_text().unwrap_or_default())?, attempts });
        }
        Ok(tasks)
    }

    /// Requester-scoped read-only recovery by original Request ID. Authorization
    /// is re-checked on every call, so a revocation is observed immediately.
    pub fn lookup(
        &self,
        requester: &str,
        request_id: &str,
        authority: &Authority,
    ) -> Result<LookupResult, CoreError> {
        authority.check_member(requester)?;
        self.read(|| {
            let row = self.one(
                "SELECT kind, response_json FROM requests WHERE peer = ? AND request_id = ?",
                &[SqlValue::text(requester), SqlValue::text(request_id)],
            )?;
            let Some(row) = row else {
                return Ok(LookupResult::NotFound);
            };
            let response = row[1].as_text().unwrap_or_default();
            match row[0].as_text() {
                Some("session") => {
                    let record: SessionRecord = serde_json::from_str(response)
                        .map_err(|_| CoreError::Storage("bad stored session".into()))?;
                    authority.check_read(requester, &record.owner, &record.workspace_id)?;
                    Ok(LookupResult::SessionCreated(record))
                }
                Some("task") => {
                    let outcome: TurnOutcome = serde_json::from_str(response)
                        .map_err(|_| CoreError::Storage("bad stored turn".into()))?;
                    let session_id = self
                        .one(
                            "SELECT session_id FROM tasks WHERE task_id = ?",
                            &[SqlValue::text(&outcome.task_id)],
                        )?
                        .and_then(|row| row[0].as_text().map(str::to_string))
                        .ok_or(CoreError::NotFound)?;
                    let session = self.session(&session_id)?;
                    authority.check_read(requester, &session.owner, &session.workspace_id)?;
                    Ok(LookupResult::Task(AgentTaskReceipt {
                        schema: "roverire.agent-receipt.v1".into(),
                        task_id: outcome.task_id.clone(),
                        session_id,
                        request_id: request_id.into(),
                        state: self.task_state(&outcome.task_id)?,
                    }))
                }
                _ => Err(CoreError::Storage("unknown request kind".into())),
            }
        })
    }

    /// Register a detail against a currently authorized, active Attempt.
    /// Identical content can be replayed. A stable address cannot be retargeted.
    pub fn insert_attempt_detail(
        &self,
        requester: &str,
        context: &AttemptContext,
        detail_ref: &str,
        content: &str,
        authority: &Authority,
    ) -> Result<(), CoreError> {
        self.write(|| {
            self.authorize_read(requester, &context.session_id, authority)?;
            if self.attempt_outcome(context)? != AgentAttemptOutcome::Running {
                return Err(CoreError::IngressRejected);
            }
            self.store_detail(&context.session_id, detail_ref, content)
        })
    }

    /// Register a lazy detail for a local host.
    pub fn insert_detail(
        &self,
        session_id: &str,
        detail_ref: &str,
        content: &str,
    ) -> Result<(), CoreError> {
        self.write(|| self.store_detail(session_id, detail_ref, content))
    }

    fn store_detail(
        &self,
        session_id: &str,
        detail_ref: &str,
        content: &str,
    ) -> Result<(), CoreError> {
        if content.len() > MAX_DETAIL_BYTES {
            return Err(CoreError::ProfileRejected);
        }
        let digest = sha256_hex(content.as_bytes());
        if let Some(expected) = detail_ref.strip_prefix("sha256/")
            && expected != digest
        {
            return Err(CoreError::Integrity);
        }
        self.none(
            "INSERT INTO details VALUES (?, ?, ?, ?)
             ON CONFLICT(session_id, detail_ref) DO UPDATE
             SET digest = excluded.digest, content = excluded.content",
            &[
                SqlValue::text(session_id),
                SqlValue::text(detail_ref),
                SqlValue::text(digest),
                SqlValue::text(content),
            ],
        )
    }

    /// Read-only detail fetch: no Task/Attempt/Step, no cursor movement, no
    /// Agent execution. Digest mismatches never surface as verified content.
    pub fn get_detail(
        &self,
        requester: &str,
        session_id: &str,
        detail_ref: &str,
        authority: &Authority,
    ) -> Result<String, CoreError> {
        self.read(|| {
            self.authorize_read(requester, session_id, authority)?;
            let row = self
                .one(
                    "SELECT digest, CASE WHEN length(CAST(content AS BLOB)) <= ? THEN content END
                     FROM details WHERE session_id = ? AND detail_ref = ?",
                    &[
                        SqlValue::Int(MAX_DETAIL_BYTES as i64),
                        SqlValue::text(session_id),
                        SqlValue::text(detail_ref),
                    ],
                )?
                .ok_or(CoreError::NotFound)?;
            let digest = row[0].as_text().ok_or(CoreError::Integrity)?;
            let content = row[1].as_text().ok_or(CoreError::Integrity)?;
            if sha256_hex(content.as_bytes()) != digest
                || detail_ref
                    .strip_prefix("sha256/")
                    .is_some_and(|expected| expected != digest)
            {
                return Err(CoreError::Integrity);
            }
            Ok(content.to_string())
        })
    }

    /// Adopt every Attempt left running by a superseded worker epoch into
    /// outcome_unknown exactly once. State is rechecked in the write transaction.
    fn recover_orphans(&self) -> Result<(), CoreError> {
        let rows = self
            .conn
            .run(
                "SELECT attempt_id, task_id, session_id FROM attempts WHERE outcome = 'running'",
                &[],
            )
            .map_err(CoreError::Storage)?;
        for row in rows {
            self.abandon_attempt(&AttemptContext {
                attempt_id: row[0].as_text().ok_or(CoreError::Integrity)?.into(),
                task_id: row[1].as_text().ok_or(CoreError::Integrity)?.into(),
                session_id: row[2].as_text().ok_or(CoreError::Integrity)?.into(),
                prompt: String::new(),
                attachments: Vec::new(),
            })?;
        }
        Ok(())
    }
}

/// Apply the additive schema and stamp the store version. A pre-hardening
/// store keeps every row. New tables and nullable ingress digests are additive. A store written by a newer version is refused instead of downgraded.
fn migrate(conn: &Connection) -> Result<bool, CoreError> {
    let recorded = conn.user_version().map_err(CoreError::Storage)?;
    if recorded > STORE_SCHEMA_VERSION {
        return Err(CoreError::Storage(format!(
            "store schema version {recorded} is newer than the supported {STORE_SCHEMA_VERSION}"
        )));
    }
    let existing_tables = conn
        .run(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            &[],
        )
        .map_err(CoreError::Storage)?
        .first()
        .and_then(|row| row[0].as_int())
        .unwrap_or(0);
    conn.execute_batch(SCHEMA).map_err(CoreError::Storage)?;
    // Version 1 requests keep their legacy fingerprint until first replay.
    add_column(
        conn,
        "requests",
        "scheme",
        "ALTER TABLE requests ADD COLUMN scheme INTEGER NOT NULL DEFAULT 1",
    )?;
    // Version 2 ingress receipts retain their cursors and have no digest.
    add_column(
        conn,
        "ingress",
        "projection_digest",
        "ALTER TABLE ingress ADD COLUMN projection_digest TEXT",
    )?;
    if recorded < STORE_SCHEMA_VERSION {
        conn.set_user_version(STORE_SCHEMA_VERSION)
            .map_err(CoreError::Storage)?;
    }
    Ok(existing_tables > 0 && recorded < STORE_SCHEMA_VERSION)
}

fn add_column(conn: &Connection, table: &str, column: &str, sql: &str) -> Result<(), CoreError> {
    if !has_column(conn, table, column)? {
        // Another opener may add the column between the check and the ALTER.
        let altered = conn.execute_batch(sql);
        if altered.is_err() && !has_column(conn, table, column)? {
            altered.map_err(CoreError::Storage)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host_rig(tag: &str) -> (std::path::PathBuf, NodeCore, Authority) {
        let dir = std::env::temp_dir().join(format!("rovewire-core-{tag}-{}", new_uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let core = NodeCore::open(dir.join("core.sqlite").to_str().unwrap()).unwrap();
        let mut authority = Authority::new(false, true);
        for member in ["alice", "bob"] {
            authority.add_member(member);
        }
        authority.add_workspace("ws", dir.clone());
        for member in ["alice", "bob"] {
            authority.grant_workspace(member, "ws");
        }
        (dir, core, authority)
    }

    fn bind(core: &NodeCore, authority: &Authority, request: &str, native: &str) -> HostBinding {
        core.host_bind(
            "alice",
            request,
            &format!("binding-{native}"),
            "pi:host",
            "ws",
            native,
            HostBindMode::Continue,
            "profile-digest",
            authority,
        )
        .unwrap()
    }

    fn entry(id: &str, text: &str) -> HostImportEntry {
        HostImportEntry {
            native_entry_id: id.into(),
            kind: "agent_output".into(),
            payload: json!({"text": text}),
        }
    }

    #[test]
    fn uncorrelated_admission_cannot_be_claimed_by_a_new_exchange() {
        let (dir, core, authority) = host_rig("uncorrelated");
        let id = bind(&core, &authority, "bind", "native").session_id;
        let first = core
            .admit_host_turn_with_capacity("alice", "same", &id, "hello", &authority, true)
            .unwrap()
            .unwrap();
        assert!(first.dispatch.is_some());
        // Even an identical peer, ID, Session and prompt do not prove that
        // a pre-existing Native API task came from the interrupted exchange.
        let origin = sha256_hex(b"unrelated exchange");
        assert_eq!(
            core.correlated_host_receipt("alice", "same", &id, &origin, &authority,)
                .unwrap(),
            None
        );
        assert!(matches!(
            core.admit_correlated_host_turn(
                "alice", "same", &id, "hello", None, &origin, &authority, true,
            ),
            Err(CoreError::Conflict)
        ));
        drop(core);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn host_bind_replays_is_unique_and_rejects_other_requesters() {
        let (dir, core, authority) = host_rig("bind");
        let first = bind(&core, &authority, "r1", "native-1");
        assert_eq!(first.mode, HostBindMode::Continue);
        assert_eq!(first.cut_native_entry_id, None);
        assert!(!first.import_complete);
        assert_eq!(bind(&core, &authority, "r1", "native-1"), first);

        // Same request id with a different fingerprint is a conflict.
        assert_eq!(
            core.host_bind(
                "alice",
                "r1",
                "binding-other",
                "pi:host",
                "ws",
                "native-2",
                HostBindMode::Continue,
                "profile-digest",
                &authority,
            ),
            Err(CoreError::Conflict)
        );
        // A second Core Session for the same native identity with a different
        // binding identity conflicts.
        assert_eq!(
            core.host_bind(
                "alice",
                "r2",
                "binding-second",
                "pi:host",
                "ws",
                "native-1",
                HostBindMode::Continue,
                "profile-digest",
                &authority,
            ),
            Err(CoreError::Conflict)
        );
        // Reopening with the same native binding identity and a new request id
        // is the documented idempotent case and returns the retained binding.
        assert_eq!(bind(&core, &authority, "r5", "native-1"), first);
        // A different requester is denied.
        assert_eq!(
            core.host_bind(
                "bob",
                "r3",
                "binding-bob",
                "pi:host",
                "ws",
                "native-1",
                HostBindMode::Continue,
                "profile-digest",
                &authority,
            ),
            Err(CoreError::Forbidden)
        );
        let read = core
            .host_bind(
                "alice",
                "r4",
                "binding-read",
                "pi:host",
                "ws",
                "native-2",
                HostBindMode::Read,
                "profile-digest",
                &authority,
            )
            .unwrap();
        assert_eq!(read.mode, HostBindMode::Read);
        assert_eq!(
            core.host_binding_by_native("pi:host", "native-1")
                .unwrap()
                .unwrap(),
            first
        );
        assert_eq!(
            core.host_binding(&first.session_id).unwrap().unwrap(),
            first
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn host_import_dedups_assigns_contiguous_cursors_and_creates_no_task() {
        let (dir, core, authority) = host_rig("import");
        let binding = bind(&core, &authority, "r1", "native-1");
        let page = [entry("e1", "one"), entry("e2", "two")];
        assert_eq!(
            core.host_import_entries(&binding.session_id, "pi:host", "native-1", &page)
                .unwrap(),
            [1, 2]
        );
        // Redelivery returns the original cursors and appends nothing.
        assert_eq!(
            core.host_import_entries(&binding.session_id, "pi:host", "native-1", &page)
                .unwrap(),
            [1, 2]
        );
        assert_eq!(
            core.host_import_entries(
                &binding.session_id,
                "pi:host",
                "native-1",
                &[entry("e3", "three")]
            )
            .unwrap(),
            [3]
        );
        assert_eq!(
            core.host_watermark("alice", &binding.session_id, &authority)
                .unwrap(),
            3
        );
        let snapshot = core
            .get_session_snapshot("alice", &binding.session_id, &authority)
            .unwrap();
        assert!(snapshot.tasks.is_empty());
        assert_eq!(snapshot.log.len(), 3);
        assert_eq!(
            snapshot
                .log
                .iter()
                .map(|entry| entry.session_cursor)
                .collect::<Vec<_>>(),
            [1, 2, 3]
        );
        assert_eq!(snapshot.log[0].event_kind, "agent_output");
        assert_eq!(snapshot.log[0].payload["text"], json!("one"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_empty_import_cut_accepts_the_first_real_cut() {
        let (dir, core, authority) = host_rig("empty-cut");
        let binding = bind(&core, &authority, "r1", "native-empty");
        core.none(
            "UPDATE host_bindings SET cut_native_entry_id = '' WHERE session_id = ?",
            &[SqlValue::text(&binding.session_id)],
        )
        .unwrap();
        let updated = core
            .host_set_import(&binding.session_id, Some("real-cut"), Some("pos-0"), true)
            .unwrap();
        assert_eq!(updated.cut_native_entry_id.as_deref(), Some("real-cut"));
        assert_eq!(
            core.host_set_import(&binding.session_id, Some("other-cut"), None, true),
            Err(CoreError::Conflict)
        );
        drop(core);
        drop(dir);
    }

    #[test]
    fn host_import_progress_fixes_the_cut_and_survives_reopen() {
        let (dir, core, authority) = host_rig("progress");
        let binding = bind(&core, &authority, "r1", "native-1");
        let first = core
            .host_set_import(&binding.session_id, Some("head-1"), Some("e1"), false)
            .unwrap();
        assert_eq!(first.cut_native_entry_id.as_deref(), Some("head-1"));
        assert_eq!(first.imported_through.as_deref(), Some("e1"));
        assert!(!first.import_complete);
        assert_eq!(
            core.host_set_import(&binding.session_id, Some("head-2"), None, false),
            Err(CoreError::Conflict)
        );
        let progress = core
            .host_set_import(&binding.session_id, Some("head-1"), Some("e2"), false)
            .unwrap();
        assert_eq!(progress.imported_through.as_deref(), Some("e2"));
        core.host_set_import(&binding.session_id, None, None, true)
            .unwrap();
        drop(core);
        let core = NodeCore::open(dir.join("core.sqlite").to_str().unwrap()).unwrap();
        let binding = core.host_binding(&binding.session_id).unwrap().unwrap();
        assert_eq!(binding.cut_native_entry_id.as_deref(), Some("head-1"));
        assert_eq!(binding.imported_through.as_deref(), Some("e2"));
        assert!(binding.import_complete);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reopening_a_version_three_store_keeps_rows_and_cursors() {
        let (dir, core, authority) = host_rig("v3");
        let session = core
            .create_session(
                "alice",
                "create",
                "ws",
                r#"{"schema":"roverire.agent-profile.v1","software":"fixture","permissions":{"workspace_write":false,"network":false,"approval_policy":"never"}}"#,
                &authority,
            )
            .unwrap();
        let turn = core
            .admit_turn("alice", "turn", &session.session_id, "hello", &authority)
            .unwrap();
        core.finish_attempt(
            "alice",
            &turn.dispatch.unwrap(),
            AgentAttemptOutcome::Completed,
            &authority,
        )
        .unwrap();
        let before = core
            .get_session_snapshot("alice", &session.session_id, &authority)
            .unwrap();
        drop(core);
        {
            let conn =
                crate::sqlite::Connection::open(dir.join("core.sqlite").to_str().unwrap()).unwrap();
            conn.execute_batch(
                "DROP TABLE host_bindings;
                 DROP TABLE host_binding_requests;
                 DROP TABLE native_entries;
                 PRAGMA user_version = 3;",
            )
            .unwrap();
        }
        let core = NodeCore::open(dir.join("core.sqlite").to_str().unwrap()).unwrap();
        assert_eq!(core.store_schema_version(), 4);
        let after = core
            .get_session_snapshot("alice", &session.session_id, &authority)
            .unwrap();
        assert_eq!(after, before);
        assert_eq!(after.log.len(), 4);
        let conn =
            crate::sqlite::Connection::open(dir.join("core.sqlite").to_str().unwrap()).unwrap();
        assert_eq!(conn.user_version().unwrap(), 4);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupted_detail_never_reads_as_verified() {
        let dir = std::env::temp_dir().join(format!("rovewire-core-integrity-{}", new_uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let core = NodeCore::open(dir.join("core.sqlite").to_str().unwrap()).unwrap();
        let mut authority = Authority::new(false, true);
        authority.add_member("alice");
        authority.add_workspace("ws", dir.clone());
        authority.grant_workspace("alice", "ws");
        let profile = json!({
            "schema": "roverire.agent-profile.v1",
            "software": "fake",
            "permissions": {"workspace_write": false, "network": false, "approval_policy": "never"}
        });
        let session = core
            .create_session("alice", "r1", "ws", &profile.to_string(), &authority)
            .unwrap()
            .session_id;
        core.insert_detail(&session, "d", "verified bytes").unwrap();
        // Simulate storage corruption behind Core's back.
        core.none(
            "UPDATE details SET content = 'tampered' WHERE session_id = ? AND detail_ref = ?",
            &[SqlValue::text(&session), SqlValue::text("d")],
        )
        .unwrap();
        assert_eq!(
            core.get_detail("alice", &session, "d", &authority),
            Err(CoreError::Integrity)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
