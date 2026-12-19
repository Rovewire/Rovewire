use super::*;
use rovewire_protocol::session::MAX_BATCH_ENTRIES;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{collections::BTreeMap, sync::MutexGuard, time::Duration};

const SCHEMA: &str = "
CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY NOT NULL,
    metadata TEXT,
    busy INTEGER NOT NULL DEFAULT 0,
    cursor INTEGER NOT NULL DEFAULT 0,
    ack_pending INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE log_entries (
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    cursor INTEGER NOT NULL,
    entry TEXT NOT NULL,
    PRIMARY KEY (session_id, cursor)
);
CREATE TABLE tasks (
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    task_id TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (session_id, task_id)
);
CREATE TABLE attempts (
    session_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    resumes_attempt_id TEXT,
    PRIMARY KEY (session_id, attempt_id),
    FOREIGN KEY (session_id, task_id) REFERENCES tasks(session_id, task_id) ON DELETE CASCADE
);
CREATE INDEX attempts_by_outcome ON attempts (session_id, outcome);
CREATE TABLE details (
    session_id TEXT NOT NULL,
    detail_ref TEXT NOT NULL,
    digest TEXT NOT NULL,
    content BLOB NOT NULL,
    PRIMARY KEY (session_id, detail_ref, digest)
);
CREATE TABLE bindings (
    executor_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    submission_digest TEXT NOT NULL,
    session_id TEXT,
    task_id TEXT,
    attempt_id TEXT,
    state TEXT NOT NULL,
    PRIMARY KEY (executor_id, request_id)
);
PRAGMA user_version = 1;
";

pub(super) fn open(path: &Path) -> Result<Connection> {
    let mut conn = Connection::open(path)?;
    conn.busy_timeout(Duration::ZERO)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.pragma_update(None, "foreign_keys", true)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match tx.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))? {
        0 => tx.execute_batch(SCHEMA)?,
        CONTRACT_VERSION => {}
        _ => {
            return Err(ReplicaError::Invalid(
                "unsupported replica database version",
            ));
        }
    }
    tx.commit()?;
    Ok(conn)
}

pub(super) fn limit(max: usize) -> usize {
    max.clamp(1, MAX_BATCH_ENTRIES)
}

pub(super) fn sqlite_cursor(cursor: u64) -> Result<i64> {
    i64::try_from(cursor).map_err(|_| ReplicaError::Invalid("cursor exceeds SQLite range"))
}

pub(super) fn sqlite_cursor_value(cursor: i64) -> Result<u64> {
    u64::try_from(cursor).map_err(|_| ReplicaError::Invalid("negative cursor in replica database"))
}

pub(super) fn validate_session_id(session_id: &str) -> Result<()> {
    if session_id.is_empty() {
        return Err(ReplicaError::Invalid("empty session ID"));
    }
    Ok(())
}

pub(super) fn validate_metadata(session_id: &str, metadata: &SessionMetadata) -> Result<()> {
    validate_session_id(session_id)?;
    if metadata.schema != SESSION_SCHEMA || metadata.session_id != session_id {
        return Err(ReplicaError::Invalid("session metadata schema or identity"));
    }
    Ok(())
}

pub(super) fn ensure_session(conn: &Connection, session_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO sessions (session_id) VALUES (?) ON CONFLICT DO NOTHING",
        [session_id],
    )?;
    Ok(())
}

pub(super) fn progress(conn: &Connection, session_id: &str) -> Result<(u64, bool)> {
    let row: Option<(i64, bool)> = conn
        .query_row(
            "SELECT cursor, ack_pending FROM sessions WHERE session_id = ?",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (cursor, ack_pending) = row.unwrap_or_default();
    Ok((sqlite_cursor_value(cursor)?, ack_pending))
}

pub(super) fn update_progress(conn: &Connection, session_id: &str, cursor: u64) -> Result<()> {
    stage_progress(conn, session_id, cursor, cursor != 0)
}

/// Advance the confirmed cursor with an explicit acknowledgement state. A
/// multi-page snapshot install keeps `ack_pending` clear until its last page
/// so an intermediate prefix is never acknowledged as a complete replica.
pub(super) fn stage_progress(
    conn: &Connection,
    session_id: &str,
    cursor: u64,
    ack_pending: bool,
) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET cursor = ?, ack_pending = ? WHERE session_id = ?",
        params![sqlite_cursor(cursor)?, ack_pending, session_id],
    )?;
    Ok(())
}

pub(super) fn encode(value: &impl Serialize) -> Result<String> {
    Ok(serde_json::to_string(value)?)
}

fn decode<T: DeserializeOwned>(value: String) -> Result<T> {
    Ok(serde_json::from_str(&value)?)
}

pub(super) fn insert_entry(conn: &Connection, entry: &SessionLogEntry) -> Result<()> {
    conn.execute(
        "INSERT INTO log_entries VALUES (?, ?, ?)",
        params![
            entry.session_id,
            sqlite_cursor(entry.session_cursor)?,
            encode(entry)?
        ],
    )?;
    Ok(())
}

pub(super) fn matches_entry(conn: &Connection, entry: &SessionLogEntry) -> Result<bool> {
    let stored: Option<String> = conn
        .query_row(
            "SELECT entry FROM log_entries WHERE session_id = ? AND cursor = ?",
            params![entry.session_id, sqlite_cursor(entry.session_cursor)?],
            |row| row.get(0),
        )
        .optional()?;
    Ok(stored.map(decode::<SessionLogEntry>).transpose()?.as_ref() == Some(entry))
}

fn write_task(
    conn: &Connection,
    session_id: &str,
    task_id: &str,
    state: AgentTaskState,
    insert_only: bool,
) -> Result<()> {
    let sql = if insert_only {
        "INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
    } else {
        "INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET state = excluded.state"
    };
    conn.execute(sql, params![session_id, task_id, encode(&state)?])?;
    Ok(())
}

fn write_attempt(
    conn: &Connection,
    session_id: &str,
    task_id: &str,
    attempt: &AttemptView,
) -> Result<()> {
    let changed = conn.execute(
        "INSERT INTO attempts VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET outcome = excluded.outcome,
             resumes_attempt_id = COALESCE(excluded.resumes_attempt_id, attempts.resumes_attempt_id)
         WHERE attempts.task_id = excluded.task_id
           AND (attempts.resumes_attempt_id IS NULL OR excluded.resumes_attempt_id IS NULL
                OR attempts.resumes_attempt_id = excluded.resumes_attempt_id)",
        params![
            session_id,
            task_id,
            attempt.attempt_id,
            encode(&attempt.outcome)?,
            attempt.resumes_attempt_id
        ],
    )?;
    if changed != 1 {
        return Err(ReplicaError::Invalid("attempt identity changed"));
    }
    Ok(())
}

pub(super) fn refresh_busy(conn: &Connection, session_id: &str) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET busy = EXISTS (
             SELECT 1 FROM attempts WHERE session_id = ?1 AND outcome = ?2
         ) WHERE session_id = ?1",
        params![session_id, encode(&AgentAttemptOutcome::Running)?],
    )?;
    Ok(())
}

#[derive(Deserialize)]
struct TaskPayload {
    state: AgentTaskState,
}

#[derive(Deserialize)]
struct AttemptPayload {
    outcome: AgentAttemptOutcome,
    resumes_attempt_id: Option<String>,
}

pub(super) fn validate_payload(entry: &SessionLogEntry) -> Result<()> {
    match entry.event_kind.as_str() {
        "user_input" | "reasoning_text" | "agent_output" => {
            if !entry.payload["text"].is_string() {
                return Err(ReplicaError::Invalid("missing event text"));
            }
            if entry.event_kind == "user_input" && entry.attempt_id.is_some() {
                required_id(entry.task_id.as_deref())?;
                required_id(entry.attempt_id.as_deref())?;
            }
        }
        "task_state" => {
            required_id(entry.task_id.as_deref())?;
            parse_payload::<TaskPayload>(&entry.payload)?;
        }
        "attempt_state" => {
            required_id(entry.task_id.as_deref())?;
            required_id(entry.attempt_id.as_deref())?;
            parse_payload::<AttemptPayload>(&entry.payload)?;
        }
        "tool_call" => {
            ToolCall::from_entry(entry)?;
        }
        "step_state" | "artifact_ref" | "host.event" => {
            if !entry.payload.is_object() {
                return Err(ReplicaError::Invalid("event payload must be an object"));
            }
        }
        _ => return Err(ReplicaError::Invalid("unknown session event kind")),
    }
    Ok(())
}

fn parse_payload<T: DeserializeOwned>(value: &Value) -> Result<T> {
    T::deserialize(value).map_err(|_| ReplicaError::Invalid("malformed event payload"))
}

pub(super) fn required_id(id: Option<&str>) -> Result<&str> {
    id.filter(|id| !id.is_empty())
        .ok_or(ReplicaError::Invalid("missing state event identity"))
}

pub(super) fn project(conn: &Connection, entry: &SessionLogEntry) -> Result<()> {
    let session_id = entry.session_id.as_str();
    match entry.event_kind.as_str() {
        "user_input" => {
            let Some(task_id) = entry.task_id.as_deref() else {
                return Ok(());
            };
            let state = if entry.attempt_id.is_some() {
                AgentTaskState::Running
            } else {
                AgentTaskState::Accepted
            };
            write_task(conn, session_id, task_id, state, true)?;
            if let Some(attempt_id) = &entry.attempt_id {
                write_attempt(
                    conn,
                    session_id,
                    task_id,
                    &AttemptView {
                        attempt_id: attempt_id.clone(),
                        outcome: AgentAttemptOutcome::Running,
                        resumes_attempt_id: None,
                    },
                )?;
            }
        }
        "task_state" => {
            let task_id = required_id(entry.task_id.as_deref())?;
            let payload: TaskPayload = parse_payload(&entry.payload)?;
            write_task(conn, session_id, task_id, payload.state, false)?;
        }
        "attempt_state" => {
            let task_id = required_id(entry.task_id.as_deref())?;
            let attempt_id = required_id(entry.attempt_id.as_deref())?;
            let payload: AttemptPayload = parse_payload(&entry.payload)?;
            write_task(conn, session_id, task_id, AgentTaskState::Accepted, true)?;
            if payload.outcome == AgentAttemptOutcome::Running {
                conn.execute(
                    "UPDATE tasks SET state = ? WHERE session_id = ? AND task_id = ?
                     AND state IN (?, ?)",
                    params![
                        encode(&AgentTaskState::Running)?,
                        session_id,
                        task_id,
                        encode(&AgentTaskState::Accepted)?,
                        encode(&AgentTaskState::Queued)?,
                    ],
                )?;
            }
            write_attempt(
                conn,
                session_id,
                task_id,
                &AttemptView {
                    attempt_id: attempt_id.into(),
                    outcome: payload.outcome,
                    resumes_attempt_id: payload.resumes_attempt_id,
                },
            )?;
        }
        _ => {}
    }
    Ok(())
}

/// Install the first page of a snapshot page sequence. It replaces whatever
/// prefix the replica already held for this Session; later pages only append.
pub(super) fn install_snapshot_head(conn: &Connection, page: &SnapshotPage) -> Result<()> {
    let session_id = page.session.session_id.as_str();
    ensure_session(conn, session_id)?;
    conn.execute("DELETE FROM log_entries WHERE session_id = ?", [session_id])?;
    conn.execute("DELETE FROM tasks WHERE session_id = ?", [session_id])?;
    conn.execute(
        "UPDATE sessions SET metadata = ? WHERE session_id = ?",
        params![encode(&page.session)?, session_id],
    )?;
    write_page(conn, page)
}

/// Install one continuation page. Task/Attempt history is repeated on every
/// page, so the upserts converge instead of duplicating rows.
pub(super) fn install_snapshot_tail(conn: &Connection, page: &SnapshotPage) -> Result<()> {
    write_page(conn, page)
}

fn write_page(conn: &Connection, page: &SnapshotPage) -> Result<()> {
    let session_id = page.session.session_id.as_str();
    for task in &page.tasks {
        write_task(conn, session_id, &task.task_id, task.state, true)?;
        for attempt in &task.attempts {
            write_attempt(conn, session_id, &task.task_id, attempt)?;
        }
    }
    for entry in &page.log {
        insert_entry(conn, entry)?;
    }
    // Busy is derived from the projected attempts, exactly as on the
    // incremental path, so a page and a batch never disagree.
    refresh_busy(conn, session_id)?;
    stage_progress(
        conn,
        session_id,
        page.next_cursor,
        !page.has_more && page.next_cursor != 0,
    )?;
    Ok(())
}

fn read_tasks(conn: &Connection, session_id: &str) -> Result<Vec<TaskView>> {
    let mut query =
        conn.prepare("SELECT task_id, state FROM tasks WHERE session_id = ? ORDER BY task_id")?;
    let mut rows = query.query([session_id])?;
    let mut tasks = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let task_id: String = row.get(0)?;
        tasks.insert(
            task_id.clone(),
            TaskView {
                task_id,
                state: decode(row.get(1)?)?,
                attempts: Vec::new(),
            },
        );
    }
    let mut query = conn.prepare(
        "SELECT task_id, attempt_id, outcome, resumes_attempt_id FROM attempts
         WHERE session_id = ? ORDER BY attempt_id",
    )?;
    let mut rows = query.query([session_id])?;
    while let Some(row) = rows.next()? {
        let task_id: String = row.get(0)?;
        let task = tasks
            .get_mut(&task_id)
            .ok_or(ReplicaError::Invalid("orphaned attempt view"))?;
        task.attempts.push(AttemptView {
            attempt_id: row.get(1)?,
            outcome: decode(row.get(2)?)?,
            resumes_attempt_id: row.get(3)?,
        });
    }
    Ok(tasks.into_values().collect())
}

impl Replica {
    pub(super) fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn.try_lock().map_err(|err| match err {
            std::sync::TryLockError::WouldBlock => ReplicaError::Busy,
            std::sync::TryLockError::Poisoned(_) => {
                ReplicaError::Invalid("replica store lock poisoned")
            }
        })
    }

    /// Save metadata returned by create or lookup. Repeated receipts leave
    /// the current busy flag and confirmed cursor intact.
    pub fn remember_session(&self, metadata: &SessionMetadata) -> Result<()> {
        validate_metadata(&metadata.session_id, metadata)?;
        let conn = self.db()?;
        conn.execute(
            "INSERT INTO sessions (session_id, metadata, busy) VALUES (?, ?, ?)
             ON CONFLICT DO UPDATE SET metadata = excluded.metadata
             WHERE sessions.metadata IS NULL",
            params![metadata.session_id, encode(metadata)?, metadata.busy],
        )?;
        Ok(())
    }

    pub fn confirmed_cursor(&self, session_id: &str) -> Result<u64> {
        Ok(progress(&*self.db()?, session_id)?.0)
    }

    pub fn session(&self, session_id: &str) -> Result<Option<SessionView>> {
        let mut conn = self.db()?;
        let tx = conn.transaction()?;
        let row: Option<(Option<String>, bool, i64)> = tx
            .query_row(
                "SELECT metadata, busy, cursor FROM sessions WHERE session_id = ?",
                [session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((metadata, busy, confirmed_cursor)) = row else {
            return Ok(None);
        };
        let confirmed_cursor = sqlite_cursor_value(confirmed_cursor)?;
        let mut metadata: Option<SessionMetadata> = metadata.map(decode).transpose()?;
        if let Some(metadata) = &mut metadata {
            metadata.busy = busy;
        }
        let tasks = read_tasks(&tx, session_id)?;
        tx.commit()?;
        Ok(Some(SessionView {
            metadata,
            confirmed_cursor,
            tasks,
        }))
    }

    pub fn sessions(&self) -> Result<Vec<String>> {
        let conn = self.db()?;
        let mut query = conn.prepare("SELECT session_id FROM sessions ORDER BY session_id")?;
        Ok(query
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Browse one page of saved history without network access.
    pub fn log_after(
        &self,
        session_id: &str,
        after: u64,
        max: usize,
    ) -> Result<Vec<SessionLogEntry>> {
        let conn = self.db()?;
        let mut query = conn.prepare(
            "SELECT entry FROM log_entries WHERE session_id = ? AND cursor > ?
             ORDER BY cursor LIMIT ?",
        )?;
        let mut rows = query.query(params![
            session_id,
            sqlite_cursor(after)?,
            limit(max) as i64
        ])?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next()? {
            entries.push(decode(row.get(0)?)?);
        }
        Ok(entries)
    }
}
