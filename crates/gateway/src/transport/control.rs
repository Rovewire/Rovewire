//! Local owner commands. Never dispatched by a peer or the lifecycle TCP service.
use super::*;
use crate::{
    PiHostConfiguration, PiHostSupervisor,
    wire::{read_frame, write_frame},
};
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf, process::Stdio};
use tokio::process::{Child, Command};

type Result<T> = std::result::Result<T, &'static str>;

#[derive(serde::Deserialize, serde::Serialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct Grant {
    workspace_id: String,
    path: PathBuf,
    read: Vec<EndpointId>,
    write: Vec<EndpointId>,
    create: Vec<EndpointId>,
}

struct Slot {
    child: Child,
    ready: Value,
    launch: Value,
    grants: Vec<Grant>,
    revision: u64,
    retired: Option<Arc<LocalConnection>>,
    supervisor: Option<PiHostSupervisor>,
    phase: &'static str,
}
impl Slot {
    fn key(&self) -> &str {
        self.launch["host_ref"].as_str().unwrap()
    }
    fn pi(&self) -> bool {
        self.launch["agent_id"] == "pi"
    }
    fn busy(&self) -> bool {
        self.retired.as_ref().is_some_and(|c| {
            Arc::strong_count(c) > 1
                || matches!(&**c,LocalConnection::Executor(rt) if rt.has_jobs())
        })
    }
    fn status(&self) -> Value {
        let connected = self.phase == "connected";
        let chat = connected
            && self
                .grants
                .iter()
                .any(|g| g.write.iter().any(|p| g.read.contains(p)));
        json!({"host_ref":self.key(),"generation":self.launch["generation"],"installation_id":self.launch["installation_id"],
        "version":self.ready["version"],"port":self.ready["port"],"state":self.phase,"grants_revision":self.revision,
        "chat_ready":chat,"blockers":if !connected {vec![self.phase]} else if chat {vec![]} else {vec!["workspace_required"]}})
    }
    async fn drain(&mut self, state: &State) -> Result<()> {
        if self.phase == "connected" {
            self.retired = state.r3.as_ref().unwrap().registry.take(self.key());
            self.phase = "draining";
        }
        if self.pi() {
            state
                .core
                .as_ref()
                .ok_or("core_required")?
                .mount(None)
                .await
                .map_err(|_| "core_unavailable")?;
        }
        if self.busy() {
            return Err("wait_confirmation");
        }
        Ok(())
    }
    async fn commit(&mut self, state: &State) -> Result<()> {
        let addr = format!("127.0.0.1:{}", self.ready["port"])
            .parse()
            .map_err(|_| "bad_ready")?;
        let peer = state.endpoint.id();
        let token = self.launch["token_file"]
            .as_str()
            .ok_or("invalid_request")?;
        let conn = if self.pi() {
            let mut grants = json!({});
            for g in &self.grants {
                grants[&g.workspace_id] = json!({"root":g.path,"read_peers":g.read,"continue_peers":g.write,"create_peers":g.create});
            }
            let cfg:PiHostConfiguration=serde_json::from_value(json!({"enabled":true,"mode":"attach","instance_id":self.ready["instance_id"],
                "address":addr,"token_file":token,"data_dir":self.launch["state_dir"],"agent_dir":self.ready["agent_dir"],
                "session_dir":self.ready["session_dir"],"workspaces":grants})).map_err(|_|"invalid_request")?;
            let settings = cfg
                .activate(std::path::Path::new("."))
                .ok()
                .flatten()
                .ok_or("invalid_request")?;
            let snapshot = Arc::new(settings.clone());
            let rt = if self.phase == "connected" {
                let prior = state.r3.as_ref().unwrap().registry.get(self.key(), peer)?;
                let LocalConnection::Executor(runtime) = &*prior else {
                    return Err("stale_generation");
                };
                runtime.with_grants(snapshot)
            } else {
                HostRuntime::attach(snapshot, true)
            }
            .map_err(|_| "invalid_request")?;
            let check = rt.clone();
            let key = tokio::task::spawn_blocking(move || check.host_ref(&peer.to_string()))
                .await
                .map_err(|_| "bad_ready")?
                .map_err(|_| "bad_ready")?;
            if key != self.key() {
                return Err("bad_ready");
            }
            if self.supervisor.is_none() {
                self.supervisor = Some(
                    PiHostSupervisor::start(settings)
                        .await
                        .map_err(|_| "bad_ready")?,
                )
            }
            LocalConnection::Executor(rt)
        } else {
            let map = |peers: fn(&Grant) -> &Vec<EndpointId>| {
                self.grants
                    .iter()
                    .map(|g| (g.workspace_id.clone(), peers(g).clone()))
                    .collect()
            };
            let h = DshHost::new(
                addr,
                std::fs::read_to_string(token)
                    .map_err(|_| "invalid_request")?
                    .trim()
                    .into(),
                map(|g| &g.create),
            )
            .map_err(|_| "invalid_request")?
            .scoped(map(|g| &g.read))
            .managed(map(|g| &g.write))
            .desktop(self.launch["agent_id"].as_str().ok_or("invalid_request")?);
            LocalConnection::Framed(Arc::new(h))
        };
        timeout(Duration::from_secs(15), async {
            conn.probe(peer).await?;
            let reply = conn
                .exchange(
                    peer,
                    json!({"method":"host_exchange","revision":3,"op":"host.describe",
                "request_id":"00000000-0000-4000-8000-000000000001","target":{},"body":{}}),
                )
                .await?;
            let profile = &reply["result"]["hosts"][0];
            if profile["native_version"] != self.ready["version"]
                || profile["host_ref"] != self.key()
                || !rovewire_protocol::manifest::validate(profile)
            {
                return Err(GatewayError::unavailable());
            }
            Ok(())
        })
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "bad_ready")?;
        if let LocalConnection::Executor(rt) = &conn {
            state
                .core
                .as_ref()
                .ok_or("core_required")?
                .mount(Some(rt.clone()))
                .await
                .map_err(|_| "core_unavailable")?;
        }
        let registry = &state.r3.as_ref().unwrap().registry;
        if self.phase == "connected" {
            registry.replace(self.key(), conn)?;
        } else {
            registry
                .register(self.key().into(), conn)
                .map_err(|_| "conflict")?;
        }
        self.retired = None;
        self.phase = "connected";
        Ok(())
    }
    async fn stop(&mut self) -> Result<()> {
        if self.busy() {
            return Err("wait_confirmation");
        }
        if self.phase != "releasing"
            && self
                .child
                .try_wait()
                .map_err(|_| "release_pending")?
                .is_none()
        {
            match rpc(&mut self.child, &json!({"op":"stop"})).await {
                Ok(r) if r["stopped"] == true => {}
                // A rejected grant can close the control stream before process
                // exit. Wait for the actual exit below before replacing it.
                Err("disconnected") if self.phase == "recovery_required" => {}
                Ok(_) => return Err("release_pending"),
                Err(code) => return Err(code),
            }
            self.phase = "releasing";
        }
        timeout(Duration::from_secs(10), self.child.wait())
            .await
            .map_err(|_| "release_pending")?
            .map_err(|_| "release_pending")?;
        if let Some(s) = self.supervisor.take() {
            s.dispose().await.map_err(|_| "release_pending")?
        }
        Ok(())
    }
}
async fn rpc(child: &mut Child, request: &Value) -> Result<Value> {
    // A cold DSH profile loads the full native plugin graph before ready.
    let cold_start = request["agent_id"] == "dsh" && request["schema_version"] == 1;
    timeout(
        Duration::from_secs(if cold_start {
            120
        } else if request["agent_id"] == "codex" && request["schema_version"] == 1 {
            90
        } else {
            60
        }),
        async {
            write_frame(
                child.stdin.as_mut().ok_or("disconnected")?,
                &request.to_string().into_bytes(),
            )
            .await
            .map_err(|_| "disconnected")?;
            read_reply(child).await
        },
    )
    .await
    .map_err(|_| "timeout")?
}

async fn read_reply(child: &mut Child) -> Result<Value> {
    let bytes = read_frame(child.stdout.as_mut().ok_or("disconnected")?, 1048576)
        .await
        .map_err(|_| "disconnected")?;
    let r: Value = serde_json::from_slice(&bytes).map_err(|_| "bad_ready")?;
    if let Some(code) = r["error"].as_str() {
        return Err([
            "authentication_required",
            "auth_timeout",
            "model_unavailable",
            "provider_timeout",
            "provider_unavailable",
            "timeout",
            "permission_denied",
            "rate_limited",
            "auth_unavailable",
            "provider_denied",
            "unauthorized",
            "incompatible_kernel",
            "invalid_host_binary",
            "incompatible_store",
            "store_changed",
            "store_corrupt",
            "store_busy",
            "inventory_unavailable",
            "store_schema_mismatch",
            "source_mismatch",
            "occupancy_unknown",
            "external_locked",
            "store_copy_failed",
            "attachment_unverified",
            "credentials_required",
            "wait_confirmation",
            "release_pending",
            "invalid_request",
        ]
        .into_iter()
        .find(|v| *v == code)
        .unwrap_or("adapter_failed"));
    }
    Ok(r)
}

struct PendingCodex {
    status: Value,
    task: tokio::task::JoinHandle<Result<Slot>>,
}

pub struct HostControl {
    pending: Option<PendingCodex>,
    handle: GatewayHandle,
    slots: HashMap<String, Slot>,
    generation: u64,
}
impl HostControl {
    pub fn new(handle: GatewayHandle) -> Self {
        Self {
            handle,
            slots: HashMap::new(),
            pending: None,
            generation: 0,
        }
    }
    pub async fn command(&mut self, request: Value) -> Value {
        self.apply(request)
            .await
            .unwrap_or_else(|error| json!({"error":error}))
    }
    async fn apply(&mut self, x: Value) -> Result<Value> {
        let state = &self.handle.0;
        state.r3.as_ref().ok_or("gateway_unavailable")?;
        let op = x["op"].as_str().ok_or("invalid_request")?;
        let agent = x["agent_id"].as_str().ok_or("invalid_request")?;
        if !["pi", "codex", "antigravity", "claude-code", "dsh"].contains(&agent) {
            return Err("invalid_request");
        }
        if agent == "pi" && (state.core.is_none() || state.host.is_some()) {
            return Err("core_required");
        }
        if agent == "codex"
            && let Some(wait) = &self.pending
        {
            if wait.task.is_finished() {
                let wait = self.pending.take().unwrap();
                let slot = wait.task.await.map_err(|_| "disconnected")??;
                self.slots.insert(agent.into(), slot);
            } else if op == "host.status" {
                return Ok(wait.status.clone());
            } else if op == "host.unregister"
                && x["generation"] == wait.status["generation"]
                && x["host_ref"] == wait.status["host_ref"]
            {
                let wait = self.pending.take().unwrap();
                wait.task.abort();
                if let Ok(Ok(mut slot)) = wait.task.await {
                    slot.drain(state).await?;
                    slot.stop().await?;
                }
                return Ok(json!({"state":"stopped"}));
            } else {
                return Err("external_locked");
            }
        }
        if let Some(s) = self.slots.get_mut(agent) {
            if s.child.try_wait().map_err(|_| "disconnected")?.is_some() {
                s.drain(state).await?;
                s.phase = "recovery_required";
            }
            if op == "host.status" {
                let mut status = s.status();
                if s.pi() && s.phase == "connected" && s.ready["provider_health"] == true {
                    let health = rpc(&mut s.child, &json!({"op":"health"})).await?;
                    if let Some(
                        code @ ("authentication_required"
                        | "model_unavailable"
                        | "context_length_exceeded"
                        | "provider_denied"
                        | "rate_limited"
                        | "provider_timeout"
                        | "provider_unavailable"),
                    ) = health["provider_error"].as_str()
                    {
                        status["provider_error"] = json!(code);
                        status["blockers"] = json!([code]);
                        status["chat_ready"] = json!(false);
                    }
                }
                return Ok(status);
            }
            if x["generation"] != s.launch["generation"] || x["host_ref"] != s.key() {
                return Err("stale_generation");
            }
            match op {
                "host.drain" => {
                    s.drain(state).await?;
                    return Ok(s.status());
                }
                "host.resume" => {
                    if s.phase != "draining" || s.busy() {
                        return Err("release_pending");
                    }
                    s.commit(state).await?;
                    return Ok(s.status());
                }
                "host.inventory" if s.phase == "connected" => {
                    let result = rpc(&mut s.child, &x).await?;
                    if !result["roots"].is_array() {
                        return Err("bad_ready");
                    }
                    return Ok(result);
                }
                "host.update_grants" => {
                    let mut change = x.clone();
                    change.as_object_mut().unwrap().remove("agent_id");
                    if change["expected_grants_revision"] != s.revision
                        || change["grants_revision"] != s.revision + 1
                    {
                        return Err("stale_revision");
                    }
                    let next: Vec<Grant> = serde_json::from_value(change["workspaces"].clone())
                        .map_err(|_| "invalid_request")?;
                    // Preserve active exchanges on additions. Revocations must
                    // unpublish the old connection before contacting the adapter.
                    let additive =
                        s.phase == "connected" && s.grants.iter().all(|grant| next.contains(grant));
                    if s.pi() && !additive {
                        let drained = s.drain(state).await;
                        s.phase = "recovery_required";
                        drained?;
                    } else if !additive {
                        // A framed reader can still be returning the last live page.
                        // Fence new requests immediately. The adapter independently
                        // checks writer ownership before it acknowledges revocation.
                        if s.phase == "connected" {
                            s.retired = state.r3.as_ref().unwrap().registry.take(s.key());
                        }
                        s.phase = "recovery_required";
                    }
                    let ack = rpc(&mut s.child, &change).await?;
                    if ack
                        != json!({"op":op,"generation":x["generation"],"host_ref":s.key(),"grants_revision":s.revision+1})
                    {
                        return Err("stale_revision");
                    }
                    s.grants = next;
                    s.revision += 1;
                    s.commit(state).await?;
                    return Ok(s.status());
                }
                "host.unregister" => {
                    s.drain(state).await?;
                    s.stop().await?;
                    self.slots.remove(agent);
                    return Ok(json!({"state":"stopped"}));
                }
                "host.register" => {}
                _ => return Err("invalid_request"),
            }
        } else if op == "host.status" {
            return Ok(json!({"state":"stopped"}));
        } else if op != "host.register" {
            return Err("stale_generation");
        }
        let mut launch = x["launch"].clone();
        if launch["agent_id"] != agent
            || launch["schema_version"] != 1
            || launch["runtime_env"] != "native"
            || launch["listen"]["host"] != "127.0.0.1"
            || launch["listen"]["port"].as_u64().is_none_or(|p| p > 65535)
            || launch["installation_id"].as_str().is_none_or(str::is_empty)
        {
            return Err("invalid_request");
        }
        for field in [&launch["installation"]["entry_path"], &launch["token_file"]] {
            let path = PathBuf::from(field.as_str().ok_or("invalid_request")?);
            if !path.is_absolute() || !path.is_file() {
                return Err("invalid_request");
            }
        }
        let dir = PathBuf::from(launch["state_dir"].as_str().ok_or("invalid_request")?);
        if !dir.is_absolute() || !dir.is_dir() {
            return Err("invalid_request");
        }
        if state
            .bridges
            .keys()
            .any(|h| h.split(':').next() == Some(agent))
        {
            return Err("conflict");
        }
        let grants =
            serde_json::from_value(launch["workspaces"].clone()).map_err(|_| "invalid_request")?;
        let file = |key: &str| -> Result<PathBuf> {
            let path = PathBuf::from(x[key].as_str().ok_or("invalid_request")?);
            if !path.is_absolute() || !path.is_file() {
                return Err("invalid_request");
            }
            Ok(path)
        };
        let node = file("node")?;
        let entry = file("adapter")?;
        if let Some(old) = self.slots.get_mut(agent) {
            old.drain(state).await?;
            old.stop().await?;
            self.slots.remove(agent);
        }
        self.generation += 1;
        let nonce = SecretKey::generate().public().to_string();
        let instance = format!("managed-{}-{}", self.generation, &nonce[..24]);
        let key = if agent == "pi" {
            format!(
                "pi-rovewire:{}",
                &rovewire_core::canonical::sha256_hex(instance.as_bytes())[..24]
            )
        } else {
            format!("{agent}:{instance}")
        };
        launch["generation"] = json!(self.generation);
        launch["host_ref"] = json!(key);
        let mut child = Command::new(node)
            .arg(entry)
            .arg(&instance)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "spawn_failed")?;
        let ready = rpc(&mut child, &launch).await?;
        let handle = self.handle.clone();
        let waiting = agent == "codex" && ready["waiting"] == "desktop_exit";
        let status = json!({"state":"waiting_for_desktop_exit","blockers":["external_locked"],
            "host_ref":key,"generation":self.generation,"installation_id":launch["installation_id"],"chat_ready":false});
        let finish = async move {
            let ready = if waiting {
                // Only desktop exit can be unbounded. Bound the subsequent preflight.
                if read_reply(&mut child).await?["resuming"] != true {
                    return Err("bad_ready");
                }
                timeout(Duration::from_secs(180), read_reply(&mut child))
                    .await
                    .map_err(|_| "timeout")??
            } else {
                ready
            };
            if ready["port"]
                .as_u64()
                .is_none_or(|p| !(1..=65535).contains(&p))
                || ready["ready"] != true
                || ready["host_ref"] != key
                || ready["generation"] != launch["generation"]
                || ready["instance_id"] != instance
                || ready["installation_id"] != launch["installation_id"]
                || ready["version"].as_str().is_none_or(str::is_empty)
            {
                return Err("bad_ready");
            }
            let mut s = Slot {
                child,
                ready,
                launch,
                revision: 0,
                grants,
                retired: None,
                supervisor: None,
                phase: "recovery_required",
            };
            s.commit(&handle.0).await?;
            Ok(s)
        };
        if waiting {
            self.pending = Some(PendingCodex {
                status: status.clone(),
                task: tokio::spawn(finish),
            });
            return Ok(status);
        }
        let s = finish.await?;
        let status = s.status();
        self.slots.insert(agent.into(), s);
        Ok(status)
    }
    pub async fn shutdown(&mut self) {
        if let Some(wait) = self.pending.take() {
            wait.task.abort();
            if let Ok(Ok(slot)) = wait.task.await {
                self.slots.insert("codex".into(), slot);
            }
        }
        for s in self.slots.values_mut() {
            if s.drain(&self.handle.0).await.is_ok() {
                let _ = s.stop().await;
            }
        }
    }
}
