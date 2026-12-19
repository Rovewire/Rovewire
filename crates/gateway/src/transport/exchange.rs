//! Authenticated R2 session service.
use super::*;
use crate::api::{Command, Output};
use crate::{HostAccessMode, HostCatalog, HostCatalogSession};
use base64::{Engine, engine::general_purpose::STANDARD};
use rovewire_core::{
    canonical::sha256_hex,
    exchange::{Binding, Journal, Result as R},
};
use rovewire_protocol::exchange::decimal;
use serde_json::{Value, json};
use std::{path::Path, sync::Mutex};

pub(super) struct Runtime {
    store: Arc<Mutex<Journal>>,
    dsh: bool,
    pi: bool,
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

fn restricted(op: &str, dsh: bool) -> bool {
    dsh && matches!(op, "attempt.cancel" | "model.select" | "command.invoke")
        || matches!(
            op,
            "session.archive"
                | "session.clone"
                | "attempt.retry"
                | "interaction.respond"
                | "agent.list"
                | "agent.start"
                | "agent.send"
                | "agent.interrupt"
                | "job.list"
                | "job.cancel"
                | "plan.update"
                | "extension.invoke"
                | "history.revert"
                | "workspace.restore"
        )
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
// Only ordinary Core-backed starts get this correlation. The original R2
// digest covers the full envelope; also bind the private routing decision
// and the client ID used to rebuild the receipt. No prompt or blob is copied.
fn start_origin(digest: &str, client: &str, b: &Binding) -> String {
    sha256_hex(
        json!([
            "r2.message.submit.start",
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
    let mut receipt =
        json!({"receipt_id":id,"client_message_id":client,"state":r.state,"task_id":r.task_id});
    if let Some(attempt) = r.attempt_id {
        receipt["attempt_id"] = json!(attempt);
    }
    receipt
}

fn open_reply(
    peer: &str,
    x: &Exchange,
    binding: &Binding,
    profile: &Value,
    source: Option<&str>,
) -> Value {
    let checkpoint = json!({"cut":"0","has_more":true,"complete":false});
    let mut result = json!({
        "binding": {
            "session_id": binding.session,
            "binding_id": binding.binding,
            "mode": binding.mode,
            "profile": profile,
            "import": checkpoint,
        },
        "session": {
            "session_id": binding.session,
            "native_handle": handle(peer, &binding.host, &binding.workspace, &binding.native),
            "workspace_id": binding.workspace,
            "host_ref": binding.host,
            "revision": "1",
            "state": "unknown",
            "profile_id": profile["profile_id"],
        },
        "import": checkpoint,
    });
    if let Some(source) = source {
        result["receipt"] = json!({
            "receipt_id": x.request_id,
            "state": "completed",
            "entity_id": binding.session,
        });
        result["session"]["branch"] = json!({
            "branch_id": binding.session,
            "source_session_id": source,
            "anchor": x.body["anchor"],
            "inherited": true,
        });
    }
    x.reply(Ok(result))
}

fn features(dsh: bool, write: bool) -> Vec<&'static str> {
    let mut names = vec![
        "host.describe",
        "catalog.list",
        "catalog.search",
        "session.bind",
        "request.lookup",
        "history.page",
        "sync.snapshot",
        "sync.pull",
        "sync.ack",
        "state.read",
        "content.text",
        "resource.read",
    ];
    if write {
        names.extend([
            "session.create",
            "interaction.respond",
            "message.submit",
            "resource.begin",
            "resource.write",
            "resource.finish",
        ])
    }
    if dsh {
        names.extend(["state.wait", "live.baseline", "live.pull"]);
        if write {
            names.extend([
                "content.image",
                "attempt.cancel",
                "content.interleaved",
                "session.rename",
                "model.list",
                "model.select",
                "input.candidates",
                "command.invoke",
                "extension.invoke",
                "session.fork",
                "queue.update",
                "session.archive",
                "session.clone",
                "attempt.retry",
                "plan.update",
                "agent.list",
                "agent.start",
                "agent.send",
                "agent.interrupt",
                "job.list",
                "job.cancel",
            ])
        }
    }
    if !dsh {
        names.extend(["live.baseline", "live.pull"]);
        if write {
            names.extend([
                "attempt.cancel",
                "content.image",
                "content.file",
                "session.resume",
                "session.rename",
                "model.list",
                "model.select",
                "context.compact",
                "input.candidates",
                "command.invoke",
                "extension.invoke",
            ])
        }
    }
    names
}
// The unbound legacy-compatible subset keeps its original epoch. Granted features
// have a stable order regardless of how many matching policy entries named them.
fn control_epoch(dsh: bool, enabled: &[&str]) -> String {
    let names = enabled
        .iter()
        .copied()
        .filter(|n| restricted(n, dsh))
        .collect::<Vec<_>>();
    if names.is_empty() {
        return "1".into();
    }
    sha256_hex(names.join("\n").as_bytes())
}

fn profile(host: &str, write: bool, grants: &[&str]) -> Value {
    let dsh = host == DSH_HOST_REF;
    let fs = features(dsh, write)
        .into_iter()
        .filter(|name| !restricted(name, dsh) || grants.contains(name))
        .collect::<Vec<_>>();
    let epoch = control_epoch(dsh, &fs);
    let mut profile_id = format!("{host}/2/{write}");
    if epoch != "1" {
        profile_id.push('/');
        profile_id.push_str(&epoch);
    }
    let fs = fs
        .into_iter()
        .map(|name| {
            let direction = match name {
                "sync.pull" | "live.pull" => "subscribe",
                "session.create" | "session.bind" | "message.submit" | "attempt.cancel"
                | "command.invoke" | "queue.update" | "context.compact" | "session.resume"
                | "session.rename" | "session.fork" | "model.select" | "resource.begin"
                | "resource.write" | "resource.finish" => "write",
                "agent.list" | "job.list" => "read",
                "interaction.respond" => "respond",
                n if restricted(n, dsh) => "write",
                _ => "read",
            };
            let mut f = json!({"name":name,"directions":[direction],"version":1});
            if name == "state.read" {
                f["kinds"] = json!(["session.state", "session.model", "session.queue"]);
            }
            if name == "extension.invoke" && dsh {
                f["kinds"] = json!(["rovewire.permissions", "rovewire.workspace.changes"]);
                f["modes"] = json!(["catalog", "select", "summary", "diff"]);
                f["directions"] = json!(["read", "write"]);
            }
            if name == "extension.invoke" && !dsh {
                f["kinds"] = json!(["rovewire.pi.stats"]);
                f["modes"] = json!(["read"]);
            }
            if name == "interaction.respond" {
                f["kinds"] = if dsh {
                    json!(["approval", "question"])
                } else {
                    json!(["confirm", "select", "input", "editor"])
                };
            }
            if name == "command.invoke" {
                f["modes"] = json!(["slash"]);
                f["kinds"] = json!(["text"]);
            }
            if name == "queue.update" {
                f["modes"] = json!(["edit", "remove", "steer"]);
                f["kinds"] = json!(["text"]);
            }
            if name == "session.fork" {
                f["kinds"] = json!(["message"]);
                f["modes"] = json!(["through"]);
            }
            if name == "model.select" {
                let scope = if dsh {
                    "session_and_host_default"
                } else {
                    "session"
                };
                f["modes"] = json!([scope]);
                f["scope_effect"] = json!(scope);
            }
            if name == "message.submit" {
                f["modes"] = if dsh {
                    json!(["queue", "steer"])
                } else {
                    json!(["start", "steer", "follow_up"])
                }
            }
            if matches!(name, "content.image" | "content.file") {
                f["directions"] = json!(["write"]);
                f["modes"] = if dsh {
                    json!(["interleaved", "media_only"])
                } else {
                    json!(["after_text"])
                };
                if dsh {
                    f["limits"] = json!({"inline_image_bytes":32768})
                }
            }
            if name == "content.interleaved" {
                f["directions"] = json!(["write"]);
                f["kinds"] = json!(["text", "image"]);
            }
            if name == "content.text" && write {
                f["directions"] = json!(["read", "write"])
            }
            f
        })
        .collect::<Vec<_>>();
    json!({"host_ref":host,"profile_id":profile_id,"epoch":epoch,"features":fs,"adapter_version":"unknown","native_version":"unknown",
 "limits":{"request_bytes":65536,"response_bytes":8388608,"entries":256,"upload_bytes":32768,"download_bytes":262144,"file_bytes":8388608}})
}

impl Runtime {
    pub(super) fn open(path: &Path, dsh: bool, pi: bool) -> Result<Self, GatewayError> {
        Ok(Self {
            store: Arc::new(Mutex::new(
                Journal::open(path).map_err(|_| GatewayError::unavailable())?,
            )),
            dsh,
            pi,
            pulls: Mutex::default(),
            grants: match std::env::var("ROVEWIRE_R2_CONTROL_GRANTS") {
                Ok(raw) => serde_json::from_str(&raw).map_err(|_| {
                    GatewayError::new(ErrorCode::InvalidRequest, "invalid R2 control grant list")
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
            route.allowed(&b.host, &b.workspace, true).await?;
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
            Ok(v) => v,
            Err(e) => x.reply(Err(e)),
        }
    }
}

impl Route<'_> {
    fn grants(&self, host: &str, workspace: &str) -> Vec<&str> {
        self.rt
            .grants
            .iter()
            .filter(|g| g.peer == self.link.requester && g.host == host && g.workspace == workspace)
            .flat_map(|g| g.operations.iter().map(String::as_str))
            .filter(|op| restricted(op, host == DSH_HOST_REF))
            .collect()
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
            core.check_r2(self.link.requester.clone())
                .await
                .map_err(code)?
        }
        Ok(())
    }
    async fn api(&self, dsh: bool, req: Command) -> R<Output> {
        if dsh {
            if !self.rt.dsh {
                return Err("unsupported_capability");
            }
            return self
                .state
                .dsh
                .as_ref()
                .ok_or("gateway_unavailable")?
                .execute(self.link.conn.remote_id(), &req)
                .await
                .map_err(code)?
                .ok_or("unsupported_capability");
        }
        if !self.rt.pi {
            return Err("unsupported_capability");
        }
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
    async fn catalog(&self, h: &str) -> R<HostCatalog> {
        match self
            .api(
                h == DSH_HOST_REF,
                Command::Catalog {
                    host_refs: vec![h.into()],
                    workspace_ids: vec![],
                },
            )
            .await?
        {
            Output::Catalog(c) => Ok(c),
            _ => Err("gateway_unavailable"),
        }
    }
    async fn allowed(&self, h: &str, w: &str, write: bool) -> R<()> {
        self.check().await?;
        if h == DSH_HOST_REF {
            return if self.rt.dsh {
                Ok(())
            } else {
                Err("unsupported_capability")
            };
        }
        if !self.rt.pi {
            return Err("unsupported_capability");
        }
        let rt = self
            .state
            .host
            .as_ref()
            .ok_or("gateway_unavailable")?
            .select(h)
            .map_err(code)?;
        let p = self.link.conn.remote_id();
        if !rt.settings().can_read(w, p) || write && !rt.settings().can_continue(w, p) {
            return Err("grant_denied");
        }
        let r = rt.clone();
        let peer = self.link.requester.clone();
        let host = tokio::task::spawn_blocking(move || r.host_ref(&peer))
            .await
            .map_err(|_| "gateway_unavailable")?
            .map_err(|_| "gateway_unavailable")?;
        if host != h {
            return Err("stale_binding");
        }
        Ok(())
    }
    // A concurrent submit may still be finishing the journal. Read the
    // immutable admission without racing its writer or retrying the host.
    async fn recover_start(
        &self,
        x: &Exchange,
        id: &str,
        digest: &str,
        route: &Value,
    ) -> R<Option<Value>> {
        let Some(client) = route["start_client_message_id"].as_str() else {
            return Ok(None); // Legacy, non-start or non-Core intent.
        };
        let peer = self.link.requester.clone();
        let sid = s(&route["target"], "session_id");
        let b = self.rt.db(move |j| j.binding(&peer, &sid)).await?;
        if b.binding != route["target"]["binding_id"]
            || b.host != route["host"]
            || b.workspace != route["workspace"]
            || b.mode != "continue"
        {
            return Err("stale_binding");
        }
        if b.host == DSH_HOST_REF {
            let evidence = json!({"original_request_id":id,"intent_digest":digest,
                "client_message_id":client,"mode":route["mode"]});
            let Ok(receipt) = self.bridge(&b, x, "request.lookup", evidence).await else {
                return Ok(None);
            };
            if receipt["receipt_id"] != id
                || receipt["mode"] != route["mode"]
                || receipt["client_message_id"] != client
                || receipt["state"] != "queued"
            {
                return Ok(None);
            }
            return Ok(Some(
                json!({"revision":2,"request_id":id,"op":"message.submit","result":receipt}),
            ));
        }
        let origin = start_origin(digest, client, &b);
        let receipt = self
            .state
            .core
            .as_ref()
            .ok_or("gateway_unavailable")?
            .r2_receipt(self.link.requester.clone(), id.into(), b.local, origin)
            .await
            .map_err(code)?;
        Ok(receipt.map(|r| {
            json!({
                "revision":2,"request_id":id,"op":"message.submit",
                "result":start_receipt(id, client, r)
            })
        }))
    }

    async fn run(&self, x: &Exchange) -> R<Value> {
        self.check().await?;
        x.validate()?;
        let op = x.op.as_str();
        let t = &x.target;
        let b = &x.body;
        let peer = &self.link.requester;
        if !x.extensions.is_empty() || !x.accept_loss.is_empty() {
            return Err("unsupported_semantics");
        }
        if op == "host.describe" {
            if !x.if_match.is_null() || !x.requires.is_empty() {
                return Err("unsupported_semantics");
            }
            let mut hosts = vec![];
            let mut profiles = vec![];
            for dsh in [true, false] {
                if !(if dsh { self.rt.dsh } else { self.rt.pi }) {
                    continue;
                }
                let list = match self.api(dsh, Command::Describe).await {
                    Ok(Output::Describe(list)) => list,
                    Err("gateway_unavailable") if self.rt.dsh && self.rt.pi => continue,
                    _ => return Err("gateway_unavailable"),
                };
                for h in list.hosts {
                    if b["host_refs"]
                        .as_array()
                        .is_some_and(|a| !a.contains(&json!(h.host_ref)))
                    {
                        continue;
                    }
                    let p = profile(&h.host_ref, true, &[]);
                    hosts.push(json!({"host_ref":h.host_ref,"display_name":h.display_name,"profile_id":p["profile_id"],"adapter_version":p["adapter_version"],"native_version":p["native_version"]}));
                    profiles.push(p);
                }
            }
            return Ok(x.reply(Ok(json!({"hosts":hosts,"profiles":profiles}))));
        }
        let lookup = op == "request.lookup";
        let id = if lookup {
            s(b, "original_request_id")
        } else {
            x.request_id.clone()
        };
        let mut host = s(t, "host_ref");
        let mut workspace = s(t, "workspace_id");
        let mut binding = None;
        if let Some(sid) = t["session_id"].as_str() {
            let (p, sid) = (peer.clone(), sid.to_string());
            let item = self.rt.db(move |j| j.binding(&p, &sid)).await?;
            if item.binding != t["binding_id"]
                || (!host.is_empty() && item.host != host)
                || (!workspace.is_empty() && item.workspace != workspace)
            {
                return Err("stale_binding");
            }
            host = item.host.clone();
            workspace = item.workspace.clone();
            binding = Some(item);
        }
        let privileged = restricted(op, host == DSH_HOST_REF);
        let extension_read = op == "extension.invoke"
            && host == DSH_HOST_REF
            && matches!(b["action"].as_str(), Some("catalog" | "summary" | "diff"));
        let write = privileged && !extension_read && !matches!(op, "agent.list" | "job.list")
            || matches!(
                op,
                "session.create"
                    | "session.bind"
                    | "session.resume"
                    | "session.rename"
                    | "session.fork"
                    | "model.select"
                    | "queue.update"
                    | "context.compact"
                    | "command.invoke"
                    | "message.submit"
                    | "attempt.cancel"
                    | "resource.begin"
                    | "resource.write"
                    | "resource.finish"
            );
        // All supported mutation keys are ASCII and numbers are safe integers.
        let intent = if write {
            serde_json::to_value(x).map_err(|_| "invalid_request")?
        } else {
            Value::Null
        };
        let digest = Journal::fingerprint(&intent);
        if lookup && (!x.requires.is_empty() || !x.if_match.is_null()) {
            return Err("unsupported_semantics");
        }
        if lookup || write {
            let (p, key) = (peer.clone(), id.clone());
            if let Some((old, route, reply)) = self.rt.db(move |j| j.lookup(&p, &key)).await? {
                self.allowed(&s(&route, "host"), &s(&route, "workspace"), false)
                    .await?;
                if let Some(action) = reply.as_ref().and_then(|v| v["op"].as_str())
                    && restricted(action, route["host"] == DSH_HOST_REF)
                    && !self
                        .grants(&s(&route, "host"), &s(&route, "workspace"))
                        .contains(&action)
                {
                    return Err("grant_denied");
                }
                if lookup {
                    if t.as_object()
                        .unwrap()
                        .iter()
                        .any(|(k, v)| route["target"][k] != *v)
                    {
                        return Err("stale_binding");
                    }
                } else if old != digest {
                    return Err("conflict");
                }
                let mut reply = match reply {
                    Some(v) => Some(v),
                    None => self.recover_start(x, &id, &old, &route).await?,
                };
                // A queued receipt attests admission only. Revalidate even on
                // idempotent replay. The journal keeps the original evidence.
                if let Some(v) = reply.as_mut()
                    && route["host"] != DSH_HOST_REF
                    && v["op"] == "message.submit"
                    && v["result"]["state"] == "queued"
                    && matches!(v["result"]["mode"].as_str(), Some("steer" | "follow_up"))
                {
                    let sid = s(&route["target"], "session_id");
                    let owner = peer.clone();
                    let item = self.rt.db(move |j| j.binding(&owner, &sid)).await?;
                    if item.binding != route["target"]["binding_id"] {
                        return Err("stale_binding");
                    }
                    self.allowed(&item.host, &item.workspace, true).await?;
                    let view = self
                        .bridge(&item, x, "state.read", json!({"keys":["session.queue"]}))
                        .await?;
                    let receipt = &mut v["result"];
                    let state = if view["queue_status"] == "inactive"
                        || view["queue_epoch"].is_string()
                            && receipt["queue_epoch"] != view["queue_epoch"]
                    {
                        "expired"
                    } else if view["queue_status"] == "current"
                        && receipt["queue_id"].is_string()
                        && view["queue"]
                            .as_array()
                            .is_some_and(|q| q.iter().any(|i| i["queue_id"] == receipt["queue_id"]))
                    {
                        "queued"
                    } else {
                        "outcome_unknown"
                    };
                    receipt["state"] = json!(state);
                    receipt["disposition"] = json!(state);
                }
                if lookup {
                    if let Some(v) = &reply
                        && matches!(v["op"].as_str(), Some("message.submit" | "command.invoke"))
                        && v["result"].is_object()
                    {
                        let mut outcome = v["result"].clone();
                        if route["host"] != DSH_HOST_REF && outcome.get("task_id").is_some() {
                            let result = self
                                .api(
                                    false,
                                    Command::Lookup {
                                        request_id: id.clone(),
                                    },
                                )
                                .await?;
                            let Output::Lookup(crate::Lookup::Task(task)) = result else {
                                return Err("outcome_unknown");
                            };
                            if outcome["task_id"] != task.task_id {
                                return Err("integrity_failure");
                            }
                            outcome["state"] = json!(task.state);
                        }
                        return Ok(x.reply(Ok(
                            json!({"found":true,"receipt":v["result"],"outcome":outcome}),
                        )));
                    }
                    return Ok(x.reply(Ok(match reply {
                        Some(v) => json!({"found":true,"outcome":v}),
                        None => json!({"found":true,"outcome":{"state":"outcome_unknown"}}),
                    })));
                }
                return reply.ok_or("outcome_unknown");
            }
            if lookup {
                return Ok(x.reply(Ok(json!({"found":false}))));
            }
        }
        let dsh = host == DSH_HOST_REF;
        if !matches!(
            op,
            "catalog.list" | "catalog.search" | "session.create" | "session.bind"
        ) && binding.is_none()
        {
            return Err("stale_binding");
        }
        let writable = binding.as_ref().is_none_or(|b| b.mode == "continue");
        if !writable && write {
            return Err("grant_denied");
        }
        let grants = self.grants(&host, &workspace);
        let mut fs = features(dsh, writable);
        if privileged && fs.contains(&op) && !grants.contains(&op) {
            return Err("grant_denied");
        }
        fs.retain(|n| !restricted(n, dsh) || grants.contains(n));
        let controls = matches!(op, "state.read" | "state.wait")
            && b["keys"].as_array().is_some_and(|a| {
                a.iter()
                    .any(|v| v == "session.controls" || v == "session.interactions")
            });
        if controls
            && (!writable
                || grants.is_empty()
                || b["keys"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|k| k == "session.interactions")
                    && !grants.contains(&"interaction.respond"))
        {
            return Err("grant_denied");
        }
        if !fs.contains(&op) || x.requires.iter().any(|k| !fs.contains(&k.as_str())) {
            return Err("unsupported_capability");
        }
        if x.if_match.get("profile_epoch").is_some_and(|v| {
            if binding.is_some() {
                v != &control_epoch(dsh, &fs)
            } else {
                v != "1"
            }
        }) {
            return Err("stale_revision");
        }
        if x.if_match.as_object().is_some_and(|m| {
            m.keys().any(|k| {
                k != "profile_epoch"
                    && !(op == "message.submit"
                        && !dsh
                        && b["mode"] != "start"
                        && k == "attempt_id")
                    && !(op == "interaction.respond"
                        && k == "interaction_revision"
                        && m[k] == b["revision"])
                    && !(op == "plan.update" && k == "entity_revision" && m[k] == b["revision"])
                    && !(op == "queue.update" && k == "entity_revision")
                    && !(op == "attempt.cancel" && k == "attempt_id" && m[k] == b[k])
            })
        }) {
            return Err("unsupported_semantics");
        }
        let mut selection = None;
        if matches!(op, "catalog.list" | "catalog.search" | "session.bind") {
            let catalog = self.catalog(&host).await?;
            if op != "session.bind" {
                let query = s(b, "query").to_lowercase();
                let offset = if b.get("page").is_some() {
                    decimal(&b["page"]).ok_or("stale_cursor")?
                } else {
                    0
                } as usize;
                let limit = b["limit"].as_u64().unwrap_or(64) as usize;
                let selected = |w: &str| {
                    (workspace.is_empty() || workspace == w)
                        && b["workspace_ids"]
                            .as_array()
                            .is_none_or(|a| a.iter().any(|v| v == w))
                };
                let ws = catalog
                    .workspaces
                    .iter()
                    .filter(|w| selected(&w.workspace_id))
                    .map(|w| {
                        let dirs = [
                            ("read", w.can_read),
                            ("continue", w.can_continue),
                            ("create", w.can_create),
                        ]
                        .into_iter()
                        .filter_map(|(n, yes)| yes.then_some(n))
                        .collect::<Vec<_>>();
                        json!({"workspace_id":w.workspace_id,"directions":dirs})
                    })
                    .collect::<Vec<_>>();
                let mut sessions=catalog.sessions.iter().filter(|a|selected(&a.workspace_id)&&a.title.to_lowercase().contains(&query)).skip(offset).take(limit+1).map(|a|json!({
           "workspace_id":a.workspace_id,"host_ref":host,"read_only":!dsh && !a.owned,"title":a.title,"state":if a.busy{"busy"}else{"idle"},"native_handle":handle(peer,&host,&a.workspace_id,&a.native_session_id)
        })).collect::<Vec<_>>();
                let more = sessions.len() > limit;
                sessions.truncate(limit);
                let mut v = json!({"workspaces":ws,"sessions":sessions,"has_more":more});
                if more {
                    v["next"] = json!((offset + limit).to_string())
                }
                return Ok(x.reply(Ok(v)));
            }
            let entry = catalog
                .sessions
                .into_iter()
                .find(|a| {
                    handle(peer, &host, &a.workspace_id, &a.native_session_id) == b["native_handle"]
                })
                .ok_or("not_found")?;
            if !workspace.is_empty() && workspace != entry.workspace_id {
                return Err("grant_denied");
            }
            // Pi cannot attest occupancy of a terminal or a sibling installation.
            // Only a previously created continuation on this route is writable.
            if !dsh && b["mode"] == "continue" && !entry.owned {
                return Err("grant_denied");
            }
            workspace = entry.workspace_id.clone();
            selection = Some(entry);
            if b.get("import_after").is_some() {
                return Err("unsupported_semantics");
            }
        }
        self.allowed(
            &host,
            &workspace,
            (write && (op != "session.bind" || b["mode"] == "continue"))
                || controls
                || privileged
                || matches!(op, "model.list" | "input.candidates"),
        )
        .await?;
        if dsh
            && matches!(
                op,
                "session.fork" | "session.clone" | "agent.start" | "model.list"
            )
            && !self
                .state
                .dsh
                .as_ref()
                .is_some_and(|h| h.can_create(self.link.conn.remote_id(), &workspace))
        {
            return Err("grant_denied");
        }
        if op == "session.clone"
            && (b["anchor"]["kind"] != "head"
                || b["anchor"]["boundary"] != "at-head"
                || b["anchor"].as_object().is_none_or(|m| m.len() != 4)
                || b.get("title").is_some()
                || b["allow_migration"] == true)
        {
            return Err("unsupported_semantics");
        }
        if op == "attempt.retry" && b.get("reason").is_some() {
            return Err("unsupported_semantics");
        }
        if op == "extension.invoke"
            && dsh
            && (b["version"] != 1
                || !b["value"].is_object()
                || !matches!(
                    (b["namespace"].as_str(), b["action"].as_str()),
                    (Some("rovewire.permissions"), Some("catalog" | "select"))
                        | (Some("rovewire.workspace.changes"), Some("summary" | "diff"))
                ))
        {
            return Err("unsupported_semantics");
        }
        if op == "extension.invoke"
            && !dsh
            && (b["namespace"] != "rovewire.pi.stats"
                || b["version"] != 1
                || b["action"] != "read"
                || b["value"] != json!({}))
        {
            return Err("unsupported_semantics");
        }
        if dsh && op == "model.select" && b["scope"] != "session_and_host_default" {
            return Err("unsupported_semantics");
        }
        if op == "command.invoke" {
            let command = s(b, "command_id");
            if b.get("content").is_some()
                || command.is_empty()
                || command
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control() || c == '/')
                || command.contains("[rovewire-ref:")
                || b["arguments"].as_str().is_none_or(|args| {
                    args.trim() != args
                        || args.contains("[rovewire-ref:")
                        || args.chars().any(char::is_control)
                })
            {
                return Err("unsupported_semantics");
            }
        }
        if op == "context.compact" && b.get("expected_range").is_some() {
            return Err("unsupported_semantics");
        }
        if op == "queue.update" {
            if !matches!(b["action"].as_str(), Some("edit" | "remove" | "steer"))
                || b.get("placement").is_some()
                || b.get("position").is_some()
            {
                return Err("unsupported_semantics");
            }
            if decimal(&x.if_match["entity_revision"]).is_none()
                || !b["item_id"]
                    .as_str()
                    .is_some_and(rovewire_protocol::exchange::id)
                || (b["action"] == "edit") != b.get("content").is_some()
            {
                return Err("invalid_request");
            }
            if let Some(parts) = b["content"].as_array() {
                let mut ids = HashSet::new();
                if parts.len() > 256
                    || parts.iter().any(|p| {
                        p["type"] != "text"
                            || !p["text"].is_string()
                            || p.as_object().is_none_or(|m| m.len() != 3)
                            || !p["id"].as_str().is_some_and(|i| {
                                rovewire_protocol::exchange::id(i) && ids.insert(i)
                            })
                    })
                    || parts.iter().all(|p| s(p, "text").trim().is_empty())
                {
                    return Err("unsupported_semantics");
                }
            }
        }
        if op == "session.fork" {
            let a = &b["anchor"];
            if b.get("title").is_some()
                || b["allow_migration"] == true
                || a["kind"] != "message"
                || a["boundary"] != "through"
                || a.as_object().is_none_or(|o| o.len() != 4)
                || !a["ref"]
                    .as_str()
                    .is_some_and(rovewire_protocol::exchange::id)
            {
                return Err("unsupported_semantics");
            }
            let item = binding.clone().ok_or("stale_binding")?;
            let anchor = a.clone();
            self.rt
                .db(move |j| j.verify_message(&item, &anchor))
                .await?;
        }
        if op == "message.submit" && dsh {
            let parts = b["content"].as_array().ok_or("invalid_request")?;
            if !matches!(b["mode"].as_str(), Some("queue" | "steer"))
                || b.get("reply_to").is_some()
                || b.get("profile_override").is_some()
                || parts.iter().filter(|p| p["type"] == "image").count() > 8
                || parts.iter().any(|p| {
                    p.as_object().is_none_or(|o| o.len() != 3)
                        || match p["type"].as_str() {
                            Some("text") => !p["text"].is_string(),
                            Some("image") => !p["resource_id"]
                                .as_str()
                                .is_some_and(rovewire_protocol::exchange::id),
                            _ => true,
                        }
                })
                || parts
                    .iter()
                    .all(|p| p["type"] == "text" && s(p, "text").trim().is_empty())
            {
                return Err("unsupported_semantics");
            }
        }
        if op == "message.submit" && !dsh {
            let content = b["content"].as_array().ok_or("invalid_request")?;
            if b["mode"] != "start"
                && (!matches!(b["mode"].as_str(), Some("steer" | "follow_up"))
                    || content.len() != 1
                    || !x.if_match["attempt_id"]
                        .as_str()
                        .is_some_and(rovewire_protocol::exchange::id))
                || b.as_object().unwrap().len() != 3
                || content.len() > 9
                || content[1..].iter().any(|part| {
                    !matches!(part["type"].as_str(), Some("image" | "file"))
                        || !part["resource_id"]
                            .as_str()
                            .is_some_and(rovewire_protocol::exchange::id)
                        || part.as_object().is_none_or(|o| o.len() != 3)
                })
                || content[0]["type"] != "text"
                || content[0].as_object().unwrap().len() != 3
                || content[0]["text"].as_str().is_none_or(|s| {
                    s.trim().is_empty()
                        || s.contains("[rovewire-ref:")
                        || s.trim_start().starts_with(['/', '!', '@'])
                })
            {
                return Err("unsupported_semantics");
            }
        }
        if op == "session.bind"
            && b.get("max_entries")
                .is_some_and(|n| dsh || n.as_u64().unwrap_or_default() > 64)
        {
            return Err("unsupported_semantics");
        }
        if op == "session.create"
            && b["profile"] != json!({})
            && (dsh
                || b["profile"].as_object().is_none_or(|o| {
                    o.iter().any(|(key, value)| match key.as_str() {
                        "tools" => value.as_array().is_none_or(|v| {
                            v.is_empty()
                                || v.iter().any(|n| {
                                    !n.as_str().is_some_and(rovewire_protocol::exchange::id)
                                })
                        }),
                        "approval_policy" => value != "never",
                        "streaming" => value != "final_only",
                        _ => true,
                    })
                }))
            || op == "history.page" && b.get("window").is_some()
            || op == "attempt.cancel" && b.get("reason").is_some()
        {
            return Err("unsupported_semantics");
        }
        if write {
            let mut route = json!({"host":host,"workspace":workspace,"target":t,"op":op});
            if op == "message.submit" && (dsh || b["mode"] == "start") {
                route["mode"] = b["mode"].clone();
                route["source"] = json!("panel");
                route["start_client_message_id"] = b["client_message_id"].clone();
            }
            let (p, key) = (peer.clone(), id.clone());
            self.rt
                .db(move |j| j.reserve(&p, &key, &intent, &route))
                .await?;
        }
        let opens_child = dsh && matches!(op, "session.fork" | "session.clone");
        let result = match binding {
            Some(item) if !opens_child => self.bound(x, item, &digest).await,
            parent => {
                let opened = match &parent {
                    Some(source) => self.open_child(x, source).await,
                    None => self.open(x, &host, &workspace, selection).await,
                };
                match opened {
                    Ok(candidate) => {
                        let source = parent.map(|b| b.session);
                        return self.finish_open(x, candidate, source).await;
                    }
                    Err(error) => Err(error),
                }
            }
        };
        let reply = x.reply(match result {
            Err("gateway_unavailable" | "execution_failed" | "adaptation_incomplete") if write => {
                Err("outcome_unknown")
            }
            other => other,
        });
        if write && reply["error"]["code"] != "outcome_unknown" {
            let (p, v) = (peer.clone(), reply.clone());
            self.rt
                .db(move |j| j.finish(&p, &id, &v))
                .await
                .map_err(|_| "outcome_unknown")?;
        }
        Ok(reply)
    }
    async fn open(
        &self,
        x: &Exchange,
        h: &str,
        w: &str,
        selection: Option<HostCatalogSession>,
    ) -> R<Binding> {
        let dsh = h == DSH_HOST_REF;
        let request_id = x.request_id.clone();
        let mode = if x.body["mode"] == "read" {
            HostAccessMode::Read
        } else {
            HostAccessMode::Continue
        };
        let (local, adapter, native) = if x.op == "session.create" {
            let mut profile = json!({"schema":"rovewire.agent-profile.v1","workspace_id":w});
            for key in ["tools", "approval_policy", "streaming"] {
                if let Some(value) = x.body["profile"].get(key) {
                    profile[key] = value.clone();
                }
            }
            let req = Command::Create {
                request_id,
                host_ref: h.into(),
                workspace_id: w.into(),
                profile_json: profile.to_string(),
            };
            let Output::Create(created) = self.api(dsh, req).await? else {
                return Err("outcome_unknown");
            };
            (
                created.session_id,
                created.binding_id,
                created.native_session_id,
            )
        } else {
            let entry = selection.ok_or("not_found")?;
            let native = entry.native_session_id.clone();
            let max_entries = x.body["max_entries"].as_u64().map(|n| n.min(64) as u32);
            let response = if dsh {
                self.api(
                    true,
                    Command::Bind {
                        request_id,
                        host_ref: h.into(),
                        native_session_id: entry.native_session_id,
                        mode,
                        import_after: None,
                        max_entries,
                    },
                )
                .await?
            } else {
                // The handle was resolved against this requester's catalog in this exchange.
                // Pass that selection to Core without exposing a workspace override on the wire.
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
                        max_entries,
                    )
                    .await
                    .map_err(code)?;
                decode::<Reply<Output>>(&data.bytes)
                    .and_then(Reply::into_result)
                    .map_err(code)?
            };
            let Output::Bind(opened) = response else {
                return Err("outcome_unknown");
            };
            (opened.session_id, opened.binding_id, native)
        };
        Ok(Binding::new(h, w, &native, &local, &adapter, mode.as_str()))
    }

    async fn open_child(&self, x: &Exchange, parent: &Binding) -> R<Binding> {
        let native = self.bridge(parent, x, &x.op, x.body.clone()).await?;
        let child = s(&native, "native_session_id");
        if child == parent.native || child.is_empty() {
            return Err("outcome_unknown");
        }
        let catalog = self
            .catalog(&parent.host)
            .await
            .map_err(|_| "outcome_unknown")?;
        let selection = catalog
            .sessions
            .into_iter()
            .find(|entry| {
                entry.workspace_id == parent.workspace && entry.native_session_id == child
            })
            .ok_or("outcome_unknown")?;
        self.open(x, &parent.host, &parent.workspace, Some(selection))
            .await
            .map_err(|_| "outcome_unknown")
    }

    async fn finish_open(
        &self,
        x: &Exchange,
        candidate: Binding,
        source: Option<String>,
    ) -> R<Value> {
        let peer = self.link.requester.clone();
        let x = x.clone();
        let profile = profile(
            &candidate.host,
            candidate.mode == "continue",
            &self.grants(&candidate.host, &candidate.workspace),
        );
        self.rt
            .db(move |journal| {
                journal.finish_binding(&peer, &x.request_id, &candidate, |binding| {
                    open_reply(&peer, &x, binding, &profile, source.as_deref())
                })
            })
            .await
            .map_err(|_| "outcome_unknown")
    }

    async fn bridge(&self, b: &Binding, x: &Exchange, op: &str, body: Value) -> R<Value> {
        let dsh = b.host == DSH_HOST_REF;
        let local = Exchange {
            op: op.into(),
            target: json!({"session_id":if dsh{&b.native}else{&b.adapter},"binding_id":b.binding,"workspace_id":b.workspace}),
            body,
            ..x.clone()
        };
        let mut data = serde_json::to_value(&local).map_err(|_| "invalid_request")?;
        data["method"] = json!("host_exchange");
        let mut v = if dsh {
            self.state
                .dsh
                .as_ref()
                .ok_or("gateway_unavailable")?
                .exchange(
                    self.link.conn.remote_id(),
                    &json!({"op":"host_exchange","exchange":data}),
                )
                .await
                .map_err(code)?
        } else {
            let rt = self
                .state
                .host
                .as_ref()
                .ok_or("gateway_unavailable")?
                .select(&b.host)
                .map_err(code)?
                .clone();
            let peer = self.link.requester.clone();
            tokio::task::spawn_blocking(move || rt.bridge().exchange(&peer, &data))
                .await
                .map_err(|_| "gateway_unavailable")?
                .map_err(code)?
        };
        if !local.matches(&v) {
            return Err("adaptation_incomplete");
        }
        if let Some(e) = v.get("error") {
            return Err(match e["code"].as_str() {
                Some("interaction_expired") => "interaction_expired",
                Some("conflict") => "conflict",
                Some("not_found") => "not_found",
                Some("stale_cursor") => "stale_cursor",
                Some("stale_revision") => "stale_revision",
                Some("unsupported_capability") => "unsupported_capability",
                Some("grant_denied") => "grant_denied",
                Some("payload_too_large") => "payload_too_large",
                Some("session_busy") => "session_busy",
                Some("unsupported_semantics") => "unsupported_semantics",
                Some("outcome_unknown") => "outcome_unknown",
                Some("backpressure") => "backpressure",
                Some("rate_limited") => "rate_limited",
                Some("invalid_request") => "invalid_request",
                _ => "adaptation_incomplete",
            });
        }
        Ok(v["result"].take())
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

    // Keep the connector fingerprint private. Only the per-view counter leaves the Gateway.
    async fn queue_revision(&self, b: &Binding, v: &mut Value) -> R<Value> {
        let proof = v
            .as_object_mut()
            .and_then(|m| m.remove("queue_proof"))
            .filter(|p| {
                p.as_str()
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            })
            .ok_or("adaptation_incomplete")?;
        let mut item = b.clone();
        item.view.push_str("/queue");
        let observation = proof.clone();
        let rev = self
            .rt
            .db(move |j| j.session_revision(&item, &observation))
            .await?;
        let items = v["queue"].as_array_mut().ok_or("adaptation_incomplete")?;
        let mut ids = HashSet::new();
        if items.len() > 256 {
            return Err("payload_too_large");
        }
        for item in items {
            if !item["queue_id"]
                .as_str()
                .is_some_and(|id| rovewire_protocol::exchange::id(id) && ids.insert(id.to_owned()))
                || !matches!(item["placement"].as_str(), Some("next_step" | "next_turn"))
                || !item["content"].is_array()
            {
                return Err("adaptation_incomplete");
            }
            item["revision"] = json!(rev);
        }
        v["queue_revision"] = json!(rev);
        Ok(proof)
    }

    async fn bound(&self, x: &Exchange, b: Binding, digest: &str) -> R<Value> {
        let dsh = b.host == DSH_HOST_REF;
        let body = &x.body;
        let op = x.op.as_str();
        let request_id = x.request_id.clone();
        match op {
            "message.submit" if dsh => {
                let mut local = body.clone();
                let mut total = 0;
                for part in local["content"].as_array_mut().unwrap() {
                    if part["type"] != "image" {
                        continue;
                    }
                    let (peer, item, id) = (
                        self.link.requester.clone(),
                        b.clone(),
                        s(part, "resource_id"),
                    );
                    let (meta, bytes) = self.rt.db(move |j| j.blob(&peer, &item, &id)).await?;
                    total += bytes.len();
                    if total > 32768 {
                        return Err("payload_too_large");
                    }
                    let media = s(&meta, "media_type");
                    if meta["kind"] != "image"
                        || !matches!(
                            media.as_str(),
                            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                        )
                    {
                        return Err("unsupported_semantics");
                    }
                    crate::attachments::validate_image(&media, &bytes).map_err(code)?;
                    part["media_type"] = json!(media);
                    part["data"] = json!(STANDARD.encode(bytes));
                    if let Some(name) = meta.get("name") {
                        part["name"] = name.clone()
                    }
                }
                self.allowed(&b.host, &b.workspace, true).await?;
                local["intent_digest"] = json!(digest);
                let receipt = self.bridge(&b, x, op, local).await?;
                if receipt["receipt_id"] != x.request_id
                    || receipt["client_message_id"] != body["client_message_id"]
                    || receipt["state"] != "queued"
                {
                    return Err("outcome_unknown");
                }
                Ok(receipt)
            }
            "message.submit" if body["mode"] != "start" => {
                let receipt = self.bridge(&b, x, op, body.clone()).await?;
                if receipt["receipt_id"] != x.request_id
                    || receipt["client_message_id"] != body["client_message_id"]
                    || receipt["target_attempt_id"] != x.if_match["attempt_id"]
                    || receipt["mode"] != body["mode"]
                    || !matches!(receipt["state"].as_str(), Some("queued" | "completed"))
                {
                    return Err("outcome_unknown");
                }
                Ok(receipt)
            }
            "message.submit" => {
                let client = body["client_message_id"]
                    .as_str()
                    .ok_or("invalid_request")?;
                let origin = start_origin(digest, client, &b);
                let prompt = s(&body["content"][0], "text");
                let content = body["content"].as_array().ok_or("invalid_request")?;
                let req = Command::Submit {
                    request_id: request_id.clone(),
                    session_id: b.local.clone(),
                    prompt,
                    files: self.attachments(&b, &content[1..]).await?,
                };
                let data = self
                    .state
                    .core
                    .as_ref()
                    .ok_or("gateway_unavailable")?
                    .r2_admit(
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
            "attempt.cancel" if dsh => {
                let result = self.bridge(&b, x, op, body.clone()).await?;
                if result["receipt_id"] != x.request_id
                    || result["attempt_id"] != body["attempt_id"]
                    || result["evidence"]["attempt_id"] != body["attempt_id"]
                    || result["evidence"]["agent_settled_aborted"] != true
                    || result["state"] != "cancelled"
                {
                    return Err("outcome_unknown");
                }
                Ok(result)
            }
            "attempt.cancel" => {
                let attempt_id = s(body, "attempt_id");
                // HostBridge submits the Core attempt ID as Pi's native journal key.
                let request_id = attempt_id.clone();
                let req = Command::Cancel {
                    session_id: b.local,
                    attempt_id: attempt_id.clone(),
                    request_id,
                };
                match self.api(false, req).await? {
                    Output::Cancel(r)
                        if r.cancelled
                            && r.evidence["attempt_id"] == attempt_id
                            && r.evidence["agent_settled_aborted"] == true =>
                    {
                        Ok(
                            json!({"receipt_id":x.request_id,"state":"cancelled","attempt_id":attempt_id,"evidence":r.evidence}),
                        )
                    }
                    _ => Err("outcome_unknown"),
                }
            }
            "input.candidates" | "command.invoke" if dsh => {
                let result = self.bridge(&b, x, op, body.clone()).await?;
                if op == "command.invoke"
                    && (result["receipt_id"] != x.request_id
                        || !matches!(result["state"].as_str(), Some("completed" | "failed")))
                {
                    return Err("outcome_unknown");
                }
                if op == "input.candidates" && !result["candidates"].is_array() {
                    return Err("adaptation_incomplete");
                }
                Ok(result)
            }
            "command.invoke" if !dsh => {
                let name = s(body, "command_id");
                let query = Command::Candidates {
                    session_id: b.local.clone(),
                    kind: crate::HostInputKind::Command,
                    query: name.clone(),
                };
                let Output::Candidates(items) = self.api(false, query).await? else {
                    return Err("gateway_unavailable");
                };
                if items
                    .iter()
                    .filter(|candidate| candidate.id == name)
                    .count()
                    != 1
                {
                    return Err("unsupported_capability");
                }
                self.allowed(&b.host, &b.workspace, true).await?;
                let args = s(body, "arguments");
                let prompt = if args.is_empty() {
                    format!("/{name}")
                } else {
                    format!("/{name} {args}")
                };
                let req = Command::Submit {
                    files: vec![],
                    session_id: b.local,
                    request_id,
                    prompt,
                };
                let Output::Submit(r) = self.api(false, req).await? else {
                    return Err("outcome_unknown");
                };
                let mut receipt = json!({"receipt_id":x.request_id,"command_id":name,"task_id":r.task_id,"state":r.state});
                if let Some(id) = r.attempt_id {
                    receipt["attempt_id"] = json!(id);
                }
                Ok(receipt)
            }
            "input.candidates" => {
                if body.get("page").is_some() {
                    return Err("unsupported_semantics");
                }
                let kind = serde_json::from_value(body["kind"].clone())
                    .map_err(|_| "unsupported_semantics")?;
                let req = Command::Candidates {
                    session_id: b.local,
                    kind,
                    query: s(body, "query"),
                };
                let Output::Candidates(items) = self.api(false, req).await? else {
                    return Err("gateway_unavailable");
                };
                let mut v = json!({"candidates":items});
                for item in v["candidates"].as_array_mut().unwrap() {
                    item["kind"] = body["kind"].clone()
                }
                Ok(v)
            }
            "history.page" | "sync.pull" | "sync.ack" | "sync.snapshot" => {
                // Read-only bindings have distinct Core views. Never import
                // tool payloads into those views, or serve a revoked writer.
                let details = b.mode == "continue";
                self.allowed(&b.host, &b.workspace, details).await?;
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
                let body = body.clone();
                let op = op.to_string();
                if op != "sync.ack" && body.get("page").is_none() && body.get("through").is_none() {
                    let item = b.clone();
                    let (mut checkpoint, tail) = self
                        .rt
                        .db(move |j| Ok((j.checkpoint(&item)?, j.tail(&item)?)))
                        .await?;
                    if op == "sync.pull"
                        && (body["view_id"] != b.view
                            || decimal(&body["after"]).is_none_or(|n| n > tail as u64))
                    {
                        return Err("stale_cursor");
                    }
                    if op != "sync.pull" || decimal(&body["after"]) == Some(tail as u64) {
                        for page_number in 0..64 {
                            let mut page=self.bridge(&b,x,"sync.pull",json!({"view_id":b.view,"after":checkpoint.as_str().unwrap_or("0"),"limit":256,"tool_details":details})).await?;
                            let next = page["next"].take();
                            let more = page["has_more"].as_bool().ok_or("adaptation_incomplete")?;
                            if !next.is_string() || more && next == checkpoint {
                                return Err("adaptation_incomplete");
                            }
                            let Value::Array(records) = page["records"].take() else {
                                return Err("adaptation_incomplete");
                            };
                            if records.len() > 256 {
                                return Err("payload_too_large");
                            }
                            if next != checkpoint || !records.is_empty() {
                                let item = b.clone();
                                let prior = checkpoint;
                                let n = next.clone();
                                self.rt
                                    .db(move |j| j.ingest(&item, &prior, &n, &records))
                                    .await?;
                            }
                            checkpoint = next;
                            if !more {
                                break;
                            }
                            if page_number == 63 {
                                return Err("backpressure");
                            }
                        }
                    }
                }
                self.allowed(&b.host, &b.workspace, details).await?;
                self.rt.db(move |j| j.page(&b, &op, &body)).await
            }
            "session.resume" | "session.rename" | "model.select" | "session.archive" => {
                let mut v = self.bridge(&b, x, op, body.clone()).await?;
                if v["receipt"]["receipt_id"] != x.request_id || !v["session"].is_object() {
                    return Err("outcome_unknown");
                }
                let mut observed = v["session"].take();
                let (item, info) = (b.clone(), observed.clone());
                let revision = self
                    .rt
                    .db(move |j| j.session_revision(&item, &info))
                    .await
                    .map_err(|_| "outcome_unknown")?;
                observed["session_id"] = json!(b.session);
                observed["workspace_id"] = json!(b.workspace);
                observed["host_ref"] = json!(b.host);
                observed["revision"] = json!(revision);
                observed["profile_id"] =
                    profile(&b.host, true, &self.grants(&b.host, &b.workspace))["profile_id"]
                        .take();
                v["session"] = observed;
                Ok(v)
            }
            "queue.update" if dsh => {
                let key = format!("{}/queue", b.view);
                if !self
                    .rt
                    .pulls
                    .lock()
                    .map_err(|_| "gateway_unavailable")?
                    .insert(key.clone())
                {
                    return Err("backpressure");
                }
                let _guard = Pull(self.rt, key);
                let mut current = self
                    .bridge(&b, x, "state.read", json!({"keys":["session.queue"]}))
                    .await?;
                let proof = self.queue_revision(&b, &mut current).await?;
                if current["queue_revision"] != x.if_match["entity_revision"] {
                    return Err("stale_revision");
                }
                let mut local = x.clone();
                local.if_match["head"] = proof;
                self.allowed(&b.host, &b.workspace, true).await?;
                let mut v = self.bridge(&b, &local, op, body.clone()).await?;
                if v["receipt"]["receipt_id"] != x.request_id
                    || v["receipt"]["state"] != "completed"
                    || v["receipt"]["entity_id"] != body["item_id"]
                    || v["action"] != body["action"]
                {
                    return Err("outcome_unknown");
                }
                self.queue_revision(&b, &mut v)
                    .await
                    .map_err(|_| "outcome_unknown")?;
                Ok(v)
            }
            "context.compact" if !dsh => {
                let v = self.bridge(&b, x, op, body.clone()).await?;
                let c = &v["compaction"];
                if v["receipt"]["receipt_id"] != x.request_id
                    || v["receipt"]["state"] != "completed"
                    || v["receipt"]["entity_id"] != c["id"]
                    || c["phase"] != "completed"
                    || decimal(&c["tokens_before"]).is_none()
                    || !["id", "first_kept"]
                        .iter()
                        .all(|k| c[*k].as_str().is_some_and(rovewire_protocol::exchange::id))
                {
                    return Err("outcome_unknown");
                }
                Ok(v)
            }
            "agent.list" | "job.list" => {
                let result = self.bridge(&b, x, op, body.clone()).await?;
                let key = if op == "agent.list" { "agents" } else { "jobs" };
                if result[key].as_array().is_none_or(|a| a.len() > 64)
                    || !result["has_more"].is_boolean()
                {
                    return Err("adaptation_incomplete");
                }
                self.allowed(&b.host, &b.workspace, true).await?;
                Ok(result)
            }
            "agent.start"
            | "agent.send"
            | "agent.interrupt"
            | "job.cancel"
            | "attempt.retry"
            | "interaction.respond"
            | "plan.update"
            | "extension.invoke" => {
                let result = self.bridge(&b, x, op, body.clone()).await?;
                let r = &result["receipt"];
                let target = match op {
                    "job.cancel" => Some("job_id"),
                    "agent.send" | "agent.interrupt" => Some("agent_id"),
                    "interaction.respond" => Some("interaction_id"),
                    "attempt.retry" => Some("attempt_id"),
                    _ => None,
                };
                let expected = match op {
                    "job.cancel" => match result["outcome"].as_str() {
                        Some("requested") => "accepted",
                        Some("already-finished") => "completed",
                        _ => return Err("outcome_unknown"),
                    },
                    "agent.start" | "agent.interrupt" => "accepted",
                    "interaction.respond" if !dsh => "accepted",
                    "agent.send" | "attempt.retry" => "queued",
                    _ => "completed",
                };
                if r["receipt_id"] != x.request_id
                    || r["state"] != expected
                    || target.is_some_and(|k| r["entity_id"] != body[k])
                    || op == "plan.update"
                        && (decimal(&result["plan"]["revision"]).is_none()
                            || r["entity_id"] != body["plan"]["plan_id"]
                            || result["plan"]["plan_id"] != r["entity_id"]
                            || result["plan"]["items"] != body["plan"]["items"])
                    || op == "agent.start"
                        && (!result["agent"]["agent_id"].is_string()
                            || result["agent"]["agent_id"] != r["entity_id"])
                    || op == "agent.send" && !result["message_id"].is_string()
                    || op == "attempt.retry"
                        && result["predecessor_attempt_id"] != body["attempt_id"]
                    || op == "extension.invoke" && !result["value"].is_object()
                {
                    return Err("outcome_unknown");
                }
                Ok(result)
            }
            "state.read" | "state.wait" => {
                let mut local = body.clone();
                if body["keys"].as_array().is_some_and(|a| {
                    a.iter()
                        .any(|k| k == "session.controls" || k == "session.interactions")
                }) {
                    local["control_grants"] = json!(self.grants(&b.host, &b.workspace));
                }
                let mut v = self.bridge(&b, x, op, local).await?;
                if dsh
                    && let (Some(attempt), Some(source)) = (
                        v["controls"]["active_attempt_id"].as_str(),
                        v["controls"]["source"].as_str(),
                    )
                    && matches!(source, "panel" | "native")
                {
                    let (binding, attempt, source) =
                        (b.binding.clone(), attempt.to_owned(), source.to_owned());
                    self.rt
                        .db(move |j| j.record_source(&binding, &attempt, &source))
                        .await?;
                }
                if dsh && v.get("queue").is_some() {
                    if v["queue"].is_null() {
                        v.as_object_mut().unwrap().remove("queue_proof");
                    } else {
                        self.queue_revision(&b, &mut v).await?;
                    }
                }
                let projections = v["projections"]
                    .as_array_mut()
                    .ok_or("adaptation_incomplete")?;
                if projections.len() > 64 {
                    return Err("payload_too_large");
                }
                for p in projections {
                    let mut item = b.clone();
                    let key = p["key"]
                        .as_str()
                        .filter(|s| rovewire_protocol::exchange::id(s))
                        .ok_or("adaptation_incomplete")?;
                    item.view = format!("{}/projection/{key}", item.view);
                    let observation = json!([p["value"], p["freshness"]]);
                    let rev = self
                        .rt
                        .db(move |j| j.session_revision(&item, &observation))
                        .await?;
                    p["revision"] = json!(rev);
                }
                self.check().await?;
                Ok(v)
            }
            "model.list" | "live.baseline" | "live.pull" => {
                self.bridge(&b, x, op, body.clone()).await
            }
            "resource.begin" | "resource.write" | "resource.finish" | "resource.read" => {
                let bytes = if op == "resource.write" {
                    STANDARD
                        .decode(s(body, "data"))
                        .map_err(|_| "invalid_request")?
                } else {
                    vec![]
                };
                let (peer, body, op) = (self.link.requester.clone(), body.clone(), op.to_string());
                self.rt
                    .db(move |j| {
                        let (mut answer, chunk) = j.resource(&peer, &b, &op, &body, &bytes)?;
                        if op == "resource.read" {
                            answer["data"] = json!(STANDARD.encode(chunk))
                        }
                        Ok(answer)
                    })
                    .await
            }
            _ => Err("unsupported_capability"),
        }
    }
}
