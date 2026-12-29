//! Authenticated R3 session service.
use super::*;
use crate::HostAccessMode;
use crate::api::{Command, Output};
use crate::core_service::HostRequest;
use crate::host_registry::Lease;
use base64::{Engine, engine::general_purpose::STANDARD};
use rovewire_core::{
    canonical::sha256_hex,
    exchange::{Binding, Journal, Result as R},
};
use rovewire_protocol::exchange::decimal;
use rovewire_protocol::manifest::{self, enabled, includes};
use serde_json::{Value, json};
use std::{path::Path, sync::Mutex};
use tokio::time::{Instant, timeout_at};

mod live;
mod media;
pub(super) use live::LiveCuts;

const DESCRIBE_TIMEOUT: Duration = Duration::from_secs(6);

async fn describe_batch<F: Future<Output = R<Value>>>(
    requests: impl ExactSizeIterator<Item = F>,
    deadline: Instant,
    per_host: Duration,
) -> Vec<R<Value>> {
    // Unfinished and unstarted requests both report a per-host failure.
    let mut replies = vec![Err("timeout"); requests.len()];
    // Take only the next request and its output slot under the lock.
    let queue = Mutex::new(requests.zip(&mut replies));
    let worker = || async {
        while Instant::now() < deadline {
            let Some((request, slot)) = queue.lock().unwrap().next() else {
                break;
            };
            let by = deadline.min(Instant::now() + per_host);
            if let Ok(reply) = timeout_at(by, request).await {
                *slot = reply;
            }
        }
    };
    // Four independent workers refill as soon as a slot frees up. Borrowing
    // the requests keeps cancellation scoped to the incoming exchange.
    tokio::join!(worker(), worker(), worker(), worker());
    replies
}

pub(super) struct Runtime {
    store: Arc<Mutex<Journal>>,
    pub(super) registry: Registry,
    pulls: Mutex<HashSet<String>>,
    media_slots: Arc<Semaphore>,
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
struct Opened {
    entry: Value,
    persisted: bool,
    head: String,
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
            | "session.fork_latest"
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
fn requires_create(op: &str) -> bool {
    matches!(
        op,
        "session.create" | "session.fork" | "session.fork_latest" | "session.clone"
    )
}

const SELECTIONS: [&str; 4] = [
    "model.select",
    "reasoning.select",
    "permission.select",
    "mode.select",
];

// DSH selects both the model and its effort via the same native setter.
// Only that host can advertise a combined session and default scope.
fn selection_scope(conn: &LocalConnection, op: &str, scope: &Value) -> bool {
    scope == "session"
        || (matches!(op, "model.select" | "reasoning.select")
            && scope == "session_and_host_default"
            && matches!(conn, LocalConnection::Framed(host)
                if host.desktop_agent.as_deref() == Some("dsh")))
}

// A view may have been populated before a workspace grant changed. Apply the
// same projection to fresh imports, cached pages and live responses.
fn restrict_tool_details(value: &mut Value) {
    let Some(fields) = value.as_object_mut() else {
        return;
    };
    if fields.contains_key("tool")
        || matches!(
            fields.get("kind").and_then(Value::as_str),
            Some("tool_execution" | "tool_call" | "tool_result")
        )
    {
        fields.remove("text");
        fields.remove("detail_ref");
        fields.insert("availability".into(), json!("restricted"));
    }
    if let Some(tool) = fields.get_mut("tool").and_then(Value::as_object_mut) {
        tool.retain(|key, _| {
            matches!(
                key.as_str(),
                "call_id"
                    | "parent_call_id"
                    | "root_call_id"
                    | "name"
                    | "phase"
                    | "status"
                    | "duration_ms"
            )
        });
        tool.insert("arguments_state".into(), json!("restricted"));
    }
    if let Some(payload) = fields.get_mut("payload") {
        restrict_tool_details(payload);
    }
    for key in ["records", "events", "frames", "blocks"] {
        if let Some(items) = fields.get_mut(key).and_then(Value::as_array_mut) {
            items.iter_mut().for_each(restrict_tool_details);
        }
    }
}

// The same grant governs advertised keys, explicit reads and unsolicited fields.
const PRIVATE_STATE: [(&str, &str, &str); 4] = [
    ("session.interactions", "pending", "interaction.read"),
    ("session.permissions", "permissions", "permission.list"),
    ("session.mode", "mode", "mode.list"),
    ("session.model", "model", "model.list"),
];

fn restrict_state_kinds(manifest: &mut Value, request_profile: Option<&Value>) {
    for (key, _, grant) in PRIVATE_STATE {
        // A state reply can include a newer manifest. Its keys must be readable
        // under both snapshots, just like the fields returned with it.
        if enabled(manifest, grant) && request_profile.is_none_or(|p| enabled(p, grant)) {
            continue;
        }
        for op in ["state.read", "state.wait"] {
            if let Some(kinds) = manifest["operations"][op]["kinds"].as_array_mut() {
                kinds.retain(|kind| kind != key);
            }
        }
    }
}

fn finish_projection(m: &mut Value, before: &str, request_profile: Option<&Value>) {
    restrict_state_kinds(m, None);
    let after = Journal::fingerprint(m);
    if after != before {
        m["profile_epoch"] = json!(after);
    }
    // The old snapshot can withhold fields for this single state.wait
    // response. This transient omission must not mint an epoch that the
    // very next write will reject against the current discovery profile.
    if request_profile.is_some() {
        restrict_state_kinds(m, request_profile);
    }
}

impl Runtime {
    pub(super) fn open(path: &Path, registry: Registry) -> Result<Self, GatewayError> {
        Ok(Self {
            store: Arc::new(Mutex::new(
                Journal::open(path).map_err(|_| GatewayError::unavailable())?,
            )),
            registry,
            pulls: Mutex::default(),
            media_slots: Arc::new(Semaphore::new(media::MAX_BATCHES)),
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
    pub(super) async fn exchange(&self, state: &State, link: &Link, mut x: Exchange) -> Value {
        let route = Route {
            rt: self,
            state,
            link,
        };
        // One canonical intent for admission, connector RPC, recovery and storage.
        // Change the peer envelope only after verifying the original correlation.
        let started = Instant::now();
        if let Err(code) = route.check().await.and_then(|()| x.validate()) {
            return x.reply(Err(code));
        }
        let revision = x.revision;
        x.revision = 3;
        let mut reply = match route.run(&x, started).await {
            Ok(v) if x.matches(&v) => v,
            Ok(_) => x.reply(Err(if x.is_mutation() {
                "outcome_unknown"
            } else {
                "adaptation_incomplete"
            })),
            Err(e) => x.reply(Err(e)),
        };
        if revision == 4 {
            x.revision = 4;
            if let Some(result) = reply.get_mut("result") {
                return x.reply(Ok(result.take()));
            }
            reply["revision"] = json!(4);
        }
        reply
    }
}

impl Route<'_> {
    fn r4(&self) -> bool {
        self.link.session_revision() == 4
    }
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
    fn connection(&self, host: &str) -> R<Lease> {
        self.rt.registry.get(host, self.link.conn.remote_id())
    }
    fn current(&self, host: &str, lease: &Lease) -> R<()> {
        lease
            .same_generation(&self.connection(host)?)
            .then_some(())
            .ok_or("grant_denied")
    }
    fn allowed(&self, h: &str, w: &str, write: bool, create: bool) -> R<()> {
        self.connection(h)?
            .permits(self.link.conn.remote_id(), w, write, create)
            .then_some(())
            .ok_or("grant_denied")
    }
    fn grant(&self, conn: &LocalConnection, h: &str, w: &str, op: &str) -> bool {
        // Dynamic references cannot appear in the static startup grants.
        // Resolve the live generation and its actual workspace writer instead.
        if !restricted(op) {
            return true;
        }
        if conn.managed() {
            return conn.managed_control(self.link.conn.remote_id(), w, op);
        }
        self.rt.grants.iter().any(|g| {
            g.host == h
                && (w.is_empty() || g.workspace == w)
                && g.peer == self.link.requester
                && g.operations.iter().any(|s| s == op)
        })
    }
    fn project(
        &self,
        conn: &LocalConnection,
        m: &mut Value,
        h: &str,
        w: &str,
        write: bool,
        request_profile: Option<&Value>,
    ) {
        let before = Journal::fingerprint(m);
        let write =
            write && (w.is_empty() || conn.permits(self.link.conn.remote_id(), w, true, false));
        if conn.managed() {
            for op in SELECTIONS {
                // Optional operations are absent from older manifests.
                if let Some(feature) = m["operations"].get_mut(op)
                    && feature["enabled"] == true
                    && let Some(scopes) = feature["scopes"].as_array_mut()
                {
                    scopes.retain(|v| selection_scope(conn, op, v));
                    if scopes.is_empty() {
                        feature["enabled"] = json!(false);
                    }
                }
            }
        }
        manifest::restrict(m, |name| {
            self.grant(conn, h, w, name)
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
        finish_projection(m, &before, request_profile);
    }
    async fn describe(&self, c: &LocalConnection, h: &str, x: &Exchange) -> R<Value> {
        c.probe(self.link.conn.remote_id()).await.map_err(code)?;
        let data = json!({"method":"host_exchange","revision":3,"op":"host.describe","request_id":x.request_id,"body":{},"target":{}});
        let reply = c
            .exchange(self.link.conn.remote_id(), data)
            .await
            .map_err(code)?;
        crate::connector::described(&reply, h, &x.request_id)
            .cloned()
            .ok_or("adaptation_incomplete")
    }
    async fn api(&self, req: HostRequest) -> R<Output> {
        let lease = self.connection(req.host_ref())?;
        let LocalConnection::Executor(host) = &*lease else {
            return Err("grant_denied");
        };
        let data = self
            .state
            .core
            .as_ref()
            .ok_or("gateway_unavailable")?
            .host_request(self.link.requester.clone(), host, req)
            .await
            .map_err(code)?;
        self.current(&host.expected_ref(), &lease)?;
        decode::<Reply<Output>>(&data.bytes)
            .and_then(Reply::into_result)
            .map_err(code)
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
                .api(HostRequest::Create {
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
                .api(HostRequest::Catalog { host_ref: h.into() })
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
            let managed =
                matches!(&*self.connection(h)?,LocalConnection::Executor(rt) if rt.managed());
            if entry.workspace_id != w
                || mode == HostAccessMode::Continue && (!entry.owned && !managed || entry.busy)
            {
                return Err("grant_denied");
            }
            let native = entry.native_session_id.clone();
            let title = entry.title.clone();
            let Output::Bind(r) = self
                .api(HostRequest::Bind {
                    request_id,
                    session: entry,
                    mode,
                    max_entries: x.body["max_entries"].as_u64().map(|n| n as u32),
                })
                .await?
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
    async fn start(
        &self,
        x: &Exchange,
        b: &Binding,
        digest: &str,
        files: Vec<rovewire_core::host::AttemptAttachment>,
    ) -> R<Value> {
        let body = &x.body;
        let request_id = x.request_id.clone();
        let client = body["client_message_id"]
            .as_str()
            .ok_or("invalid_request")?;
        let origin = start_origin(digest, client, b);
        let prompt = s(&body["content"][0], "text");
        let req = Command::Submit {
            request_id: request_id.clone(),
            session_id: b.local.clone(),
            prompt,
            files,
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
        let conn = self.connection(h)?;
        if !conn.permits(
            self.link.conn.remote_id(),
            w,
            route["write"] == true,
            requires_create(op),
        ) || !self.grant(&conn, h, w, op)
        {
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
            let result = if matches!(&*conn, LocalConnection::Executor(_))
                && route["mode"] == "start"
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
        self.current(h, &conn)?;
        if x.op != "request.lookup" {
            return response.ok_or("outcome_unknown");
        }
        Ok(x.reply(Ok(match response{
            Some(v) if v.get("error").is_some()=>json!({"found":true,"error":v["error"]}),
            Some(v)=>json!({"found":true,"receipt":v["result"]["receipt"],"result":v["result"]}),
            None=>json!({"found":true,"receipt":{"receipt_id":id,"state":"outcome_unknown","effect":"unknown"}}),
        })))
    }
    async fn run(&self, x: &Exchange, started: Instant) -> R<Value> {
        let peer = self.link.requester.clone();
        let remote = self.link.conn.remote_id();
        let op = x.op.as_str();
        if op == "host.describe" {
            // Include admission in the budget and reserve 5s of the default
            // 30s call for projection, validation, encoding and delivery.
            let budget = self.link.deadline.min(DEFAULT_DEADLINE);
            let deadline = started + (budget - budget / 6);
            let mut targets: Vec<_> = self
                .rt
                .registry
                .visible(remote)
                .into_iter()
                .filter(|h| x.body.get("host_refs").is_none_or(|refs| includes(refs, h)))
                .map(|h| (h, None))
                .collect();
            // Queued hosts must not pin a registration while it is draining.
            let requests = targets.iter_mut().map(|(h, lease)| async move {
                let conn = lease.insert(self.connection(h)?);
                self.describe(conn, h, x).await
            });
            let replies = describe_batch(requests, deadline, DESCRIBE_TIMEOUT).await;
            let mut hosts = vec![];
            let mut failures = vec![];
            for ((h, lease), reply) in targets.into_iter().zip(replies) {
                // A queued timeout has no lease. Only report it if still visible.
                let Some(conn) = lease.or_else(|| self.connection(&h).ok()) else {
                    continue;
                };
                if self.current(&h, &conn).is_err() {
                    continue;
                }
                match reply {
                    Ok(mut profile) => {
                        self.project(&conn, &mut profile, &h, "", true, None);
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
        if !w.is_empty() && !conn.permits(remote, w, write, requires_create(op))
            || !self.grant(&conn, h, w, op)
            || write && bound.as_ref().is_some_and(|b| b.mode != "continue")
        {
            return Err("grant_denied");
        }
        if conn.managed()
            && SELECTIONS.contains(&op)
            && !selection_scope(&conn, op, &x.body["scope"])
        {
            return Err("grant_denied");
        }
        let mut profile = self.describe(&conn, h, x).await?;
        let generation = s(&profile, "profile_id");
        if bound.as_ref().is_some_and(|b| b.generation != generation) {
            return Err("stale_binding");
        }
        let native_epoch = profile["profile_epoch"].clone();
        // Only explicit reads need to distinguish hidden keys from unsupported ones.
        let state_keys = x.body["keys"]
            .as_array()
            .map(|keys| (keys, profile["operations"][op]["kinds"].clone()));
        // An open matches the discovery epoch, which has no workspace writer.
        // Publish the binding from the original capabilities so that a writer
        // can immediately use the same controls as a subsequent state.read.
        let opening = matches!(op, "session.create" | "session.bind").then(|| profile.clone());
        self.project(
            &conn,
            &mut profile,
            h,
            if bound.is_some() { w } else { "" },
            bound.as_ref().is_none_or(|b| b.mode == "continue"),
            None,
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
        let executor = matches!(&*conn, LocalConnection::Executor(_));
        if op == "resource.begin" {
            media::check_begin(&profile, &x.body, executor)?;
        }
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
        if let Some((keys, advertised)) = state_keys {
            for key in keys {
                let key = key.as_str().unwrap_or("");
                if !includes(&feature["kinds"], key) {
                    return Err(if includes(&advertised, key) {
                        "grant_denied"
                    } else {
                        "unsupported_capability"
                    });
                }
            }
        }
        // Validate before reserving a mutation. A rejected attachment must not
        // leave an ambiguous pending write, and a replay never reads a blob.
        let media::Batch {
            files,
            resources,
            slot,
        } = if op == "message.submit" {
            self.prepare_media(x, bound.as_ref().ok_or("stale_binding")?, &profile, &conn)
                .await?
        } else {
            media::Batch::default()
        };
        if slot.is_some() {
            self.check().await?;
        }
        self.current(h, &conn)?;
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
            self.current(h, &conn)?;
        }
        let mut local = serde_json::to_value(x).map_err(|_| "invalid_request")?;
        local["method"] = json!("host_exchange");
        if !x.if_match.is_null() {
            local["if_match"]["profile_epoch"] = native_epoch
        }
        if let Some(b) = &bound {
            if !resources.is_empty() {
                local["resources"] = Value::Object(resources);
            }
            local["route"] = json!({"session":b.adapter,"mode":b.mode,"workspace_id":w,"digest":digest,"view_id":b.view});
        }
        let show_tools = bound.as_ref().is_some_and(|b| b.mode == "continue")
            && conn.permits(remote, w, true, false);
        if self.r4() && op == "live.pull" {
            self.link
                .live
                .check(x, bound.as_ref().ok_or("stale_binding")?, &conn, show_tools)?;
        }
        let mut reply = match op {
            "catalog.list" | "catalog.search" if executor => {
                let Output::Catalog(c) = self
                    .api(HostRequest::Catalog {
                        host_ref: h.clone(),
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
                        let granted = conn.permits(remote, &v.workspace_id, true, false);
                        let managed =
                            matches!(&*conn,LocalConnection::Executor(rt) if rt.managed());
                        self.entry(
                            h,
                            &v.workspace_id,
                            &v.native_session_id,
                            &v.title,
                            !granted || v.busy || (!managed && !v.owned),
                        )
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
                    .publish(
                        x,
                        &conn,
                        binding,
                        opening.unwrap_or(profile),
                        Opened {
                            entry,
                            persisted: op == "session.bind",
                            head: "0".into(),
                        },
                    )
                    .await;
            }
            "message.submit" if executor && x.body["mode"] == "start" => {
                let result = self
                    .start(x, bound.as_ref().unwrap(), &digest, files)
                    .await?;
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
                let b = bound.clone().ok_or("stale_binding")?;
                self.history(&conn, x, b, local, show_tools).await?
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
                        "session.create"
                        | "session.bind"
                        | "session.fork"
                        | "session.fork_latest"
                        | "session.clone" => {
                            if r["session"]["workspace_id"] != *w
                                || r["manifest"]["host_ref"] != *h
                                || r["manifest"]["profile_id"] != generation
                                || !manifest::validate(&r["manifest"])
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
                                    &conn,
                                    b,
                                    // Native agents can reveal session controls only after opening.
                                    // Re-project that validated reply under the binding's grants.
                                    r["manifest"].take(),
                                    Opened {
                                        entry: r["session"].take(),
                                        persisted: r["persisted"] == true,
                                        head: s(r, "head"),
                                    },
                                )
                                .await;
                        }
                        "catalog.list" | "catalog.search" => {
                            r["workspaces"].as_array_mut().unwrap().retain(|v| {
                                conn.permits(remote, &s(v, "workspace_id"), false, false)
                            });
                            r["sessions"].as_array_mut().unwrap().retain_mut(|entry| {
                                let workspace = s(entry, "workspace_id");
                                if !conn.permits(remote, &workspace, false, false) {
                                    return false;
                                }
                                if !conn.permits(remote, &workspace, true, false) {
                                    entry["read_only"] = json!(true);
                                }
                                true
                            });
                        }
                        "state.read" | "state.wait" => {
                            if r["capabilities"]["host_ref"] != *h
                                || r["capabilities"]["profile_id"] != generation
                                || !manifest::validate(&r["capabilities"])
                            {
                                return Err("adaptation_incomplete");
                            }
                            self.project(
                                &conn,
                                &mut r["capabilities"],
                                h,
                                w,
                                bound.as_ref().unwrap().mode == "continue",
                                Some(&profile),
                            );
                            r["profile_epoch"] = r["capabilities"]["profile_epoch"].clone();
                            for (_, k, grant) in PRIVATE_STATE {
                                if !enabled(&profile, grant) || !enabled(&r["capabilities"], grant)
                                {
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
                                    || !enabled(&r["capabilities"], permission)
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
        drop(slot);
        self.check().await?;
        self.current(h, &conn)?;
        if !show_tools
            && matches!(
                op,
                "history.page" | "sync.pull" | "sync.snapshot" | "live.baseline" | "live.pull"
            )
            && let Some(result) = reply.get_mut("result")
        {
            restrict_tool_details(result);
        }
        let projected = self.r4()
            && matches!(
                op,
                "history.page" | "sync.pull" | "live.baseline" | "live.pull"
            );
        let valid = if projected {
            x.matches_for_projection(&reply)
        } else {
            x.matches(&reply)
        };
        if !valid {
            return Err(if x.is_mutation() {
                "outcome_unknown"
            } else {
                "adaptation_incomplete"
            });
        }
        if projected && let Some(result) = reply.get("result") {
            let initial = bound.as_ref().ok_or("stale_binding")?;
            let current = self.binding(t).await?;
            self.current(h, &conn)?;
            if !self.connection(h)?.permits(remote, w, show_tools, false) {
                return Err("grant_denied");
            }
            if matches!(op, "live.baseline" | "live.pull") {
                if current.view != initial.view {
                    return Err("stale_cursor");
                }
                self.link
                    .live
                    .accept(x, &current, &conn, show_tools, result)?;
            } else if result["view_id"] != current.view
                || result["resync_required"] != true && initial.view != current.view
            {
                return Err("stale_cursor");
            }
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
            self.current(h, &conn)?;
        }
        Ok(reply)
    }
    async fn publish(
        &self,
        x: &Exchange,
        conn: &Lease,
        mut b: Binding,
        mut m: Value,
        opened: Opened,
    ) -> R<Value> {
        self.check().await?;
        self.current(&b.host, conn)?;
        if !conn.permits(
            self.link.conn.remote_id(),
            &b.workspace,
            b.mode == "continue",
            requires_create(&x.op),
        ) {
            return Err("grant_denied");
        }
        b.generation = s(&m, "profile_id");
        self.project(
            conn,
            &mut m,
            &b.host,
            &b.workspace,
            b.mode == "continue",
            None,
        );
        b.profile_epoch = s(&m, "profile_epoch");
        b.policy = Journal::fingerprint(&m["operations"]);
        let host = b.host.clone();
        let Opened {
            entry,
            persisted,
            head,
        } = opened;
        let (peer, id, x) = (self.link.requester.clone(), x.request_id.clone(), x.clone());
        let reply = self
            .rt
            .db(move |j| {
                j.finish_binding(&peer, &id, &b, |winner| {
                    let mut result = json!({
                        "receipt":receipt(&x), "session_id":winner.session,
                        "binding_id":winner.binding, "mode":winner.mode,
                        "session":entry, "manifest":m, "view_id":winner.view,
                        "head":head, "persisted":persisted
                    });
                    if matches!(x.op.as_str(), "session.clone" | "session.fork") {
                        result["anchor"] = x.body["anchor"].clone();
                    }
                    if requires_create(&x.op) && x.op != "session.create" {
                        result["parent_session_id"] = x.target["session_id"].clone();
                    }
                    x.reply(Ok(result))
                })
            })
            .await?;
        self.current(&host, conn)?;
        Ok(reply)
    }
    async fn history(
        &self,
        conn: &Lease,
        x: &Exchange,
        b: Binding,
        mut local: Value,
        show_tools: bool,
    ) -> R<Value> {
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
            && x.body["page"]
                .as_str()
                .is_none_or(|p| p.split('.').next() == Some(b.view.as_str()))
            && x.body.get("view_id").is_none_or(|v| v == &b.view)
        {
            // Keep the checkpoint durable across short foreground reads. Never
            // present a partially imported prefix as the newest history page.
            let item = b.clone();
            let (mut prior, mut tail) = self
                .rt
                .db(move |j| Ok((j.checkpoint(&item)?, j.tail(&item)?)))
                .await?;
            let fixed = x.body.get("page").is_some() || x.body.get("through").is_some();
            if fixed && prior["window_revision"] != 4 {
                let (body, op) = (x.body.clone(), x.op.clone());
                return self
                    .rt
                    .db(move |j| j.page(&b, &op, &body))
                    .await
                    .map(|p| x.reply(Ok(p)));
            }
            let start = tail;
            let started = Instant::now();
            let mut stalled = 0;
            loop {
                // Negotiate only on an empty view. An existing journal may be
                // the only surviving copy of records and keeps its old cursor.
                let window = (prior.is_null() && tail == 0) || prior["window_revision"] == 4;
                if window {
                    local["route"]["native_window"] = json!(4);
                } else if let Some(route) = local["route"].as_object_mut() {
                    route.remove("native_window");
                }
                local["route"]["checkpoint"] = prior.clone();
                local["route"]["import"] = json!(true);
                self.current(&b.host, conn)?;
                let mut v = conn
                    .exchange(self.link.conn.remote_id(), local.clone())
                    .await
                    .map_err(code)?;
                self.current(&b.host, conn)?;
                if v["revision"] != 3 || v["request_id"] != x.request_id || v["op"] != x.op {
                    return Err("adaptation_incomplete");
                }
                if v.get("error").is_some() && x.matches(&v) {
                    // Only the journal can attest to committed import progress.
                    if v["error"]["native_code"]
                        .as_str()
                        .is_some_and(|c| c.starts_with("history_import:"))
                    {
                        return Err("adaptation_incomplete");
                    }
                    return Ok(v);
                }
                if self.r4()
                    && (v.get("error").is_some() || v.as_object().is_none_or(|o| o.len() != 4))
                {
                    return Err("adaptation_incomplete");
                }
                let r = v
                    .get_mut("result")
                    .filter(|r| r.is_object())
                    .ok_or("adaptation_incomplete")?;
                // A private reset has only reason and head in addition to its
                // flag. Validate before changing the durable view or checkpoint.
                if self.r4() && r.as_object().is_none_or(|o| o.len() != 3) {
                    return Err("adaptation_incomplete");
                }
                if r["resync_required"] == true {
                    if self.r4()
                        && (!r["head"]
                            .as_str()
                            .is_some_and(rovewire_protocol::exchange::id)
                            || !matches!(
                                r["reason"].as_str(),
                                Some("external_append" | "history_reverted" | "cursor_expired")
                            ))
                    {
                        return Err("adaptation_incomplete");
                    }
                    let (peer, reason) = (self.link.requester.clone(), s(r, "reason"));
                    let next = self.rt.db(move |j| j.reset(&peer, &b, &reason)).await?;
                    return Ok(x.reply(Ok(json!({"resync_required":true,"reason":r["reason"],"view_id":next.view,"head":r["head"],"restart":"history.page"}))));
                }
                let more = r["has_more"].as_bool().ok_or("adaptation_incomplete")?;
                let next = r["checkpoint"].take();
                let Value::Array(mut records) = r["records"].take() else {
                    return Err("adaptation_incomplete");
                };
                if records.len() > 256 || next.is_null() {
                    return Err("adaptation_incomplete");
                }
                if self.r4()
                    && records.iter().any(|row| {
                        row.get("session_id").is_some_and(|id| id != &b.session)
                            || row.get("binding_id").is_some_and(|id| id != &b.binding)
                            || row.get("view_id").is_some_and(|id| id != &b.view)
                    })
                {
                    return Err("adaptation_incomplete");
                }
                if !show_tools {
                    records.iter_mut().for_each(restrict_tool_details);
                }
                if window && next["window_revision"] == 4 {
                    let (body, op) = (x.body.clone(), x.op.clone());
                    return self
                        .rt
                        .db(move |j| j.native_page(&b, &op, &body, &prior, &next, &records))
                        .await
                        .map(|page| x.reply(Ok(page)));
                }
                if prior["window_revision"] == 4 || (more && next == prior) {
                    return Err("stale_cursor");
                }
                if !more && records.is_empty() && next == prior {
                    break;
                }
                let item = b.clone();
                let (cursor, pos) = self
                    .rt
                    .db(move |j| {
                        let pos = j.ingest(&item, &prior, &next, &records)?;
                        Ok((next, pos))
                    })
                    .await?;
                if !more {
                    break;
                }
                stalled = if pos > tail { 0 } else { stalled + 1 };
                if stalled >= 128 {
                    return Err("backpressure");
                }
                if matches!(x.op.as_str(), "history.page" | "sync.pull")
                    && pos > tail
                    && (pos - start >= 8192 || started.elapsed() >= Duration::from_secs(3))
                {
                    let mut pending = x.reply(Err("backpressure"));
                    pending["error"]["stage"] = json!("observation");
                    pending["error"]["native_code"] = json!(format!("history_import:{pos}"));
                    return Ok(pending);
                }
                prior = cursor;
                tail = pos;
            }
        }
        let (body, op) = (x.body.clone(), x.op.clone());
        self.rt
            .db(move |j| j.page(&b, &op, &body))
            .await
            .map(|p| x.reply(Ok(p)))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        DEFAULT_DEADLINE, DESCRIBE_TIMEOUT, Instant, Journal, describe_batch, finish_projection,
        restrict_state_kinds,
    };
    use serde_json::json;
    use std::{
        cell::Cell,
        future::{pending, ready},
        task::{Context, Waker},
        time::Duration,
    };
    use tokio::sync::Notify;

    #[tokio::test]
    async fn describe_batch_refills_free_slots_and_preserves_registry_order() {
        let gate = Notify::new();
        let started = Cell::new(0);
        let requests = (0..7).map(|i| {
            let (gate, started) = (&gate, &started);
            async move {
                started.set(started.get() + 1);
                match i {
                    1 | 6 => return Ok(json!(i)),
                    2 => return Err("adaptation_incomplete"),
                    _ => gate.notified().await,
                }
                Ok(json!(i))
            }
        });
        let batch = describe_batch(
            requests,
            Instant::now() + DEFAULT_DEADLINE,
            DESCRIBE_TIMEOUT,
        );
        tokio::pin!(batch);
        // The first host is blocked. Two others have already completed and
        // been replaced, leaving four in flight and the last host queued.
        let mut cx = Context::from_waker(Waker::noop());
        assert!(batch.as_mut().poll(&mut cx).is_pending());
        assert_eq!(started.get(), 6);
        gate.notify_waiters();
        let mut expected: Vec<_> = (0..7).map(|i| Ok(json!(i))).collect();
        expected[2] = Err("adaptation_incomplete");
        assert_eq!(batch.await, expected);
    }

    #[tokio::test]
    async fn describe_batch_keeps_fast_host_when_another_times_out() {
        let requests = [true, false].into_iter().map(|stalled| async move {
            if stalled {
                pending::<()>().await;
            }
            Ok(json!({"host_ref":"fast"}))
        });
        // An expired per-host timer lets only an immediately ready reply win.
        let replies =
            describe_batch(requests, Instant::now() + DEFAULT_DEADLINE, Duration::ZERO).await;
        assert_eq!(replies, [Err("timeout"), Ok(json!({"host_ref":"fast"}))]);
    }

    #[tokio::test]
    async fn describe_batch_does_not_start_queued_hosts_after_deadline() {
        let requests = (0..2).map(|_| ready(Ok(json!("late"))));
        let replies = describe_batch(requests, Instant::now(), DESCRIBE_TIMEOUT).await;
        assert_eq!(replies, [Err("timeout"), Err("timeout")]);
    }

    #[test]
    fn controls_discovered_during_a_wait_keep_the_next_writable_epoch() {
        let prior = json!({"operations":{"mode.list":{"enabled":false}}});
        let mut next = json!({"profile_epoch":"next","operations":{
            "mode.list":{"enabled":true},
            "state.wait":{"kinds":["session.mode","session.state"]},
            "state.read":{"kinds":["session.mode","session.state"]}
        }});
        let before = Journal::fingerprint(&next);
        finish_projection(&mut next, &before, Some(&prior));
        assert_eq!(next["profile_epoch"], "next");
        for op in ["state.read", "state.wait"] {
            assert_eq!(next["operations"][op]["kinds"], json!(["session.state"]));
        }
    }

    #[test]
    fn state_kinds_preserve_public_keys_and_controls_readable_in_both_profiles() {
        let request = json!({"operations":{
            "permission.list":{"enabled":false},
            "model.list":{"enabled":true},
            "mode.list":{"enabled":true}
        }});
        let mut reply = json!({"operations":{
            "permission.list":{"enabled":true},
            "model.list":{"enabled":true},
            "mode.list":{"enabled":false},
            "state.read":{"kinds":[
                "session.state","session.permissions","session.model","session.mode"
            ]},
            "state.wait":{"kinds":[
                "session.mode","session.model","session.pending_kinds","session.permissions"
            ]}
        }});

        restrict_state_kinds(&mut reply, Some(&request));
        assert_eq!(
            reply["operations"]["state.read"]["kinds"],
            json!(["session.state", "session.model"])
        );
        assert_eq!(
            reply["operations"]["state.wait"]["kinds"],
            json!(["session.model", "session.pending_kinds"])
        );
    }
}
