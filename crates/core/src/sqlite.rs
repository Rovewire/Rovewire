//! SQLite access for Node Core.
//!
//! Built on `rusqlite` with the bundled SQLite amalgamation, so every target
//! builds and runs the same engine from source: no OS-provided DLL, no raw
//! `kernel32` FFI and no single-OS dependency. This module intentionally stays
//! a thin value/statement surface; transactions are explicit so callers can
//! commit a log append together with the state change it describes.

use rusqlite::types::{Assign, ValueRef};
use rusqlite::{Connection as RusqliteConnection, ToSql, params_from_iter};
use std::time::Duration;

/// How long a writer waits for another connection's write lock.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// Bound or returned SQLite value. Details payloads are UTF-8 text in R1-A.
#[derive(Clone, Debug, PartialEq)]
pub enum SqlValue {
    Null,
    Int(i64),
    Text(String),
}

impl SqlValue {
    pub fn text(value: impl Into<String>) -> Self {
        Self::Text(value.into())
    }
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text(value) => Some(value),
            _ => None,
        }
    }
    pub fn as_int(&self) -> Option<i64> {
        match self {
            Self::Int(value) => Some(*value),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
}

impl ToSql for SqlValue {
    fn to_sql(&self, target: Assign<'_>) -> rusqlite::Result<()> {
        match self {
            SqlValue::Null => ValueRef::Null.to_sql(target),
            SqlValue::Int(value) => value.to_sql(target),
            SqlValue::Text(text) => text.to_sql(target),
        }
    }
}

/// Read or write transaction. Write transactions take the reserved lock up
/// front so admission decisions and log cursor assignment are serialized.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TxMode {
    Read,
    Write,
}

pub struct Connection {
    conn: RusqliteConnection,
}

impl Connection {
    pub fn open(path: &str) -> Result<Self, String> {
        let conn = RusqliteConnection::open(path).map_err(|error| error.to_string())?;
        conn.busy_timeout(BUSY_TIMEOUT)
            .map_err(|error| error.to_string())?;
        // The journal mode is a property of the file; a database that cannot
        // switch (for example because another connection holds a lock) keeps
        // working with its current journal.
        let _ = conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()));
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(|error| error.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|error| error.to_string())?;
        Ok(Self { conn })
    }

    pub fn execute_batch(&self, sql: &str) -> Result<(), String> {
        self.conn
            .execute_batch(sql)
            .map_err(|error| error.to_string())
    }

    /// Run one statement with bound parameters and collect any result rows.
    pub fn run(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Vec<SqlValue>>, String> {
        let mut statement = self.conn.prepare(sql).map_err(|error| error.to_string())?;
        let mut rows = statement
            .query(params_from_iter(params.iter()))
            .map_err(|error| error.to_string())?;
        let mut result = Vec::new();
        while let Some(row) = rows.next().map_err(|error| error.to_string())? {
            let columns = row.as_ref().column_count();
            let mut values = Vec::with_capacity(columns);
            for index in 0..columns {
                let value = match row.get_ref(index).map_err(|error| error.to_string())? {
                    ValueRef::Null => SqlValue::Null,
                    ValueRef::Integer(value) => SqlValue::Int(value),
                    ValueRef::Text(bytes) => SqlValue::Text(
                        std::str::from_utf8(bytes)
                            .map_err(|_| "sqlite text is not valid UTF-8".to_string())?
                            .to_string(),
                    ),
                    // R1-A stores only integers, UTF-8 text and NULL.
                    other => return Err(format!("unsupported sqlite column type {other:?}")),
                };
                values.push(value);
            }
            result.push(values);
        }
        Ok(result)
    }

    /// Number of rows changed by the most recent statement on this connection.
    pub fn changes(&self) -> u64 {
        self.conn.changes()
    }

    /// Start a transaction. Nested transactions are refused instead of being
    /// silently folded into the outer one.
    pub fn begin(&self, mode: TxMode) -> Result<Tx<'_>, String> {
        if !self.conn.is_autocommit() {
            return Err("nested sqlite transaction".into());
        }
        let sql = match mode {
            TxMode::Read => "BEGIN DEFERRED",
            TxMode::Write => "BEGIN IMMEDIATE",
        };
        self.conn
            .execute_batch(sql)
            .map_err(|error| error.to_string())?;
        Ok(Tx {
            conn: self,
            finished: false,
        })
    }

    pub fn user_version(&self) -> Result<u32, String> {
        self.conn
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .map(|value| u32::try_from(value).unwrap_or(0))
            .map_err(|error| error.to_string())
    }

    pub fn set_user_version(&self, version: u32) -> Result<(), String> {
        // PRAGMA arguments cannot be bound; the value is a validated integer.
        self.execute_batch(&format!("PRAGMA user_version = {version}"))
    }
}

/// Transaction guard: rolls back on drop unless explicitly committed.
pub struct Tx<'a> {
    conn: &'a Connection,
    finished: bool,
}

impl Tx<'_> {
    pub fn commit(mut self) -> Result<(), String> {
        match self.conn.execute_batch("COMMIT") {
            Ok(()) => {
                self.finished = true;
                Ok(())
            }
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                self.finished = true;
                Err(error)
            }
        }
    }
}

impl Drop for Tx<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(tag: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "rovewire-sqlite-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("store.sqlite").to_str().unwrap().to_string()
    }

    #[test]
    fn statements_bind_text_integers_and_null() {
        let path = temp_db("values");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE t(a TEXT, b INTEGER, c TEXT)")
            .unwrap();
        conn.run(
            "INSERT INTO t VALUES (?, ?, ?)",
            &[SqlValue::text("x"), SqlValue::Int(7), SqlValue::Null],
        )
        .unwrap();
        let rows = conn.run("SELECT a, b, c FROM t", &[]).unwrap();
        assert_eq!(
            rows,
            vec![vec![SqlValue::text("x"), SqlValue::Int(7), SqlValue::Null]]
        );
        assert!(conn.run("INSERT INTO missing VALUES (1)", &[]).is_err());
        let _ = std::fs::remove_dir_all(std::path::Path::new(&path).parent().unwrap());
    }

    #[test]
    fn bindings_preserve_utf8_nuls_and_integer_limits() {
        let conn = Connection::open(":memory:").unwrap();
        let values = vec![
            SqlValue::text("猫\0🦀"),
            SqlValue::text(""),
            SqlValue::Int(i64::MIN),
            SqlValue::Int(i64::MAX),
            SqlValue::Null,
        ];
        let rows = conn.run("SELECT ?, ?, ?, ?, ?", &values).unwrap();
        assert_eq!(rows, vec![values]);
    }

    #[test]
    fn transactions_commit_only_when_asked_and_never_nest() {
        let path = temp_db("tx");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE t(a INTEGER)").unwrap();
        {
            let tx = conn.begin(TxMode::Write).unwrap();
            conn.run("INSERT INTO t VALUES (1)", &[]).unwrap();
            tx.commit().unwrap();
        }
        {
            // Dropping without commit rolls the write back.
            let _tx = conn.begin(TxMode::Write).unwrap();
            conn.run("INSERT INTO t VALUES (2)", &[]).unwrap();
        }
        let rows = conn.run("SELECT a FROM t", &[]).unwrap();
        assert_eq!(rows, vec![vec![SqlValue::Int(1)]]);
        let tx = conn.begin(TxMode::Write).unwrap();
        assert!(conn.begin(TxMode::Read).is_err());
        drop(tx);
        assert!(conn.begin(TxMode::Read).is_ok());
        let _ = std::fs::remove_dir_all(std::path::Path::new(&path).parent().unwrap());
    }

    #[test]
    fn user_version_round_trips() {
        let path = temp_db("version");
        let conn = Connection::open(&path).unwrap();
        assert_eq!(conn.user_version().unwrap(), 0);
        conn.set_user_version(2).unwrap();
        assert_eq!(conn.user_version().unwrap(), 2);
        drop(conn);
        let reopened = Connection::open(&path).unwrap();
        assert_eq!(reopened.user_version().unwrap(), 2);
        let _ = std::fs::remove_dir_all(std::path::Path::new(&path).parent().unwrap());
    }
}
