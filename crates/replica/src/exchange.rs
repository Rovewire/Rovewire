//! Atomic snapshot staging and durable, contiguous views. Acknowledge only the
//! watermark returned after commit. Incomplete snapshots never replace a view.
fn decimal(v: &serde_json::Value) -> Option<i64> {
    rovewire_protocol::exchange::decimal(v).and_then(|n| i64::try_from(n).ok())
}
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

pub struct ViewStore(Connection);
type Result<T> = std::result::Result<T, &'static str>;
fn db(_: rusqlite::Error) -> &'static str {
    "storage_error"
}
impl ViewStore {
    pub fn open(path: &std::path::Path) -> Result<Self> {
        let dbh = Connection::open(path).map_err(db)?;
        dbh.execute_batch("CREATE TABLE IF NOT EXISTS r3_restart(scope TEXT PRIMARY KEY,view TEXT); CREATE TABLE IF NOT EXISTS r3_views(scope TEXT PRIMARY KEY,view TEXT,cursor INTEGER);
    CREATE TABLE IF NOT EXISTS r3_records(scope TEXT,pos INTEGER,id TEXT,data TEXT,PRIMARY KEY(scope,pos),UNIQUE(scope,id));
    CREATE TABLE IF NOT EXISTS r3_blocked(scope TEXT PRIMARY KEY,view TEXT,cursor TEXT,record TEXT);
    CREATE TABLE IF NOT EXISTS r3_pending(scope TEXT PRIMARY KEY,view TEXT,snapshot TEXT,cut INTEGER,cursor INTEGER);
    CREATE TABLE IF NOT EXISTS r3_stage(scope TEXT,pos INTEGER,id TEXT,data TEXT,PRIMARY KEY(scope,pos),UNIQUE(scope,id));").map_err(db)?;
        Ok(Self(dbh))
    }
    pub fn head(&self, scope: &str) -> Result<Option<(String, i64)>> {
        self.0
            .query_row(
                "SELECT view,cursor FROM r3_views WHERE scope=?",
                [scope],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db)
    }
    pub fn blocked(&self, scope: &str) -> Result<Option<Value>> {
        self.0
            .query_row(
                "SELECT record FROM r3_blocked WHERE scope=?",
                [scope],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(db)?
            .map(|s| serde_json::from_str(&s).map_err(|_| "integrity_failure"))
            .transpose()
    }
    pub fn records(&self, scope: &str, after: i64, limit: u32) -> Result<Vec<Value>> {
        let mut stmt = self
            .0
            .prepare("SELECT data FROM r3_records WHERE scope=? AND pos>? ORDER BY pos LIMIT ?")
            .map_err(db)?;
        let rows = stmt
            .query_map(params![scope, after, limit.min(256)], |r| {
                r.get::<_, String>(0)
            })
            .map_err(db)?;
        rows.map(|r| serde_json::from_str(&r.map_err(db)?).map_err(|_| "integrity_failure"))
            .collect()
    }
    /// Scope includes executor and authenticated account. Start a new scope on policy change.
    pub fn apply(
        &mut self,
        scope: &str,
        session: &str,
        view: &str,
        page: &Value,
        first: bool,
    ) -> Result<Option<i64>> {
        let restart: Option<String> = self
            .0
            .query_row("SELECT view FROM r3_restart WHERE scope=?", [scope], |r| {
                r.get(0)
            })
            .optional()
            .map_err(db)?;
        let current = self.head(scope)?;
        let expected = restart
            .as_deref()
            .or_else(|| current.as_ref().map(|(v, _)| v.as_str()));
        if expected.is_some_and(|id| id != view) {
            return Err("stale_cursor");
        }
        if page["resync_required"] == true {
            if !rovewire_protocol::exchange::valid_record("Reset", page) || page["view_id"] == view
            {
                return Err("invalid_request");
            }
            let tx = self.0.transaction().map_err(db)?;
            tx.execute(
                "INSERT OR REPLACE INTO r3_restart VALUES(?,?)",
                params![scope, page["view_id"].as_str()],
            )
            .map_err(db)?;
            for table in [
                "r3_records",
                "r3_views",
                "r3_pending",
                "r3_stage",
                "r3_blocked",
            ] {
                tx.execute(&format!("DELETE FROM {table} WHERE scope=?"), [scope])
                    .map_err(db)?;
            }
            tx.commit().map_err(db)?;
            return Ok(None);
        }
        if page["view_id"] != view {
            return Err("stale_cursor");
        }
        let snapshot = page.get("snapshot_id").is_some();
        let id = page["snapshot_id"].as_str().unwrap_or("");
        let cut = decimal(
            &page[if snapshot {
                "snapshot_cursor"
            } else {
                "latest_cursor"
            }],
        )
        .ok_or("invalid_request")?;
        let more = page["has_more"].as_bool().ok_or("invalid_request")?;
        let rows = page[if snapshot { "records" } else { "events" }]
            .as_array()
            .ok_or("invalid_request")?;
        if rows.len() > 256 || more && rows.is_empty() {
            return Err("invalid_request");
        }
        let tx = self.0.transaction().map_err(db)?;
        let mut cursor: i64 = if snapshot {
            if id.is_empty() || page["view_id"] != view {
                return Err("stale_cursor");
            }
            if first {
                tx.execute("DELETE FROM r3_stage WHERE scope=?", [scope])
                    .map_err(db)?;
                tx.execute(
                    "INSERT OR REPLACE INTO r3_pending VALUES(?,?,?,?,0)",
                    params![scope, view, id, cut],
                )
                .map_err(db)?;
            }
            tx.query_row(
                "SELECT cursor FROM r3_pending WHERE scope=? AND view=? AND snapshot=? AND cut=?",
                params![scope, view, id, cut],
                |r| r.get(0),
            )
            .map_err(|_| "stale_cursor")?
        } else {
            tx.query_row(
                "SELECT cursor FROM r3_views WHERE scope=? AND view=?",
                params![scope, view],
                |r| r.get(0),
            )
            .map_err(|_| "stale_cursor")?
        };
        for v in rows {
            let pos = decimal(&v["cursor"]).ok_or("invalid_request")?;
            let event = v["event_id"].as_str().ok_or("invalid_request")?;
            if pos == 0
                || pos > cursor.saturating_add(1)
                || pos > cut
                || v["view_id"] != view
                || v["session_id"] != session
            {
                return Err("stale_cursor");
            }
            if let Err(reason) = rovewire_protocol::exchange::durable(v) {
                tx.rollback().map_err(db)?;
                if matches!(reason, "adaptation_incomplete" | "unsupported_capability") {
                    self.0
                        .execute(
                            "INSERT OR REPLACE INTO r3_blocked VALUES(?,?,?,?)",
                            params![scope, view, pos, v.to_string()],
                        )
                        .map_err(db)?;
                }
                return Err(reason);
            }
            if pos <= cursor {
                let sql = if snapshot {
                    "SELECT data FROM r3_stage WHERE scope=? AND pos=?"
                } else {
                    "SELECT data FROM r3_records WHERE scope=? AND pos=?"
                };
                let prior: String = tx
                    .query_row(sql, params![scope, pos], |r| r.get(0))
                    .map_err(db)?;
                if serde_json::from_str::<Value>(&prior).map_err(|_| "integrity_failure")? != *v {
                    return Err("integrity_failure");
                }
                continue;
            }
            let sql = if snapshot {
                "INSERT INTO r3_stage VALUES(?,?,?,?)"
            } else {
                "INSERT INTO r3_records VALUES(?,?,?,?)"
            };
            tx.execute(sql, params![scope, pos, event, v.to_string()])
                .map_err(|_| "integrity_failure")?;
            cursor = pos;
        }
        if snapshot && more {
            if cursor >= cut {
                return Err("stale_cursor");
            }
            tx.execute(
                "UPDATE r3_pending SET cursor=? WHERE scope=?",
                params![cursor, scope],
            )
            .map_err(db)?;
            tx.commit().map_err(db)?;
            return Ok(None);
        }
        if snapshot {
            let current: i64 = tx
                .query_row(
                    "SELECT cursor FROM r3_views WHERE scope=? AND view=?",
                    params![scope, view],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db)?
                .unwrap_or_default();
            if cursor != cut || cursor < current {
                return Err("stale_cursor");
            }
            if current > 0 {
                // A snapshot may extend a view, never rewrite the installed prefix.
                let changed: bool = tx
                    .query_row(
                        "SELECT EXISTS(
                SELECT 1 FROM r3_records a LEFT JOIN r3_stage b ON a.scope=b.scope AND a.pos=b.pos
                WHERE a.scope=? AND a.data IS NOT b.data)",
                        [scope],
                        |r| r.get(0),
                    )
                    .map_err(db)?;
                if changed {
                    return Err("integrity_failure");
                }
            }
            tx.execute("DELETE FROM r3_records WHERE scope=?", [scope])
                .map_err(db)?;
            tx.execute(
                "INSERT INTO r3_records SELECT * FROM r3_stage WHERE scope=?",
                [scope],
            )
            .map_err(db)?;
            tx.execute("DELETE FROM r3_stage WHERE scope=?", [scope])
                .map_err(db)?;
            tx.execute("DELETE FROM r3_pending WHERE scope=?", [scope])
                .map_err(db)?;
            tx.execute("DELETE FROM r3_restart WHERE scope=?", [scope])
                .map_err(db)?;
        } else if cursor != cut {
            return Err("stale_cursor");
        }
        tx.execute(
            "DELETE FROM r3_blocked WHERE scope=? AND (view<>? OR CAST(cursor AS INTEGER)<=?)",
            params![scope, view, cursor],
        )
        .map_err(db)?;
        tx.execute(
            "INSERT OR REPLACE INTO r3_views VALUES(?,?,?)",
            params![scope, view, cursor],
        )
        .map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(Some(cursor))
    }
}
