//! Authenticated R3 session service.
use super::*;
use crate::HostAccessMode;
use crate::api::{Command, Output};
use base64::{Engine, engine::general_purpose::STANDARD};
use rovewire_core::{
    canonical::sha256_hex,
    exchange::{Binding, Journal, Result as R},
};
use rovewire_protocol::exchange::decimal;
use rovewire_protocol::manifest::{self, enabled, includes};
use serde_json::{Value, json};
use std::{path::Path, sync::Mutex};

pub(super) struct Runtime {
    store: Arc<Mutex<Journal>>,
    registry: Registry,
    pulls: Mutex<HashSet<String>>,
    grants: Vec<ControlGrant>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ControlGrant {
    peer: String,
    host: String,
    workspace: String,
    operations: Vec<String>,
}

struct Route<'a> {
    rt: &'a Runtime,
    state: &'a State,
    link: &'a Link,
}
struct Pull<'a>(&'a Runtime, String);
impl Drop for Pull<'_> {
    fn drop(&mut self) {
        if let Ok(mut set) = self.0.pulls.lock() {
            set.remove(&self.1);
        }
    }
}
fn code(err: GatewayError) -> &'static str {
    match err.code {
        ErrorCode::GrantDenied | ErrorCode::Authentication => "grant_denied",
        ErrorCode::Revoked => "revoked",
        ErrorCode::InvalidRequest => "invalid_request",
        ErrorCode::NotFound => "not_found",
        ErrorCode::StaleCursor => "stale_cursor",
        ErrorCode::Conflict => "conflict",
        ErrorCode::SessionBusy => "session_busy",
        ErrorCode::UnsupportedCapability => "unsupported_capability",
        ErrorCode::PayloadTooLarge => "payload_too_large",
        ErrorCode::Backpressure => "backpressure",
        ErrorCode::ExecutionFailed => "execution_failed",
        ErrorCode::OutcomeUnknown => "outcome_unknown",
        _ => "gateway_unavailable",
    }
}
fn s(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or_default().into()
}
fn handle(peer: &str, host: &str, workspace: &str, native: &str) -> String {
    sha256_hex(
        json!([peer, host, workspace, native])
            .to_string()
            .as_bytes(),
    )
}
// Only ordinary Core-backed starts get this correlation. The original R3
// digest covers the full envelope; also bind the private routing decision
// and the client ID used to rebuild the receipt. No prompt or blob is copied.
fn start_origin(digest: &str, client: &str, b: &Binding) -> String {
    sha256_hex(
        json!([
            "r3.message.submit.start",
            digest,
            client,
            b.session,
            b.binding,
            b.local,
            b.adapter,
            b.host,
            b.workspace
        ])
        .to_string()
        .as_bytes(),
    )
}

fn start_receipt(id: &str, client: &str, r: crate::TurnOutcome) -> Value {
    let mut receipt = json!({"receipt_id":id,"client_message_id":client,"entity_id":r.task_id,"state":"accepted","effect":"admitted"});
    if let Some(attempt) = r.attempt_id {
        receipt["attempt_id"] = json!(attempt)
    }
    json!({"receipt":receipt})
}
fn receipt(x: &Exchange) -> Value {
    json!({"receipt_id":x.request_id,"state":"completed","effect":"applied"})
}
fn restricted(op: &str) -> bool {
    !matches!(
        op,
        "host.describe"
            | "catalog.list"
            | "catalog.search"
            | "session.create"
            | "session.bind"
            | "history.page"
            | "sync.snapshot"
            | "sync.pull"
            | "sync.ack"
            | "state.read"
            | "state.wait"
            | "live.baseline"
            | "live.pull"
            | "request.lookup"
            | "message.submit"
            | "resource.read"
            | "resource.begin"
            | "resource.write"
            | "resource.finish"
    )
}
impl Runtime {
    pub(super) fn open(path: &Path, registry: Registry) -> Result<Self, GatewayError> {
        Ok(Self {
            store: Arc::new(Mutex::new(
                Journal::open(path).map_err(|_| GatewayError::unavailable())?,
            )),
            registry,
            pulls: Mutex::default(),
            grants: match std::env::var("ROVEWIRE_R3_CONTROL_GRANTS") {
                Ok(raw) => serde_json::from_str(&raw).map_err(|_| {
                    GatewayError::new(ErrorCode::InvalidRequest, "invalid R3 control grant list")
                })?,
                Err(std::env::VarError::NotPresent) => vec![],
                Err(_) => return Err(GatewayError::unavailable()),
            },
        })
    }
    async fn db<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Journal) -> R<T> + Send + 'static,
    ) -> R<T> {
        let db = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let mut j = db.lock().map_err(|_| "gateway_unavailable")?;
            f(&mut j)
        })
        .await
        .map_err(|_| "gateway_unavailable")?
    }
    pub(super) async fn file(
        &self,
        state: &State,
        link: &Link,
        op: String,
        body: Value,
    ) -> R<Value> {
        let route = Route {
            rt: self,
            state,
            link,
        };
        route.check().await?;
        let peer = link.requester.clone();
        if op == "grant" {
            let owner = peer.clone();
            let sid = s(&body, "session_id");
            let b = self.db(move |j| j.binding(&owner, &sid)).await?;
            if b.binding != body["binding_id"] || b.mode != "continue" {
                return Err("grant_denied");
            }
            route.allowed(&b.host, &b.workspace, true, false)?;
            return self
                .db(move |j| j.grant_file(&peer, &b, &s(&body, "resource_id")))
                .await;
        }
        let action = match op.as_str() {
            "begin" => "resource.begin",
            "write" => "resource.write",
            "finish" => "resource.finish",
            "read" => "resource.read",
            _ => return Err("invalid_request"),
        };
        let bytes = if op == "write" {
            STANDARD
                .decode(s(&body, "data"))
                .map_err(|_| "invalid_request")?
        } else {
            vec![]
        };
        self.db(move |j| {
            let (mut answer, chunk) = j.transfer(&peer, "", action, &body, &bytes)?;
            if op == "read" {
                answer["data"] = json!(STANDARD.encode(chunk))
            }
            Ok(answer)
        })
        .await
    }
    pub(super) async fn exchange(&self, state: &State, link: &Link, x: &Exchange) -> Value {
        let route = Route {
            rt: self,
            state,
            link,
        };
        match route.run(x).await {
            Ok(v) if x.matches(&v) => v,
            Ok(_) => x.reply(Err(if x.is_mutation() {
                "outcome_unknown"
            } else {
                "adaptation_incomplete"
            })),
            Err(e) => x.reply(Err(e)),
        }
    }
}

impl Route<'_> {
    async fn check(&self) -> R<()> {
        if !self
            .state
            .allowed_peers
            .contains(&self.link.conn.remote_id())
        {
            return Err("grant_denied");
        }
        if let Some(core) = &self.state.core {
            core.check_r3(self.link.requester.clone())
                .await
                .map_err(code)?
        }
        Ok(())
    }
    fn connection(&self, host: &str) -> R<&LocalConnection> {
        self.rt.registry.get(host, self.link.conn.remote_id())
    }
    fn allowed(&self, h: &str, w: &str, write: bool, create: bool) -> R<()> {
        self.connection(h)?
            .permits(self.link.conn.remote_id(), w, write, create)
            .then_some(())
            .ok_or("grant_denied")
    }
    fn grant(&self, h: &str, w: &str, op: &str) -> bool {
        !restricted(op)
            || self.rt.grants.iter().any(|g| {
                g.host == h
                    && (w.is_empty() || g.workspace == w)
                    && g.peer == self.link.requester
                    && g.operations.iter().any(|s| s == op)
            })
    }
    fn project(&self, m: &mut Value, h: &str, w: &str, write: bool) {
        let before = Journal::fingerprint(m);
        manifest::restrict(m, |name| {
            self.grant(h, w, name)
                && (write
                    || matches!(
                        name,
                        "history.page"
                            | "sync.snapshot"
                            | "sync.pull"
                            | "sync.ack"
                            | "state.read"
                            | "state.wait"
                            | "live.baseline"
                            | "live.pull"
                            | "request.lookup"
                    ))
        });
        if Journal::fingerprint(m) != before {
            m["profile_epoch"] = json!(Journal::fingerprint(m))
        }
    }
    async fn describe(&self, h: &str, x: &Exchange) -> R<Value> {
        let c = self.connection(h)?;
        c.probe(self.link.conn.remote_id()).await.map_err(code)?;
        let data = json!({"method":"host_exchange","revision":3,"op":"host.describe","request_id":x.request_id,"body":{},"target":{}});
        let reply = c
            .exchange(self.link.conn.remote_id(), data)
            .await
            .map_err(code)?;
        let m = &reply["result"]["hosts"][0];
        if reply["op"] != "host.describe"
            || reply["revision"] != 3
            || reply["request_id"] != x.request_id
            || m["host_ref"] != h
            || !manifest::validate(m)
        {
            return Err("adaptation_incomplete");
        }
        Ok(m.clone())
    }
    async fn api(&self, req: Command) -> R<Output> {
        let data = self
            .state
            .core
            .as_ref()
            .ok_or("gateway_unavailable")?
            .call(
                self.link.requester.clone(),
                self.link.selected.clone(),
                req,
                self.link.windows.clone(),
            )
            .await
            .map_err(code)?;
        decode::<Reply<Output>>(&data.bytes)
            .and_then(Reply::into_result)
            .map_err(code)
    }
    async fn attachments(
        &self,
        b: &Binding,
        items: &[Value],
    ) -> R<Vec<rovewire_core::host::AttemptAttachment>> {
        let mut refs = Vec::new();
        let mut total = 0;
        let mut files = false;
        for item in items {
            let (peer, binding, id) = (
                self.link.requester.clone(),
                b.clone(),
                s(item, "resource_id"),
            );
            let (meta, bytes) = self.rt.db(move |j| j.blob(&peer, &binding, &id)).await?;
            total += bytes.len();
            if total > 16777216 {
                return Err("payload_too_large");
            }
            let media_type = s(&meta, "media_type");
            if item["type"] != meta["kind"]
                || match s(item, "type").as_str() {
                    "file" => {
                        files = true;
                        media_type != "application/octet-stream"
                    }
                    "image" => {
                        files
                            || !matches!(
                                media_type.as_str(),
                                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                            )
                    }
                    _ => true,
                }
            {
                return Err("unsupported_semantics");
            }
            crate::attachments::validate_image(&media_type, &bytes).map_err(code)?;
            let root = self
                .state
                .host
                .as_ref()
                .ok_or("gateway_unavailable")?
                .select(&b.host)
                .map_err(code)?
                .settings()
                .data_dir()
                .to_owned();
            let size = bytes.len() as u64;
            let path =
                tokio::task::spawn_blocking(move || crate::attachments::materialize(&root, &bytes))
                    .await
                    .map_err(|_| "gateway_unavailable")??;
            let attachment = rovewire_core::host::AttemptAttachment {
                path,
                sha256: s(&meta, "sha256"),
                bytes: size,
                media_type,
                name: meta["name"].as_str().unwrap_or("attachment").into(),
            };
            refs.push(attachment);
        }
        Ok(refs)
    }

    async fn executor_open(&self, h: &str, w: &str, x: &Exchange) -> R<(Binding, Value)> {
        let request_id = x.request_id.clone();
        let mode = if x.body["mode"] == "read" {
            HostAccessMode::Read
        } else {
            HostAccessMode::Continue
        };
        let (local, adapter, native, title) = if x.op == "session.create" {
            if x.body.get("provider_id").is_some() {
                return Err("unsupported_semantics");
            }
            let mut profile = x.body["profile"].clone();
            profile["schema"] = json!("rovewire.agent-profile.v1");
            profile["workspace_id"] = json!(w);
            let Output::Create(r) = self
                .api(Command::Create {
                    request_id,
                    host_ref: h.into(),
                    workspace_id: w.into(),
                    profile_json: profile.to_string(),
                })
                .await?
            else {
                return Err("outcome_unknown");
            };
            (
                r.session_id,
                r.binding_id,
                r.native_session_id,
                String::new(),
            )
        } else {
            let Output::Catalog(c) = self
                .api(Command::Catalog {
                    host_refs: vec![h.into()],
                    workspace_ids: vec![],
                })
                .await?
            else {
                return Err("gateway_unavailable");
            };
            let entry = c
                .sessions
                .into_iter()
                .find(|e| {
                    handle(
                        &self.link.requester,
                        h,
                        &e.workspace_id,
                        &e.native_session_id,
                    ) == x.body["native_handle"]
                })
                .ok_or("not_found")?;
            if entry.workspace_id != w || mode == HostAccessMode::Continue && !entry.owned {
                return Err("grant_denied");
            }
            let native = entry.native_session_id.clone();
            let title = entry.title.clone();
            let data = self
                .state
                .core
                .as_ref()
                .ok_or("gateway_unavailable")?
                .bind_catalog_session(
                    self.link.requester.clone(),
                    request_id,
                    entry,
                    mode,
                    x.body["max_entries"].as_u64().map(|n| n as u32),
                )
                .await
                .map_err(code)?;
            let Output::Bind(r) = decode::<Reply<Output>>(&data.bytes)
                .and_then(Reply::into_result)
                .map_err(code)?
            else {
                return Err("outcome_unknown");
            };
            (r.session_id, r.binding_id, native, title)
        };
        let b = Binding::new(h, w, &native, &local, &adapter, mode.as_str());
        Ok((
            b,
            self.entry(h, w, &native, &title, mode != HostAccessMode::Continue),
        ))
    }
    fn entry(&self, h: &str, w: &str, native: &str, title: &str, read_only: bool) -> Value {
        json!({"workspace_id":w,"native_handle":handle(&self.link.requester,h,w,native),"title":title,"read_only":read_only,"state":"unknown","occupancy":"external_unknown","pending_interactions_summary":{"count":null,"kinds":[],"blocking":null,"claimable":false,"unclaimed":false}})
    }
    async fn start(&self, x: &Exchange, b: &Binding, digest: &str) -> R<Value> {
        let body = &x.body;
        let request_id = x.request_id.clone();
        let client = body["client_message_id"]
            .as_str()
            .ok_or("invalid_request")?;
        let origin = start_origin(digest, client, b);
        let prompt = s(&body["content"][0], "text");
        let content = body["content"].as_array().ok_or("invalid_request")?;
        let req = Command::Submit {
            request_id: request_id.clone(),
            session_id: b.local.clone(),
            prompt,
            files: self.attachments(b, &content[1..]).await?,
        };
        let data = self
            .state
            .core
            .as_ref()
            .ok_or("gateway_unavailable")?
            .r3_admit(
                self.link.requester.clone(),
                self.link.selected.clone(),
                req,
                origin,
            )
            .await
            .map_err(code)?;
        let response = decode::<Reply<Output>>(&data.bytes)
            .and_then(Reply::into_result)
            .map_err(code)?;
        let Output::Submit(r) = response else {
            return Err("outcome_unknown");
        };
        Ok(start_receipt(&x.request_id, client, r))
    }
    async fn binding(&self, t: &Value) -> R<Binding> {
        let (peer, id) = (self.link.requester.clone(), s(t, "session_id"));
        let b = self.rt.db(move |j| j.binding(&peer, &id)).await?;
        if b.binding != t["binding_id"] {
            return Err("stale_binding");
        }
        Ok(b)
    }
    async fn replay(
        &self,
        x: &Exchange,
        id: &str,
        digest: &str,
        route: &Value,
        saved: Option<Value>,
    ) -> R<Value> {
        let h = &s(route, "host");
        let w = &s(route, "workspace");
        let op = &s(route, "op");
        self.allowed(h, w, route["write"] == true, op == "session.create")?;
        if !self.grant(h, w, op) {
            return Err("grant_denied");
        }
        let mut response = saved;
        if response.is_none()
            && let Some(client) = route["start_client_message_id"].as_str()
        {
            let b = self.binding(&route["target"]).await?;
            if b.host != *h || b.workspace != *w || b.mode != "continue" {
                return Err("stale_binding");
            }
            let conn = self.connection(h)?;
            let result = if matches!(conn, LocalConnection::Executor(_)) && route["mode"] == "start"
            {
                let origin = start_origin(digest, client, &b);
                self.state
                    .core
                    .as_ref()
                    .ok_or("gateway_unavailable")?
                    .r3_receipt(self.link.requester.clone(), id.into(), b.local, origin)
                    .await
                    .map_err(code)?
                    .map(|r| start_receipt(id, client, r))
            } else {
                let lookup = json!({"method":"host_exchange","revision":3,"request_id":x.request_id,"op":"request.lookup","target":{},"body":{"original_request_id":id},"route":{"session":b.adapter,"digest":digest,"client_message_id":client}});
                let r = conn
                    .exchange(self.link.conn.remote_id(), lookup)
                    .await
                    .map_err(|_| "outcome_unknown")?;
                if r["request_id"] == x.request_id
                    && r["revision"] == 3
                    && r["op"] == "request.lookup"
                    && r["result"]["found"] == true
                {
                    r["result"].get("result").cloned()
                } else {
                    None
                }
            };
            if let Some(result) = result
                && result["receipt"]["receipt_id"] == id
                && result["receipt"]["client_message_id"] == client
            {
                response = Some(json!({"revision":3,"op":op,"request_id":id,"result":result}));
            }
        }
        if x.op != "request.lookup" {
            return response.ok_or("outcome_unknown");
        }
        Ok(x.reply(Ok(match response{
            Some(v) if v.get("error").is_some()=>json!({"found":true,"error":v["error"]}),
            Some(v)=>json!({"found":true,"receipt":v["result"]["receipt"],"result":v["result"]}),
            None=>json!({"found":true,"receipt":{"receipt_id":id,"state":"outcome_unknown","effect":"unknown"}}),
        })))
    }
    async fn run(&self, x: &Exchange) -> R<Value> {
        self.check().await?;
        x.validate()?;
        let peer = self.link.requester.clone();
        let remote = self.link.conn.remote_id();
        let op = x.op.as_str();
        if op == "host.describe" {
            let mut hosts = vec![];
            let mut failures = vec![];
            for h in self.rt.registry.visible(remote) {
                if x.body.get("host_refs").is_some() && !includes(&x.body["host_refs"], h) {
                    continue;
                }
                match self.describe(h, x).await {
                    Ok(mut profile) => {
                        self.project(&mut profile, h, "", true);
                        hosts.push(profile)
                    }
                    Err(e) => failures.push(json!({"host_ref":h,"error":x.reply(Err(e))["error"]})),
                }
            }
            return Ok(x.reply(Ok(json!({"hosts":hosts,"failures":failures}))));
        }
        let lookup = op == "request.lookup";
        let id = if lookup {
            s(&x.body, "original_request_id")
        } else {
            x.request_id.clone()
        };
        let intent = serde_json::to_value(x).map_err(|_| "invalid_request")?;
        let digest = Journal::fingerprint(&intent);
        if lookup || x.is_mutation() {
            let (p, i) = (peer.clone(), id.clone());
            if let Some((previous, route, saved)) = self.rt.db(move |j| j.lookup(&p, &i)).await? {
                if !lookup && previous != digest {
                    return Err("conflict");
                }
                return self.replay(x, &id, &previous, &route, saved).await;
            }
            if lookup {
                return Ok(x.reply(Ok(json!({"found":false}))));
            }
        }
        let t = &x.target;
        let bound = if t.get("session_id").is_some() {
            Some(self.binding(t).await?)
        } else {
            None
        };
        let h = &bound
            .as_ref()
            .map_or_else(|| s(t, "host_ref"), |b| b.host.clone());
        let w = &bound
            .as_ref()
            .map_or_else(|| s(t, "workspace_id"), |b| b.workspace.clone());
        let write = x.is_mutation() && x.body["mode"] != "read" || restricted(op);
        let conn = self.connection(h)?;
        if !w.is_empty() {
            self.allowed(
                h,
                w,
                write,
                matches!(op, "session.create" | "session.fork" | "session.clone"),
            )?
        }
        if !self.grant(h, w, op) || write && bound.as_ref().is_some_and(|b| b.mode != "continue") {
            return Err("grant_denied");
        }
        let mut profile = self.describe(h, x).await?;
        let generation = s(&profile, "profile_id");
        if bound.as_ref().is_some_and(|b| b.generation != generation) {
            return Err("stale_binding");
        }
        let native_epoch = profile["profile_epoch"].clone();
        self.project(
            &mut profile,
            h,
            if bound.is_some() { w } else { "" },
            bound.as_ref().is_none_or(|b| b.mode == "continue"),
        );
        if !enabled(&profile, op) || x.requires.iter().any(|k| !enabled(&profile, k)) {
            return Err("unsupported_capability");
        }
        if !x.if_match.is_null() && x.if_match["profile_epoch"] != profile["profile_epoch"] {
            return Err("stale_revision");
        }
        let feature = &profile["operations"][op];
        for (key, field) in [("action", "modes"), ("kind", "kinds"), ("scope", "scopes")] {
            if let Some(v) = x.body[key].as_str()
                && !includes(&feature[field], v)
            {
                return Err("unsupported_semantics");
            }
        }
        let executor = matches!(conn, LocalConnection::Executor(_));
        if op == "message.submit" {
            let mode = s(&x.body, "mode");
            let content = x.body["content"].as_array().ok_or("invalid_request")?;
            if !includes(&feature["modes"], &mode)
                || content
                    .iter()
                    .any(|p| !includes(&profile["content"], &s(p, "type")))
            {
                return Err("unsupported_semantics");
            }
            if mode != "start" {
                let lane = feature["placements"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|l| l["mode"] == mode)
                    .ok_or("unsupported_semantics")?;
                if lane["requires_turn"] == true && x.if_match.get("turn_id").is_none()
                    || (lane["requires_queue_revision"] == true)
                        != x.if_match.get("queue_revision").is_some()
                {
                    return Err("stale_revision");
                }
            }
            if executor
                && mode == "start"
                && (content[0]["type"] != "text"
                    || content[1..].iter().any(|p| p["type"] == "text")
                    || s(&content[0], "text").trim_start().starts_with(['!', '/']))
            {
                return Err("unsupported_semantics");
            }
        }
        if op == "extension.invoke"
            && !profile["extensions"].as_array().unwrap().iter().any(|e| {
                ["namespace", "version", "action"]
                    .iter()
                    .all(|k| e[k] == x.body[k])
            })
        {
            return Err("unsupported_capability");
        }
        if let Some(keys) = x.body["keys"].as_array() {
            for key in keys {
                if !includes(&feature["kinds"], key.as_str().unwrap_or("")) {
                    return Err("unsupported_capability");
                }
                let grant = match key.as_str() {
                    Some("session.interactions") => "interaction.read",
                    Some("session.permissions") => "permission.list",
                    Some("session.model") => "model.list",
                    _ => continue,
                };
                if !enabled(&profile, grant) {
                    return Err("grant_denied");
                }
            }
        }
        if x.is_mutation() {
            let mut route = json!({"host":h,"workspace":w,"op":op,"write":write,"target":t});
            if op == "message.submit" {
                route["start_client_message_id"] = x.body["client_message_id"].clone();
                route["mode"] = x.body["mode"].clone()
            }
            let (p, i) = (peer.clone(), id.clone());
            self.rt
                .db(move |j| j.reserve(&p, &i, &intent, &route))
                .await?;
        }
        let mut local = serde_json::to_value(x).map_err(|_| "invalid_request")?;
        local["method"] = json!("host_exchange");
        if !x.if_match.is_null() {
            local["if_match"]["profile_epoch"] = native_epoch
        }
        if let Some(b) = &bound {
            if !executor && op == "message.submit" {
                let mut total = 0;
                let mut media = serde_json::Map::new();
                for part in x.body["content"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|p| p["type"] != "text")
                {
                    let (owner, item, key) = (peer.clone(), b.clone(), s(part, "resource_id"));
                    let (meta, bytes) = self.rt.db(move |j| j.blob(&owner, &item, &key)).await?;
                    total += bytes.len();
                    if total > 16 * 1024 * 1024 {
                        return Err("payload_too_large");
                    }
                    if part["type"] != "image" || meta["kind"] != "image" {
                        return Err("unsupported_semantics");
                    }
                    crate::attachments::validate_image(&s(&meta, "media_type"), &bytes)
                        .map_err(code)?;
                    media.insert(
                        s(part, "id"),
                        json!({"media_type":meta["media_type"],"data":STANDARD.encode(bytes)}),
                    );
                }
                if !media.is_empty() {
                    local["resources"] = Value::Object(media);
                }
            }
            local["route"] = json!({"session":b.adapter,"mode":b.mode,"workspace_id":w,"digest":digest,"view_id":b.view});
        }
        let mut reply = match op {
            "catalog.list" | "catalog.search" if executor => {
                let Output::Catalog(c) = self
                    .api(Command::Catalog {
                        host_refs: vec![h.clone()],
                        workspace_ids: vec![],
                    })
                    .await?
                else {
                    return Err("gateway_unavailable");
                };
                let query = s(&x.body, "query").to_lowercase();
                let selected = |id: &str| {
                    x.body.get("workspace_ids").is_none() || includes(&x.body["workspace_ids"], id)
                };
                let workspaces = c
                    .workspaces
                    .iter()
                    .filter(|r| selected(&r.workspace_id))
                    .map(|r| json!({"workspace_id":r.workspace_id,"label":r.title}))
                    .collect::<Vec<_>>();
                let limit = x.body["limit"].as_u64().unwrap_or(50) as usize;
                let offset = if x.body.get("page").is_some() {
                    decimal(&x.body["page"]).ok_or("stale_cursor")? as usize
                } else {
                    0
                };
                let mut sessions = c
                    .sessions
                    .iter()
                    .filter(|v| {
                        selected(&v.workspace_id) && v.title.to_lowercase().contains(&query)
                    })
                    .skip(offset)
                    .take(limit + 1)
                    .map(|v| {
                        self.entry(h, &v.workspace_id, &v.native_session_id, &v.title, !v.owned)
                    })
                    .collect::<Vec<_>>();
                let more = sessions.len() > limit;
                sessions.truncate(limit);
                let mut value =
                    json!({"workspaces":workspaces,"sessions":sessions,"has_more":more});
                if more {
                    value["next"] = json!((offset + limit).to_string())
                }
                x.reply(Ok(value))
            }
            "session.create" | "session.bind" if executor => {
                let (binding, entry) = self.executor_open(h, w, x).await?;
                return self
                    .publish(x, binding, profile, entry, op == "session.bind", "0".into())
                    .await;
            }
            "message.submit" if executor && x.body["mode"] == "start" => {
                let result = self.start(x, bound.as_ref().unwrap(), &digest).await?;
                x.reply(Ok(result))
            }
            op if op.starts_with("resource.") => {
                let b = bound.clone().unwrap();
                let (p, action, body) = (peer.clone(), op.to_owned(), x.body.clone());
                let data = if op == "resource.write" {
                    STANDARD
                        .decode(s(&body, "data"))
                        .map_err(|_| "invalid_request")?
                } else {
                    vec![]
                };
                let (mut value, chunk) = self
                    .rt
                    .db(move |j| j.resource(&p, &b, &action, &body, &data))
                    .await?;
                if op == "resource.read" {
                    value.as_object_mut().unwrap().remove("resource_id");
                    value["data"] = json!(STANDARD.encode(chunk))
                } else {
                    if op == "resource.finish" {
                        value = json!({"resource_id":value["resource_id"],"bytes":value["bytes"],"sha256":value["sha256"]})
                    }
                    value["receipt"] = receipt(x);
                }
                x.reply(Ok(value))
            }
            "sync.pull" | "sync.ack" | "history.page" | "sync.snapshot" => {
                let b = bound.unwrap();
                self.history(x, b, local).await?
            }
            _ => {
                let mut data = conn.exchange(remote, local).await.map_err(|e| {
                    if x.is_mutation() {
                        "outcome_unknown"
                    } else {
                        code(e)
                    }
                })?;
                if !x.matches(&data) {
                    return Err(if x.is_mutation() {
                        "outcome_unknown"
                    } else {
                        "adaptation_incomplete"
                    });
                }
                if data.get("result").is_some() {
                    let r = &mut data["result"];
                    match op {
                        "session.create" | "session.bind" | "session.fork" | "session.clone" => {
                            if r["session"]["workspace_id"] != *w
                                || r["manifest"]["host_ref"] != *h
                                || op == "session.bind"
                                    && (r["session"]["native_handle"] != x.body["native_handle"]
                                        || r["mode"] != x.body["mode"])
                            {
                                return Err("outcome_unknown");
                            }
                            let b = Binding::new(
                                h,
                                w,
                                &s(&r["session"], "native_handle"),
                                &s(r, "session_id"),
                                &s(r, "binding_id"),
                                &s(r, "mode"),
                            );
                            return self
                                .publish(
                                    x,
                                    b,
                                    profile,
                                    r["session"].clone(),
                                    r["persisted"] == true,
                                    s(r, "head"),
                                )
                                .await;
                        }
                        "catalog.list" | "catalog.search" => {
                            for k in ["sessions", "workspaces"] {
                                r[k].as_array_mut().unwrap().retain(|v| {
                                    conn.permits(remote, &s(v, "workspace_id"), false, false)
                                })
                            }
                        }
                        "state.read" | "state.wait" => {
                            if !manifest::validate(&r["capabilities"]) {
                                return Err("adaptation_incomplete");
                            }
                            self.project(
                                &mut r["capabilities"],
                                h,
                                w,
                                bound.as_ref().unwrap().mode == "continue",
                            );
                            r["profile_epoch"] = r["capabilities"]["profile_epoch"].clone();
                            for (k, grant) in [
                                ("pending", "interaction.read"),
                                ("permissions", "permission.list"),
                                ("model", "model.list"),
                            ] {
                                if !enabled(&profile, grant) {
                                    r.as_object_mut().unwrap().remove(k);
                                }
                            }
                            for (k, permission) in [
                                ("can_submit", "message.submit"),
                                ("can_cancel", "attempt.cancel"),
                                ("can_respond", "interaction.respond"),
                                ("can_steer", "message.submit"),
                                ("can_release", "session.release"),
                            ] {
                                if !enabled(&profile, permission)
                                    || r["occupancy"] == "external_locked"
                                {
                                    r["controls"][k] = json!(false)
                                }
                            }
                        }
                        _ => (),
                    }
                }
                data
            }
        };
        self.check().await?;
        if !x.matches(&reply) {
            return Err(if x.is_mutation() {
                "outcome_unknown"
            } else {
                "adaptation_incomplete"
            });
        }
        if x.is_mutation() {
            if let Some(r) = reply["result"].get("receipt")
                && !includes(&feature["receipts"], &s(r, "state"))
            {
                return Err("outcome_unknown");
            }
            let saved = reply.take();
            reply = self
                .rt
                .db(move |j| {
                    j.finish(&peer, &id, &saved)?;
                    Ok(saved)
                })
                .await
                .map_err(|_| "outcome_unknown")?;
        }
        Ok(reply)
    }
    async fn publish(
        &self,
        x: &Exchange,
        mut b: Binding,
        mut m: Value,
        entry: Value,
        persisted: bool,
        head: String,
    ) -> R<Value> {
        self.check().await?;
        b.generation = s(&m, "profile_id");
        self.project(&mut m, &b.host, &b.workspace, b.mode == "continue");
        b.profile_epoch = s(&m, "profile_epoch");
        b.policy = Journal::fingerprint(&m["operations"]);
        let (peer, id, x) = (self.link.requester.clone(), x.request_id.clone(), x.clone());
        self.rt.db(move|j|j.finish_binding(&peer,&id,&b,|winner|{
            let mut result=json!({"receipt":receipt(&x),"session_id":winner.session,"binding_id":winner.binding,"mode":winner.mode,"session":entry,"manifest":m,"view_id":winner.view,"head":head,"persisted":persisted});
            if matches!(x.op.as_str(),"session.clone"|"session.fork"){result["parent_session_id"]=x.target["session_id"].clone();result["anchor"]=x.body["anchor"].clone()}
            x.reply(Ok(result))
        })).await
    }
    async fn history(&self, x: &Exchange, b: Binding, mut local: Value) -> R<Value> {
        if !self
            .rt
            .pulls
            .lock()
            .map_err(|_| "gateway_unavailable")?
            .insert(b.view.clone())
        {
            return Err("backpressure");
        }
        let _guard = Pull(self.rt, b.view.clone());
        if x.op != "sync.ack"
            && x.body.get("page").is_none()
            && x.body.get("through").is_none()
            && x.body.get("view_id").is_none_or(|v| v == &b.view)
        {
            // Import the entire fixed native cut before serving its latest page.
            for batch in 0..128 {
                let item = b.clone();
                let prior = self.rt.db(move |j| j.checkpoint(&item)).await?;
                local["route"]["checkpoint"] = prior.clone();
                local["route"]["import"] = json!(true);
                let v = self
                    .connection(&b.host)?
                    .exchange(self.link.conn.remote_id(), local.clone())
                    .await
                    .map_err(code)?;
                if v["revision"] != 3 || v["request_id"] != x.request_id || v["op"] != x.op {
                    return Err("adaptation_incomplete");
                }
                if v.get("error").is_some() && x.matches(&v) {
                    return Ok(v);
                }
                let r = &v["result"];
                if r["resync_required"] == true {
                    let (peer, reason) = (self.link.requester.clone(), s(r, "reason"));
                    let next = self.rt.db(move |j| j.reset(&peer, &b, &reason)).await?;
                    return Ok(x.reply(Ok(json!({"resync_required":true,"reason":r["reason"],"view_id":next.view,"head":r["head"],"restart":"history.page"}))));
                }
                if r["has_more"] == true && r["checkpoint"] == prior {
                    return Err("stale_cursor");
                }
                let next = r["checkpoint"].clone();
                let records = r["records"]
                    .as_array()
                    .filter(|a| a.len() <= 256)
                    .ok_or("adaptation_incomplete")?
                    .clone();
                if next.is_null() {
                    return Err("adaptation_incomplete");
                }
                let item = b.clone();
                self.rt
                    .db(move |j| j.ingest(&item, &prior, &next, &records))
                    .await?;

                if r["has_more"] != true {
                    break;
                }
                if batch == 127 {
                    return Err("backpressure");
                }
            }
        }
        let (body, op) = (x.body.clone(), x.op.clone());
        self.rt
            .db(move |j| j.page(&b, &op, &body))
            .await
            .map(|p| x.reply(Ok(p)))
    }
}
