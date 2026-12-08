use std::path::Path;

use rovewire_core::CoreError;
use rovewire_core::host::{AttemptContext, IngressEvent};
use rovewire_protocol::session::AgentAttemptOutcome;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::projection::Detail;

pub(crate) struct Outbox(Connection);

pub(crate) struct Checkpoint {
    pub(crate) position: u64,
    pub(crate) gap: Option<String>,
    pub(crate) source_lost: bool,
    pub(crate) pending: Option<Pending>,
    pub(crate) terminal: Option<AgentAttemptOutcome>,
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Pending {
    pub(crate) position: u64,
    pub(crate) event: IngressEvent,
    pub(crate) detail: Option<Detail>,
    pub(crate) gap: Option<String>,
    pub(crate) source_lost: bool,
}

pub(crate) fn sqlite_position(position: u64) -> Result<i64, CoreError> {
    i64::try_from(position).map_err(|_| CoreError::Integrity)
}

pub(crate) fn position_from_sql(position: i64) -> Result<u64, CoreError> {
    u64::try_from(position).map_err(|_| CoreError::Integrity)
}

impl Outbox {
    pub(crate) fn open(path: &Path) -> Result<Self, CoreError> {
        let db = open_database(path)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS adapter_attempts (
                attempt_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                position INTEGER NOT NULL DEFAULT 0,
                gap TEXT,
                source_lost INTEGER NOT NULL DEFAULT 0,
                pending TEXT,
                terminal TEXT
            );",
        )
        .map_err(storage)?;
        Ok(Self(db))
    }

    pub(crate) fn reserve(&self, context: &AttemptContext) -> Result<bool, CoreError> {
        let inserted = self
            .0
            .execute(
                "INSERT INTO adapter_attempts (attempt_id, session_id) VALUES (?1, ?2)
             ON CONFLICT (attempt_id) DO NOTHING",
                params![context.attempt_id, context.session_id],
            )
            .map_err(storage)?;
        Ok(inserted == 1)
    }

    /// Seed the outbox with the absolute position of the last entry before the
    /// new Attempt. Positions stay absolute across the session lifetime.
    pub(crate) fn set_start(&self, context: &AttemptContext, start: u64) -> Result<(), CoreError> {
        let changed = self
            .0
            .execute(
                "UPDATE adapter_attempts SET position = ?1
             WHERE attempt_id = ?2 AND session_id = ?3 AND position = 0
             AND pending IS NULL AND terminal IS NULL",
                params![
                    sqlite_position(start)?,
                    context.attempt_id,
                    context.session_id,
                ],
            )
            .map_err(storage)?;
        if changed != 1 {
            return Err(CoreError::Conflict);
        }
        Ok(())
    }

    pub(crate) fn load(&self, context: &AttemptContext) -> Result<Checkpoint, CoreError> {
        let (position, gap, source_lost, pending, terminal) = self
            .0
            .query_row(
                "SELECT position, gap, source_lost, pending, terminal FROM adapter_attempts
             WHERE attempt_id = ?1 AND session_id = ?2",
                params![context.attempt_id, context.session_id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .map_err(storage)?;
        let position = position_from_sql(position)?;
        let pending: Option<Pending> = decode(pending)?;
        let terminal: Option<AgentAttemptOutcome> = decode(terminal)?;
        if let Some(pending) = &pending
            && (position.checked_add(1) != Some(pending.position)
                || pending.event.ingress_id
                    != format!("{}/{}", context.attempt_id, pending.position)
                || terminal.is_some())
        {
            return Err(CoreError::Integrity);
        }
        if terminal == Some(AgentAttemptOutcome::Running) {
            return Err(CoreError::Integrity);
        }
        Ok(Checkpoint {
            position,
            gap,
            source_lost,
            pending,
            terminal,
        })
    }

    pub(crate) fn stage(
        &self,
        context: &AttemptContext,
        pending: &Pending,
    ) -> Result<(), CoreError> {
        let changed = self
            .0
            .execute(
                "UPDATE adapter_attempts SET pending = ?1
             WHERE attempt_id = ?2 AND session_id = ?3 AND position = ?4
             AND pending IS NULL AND terminal IS NULL",
                params![
                    serde_json::to_string(pending).map_err(storage)?,
                    context.attempt_id,
                    context.session_id,
                    sqlite_position(pending.position - 1)?
                ],
            )
            .map_err(storage)?;
        require_update(changed)
    }

    pub(crate) fn acknowledge(
        &self,
        context: &AttemptContext,
        pending: &Pending,
        terminal: Option<AgentAttemptOutcome>,
    ) -> Result<(), CoreError> {
        let terminal = terminal
            .map(|outcome| serde_json::to_string(&outcome))
            .transpose()
            .map_err(storage)?;
        let changed = self
            .0
            .execute(
                "UPDATE adapter_attempts SET position = ?1, gap = coalesce(gap, ?2),
             source_lost = source_lost OR ?3, pending = NULL, terminal = ?4
             WHERE attempt_id = ?5 AND session_id = ?6 AND position = ?7
             AND pending IS NOT NULL",
                params![
                    sqlite_position(pending.position)?,
                    pending.gap,
                    pending.source_lost,
                    terminal,
                    context.attempt_id,
                    context.session_id,
                    sqlite_position(pending.position - 1)?
                ],
            )
            .map_err(storage)?;
        require_update(changed)
    }
}

fn decode<T: serde::de::DeserializeOwned>(value: Option<String>) -> Result<Option<T>, CoreError> {
    value
        .map(|value| serde_json::from_str(&value))
        .transpose()
        .map_err(storage)
}

fn require_update(changed: usize) -> Result<(), CoreError> {
    if changed != 1 {
        return Err(CoreError::Conflict);
    }
    Ok(())
}

pub(crate) fn open_database(path: &Path) -> Result<Connection, CoreError> {
    let db = Connection::open(path).map_err(storage)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(storage)?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;")
        .map_err(storage)?;
    Ok(db)
}

pub(crate) fn storage(error: impl std::fmt::Display) -> CoreError {
    CoreError::Storage(error.to_string())
}
