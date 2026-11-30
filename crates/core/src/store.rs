//! Durable Session/Task/Attempt/Step store with a session-scoped contiguous
//! cursor log. All mutating operations persist before dispatch; replay and
//! detail reads never execute anything.

use crate::CoreError;
use crate::authority::Authority;
use crate::host::{AttemptContext, CanonicalEvent, HostAdapter, Projection, ToolCallProjection};
use crate::ids::{new_uuid, now_seconds, sha256_hex};
use crate::sqlite::{Connection, SqlValue};
use rovewire_protocol::session::{
    AgentAttemptOutcome, AgentTaskState, MAX_BATCH_ENTRIES, SESSION_EVENT_SCHEMA, SessionLogEntry,
    validate_increment, validate_snapshot,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::RefCell;

const MAX_DETAIL_BYTES: usize = 1024 * 1024;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS requests(
    peer TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL,
    response_json TEXT NOT NULL,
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

#[derive(Clone, Debug, PartialEq)]
pub struct SessionSnapshot {
    pub session: SessionRecord,
    pub tasks: Vec<TaskView>,
    pub log: Vec<SessionLogEntry>,
    pub snapshot_cursor: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LookupResult {
    SessionCreated(SessionRecord),
    Task(AgentTaskReceipt),
    NotFound,
}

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

pub struct NodeCore {
    conn: Connection,
    epoch: String,
}

impl NodeCore {
    /// Open the store, mint a new worker epoch and adopt orphaned active
    /// attempts exactly once into outcome_unknown. Nothing is retried.
    pub fn open(path: &str) -> Result<Self, CoreError> {
        let conn = Connection::open(path).map_err(CoreError::Storage)?;
        conn.execute_batch(SCHEMA).map_err(CoreError::Storage)?;
        let core = Self {
            conn,
            epoch: new_uuid(),
        };
        core.recover_orphans()?;
        Ok(core)
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    fn one(&self, sql: &str, params: &[SqlValue]) -> Result<Option<Vec<SqlValue>>, CoreError> {
        let mut rows = self.conn.run(sql, params).map_err(CoreError::Storage)?;
        Ok(rows.pop())
    }

    fn none(&self, sql: &str, params: &[SqlValue]) -> Result<(), CoreError> {
        self.conn.run(sql, params).map_err(CoreError::Storage)?;
        Ok(())
    }

    fn append_log(
        &self,
        session_id: &str,
        kind: &str,
        task_id: Option<&str>,
        attempt_id: Option<&str>,
        step_id: Option<&str>,
        payload: Value,
    ) -> Result<u64, CoreError> {
        let cursor =
            self.one(
                "SELECT COALESCE(MAX(session_cursor), 0) + 1 FROM session_log WHERE session_id = ?",
                &[SqlValue::text(session_id)],
            )?
            .and_then(|row| row[0].as_int())
            .ok_or_else(|| CoreError::Storage("cursor query failed".into()))? as u64;
        self.none(
            "INSERT INTO session_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlValue::text(session_id),
                SqlValue::Int(cursor as i64),
                SqlValue::text(kind),
                SqlValue::Int(now_seconds() as i64),
                task_id.map(SqlValue::text).unwrap_or(SqlValue::Null),
                attempt_id.map(SqlValue::text).unwrap_or(SqlValue::Null),
                step_id.map(SqlValue::text).unwrap_or(SqlValue::Null),
                SqlValue::text(payload.to_string()),
            ],
        )?;
        Ok(cursor)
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

    fn authorize_session(
        &self,
        requester: &str,
        session_id: &str,
    ) -> Result<SessionRecord, CoreError> {
        let session = self.session(session_id)?;
        if session.owner != requester {
            // Fail closed without revealing the session to other requesters.
            return Err(CoreError::Forbidden);
        }
        Ok(session)
    }

    fn idempotent<T: for<'de> Deserialize<'de>>(
        &self,
        requester: &str,
        request_id: &str,
        fingerprint: &str,
    ) -> Result<Option<T>, CoreError> {
        let row = self.one(
            "SELECT fingerprint, response_json FROM requests WHERE peer = ? AND request_id = ?",
            &[SqlValue::text(requester), SqlValue::text(request_id)],
        )?;
        match row {
            None => Ok(None),
            Some(row) => {
                if row[0].as_text() != Some(fingerprint) {
                    return Err(CoreError::Conflict);
                }
                let value = serde_json::from_str(row[1].as_text().unwrap_or_default())
                    .map_err(|_| CoreError::Storage("stored response is invalid".into()))?;
                Ok(Some(value))
            }
        }
    }

    fn record_request(
        &self,
        requester: &str,
        request_id: &str,
        fingerprint: &str,
        kind: &str,
        response: &impl Serialize,
    ) -> Result<(), CoreError> {
        self.none(
            "INSERT INTO requests VALUES (?, ?, ?, ?, ?)",
            &[
                SqlValue::text(requester),
                SqlValue::text(request_id),
                SqlValue::text(fingerprint),
                SqlValue::text(kind),
                SqlValue::text(
                    serde_json::to_string(response)
                        .map_err(|_| CoreError::Storage("response encoding failed".into()))?,
                ),
            ],
        )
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
        let fingerprint =
            sha256_hex(format!("create_session|{workspace_id}|{profile_json}").as_bytes());
        if let Some(record) =
            self.idempotent::<SessionRecord>(requester, request_id, &fingerprint)?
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
        self.none("BEGIN IMMEDIATE", &[])?;
        let result = (|| {
            self.none(
                "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0)",
                &[
                    SqlValue::text(&record.session_id),
                    SqlValue::text(requester),
                    SqlValue::text(workspace_id),
                    SqlValue::text(profile_json),
                    SqlValue::text(&record.profile_digest),
                    SqlValue::Int(record.created_at as i64),
                ],
            )?;
            self.record_request(requester, request_id, &fingerprint, "session", &record)?;
            Ok(())
        })();
        match result {
            Ok(()) => {
                self.none("COMMIT", &[])?;
                Ok(record)
            }
            Err(error) => {
                let _ = self.none("ROLLBACK", &[]);
                Err(error)
            }
        }
    }

    /// Submit one instruction. Idle admission creates exactly one Task and one
    /// Attempt; a busy Session records a queued Task with no Attempt and no
    /// execution (steer/queue scheduling is out of R1-A scope).
    pub fn submit_turn(
        &self,
        requester: &str,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        host: &mut dyn HostAdapter,
    ) -> Result<TurnOutcome, CoreError> {
        let session = self.authorize_session(requester, session_id)?;
        let fingerprint = sha256_hex(format!("submit_turn|{session_id}|{prompt}").as_bytes());
        if let Some(outcome) =
            self.idempotent::<TurnOutcome>(requester, request_id, &fingerprint)?
        {
            let state = self.task_state(&outcome.task_id)?;
            return Ok(TurnOutcome { state, ..outcome });
        }
        let task_id = new_uuid();
        let queued = session.busy;
        let attempt_id = if queued { None } else { Some(new_uuid()) };
        let outcome = TurnOutcome {
            task_id: task_id.clone(),
            attempt_id: attempt_id.clone(),
            state: if queued {
                AgentTaskState::Queued
            } else {
                AgentTaskState::Running
            },
        };
        self.none("BEGIN IMMEDIATE", &[])?;
        let accepted = (|| {
            self.none(
                "INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)",
                &[
                    SqlValue::text(&task_id),
                    SqlValue::text(session_id),
                    SqlValue::text(requester),
                    SqlValue::text(request_id),
                    SqlValue::text(prompt),
                    SqlValue::text(state_name(outcome.state)),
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
            self.record_request(requester, request_id, &fingerprint, "task", &outcome)?;
            Ok(())
        })();
        if let Err(error) = accepted {
            let _ = self.none("ROLLBACK", &[]);
            return Err(error);
        }
        self.none("COMMIT", &[])?;
        let Some(attempt) = attempt_id else {
            return Ok(outcome);
        };

        let context = AttemptContext {
            session_id: session_id.into(),
            task_id: task_id.clone(),
            attempt_id: attempt.clone(),
            prompt: prompt.into(),
        };
        let projection_error: RefCell<Option<CoreError>> = RefCell::new(None);
        let run_result = {
            let mut sink = |projected: Result<Projection, CoreError>| {
                if projection_error.borrow().is_some() {
                    return;
                }
                let result =
                    projected.and_then(|projection| self.apply_projection(&context, projection));
                if let Err(error) = result {
                    *projection_error.borrow_mut() = Some(error);
                }
            };
            host.run(&context, &mut sink)
        };
        let failure = projection_error.into_inner().or(run_result.err());
        match failure {
            None => {
                self.finalize(&task_id, &attempt, AgentAttemptOutcome::Completed)?;
                Ok(TurnOutcome {
                    state: AgentTaskState::Completed,
                    ..outcome
                })
            }
            Some(error) => {
                self.finalize(&task_id, &attempt, AgentAttemptOutcome::Failed)?;
                Err(error)
            }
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

    fn finalize(
        &self,
        task_id: &str,
        attempt_id: &str,
        outcome: AgentAttemptOutcome,
    ) -> Result<(), CoreError> {
        let (outcome_name, state) = match outcome {
            AgentAttemptOutcome::Completed => ("completed", AgentTaskState::Completed),
            AgentAttemptOutcome::Failed => ("failed", AgentTaskState::Failed),
            AgentAttemptOutcome::Cancelled => ("cancelled", AgentTaskState::Cancelled),
            AgentAttemptOutcome::OutcomeUnknown => {
                ("outcome_unknown", AgentTaskState::OutcomeUnknown)
            }
            AgentAttemptOutcome::Running => {
                return Err(CoreError::Storage("cannot finalize as running".into()));
            }
        };
        let session_id = self
            .one(
                "SELECT session_id FROM attempts WHERE attempt_id = ?",
                &[SqlValue::text(attempt_id)],
            )?
            .and_then(|row| row[0].as_text().map(str::to_string))
            .ok_or(CoreError::NotFound)?;
        self.none("BEGIN IMMEDIATE", &[])?;
        let result = (|| {
            self.none(
                "UPDATE attempts SET outcome = ?, ended_at = ? WHERE attempt_id = ?",
                &[
                    SqlValue::text(outcome_name),
                    SqlValue::Int(now_seconds() as i64),
                    SqlValue::text(attempt_id),
                ],
            )?;
            self.none(
                "UPDATE tasks SET state = ? WHERE task_id = ?",
                &[SqlValue::text(state_name(state)), SqlValue::text(task_id)],
            )?;
            self.none(
                "UPDATE sessions SET busy = 0 WHERE session_id = ?",
                &[SqlValue::text(&session_id)],
            )?;
            self.append_log(
                &session_id,
                "attempt_state",
                Some(task_id),
                Some(attempt_id),
                None,
                json!({"outcome": outcome_name}),
            )?;
            self.append_log(
                &session_id,
                "task_state",
                Some(task_id),
                Some(attempt_id),
                None,
                json!({"state": state_name(state)}),
            )?;
            Ok(())
        })();
        match result {
            Ok(()) => self.none("COMMIT", &[]),
            Err(error) => {
                let _ = self.none("ROLLBACK", &[]);
                Err(error)
            }
        }
    }

    fn apply_projection(
        &self,
        context: &AttemptContext,
        projection: Projection,
    ) -> Result<(), CoreError> {
        let task = Some(context.task_id.as_str());
        let attempt = Some(context.attempt_id.as_str());
        match projection {
            Projection::HostOnly => Ok(()),
            Projection::OptionalHost(envelope) => self
                .append_log(
                    &context.session_id,
                    "host.event",
                    task,
                    attempt,
                    None,
                    serde_json::to_value(envelope)
                        .map_err(|_| CoreError::Storage("envelope encoding failed".into()))?,
                )
                .map(drop),
            Projection::Canonical(event) => {
                match event {
                    CanonicalEvent::Reasoning { text } => self
                        .append_log(
                            &context.session_id,
                            "reasoning_text",
                            task,
                            attempt,
                            None,
                            json!({"text": text}),
                        )
                        .map(drop),
                    CanonicalEvent::Output { text } => self
                        .append_log(
                            &context.session_id,
                            "agent_output",
                            task,
                            attempt,
                            None,
                            json!({"text": text}),
                        )
                        .map(drop),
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
                        .map(drop)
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
                        .map(drop)
                    }
                    CanonicalEvent::ToolCall(call) => self.record_tool_call(context, &call),
                    CanonicalEvent::ArtifactRef { name, detail_ref } => self
                        .append_log(
                            &context.session_id,
                            "artifact_ref",
                            task,
                            attempt,
                            None,
                            json!({"name": name, "detail_ref": detail_ref}),
                        )
                        .map(drop),
                }
            }
        }
    }

    fn record_tool_call(
        &self,
        context: &AttemptContext,
        call: &ToolCallProjection,
    ) -> Result<(), CoreError> {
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
        .map(drop)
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
    pub fn events_after(
        &self,
        requester: &str,
        session_id: &str,
        saved_cursor: u64,
        max_entries: usize,
    ) -> Result<EventBatch, CoreError> {
        self.authorize_session(requester, session_id)?;
        let limit = max_entries.clamp(1, MAX_BATCH_ENTRIES);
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
    ) -> Result<(), CoreError> {
        self.authorize_session(requester, session_id)?;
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
    }

    pub fn last_ack(&self, requester: &str, session_id: &str) -> Result<u64, CoreError> {
        Ok(self
            .one(
                "SELECT cursor FROM acks WHERE session_id = ? AND peer = ?",
                &[SqlValue::text(session_id), SqlValue::text(requester)],
            )?
            .and_then(|row| row[0].as_int())
            .unwrap_or(0) as u64)
    }

    /// One consistent read covering Session metadata, Task/Attempt history,
    /// the retained log prefix and its watermark.
    pub fn get_session_snapshot(
        &self,
        requester: &str,
        session_id: &str,
    ) -> Result<SessionSnapshot, CoreError> {
        let session = self.authorize_session(requester, session_id)?;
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
        let batch = self.events_after(requester, session_id, 0, MAX_BATCH_ENTRIES)?;
        // R1-A keeps full logs; snapshots beyond the batch cap are a later
        // pruning concern. Fail closed instead of shipping a torn prefix.
        if batch.entries.len() == MAX_BATCH_ENTRIES
            && batch.latest_cursor > MAX_BATCH_ENTRIES as u64
        {
            return Err(CoreError::Storage(
                "snapshot exceeds the R1-A log limit".into(),
            ));
        }
        let snapshot_cursor = batch.latest_cursor;
        validate_snapshot(&batch.entries, snapshot_cursor).map_err(|_| CoreError::InvalidCursor)?;
        Ok(SessionSnapshot {
            session,
            tasks,
            log: batch.entries,
            snapshot_cursor,
        })
    }

    /// Requester-scoped read-only recovery by original Request ID.
    pub fn lookup(&self, requester: &str, request_id: &str) -> Result<LookupResult, CoreError> {
        let row = self.one(
            "SELECT kind, response_json FROM requests WHERE peer = ? AND request_id = ?",
            &[SqlValue::text(requester), SqlValue::text(request_id)],
        )?;
        let Some(row) = row else {
            return Ok(LookupResult::NotFound);
        };
        let response = row[1].as_text().unwrap_or_default();
        match row[0].as_text() {
            Some("session") => Ok(LookupResult::SessionCreated(
                serde_json::from_str(response)
                    .map_err(|_| CoreError::Storage("bad stored session".into()))?,
            )),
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
    }

    /// Register a lazy detail payload (executor side). Digest is computed at
    /// registration and re-verified on every read.
    pub fn insert_detail(
        &self,
        session_id: &str,
        detail_ref: &str,
        content: &str,
    ) -> Result<(), CoreError> {
        if content.len() > MAX_DETAIL_BYTES {
            return Err(CoreError::ProfileRejected);
        }
        self.none(
            "INSERT OR REPLACE INTO details VALUES (?, ?, ?, ?)",
            &[
                SqlValue::text(session_id),
                SqlValue::text(detail_ref),
                SqlValue::text(sha256_hex(content.as_bytes())),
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
    ) -> Result<String, CoreError> {
        self.authorize_session(requester, session_id)?;
        let row = self
            .one(
                "SELECT digest, content FROM details WHERE session_id = ? AND detail_ref = ?",
                &[SqlValue::text(session_id), SqlValue::text(detail_ref)],
            )?
            .ok_or(CoreError::NotFound)?;
        let digest = row[0].as_text().unwrap_or_default();
        let content = row[1].as_text().unwrap_or_default();
        if sha256_hex(content.as_bytes()) != digest {
            return Err(CoreError::Integrity);
        }
        Ok(content.into())
    }

    fn recover_orphans(&self) -> Result<(), CoreError> {
        let rows = self
            .conn
            .run(
                "SELECT attempt_id, task_id, session_id FROM attempts WHERE outcome = 'running'",
                &[],
            )
            .map_err(CoreError::Storage)?;
        for row in rows {
            let attempt_id = row[0].as_text().unwrap_or_default().to_string();
            let task_id = row[1].as_text().unwrap_or_default().to_string();
            let session_id = row[2].as_text().unwrap_or_default().to_string();
            self.none("BEGIN IMMEDIATE", &[])?;
            let result = (|| {
                self.none("UPDATE attempts SET outcome = 'outcome_unknown', ended_at = ? WHERE attempt_id = ?",
                    &[SqlValue::Int(now_seconds() as i64), SqlValue::text(&attempt_id)])?;
                self.none(
                    "UPDATE tasks SET state = 'outcome_unknown' WHERE task_id = ?",
                    &[SqlValue::text(&task_id)],
                )?;
                self.none(
                    "UPDATE sessions SET busy = 0 WHERE session_id = ?",
                    &[SqlValue::text(&session_id)],
                )?;
                self.append_log(
                    &session_id,
                    "attempt_state",
                    Some(&task_id),
                    Some(&attempt_id),
                    None,
                    json!({"outcome": "outcome_unknown"}),
                )?;
                self.append_log(
                    &session_id,
                    "task_state",
                    Some(&task_id),
                    Some(&attempt_id),
                    None,
                    json!({"state": "outcome_unknown"}),
                )?;
                Ok(())
            })();
            match result {
                Ok(()) => self.none("COMMIT", &[])?,
                Err(error) => {
                    let _ = self.none("ROLLBACK", &[]);
                    return Err(error);
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
            core.get_detail("alice", &session, "d"),
            Err(CoreError::Integrity)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
