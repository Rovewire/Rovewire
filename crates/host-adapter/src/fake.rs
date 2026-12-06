use std::path::Path;

use rovewire_core::CoreError;
use rovewire_core::host::AttemptContext;
use rusqlite::{Connection, OptionalExtension, params};

use crate::outbox::{open_database, position_from_sql, sqlite_position, storage};
use crate::{NativeEntry, NativeEvent, NativeHost};

/// A deterministic fixture. Its database is host-owned and separate from both
/// the adapter outbox and Core. Start calls are counted even if one is refused.
pub struct FakeHost {
    db: Connection,
    plan: Vec<NativeEvent>,
}

impl FakeHost {
    pub fn open(path: impl AsRef<Path>, plan: Vec<NativeEvent>) -> Result<Self, CoreError> {
        let db = open_database(path.as_ref())?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS host_starts (attempt_id TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS native_entries (
                attempt_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                event TEXT NOT NULL,
                PRIMARY KEY (attempt_id, position)
             );",
        )
        .map_err(storage)?;
        Ok(Self { db, plan })
    }

    pub fn start_count(&self) -> Result<usize, CoreError> {
        let count: i64 = self
            .db
            .query_row("SELECT count(*) FROM host_starts", [], |row| row.get(0))
            .map_err(storage)?;
        usize::try_from(count).map_err(|_| CoreError::Integrity)
    }
}

impl NativeHost for FakeHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        let starts = self.db.transaction().map_err(storage)?;
        starts
            .execute("INSERT INTO host_starts VALUES (?1)", [&context.attempt_id])
            .map_err(storage)?;
        let calls: i64 = starts
            .query_row(
                "SELECT count(*) FROM host_starts WHERE attempt_id = ?1",
                [&context.attempt_id],
                |row| row.get(0),
            )
            .map_err(storage)?;
        starts.commit().map_err(storage)?;
        if calls != 1 {
            return Err(CoreError::HostFailed(
                "Fake Host started the same Attempt twice".into(),
            ));
        }

        let entries = self.db.transaction().map_err(storage)?;
        for (index, event) in self.plan.iter().enumerate() {
            entries
                .execute(
                    "INSERT INTO native_entries VALUES (?1, ?2, ?3)",
                    params![
                        context.attempt_id,
                        i64::try_from(index + 1).map_err(|_| CoreError::Integrity)?,
                        serde_json::to_string(event).map_err(storage)?
                    ],
                )
                .map_err(storage)?;
        }
        entries.commit().map_err(storage)
    }

    fn next(&mut self, attempt_id: &str, position: u64) -> Result<Option<NativeEntry>, CoreError> {
        let next = self
            .db
            .query_row(
                "SELECT position, event FROM native_entries WHERE attempt_id = ?1 AND position > ?2
             ORDER BY position LIMIT 1",
                params![attempt_id, sqlite_position(position)?],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(storage)?;
        next.map(|(position, event)| {
            Ok(NativeEntry {
                position: position_from_sql(position)?,
                event: serde_json::from_str(&event).map_err(storage)?,
            })
        })
        .transpose()
    }
}
