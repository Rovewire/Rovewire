use super::*;
use rusqlite::{OptionalExtension, TransactionBehavior, params};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct BindingKey {
    pub executor_id: String,
    pub request_id: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BindingState {
    Pending,
    Running,
    CancellationPending,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct RecoveryBinding {
    pub key: BindingKey,
    pub submission_digest: String,
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    pub attempt_id: Option<String>,
    pub state: BindingState,
}

struct BindingRow {
    submission_digest: String,
    session_id: Option<String>,
    task_id: Option<String>,
    attempt_id: Option<String>,
    state: String,
}

fn validate_key(key: &BindingKey) -> Result<()> {
    if key.executor_id.is_empty() || key.request_id.is_empty() {
        return Err(ReplicaError::Invalid("empty executor or Request ID"));
    }
    Ok(())
}

fn load(conn: &Connection, key: &BindingKey) -> Result<BindingRow> {
    conn.query_row(
        "SELECT submission_digest, session_id, task_id, attempt_id, state FROM bindings
         WHERE executor_id = ? AND request_id = ?",
        params![key.executor_id, key.request_id],
        |row| {
            Ok(BindingRow {
                submission_digest: row.get(0)?,
                session_id: row.get(1)?,
                task_id: row.get(2)?,
                attempt_id: row.get(3)?,
                state: row.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or(ReplicaError::BindingNotFound)
}

impl Replica {
    /// Persist an intent and its original routing before transport can send it.
    pub fn record_pending(
        &self,
        key: &BindingKey,
        session_id: Option<&str>,
        submission_digest: &str,
    ) -> Result<()> {
        validate_key(key)?;
        if !crate::detail::is_sha256(submission_digest) {
            return Err(ReplicaError::Invalid("invalid submission digest"));
        }
        if let Some(session_id) = session_id {
            crate::store::validate_session_id(session_id)?;
        }
        let mut conn = self.db()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let inserted = tx.execute(
            "INSERT INTO bindings VALUES (?, ?, ?, ?, NULL, NULL, 'pending')
             ON CONFLICT DO NOTHING",
            params![
                key.executor_id,
                key.request_id,
                submission_digest,
                session_id
            ],
        )?;
        if inserted == 0 {
            let saved = load(&tx, key)?;
            if saved.state == "resolved"
                || saved.submission_digest != submission_digest
                || session_id.is_some_and(|id| saved.session_id.as_deref() != Some(id))
            {
                return Err(ReplicaError::BindingConflict);
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Bind an authenticated running result to the original request. A late
    /// result supplies identities while preserving a pending cancellation.
    pub fn mark_running(
        &self,
        key: &BindingKey,
        session_id: &str,
        task_id: &str,
        attempt_id: &str,
    ) -> Result<()> {
        validate_key(key)?;
        crate::store::validate_session_id(session_id)?;
        if task_id.is_empty() || attempt_id.is_empty() {
            return Err(ReplicaError::Invalid("empty task or attempt ID"));
        }
        let mut conn = self.db()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let saved = load(&tx, key)?;
        if saved.state == "resolved"
            || saved
                .session_id
                .as_deref()
                .is_some_and(|id| id != session_id)
            || saved.task_id.as_deref().is_some_and(|id| id != task_id)
            || saved
                .attempt_id
                .as_deref()
                .is_some_and(|id| id != attempt_id)
        {
            return Err(ReplicaError::BindingConflict);
        }
        tx.execute(
            "UPDATE bindings SET session_id = ?, task_id = ?, attempt_id = ?,
                 state = CASE WHEN state = 'pending' THEN 'running' ELSE state END
             WHERE executor_id = ? AND request_id = ?",
            params![
                session_id,
                task_id,
                attempt_id,
                key.executor_id,
                key.request_id
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Persist cancellation intent before its delivery to the original executor.
    pub fn mark_cancellation_pending(&self, key: &BindingKey) -> Result<()> {
        validate_key(key)?;
        let mut conn = self.db()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if load(&tx, key)?.state == "resolved" {
            return Err(ReplicaError::BindingConflict);
        }
        tx.execute(
            "UPDATE bindings SET state = 'cancellation_pending'
             WHERE executor_id = ? AND request_id = ?",
            params![key.executor_id, key.request_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Close a binding after an authoritative terminal result or a provably
    /// unsent withdrawal. The tombstone prevents a late retry reopening it.
    pub fn resolve_binding(&self, key: &BindingKey) -> Result<()> {
        validate_key(key)?;
        let changed = self.db()?.execute(
            "UPDATE bindings SET state = 'resolved' WHERE executor_id = ? AND request_id = ?",
            params![key.executor_id, key.request_id],
        )?;
        if changed == 0 {
            return Err(ReplicaError::BindingNotFound);
        }
        Ok(())
    }

    pub fn recovery_bindings(&self) -> Result<Vec<RecoveryBinding>> {
        let conn = self.db()?;
        let mut query = conn.prepare(
            "SELECT executor_id, request_id, submission_digest, session_id, task_id, attempt_id, state FROM bindings
             WHERE state != 'resolved' ORDER BY executor_id, request_id",
        )?;
        let mut rows = query.query([])?;
        let mut bindings = Vec::new();
        while let Some(row) = rows.next()? {
            let state = match row.get::<_, String>(6)?.as_str() {
                "pending" => BindingState::Pending,
                "running" => BindingState::Running,
                "cancellation_pending" => BindingState::CancellationPending,
                _ => return Err(ReplicaError::Invalid("unknown recovery binding state")),
            };
            bindings.push(RecoveryBinding {
                key: BindingKey {
                    executor_id: row.get(0)?,
                    request_id: row.get(1)?,
                },
                submission_digest: row.get(2)?,
                session_id: row.get(3)?,
                task_id: row.get(4)?,
                attempt_id: row.get(5)?,
                state,
            });
        }
        Ok(bindings)
    }
}
