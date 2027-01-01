//! Durable execution-node state. The database belongs to one node, never a peer.
use crate::canonical::sha256_hex;
fn decimal(v: &serde_json::Value) -> Option<i64> {
    rovewire_protocol::exchange::decimal(v).map(|n| i64::try_from(n).unwrap_or(i64::MAX))
}
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
pub type Result<T> = std::result::Result<T, &'static str>;
fn db(_: impl std::error::Error) -> &'static str {
    "gateway_unavailable"
}
fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn parse(s: impl AsRef<str>) -> Result<Value> {
    serde_json::from_str(s.as_ref()).map_err(|_| "integrity_failure")
}

fn durable_event(b: &Binding, v: &Value, pos: i64, id: String, observed: i64) -> Result<Value> {
    let kind = v["kind"].as_str().ok_or("adaptation_incomplete")?;
    if !v["payload"].is_object() || !v["entity_id"].is_string() {
        return Err("adaptation_incomplete");
    }
    let mut event = json!({"view_id":b.view,"session_id":b.session,"event_id":id,"cursor":pos.to_string(),"version":1,
        "occurred_at":decimal(&v["occurred_at"]).unwrap_or(observed).to_string(),"kind":kind,"entity_id":v["entity_id"],
        "entity_revision":decimal(&v["entity_revision"]).unwrap_or(1).to_string(),"payload":v["payload"]});
    if kind == "projection.changed" {
        // A filtered native sequence would disclose hidden events.
        event["payload"]["revision"] = json!(pos.to_string());
        event["entity_revision"] = json!(pos.to_string());
    }
    event["time_source"] = json!("host");
    if v.get("occurred_at").is_none() {
        event["time_source"] = json!("executor");
    }
    for k in [
        "task_id",
        "attempt_id",
        "step_id",
        "causes",
        "extensions",
        "required",
    ] {
        if let Some(field) = v.get(k) {
            event[k] = field.clone();
        }
    }
    rovewire_protocol::exchange::durable(&event)?;

    Ok(event)
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Binding {
    pub session: String,
    pub binding: String,
    pub host: String,
    pub workspace: String,
    pub native: String,
    pub local: String,
    pub adapter: String,
    pub mode: String,
    pub view: String,
    pub generation: String,
    pub policy: String,
    pub profile_epoch: String,
}
struct Window<'a> {
    head: i64,
    floor: i64,
    first: i64,
    observed: i64,
    records: &'a [Value],
    token: Option<Value>,
}

impl Binding {
    pub fn new(
        host: &str,
        workspace: &str,
        native: &str,
        local: &str,
        adapter: &str,
        mode: &str,
    ) -> Self {
        Self {
            session: uid(),
            binding: uid(),
            view: uid(),
            generation: "1".into(),
            policy: "local".into(),
            profile_epoch: "1".into(),
            host: host.into(),
            workspace: workspace.into(),
            native: native.into(),
            local: local.into(),
            adapter: adapter.into(),
            mode: mode.into(),
        }
    }
}
pub struct Journal(Connection);
impl Journal {
    pub fn open(path: &Path) -> Result<Self> {
        let c = Connection::open(path).map_err(db)?;
        let version: i64 = c
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(db)?;
        let populated: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table')",
                [],
                |r| r.get(0),
            )
            .map_err(db)?;
        if version != 3 && (version != 0 || populated) {
            return Err("incompatible_store");
        }
        c.execute_batch("PRAGMA journal_mode=WAL;
    PRAGMA user_version=3;
    CREATE TABLE IF NOT EXISTS resets(old_view TEXT PRIMARY KEY,session TEXT,new_view TEXT,reason TEXT);
    CREATE TABLE IF NOT EXISTS messages(peer TEXT,session TEXT,client TEXT,id TEXT,digest TEXT,PRIMARY KEY(peer,session,client));
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS bindings(peer TEXT,session TEXT,host TEXT,workspace TEXT,native TEXT,mode TEXT,generation TEXT,policy TEXT,data TEXT,PRIMARY KEY(peer,session),UNIQUE(peer,host,workspace,native,mode,generation,policy));
    CREATE TABLE IF NOT EXISTS metadata(view TEXT PRIMARY KEY,revision INTEGER,observation TEXT);
    CREATE TABLE IF NOT EXISTS ledger(peer TEXT,id TEXT,digest TEXT,route TEXT,reply TEXT,PRIMARY KEY(peer,id));
    CREATE TABLE IF NOT EXISTS execution_sources(binding TEXT,attempt TEXT,source TEXT NOT NULL,PRIMARY KEY(binding,attempt));
    CREATE TABLE IF NOT EXISTS pending_exchange(peer TEXT,id TEXT,intent TEXT NOT NULL,
      PRIMARY KEY(peer,id),FOREIGN KEY(peer,id) REFERENCES ledger(peer,id));
    CREATE TABLE IF NOT EXISTS events(view TEXT,pos INTEGER,ingress TEXT,digest TEXT,data TEXT,PRIMARY KEY(view,pos),UNIQUE(view,ingress));
    CREATE INDEX IF NOT EXISTS event_entity ON events(view,json_extract(data,'$.entity_id'),pos);
    CREATE TABLE IF NOT EXISTS progress(view TEXT PRIMARY KEY,token TEXT,ack INTEGER DEFAULT 0, delivered INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY,peer TEXT,session TEXT,meta TEXT,size INTEGER,received INTEGER,updated INTEGER,done INTEGER);
    CREATE TABLE IF NOT EXISTS file_grants(peer TEXT,session TEXT,id TEXT REFERENCES blobs(id) ON DELETE CASCADE,PRIMARY KEY(peer,session,id));
    CREATE TABLE IF NOT EXISTS transfers(peer TEXT,transfer TEXT,id TEXT REFERENCES blobs(id) ON DELETE CASCADE,PRIMARY KEY(peer,transfer));
    CREATE TABLE IF NOT EXISTS payloads(id TEXT PRIMARY KEY REFERENCES blobs(id) ON DELETE CASCADE,data BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS stages ON blobs(peer,done,updated);").map_err(db)?;
        Ok(Self(c))
    }
    /// Advance only on a new observation, independent of transcript position.
    pub fn session_revision(&self, b: &Binding, observation: &Value) -> Result<String> {
        let encoded = observation.to_string();
        if let Some(rev) = self
            .0
            .query_row(
                "SELECT revision FROM metadata WHERE view=? AND observation=?",
                params![b.view, encoded],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(db)?
        {
            return Ok(rev.to_string());
        }
        let rev:i64=self.0.query_row(
            "INSERT INTO metadata VALUES(?,2,?) ON CONFLICT(view) DO UPDATE SET
            revision=revision+(observation<>excluded.observation),observation=excluded.observation RETURNING revision",
            params![b.view,encoded],|r|r.get(0)).map_err(db)?;
        Ok(rev.to_string())
    }
    pub fn bind(&self, peer: &str, b: &Binding) -> Result<Binding> {
        Self::bind_on(&self.0, peer, b)
    }

    /// Publish the winning alias and its reply together. The earlier intent must
    /// survive rollback because the native host has already handled the request.
    pub fn finish_binding(
        &mut self,
        peer: &str,
        id: &str,
        candidate: &Binding,
        make_reply: impl FnOnce(&Binding) -> Value,
    ) -> Result<Value> {
        let tx = self.0.transaction().map_err(db)?;
        let binding = Self::bind_on(&tx, peer, candidate)?;
        let reply = make_reply(&binding);
        Self::finish_on(&tx, peer, id, &reply)?;
        tx.commit().map_err(db)?;
        Ok(reply)
    }

    fn bind_on(conn: &Connection, peer: &str, b: &Binding) -> Result<Binding> {
        let encoded = serde_json::to_string(b).map_err(|_| "invalid_request")?;
        let stored: String = conn
            .query_row(
                "INSERT INTO bindings VALUES(?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(peer,host,workspace,native,mode,generation,policy) DO UPDATE SET mode=excluded.mode
                 RETURNING data",
                params![
                    peer,
                    b.session,
                    b.host,
                    b.workspace,
                    b.native,
                    b.mode,b.generation,b.policy,
                    encoded
                ],
                |r| r.get(0),
            )
            .map_err(db)?;
        let prior: Binding = serde_json::from_str(&stored).map_err(|_| "integrity_failure")?;
        if prior.local != b.local || prior.adapter != b.adapter {
            return Err("stale_binding");
        }
        Ok(prior)
    }
    pub fn binding(&self, peer: &str, session: &str) -> Result<Binding> {
        let s: String = self
            .0
            .query_row(
                "SELECT data FROM bindings WHERE peer=? AND session=?",
                [peer, session],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?
            .ok_or("stale_binding")?;
        serde_json::from_str(&s).map_err(|_| "integrity_failure")
    }
    pub fn lookup(&self, peer: &str, id: &str) -> Result<Option<(String, Value, Option<Value>)>> {
        let row: Option<(String, String, Option<String>)> = self
            .0
            .query_row(
                "SELECT digest,route,reply FROM ledger WHERE peer=? AND id=?",
                [peer, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(db)?;
        row.map(|(d, r, v)| Ok((d, parse(r)?, v.map(parse).transpose()?)))
            .transpose()
    }
    pub fn fingerprint(intent: &Value) -> String {
        sha256_hex(intent.to_string().as_bytes())
    }

    /// Only the transaction winner may dispatch. Pending work is evidence for
    /// reconciliation, never an instruction to retry after a crash.
    pub fn reserve(&mut self, peer: &str, id: &str, intent: &Value, route: &Value) -> Result<()> {
        let tx = self.0.transaction().map_err(db)?;
        let digest = Self::fingerprint(intent);
        if tx
            .execute(
                "INSERT OR IGNORE INTO ledger VALUES(?,?,?,?,NULL)",
                params![peer, id, digest, route.to_string()],
            )
            .map_err(db)?
            == 0
        {
            let old: String = tx
                .query_row(
                    "SELECT digest FROM ledger WHERE peer=? AND id=?",
                    [peer, id],
                    |r| r.get(0),
                )
                .map_err(db)?;
            return Err(if old == digest {
                "outcome_unknown"
            } else {
                "conflict"
            });
        }
        if intent["op"] == "message.submit"
            && let (Some(session), Some(client)) = (
                intent["target"]["session_id"].as_str(),
                intent["body"]["client_message_id"].as_str(),
            )
        {
            let mut logical = intent.clone();
            logical.as_object_mut().unwrap().remove("request_id");
            let hash = Self::fingerprint(&logical);
            if tx
                .execute(
                    "INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?)",
                    params![peer, session, client, id, hash],
                )
                .map_err(db)?
                == 0
            {
                let previous: String = tx
                    .query_row(
                        "SELECT digest FROM messages WHERE peer=? AND session=? AND client=?",
                        params![peer, session, client],
                        |r| r.get(0),
                    )
                    .map_err(db)?;
                return Err(if previous == hash {
                    "outcome_unknown"
                } else {
                    "conflict"
                });
            }
        }
        // Never persist raw prompts or interaction answers for recovery.
        tx.execute(
            "INSERT INTO pending_exchange VALUES(?,?,?)",
            params![peer, id, digest],
        )
        .map_err(db)?;
        tx.commit().map_err(db)
    }

    pub fn begin(&self, peer: &str, id: &str, digest: &str, route: &Value) -> Result<()> {
        if self
            .0
            .execute(
                "INSERT INTO ledger VALUES(?,?,?,?,NULL) ON CONFLICT DO NOTHING",
                params![peer, id, digest, route.to_string()],
            )
            .map_err(db)?
            != 1
        {
            return Err("conflict");
        }
        Ok(())
    }
    pub fn finish(&self, peer: &str, id: &str, reply: &Value) -> Result<()> {
        let tx = self.0.unchecked_transaction().map_err(db)?;
        Self::finish_on(&tx, peer, id, reply)?;
        tx.commit().map_err(db)
    }

    fn finish_on(conn: &Connection, peer: &str, id: &str, reply: &Value) -> Result<()> {
        if conn
            .execute(
                "UPDATE ledger SET reply=? WHERE peer=? AND id=? AND reply IS NULL",
                params![reply.to_string(), peer, id],
            )
            .map_err(db)?
            != 1
        {
            return Err("outcome_unknown");
        }
        conn.execute(
            "DELETE FROM pending_exchange WHERE peer=? AND id=?",
            [peer, id],
        )
        .map_err(db)?;
        Ok(())
    }
    pub fn record_source(&self, binding: &str, attempt: &str, source: &str) -> Result<()> {
        self.0
            .execute(
                "INSERT OR IGNORE INTO execution_sources VALUES(?,?,?)",
                [binding, attempt, source],
            )
            .map_err(db)?;
        Ok(())
    }

    pub fn reset(&mut self, peer: &str, old: &Binding, reason: &str) -> Result<Binding> {
        if !matches!(
            reason,
            "external_append" | "history_reverted" | "cursor_expired"
        ) {
            return Err("invalid_request");
        }
        let tx = self.0.transaction().map_err(db)?;
        let mut next = old.clone();
        next.view = uid();
        if tx.execute("UPDATE bindings SET data=? WHERE peer=? AND session=? AND json_extract(data,'$.view')=?",params![serde_json::to_string(&next).map_err(db)?,peer,old.session,old.view]).map_err(db)?!=1{return Err("stale_cursor")}
        tx.execute(
            "INSERT INTO resets VALUES(?,?,?,?)",
            params![old.view, old.session, next.view, reason],
        )
        .map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(next)
    }
    fn current(&self, b: &Binding) -> Result<()> {
        if self
            .0
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM resets WHERE old_view=?)",
                [&b.view],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db)?
        {
            return Err("stale_cursor");
        }
        Ok(())
    }
    pub fn checkpoint(&self, b: &Binding) -> Result<Value> {
        self.0
            .query_row("SELECT token FROM progress WHERE view=?", [&b.view], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(db)?
            .map(parse)
            .transpose()
            .map(|v| v.unwrap_or(Value::Null))
    }
    pub fn tail(&self, b: &Binding) -> Result<i64> {
        let token = self.checkpoint(b)?;
        if token["window_revision"] == 4 {
            return decimal(&token["head"]).ok_or("integrity_failure");
        }
        self.0
            .query_row(
                "SELECT coalesce(max(pos),0) FROM events WHERE view=?",
                [&b.view],
                |r| r.get(0),
            )
            .map_err(db)
    }
    pub fn ingest(
        &mut self,
        b: &Binding,
        previous: &Value,
        next: &Value,
        records: &[Value],
    ) -> Result<i64> {
        self.current(b)?;
        if previous["window_revision"] == 4
            || next["window_revision"] == 4
            || self.checkpoint(b)? != *previous
        {
            return Err("stale_cursor");
        }
        let mut pos = self.tail(b)?;
        let tx = self.0.transaction().map_err(db)?;
        {
            let mut find = tx
                .prepare("SELECT digest FROM events WHERE view=? AND ingress=?")
                .map_err(db)?;
            let mut insert = tx
                .prepare("INSERT INTO events VALUES(?,?,?,?,?)")
                .map_err(db)?;
            for v in records {
                let ingress = v["key"].as_str().ok_or("adaptation_incomplete")?;
                let digest = sha256_hex(v.to_string().as_bytes());
                let prior: Option<String> = find
                    .query_row([&b.view, ingress], |r| r.get(0))
                    .optional()
                    .map_err(db)?;
                if let Some(d) = prior {
                    if d != digest {
                        return Err("integrity_failure");
                    }
                    continue;
                }
                let event = durable_event(b, v, pos + 1, uid(), now())?;
                pos += 1;
                insert
                    .execute(params![b.view, pos, ingress, digest, event.to_string()])
                    .map_err(db)?;
            }
        }
        tx.execute("INSERT INTO progress(view,token) VALUES(?,?) ON CONFLICT(view) DO UPDATE SET token=excluded.token",params![b.view,next.to_string()]).map_err(db)?;
        tx.commit().map_err(db)?;
        Ok(pos)
    }
    /// A fork may reference only a visible, committed message of this view.
    pub fn verify_message(&self, b: &Binding, anchor: &Value) -> Result<()> {
        let id = anchor["ref"].as_str().ok_or("invalid_request")?;
        let raw:String=self.0.query_row(
           "SELECT data FROM events WHERE view=? AND json_extract(data,'$.entity_id')=? ORDER BY pos DESC LIMIT 1",
            params![b.view,id],|r|r.get(0)).optional().map_err(db)?.ok_or("stale_revision")?;
        let event = parse(raw)?;
        if event["kind"] != "message.committed"
            || event["payload"]["message_id"] != id
            || event["entity_revision"] != anchor["revision"]
            || anchor["revision"].is_null()
        {
            return Err("stale_revision");
        }
        Ok(())
    }
    /// Read a contiguous slice from a replayable host. Only the source
    /// checkpoint and delivery watermarks belong in the gateway database.
    pub fn native_page(
        &self,
        b: &Binding,
        op: &str,
        body: &Value,
        previous: &Value,
        next: &Value,
        records: &[Value],
    ) -> Result<Value> {
        if self.checkpoint(b)? != *previous
            || (!previous.is_null() && previous["window_revision"] != 4)
        {
            return Err("stale_cursor");
        }
        if !matches!(op, "history.page" | "sync.pull" | "sync.snapshot")
            || next["window_revision"] != 4
            || !next["source"]
                .as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err("adaptation_incomplete");
        }
        let number = |key: &str| {
            decimal(&next[key])
                .filter(|n| *n <= 9_007_199_254_740_991)
                .ok_or("adaptation_incomplete")
        };
        let (head, extent, first) = (number("head")?, number("extent")?, number("first")?);
        if !previous.is_null() {
            let prior = decimal(&previous["extent"]).ok_or("integrity_failure")?;
            let tail = decimal(&previous["head"]).ok_or("integrity_failure")?;
            if extent < prior
                || head < tail
                || (extent == prior && (head != tail || next["source"] != previous["source"]))
            {
                return Err("stale_cursor");
            }
        }
        // Keep the fallback time stable across repeated reads when a host
        // does not expose native timestamps. Never persist arbitrary fields.
        let observed = decimal(&previous["observed_at"]).unwrap_or_else(now);
        let token = json!({"window_revision":4,"head":head.to_string(),"extent":extent.to_string(),
            "source":next["source"],"observed_at":observed.to_string()});
        // A tail-anchored reader learns the first position only when
        // paging reaches the beginning. Never infer it from a short page.
        let floor = if next.get("floor").is_some() {
            let floor = number("floor")?;
            if op != "history.page"
                || !(1 << 47..1 << 49).contains(&head)
                || !(1 << 47..=first).contains(&floor)
                || first > head
            {
                return Err("adaptation_incomplete");
            }
            floor
        } else {
            1
        };
        let window = Window {
            head,
            floor,
            first,
            observed,
            records,
            token: (&token != previous).then_some(token),
        };
        self.read_page(b, op, body, Some(window))
    }

    pub fn page(&self, b: &Binding, op: &str, body: &Value) -> Result<Value> {
        self.read_page(b, op, body, None)
    }

    fn read_page(
        &self,
        b: &Binding,
        op: &str,
        body: &Value,
        window: Option<Window<'_>>,
    ) -> Result<Value> {
        self.current(b)?;
        let tail = match &window {
            Some(w) => w.head,
            None => self.tail(b)?,
        };
        let view = &b.view;
        let requested = body["view_id"]
            .as_str()
            .or_else(|| body["page"].as_str()?.split('.').next());
        if let Some(old) = requested
            && old != view
        {
            if op == "sync.ack" {
                return Err("stale_cursor");
            }
            let reason: String = self
                .0
                .query_row(
                    "SELECT reason FROM resets WHERE old_view=? AND session=?",
                    params![old, b.session],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db)?
                .ok_or("stale_cursor")?;
            return Ok(
                json!({"resync_required":true,"reason":reason,"view_id":view,"head":tail.to_string(),"restart":"history.page"}),
            );
        }
        if op == "sync.ack" {
            let ack = decimal(&body["cursor"]).ok_or("stale_cursor")?;
            let actual:i64=self.0.query_row("UPDATE progress SET ack=max(ack,?) WHERE view=? AND delivered>=? RETURNING ack",params![ack,view,ack],|r|r.get(0)).optional().map_err(db)?.ok_or("stale_cursor")?;
            return Ok(json!({"acknowledged":actual.to_string()}));
        }
        let reverse = op == "history.page";
        let limit = body["limit"]
            .as_i64()
            .unwrap_or(if reverse { 50 } else { 64 })
            .min(256);
        let bytes = body["max_bytes"]
            .as_i64()
            .unwrap_or(524288)
            .min(7 * 1024 * 1024) as usize;
        let mut cut = decimal(&body["through"]).unwrap_or(tail);
        let mut after = decimal(&body["after"]).unwrap_or(0);
        if let Some(page) = body["page"].as_str() {
            let mut parts = page.split('.');
            if parts.next() != Some(view) || parts.clone().count() != 2 {
                return Err("stale_cursor");
            }
            cut = parts
                .next()
                .and_then(|v| v.parse().ok())
                .ok_or("stale_cursor")?;
            after = parts
                .next()
                .and_then(|v| v.parse().ok())
                .ok_or("stale_cursor")?;
        }
        if cut < 0 || after < 0 || cut > tail || after > cut {
            return Err("stale_cursor");
        }
        let ceiling = decimal(&body["before"]).unwrap_or(cut + 1);
        if ceiling > cut + 1 || ceiling <= after || limit < 1 {
            return Err("stale_cursor");
        }
        let mut items = Vec::new();
        let mut used = 2;
        let mut last = if reverse { ceiling } else { after };
        let mut fits = |len: usize, empty: bool| -> Result<bool> {
            used += len + usize::from(!empty);
            if used > bytes && empty {
                return Err("payload_too_large");
            }
            Ok(used <= bytes)
        };
        let window_floor = window.as_ref().map_or(1, |w| w.floor);
        if let Some(w) = window {
            let count = w.records.len() as i64;
            let available = ceiling - after - 1;
            if count > limit.min(available)
                || (count == 0 && available != 0)
                || w.first != if reverse { ceiling - count } else { after + 1 }
            {
                return Err("adaptation_incomplete");
            }
            let mut keys = std::collections::HashSet::new();
            for i in 0..count {
                let offset = if reverse { count - 1 - i } else { i };
                let row = &w.records[offset as usize];
                let key = row["key"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("adaptation_incomplete")?;
                if !keys.insert(key) {
                    return Err("integrity_failure");
                }
                let pos = w.first + offset;
                let id = sha256_hex(json!([view, pos, key]).to_string().as_bytes());
                let event = durable_event(b, row, pos, id, w.observed)?;
                if !fits(event.to_string().len(), items.is_empty())? {
                    break;
                }
                items.push(event);
                last = pos;
            }
            if let Some(token) = w.token {
                self.0.execute("INSERT INTO progress(view,token) VALUES(?,?) ON CONFLICT(view) DO UPDATE SET token=excluded.token",params![view,token.to_string()]).map_err(db)?;
            }
        } else {
            if self.checkpoint(b)?["window_revision"] == 4 {
                return Err("stale_cursor");
            }
            let mut stmt=self.0.prepare(if reverse{"SELECT pos,data FROM events WHERE view=? AND pos>? AND pos<? ORDER BY pos DESC LIMIT ?"}else{"SELECT pos,data FROM events WHERE view=? AND pos>? AND pos<? ORDER BY pos LIMIT ?"}).map_err(db)?;
            let mut rows = stmt
                .query(params![view, after, ceiling, limit])
                .map_err(db)?;
            while let Some(row) = rows.next().map_err(db)? {
                // Borrow the text until the next SQLite step, including rows outside the budget.
                let encoded = row.get_ref(1).map_err(db)?.as_str().map_err(db)?;
                if !fits(encoded.len(), items.is_empty())? {
                    break;
                }
                items.push(parse(encoded)?);
                last = row.get(0).map_err(db)?;
            }
        }
        let more = if reverse {
            last > window_floor
        } else {
            last < cut
        };
        if reverse {
            items.reverse()
        }
        let (field, mut result) = match op {
            "sync.pull" => (
                "events",
                json!({"view_id":view,"latest_cursor": last.to_string(), "has_more": more}),
            ),
            "sync.snapshot" => (
                "records",
                json!({
                    "snapshot_id": format!("{view}.{cut}"),
                    "snapshot_cursor": cut.to_string(),
                    "view_id": view,
                    "has_more": more,
                }),
            ),
            "history.page" => (
                "records",
                json!({"head":tail.to_string(),"view_id":view,"cut": cut.to_string(), "has_more": more}),
            ),
            _ => return Err("unsupported_capability"),
        };
        if !reverse {
            self.0
                .execute(
                    "UPDATE progress SET delivered=max(delivered,?) WHERE view=? AND delivered>=?",
                    params![last, view, after],
                )
                .map_err(db)?;
        }
        // Move the decoded rows into the reply. Passing them through json! rebuilds every record.
        result[field] = Value::Array(items);
        if more && op != "sync.pull" {
            result["next"] = json!(if reverse {
                last.to_string()
            } else {
                format!("{view}.{cut}.{last}")
            })
        }
        Ok(result)
    }
    /// Only verified, completed blobs in this binding can become tool input.
    pub fn blob(&self, peer: &str, b: &Binding, id: &str) -> Result<(Value, Vec<u8>)> {
        self.read_blob(peer, &b.session, id)
    }
    fn read_blob(&self, peer: &str, session: &str, id: &str) -> Result<(Value, Vec<u8>)> {
        let (raw, bytes): (String, Vec<u8>) = self
            .0
            .query_row(
                "SELECT meta,data FROM blobs JOIN payloads USING(id) WHERE id=? AND peer=? AND (session=?3 OR EXISTS(SELECT 1 FROM file_grants g WHERE g.peer=?2 AND g.session=?3 AND g.id=blobs.id)) AND done=1",
                params![id, peer, session],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db)?
            .ok_or("resource_unavailable")?;
        let meta = parse(raw)?;
        if meta["sha256"] != sha256_hex(&bytes)
            || decimal(&meta["bytes"]) != Some(bytes.len() as i64)
        {
            return Err("integrity_failure");
        }
        Ok((meta, bytes))
    }
    pub fn grant_file(&self, peer: &str, b: &Binding, id: &str) -> Result<Value> {
        let (meta, _) = self.read_blob(peer, "", id)?;
        self.0
            .execute(
                "INSERT OR IGNORE INTO file_grants VALUES(?,?,?)",
                params![peer, b.session, id],
            )
            .map_err(db)?;
        Ok(meta)
    }
    pub fn resource(
        &mut self,
        peer: &str,
        b: &Binding,
        op: &str,
        body: &Value,
        chunk: &[u8],
    ) -> Result<(Value, Vec<u8>)> {
        self.transfer(peer, &b.session, op, body, chunk)
    }
    pub fn transfer(
        &mut self,
        peer: &str,
        session: &str,
        op: &str,
        body: &Value,
        chunk: &[u8],
    ) -> Result<(Value, Vec<u8>)> {
        let ts = now();
        let tx = self.0.transaction().map_err(db)?;
        tx.execute(
            "DELETE FROM blobs WHERE peer=? AND done=0 AND updated<?",
            params![peer, ts.saturating_sub(3600000)],
        )
        .map_err(db)?;
        if op == "resource.begin" {
            let size = decimal(&body["bytes"])
                .filter(|n| *n <= 8388608)
                .ok_or("payload_too_large")?;
            let hash = body["sha256"].as_str().ok_or("invalid_request")?;
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            {
                return Err("invalid_request");
            }
            let key = if session.is_empty() {
                let key = body["transfer_id"]
                    .as_str()
                    .filter(|v| !v.is_empty() && v.len() <= 128)
                    .ok_or("invalid_request")?;
                if !body["name"].as_str().is_some_and(|name| !name.is_empty()) {
                    return Err("invalid_request");
                }
                let existing = tx
                    .query_row(
                        "SELECT id,meta,received FROM transfers JOIN blobs USING(peer,id)
                     WHERE peer=? AND transfer=?",
                        params![peer, key],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, i64>(2)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(db)?;
                if let Some((id, meta, received)) = existing {
                    if parse(meta)? != *body {
                        return Err("conflict");
                    }
                    return Ok((
                        json!({"upload_id":id,"offset":received.to_string()}),
                        vec![],
                    ));
                }
                Some(key)
            } else {
                None
            };
            let (active,used):(i64,i64)=tx.query_row("SELECT count(*) FILTER(WHERE done=0),coalesce(sum(size),0) FROM blobs WHERE peer=?",[peer],|r|Ok((r.get(0)?,r.get(1)?))).map_err(db)?;
            if active >= 2 || used + size > 16777216 {
                return Err("rate_limited");
            }
            let id = uid();
            tx.execute(
                "INSERT INTO blobs VALUES(?,?,?,?,?,0,?,0)",
                params![id, peer, session, body.to_string(), size, ts],
            )
            .map_err(db)?;
            if let Some(key) = key {
                tx.execute(
                    "INSERT INTO transfers VALUES(?,?,?)",
                    params![peer, key, id],
                )
                .map_err(db)?;
            }
            // Keep the cursor separate so advancing it never rewrites the media.
            tx.execute(
                "INSERT INTO payloads VALUES(?,zeroblob(?))",
                params![id, size],
            )
            .map_err(db)?;
            tx.commit().map_err(db)?;
            return Ok((json!({"upload_id":id,"offset":"0"}), vec![]));
        }
        let id = body[if op == "resource.read" {
            "resource_id"
        } else {
            "upload_id"
        }]
        .as_str()
        .ok_or("invalid_request")?;
        let (meta, size, got, done): (String, i64, i64, bool) = tx
            .query_row(
                "SELECT meta,size,received,done FROM blobs WHERE id=? AND peer=? AND (session=?3 OR (?4 AND EXISTS(SELECT 1 FROM file_grants g WHERE g.peer=?2 AND g.session=?3 AND g.id=blobs.id)))",
                params![id, peer, session,op=="resource.read"],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(db)?
            .ok_or("resource_unavailable")?;
        let mut meta = parse(meta)?;
        let offset = decimal(&body["offset"]).unwrap_or(0);
        if offset > got {
            return Err("stale_cursor");
        }
        let rowid = tx
            .query_row("SELECT rowid FROM payloads WHERE id=?", [id], |r| {
                r.get::<_, i64>(0)
            })
            .map_err(db)?;
        let open = |readonly| {
            tx.blob_open(rusqlite::MAIN_DB, c"payloads", c"data", rowid, readonly)
                .map_err(db)
        };
        let read = |length: i64| -> Result<Vec<u8>> {
            let mut bytes = vec![0; length.max(0).min(got - offset) as usize];
            if !bytes.is_empty() {
                open(true)?
                    .read_at_exact(&mut bytes, offset as usize)
                    .map_err(db)?;
            }
            Ok(bytes)
        };
        let answer = match op {
            "resource.write" => {
                let len = chunk.len() as i64;
                if done
                    || len == 0
                    || len > 32768
                    || offset + len > size
                    || body["chunk_sha256"] != sha256_hex(chunk)
                {
                    return Err("integrity_failure");
                }
                if offset < got {
                    if read(len)? != chunk {
                        return Err("conflict");
                    }
                } else {
                    open(false)?.write_at(chunk, offset as usize).map_err(db)?;
                    tx.execute(
                        "UPDATE blobs SET received=received+?,updated=? WHERE id=?",
                        params![len, ts, id],
                    )
                    .map_err(db)?;
                }
                (json!({"next_offset":(offset+len).to_string()}), vec![])
            }
            "resource.finish" => {
                if offset != 0 || got != size || meta["sha256"] != sha256_hex(&read(size)?) {
                    return Err("integrity_failure");
                }
                tx.execute("UPDATE blobs SET done=1 WHERE id=?", [id])
                    .map_err(db)?;
                meta["availability"] = json!("available");
                meta["resource_id"] = json!(id);
                (meta, vec![])
            }
            "resource.read" => {
                if !done {
                    return Err("resource_unavailable");
                }
                if body
                    .get("expected_sha256")
                    .is_some_and(|v| *v != meta["sha256"])
                {
                    return Err("integrity_failure");
                }
                let limit = body["max_bytes"]
                    .as_i64()
                    .filter(|n| (1..=262144).contains(n))
                    .ok_or("invalid_request")?;
                let data = read(limit)?;
                let next = offset + data.len() as i64;
                (
                    json!({"resource_id":id,"offset":offset.to_string(),"next_offset":next.to_string(),"eof":next==size,"sha256":meta["sha256"]}),
                    data,
                )
            }
            _ => return Err("unsupported_capability"),
        };
        tx.commit().map_err(db)?;
        Ok(answer)
    }
}
