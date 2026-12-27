//! Local owner commands. Never dispatched by a peer or the lifecycle TCP service.
mod owned;

use super::*;
use crate::{
    PiHostConfiguration, PiHostSupervisor,
    host_registry::Lease,
    wire::{read_frame, write_frame},
};
use owned::OwnedAdapter;
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf, process::Stdio};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::time::{Instant, timeout_at};

type Result<T> = std::result::Result<T, &'static str>;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    workspace_id: String,
    path: PathBuf,
    read: Vec<EndpointId>,
    write: Vec<EndpointId>,
    create: Vec<EndpointId>,
}

fn parse_grants(value: &Value, roots: &HashMap<String, PathBuf>) -> Result<Vec<Grant>> {
    let rows: Vec<Grant> = serde_json::from_value(value.clone()).map_err(|_| "invalid_request")?;
    let mut seen = HashSet::new();
    for row in &rows {
        if !rovewire_protocol::exchange::id(&row.workspace_id)
            || !seen.insert(&row.workspace_id)
            || !row.path.is_absolute()
            || roots
                .get(&row.workspace_id)
                .is_some_and(|path| path != &row.path)
            || [&row.read, &row.write, &row.create]
                .iter()
                .any(|peers| peers.iter().collect::<HashSet<_>>().len() != peers.len())
        {
            return Err("invalid_request");
        }
    }
    Ok(rows)
}

fn additive(current: &[Grant], next: &[Grant]) -> bool {
    let by_id: HashMap<_, _> = next.iter().map(|g| (g.workspace_id.as_str(), g)).collect();
    current.iter().all(|old| {
        by_id.get(old.workspace_id.as_str()).is_some_and(|new| {
            old.path == new.path
                && old.read.iter().all(|peer| new.read.contains(peer))
                && old.write.iter().all(|peer| new.write.contains(peer))
                && old.create.iter().all(|peer| new.create.contains(peer))
        })
    })
}

struct Slot {
    child: OwnedAdapter,
    ready: Value,
    launch: Value,
    grants: Vec<Grant>,
    // A binding can outlive a revocation. Never recycle its workspace ID
    // for a different root within this installation generation.
    roots: HashMap<String, PathBuf>,
    revision: u64,
    retired: Vec<Lease>,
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
        self.retired.iter().any(Lease::busy)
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
    async fn withdraw(&mut self, state: &State, phase: &'static str) -> Result<()> {
        self.retired.retain(Lease::busy);
        if self.phase == "connected"
            && let Some(lease) = state.r3.as_ref().unwrap().registry.take(self.key())
        {
            self.retired.push(lease);
        }
        self.phase = phase;
        if self.pi() {
            state
                .core
                .as_ref()
                .ok_or("core_required")?
                .mount(None)
                .await
                .map_err(|_| "core_unavailable")?;
        }
        Ok(())
    }
    async fn drain(&mut self, state: &State) -> Result<()> {
        let phase = if self.phase == "connected" {
            "draining"
        } else {
            self.phase
        };
        self.withdraw(state, phase).await?;
        if self.busy() {
            return Err("wait_confirmation");
        }
        Ok(())
    }
    async fn inspect(&mut self, state: &State, request: &Value) -> Result<Value> {
        match rpc(&mut self.child, request).await {
            Err(code @ ("disconnected" | "bad_ready" | "timeout")) => {
                self.withdraw(state, "recovery_required").await?;
                Err(code)
            }
            result => result,
        }
    }
    async fn update_grants(&mut self, state: &State, mut change: Value) -> Result<Value> {
        if !matches!(self.phase, "connected" | "recovery_required") {
            return Err("release_pending");
        }
        change
            .as_object_mut()
            .ok_or("invalid_request")?
            .remove("agent_id");
        if change["expected_grants_revision"] != self.revision
            || change["grants_revision"] != self.revision + 1
        {
            return Err("stale_revision");
        }
        let next = parse_grants(&change["workspaces"], &self.roots)?;
        let addition = self.phase == "connected" && additive(&self.grants, &next);
        if !addition {
            // Fence readers immediately. A framed adapter can settle a writer
            // while the last read is in flight. Pi must also drain Core jobs.
            self.withdraw(state, "recovery_required").await?;
            if self.pi() && self.busy() {
                return Err("wait_confirmation");
            }
        }
        let ack = match rpc(&mut self.child, &change).await {
            Ok(ack) => ack,
            Err("wait_confirmation") if addition => return Err("wait_confirmation"),
            Err(code) => {
                self.withdraw(state, "recovery_required").await?;
                return Err(code);
            }
        };
        if ack
            != json!({
                "op":"host.update_grants", "generation":self.launch["generation"],
                "host_ref":self.key(), "grants_revision":self.revision + 1,
            })
        {
            self.withdraw(state, "recovery_required").await?;
            return Err("stale_revision");
        }
        // The adapter has advanced even if the subsequent probe fails. Keep
        // that revision for reconciliation, but never advertise a stale route.
        self.roots.extend(
            next.iter()
                .map(|g| (g.workspace_id.clone(), g.path.clone())),
        );
        self.grants = next;
        self.revision += 1;
        if let Err(code) = self.commit(state).await {
            self.withdraw(state, "recovery_required").await?;
            return Err(code);
        }
        Ok(self.status())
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
            const REQUEST: &str = "00000000-0000-4000-8000-000000000001";
            conn.probe(peer).await?;
            let reply = conn
                .exchange(
                    peer,
                    json!({"method":"host_exchange","revision":3,"op":"host.describe",
                "request_id":REQUEST,"target":{},"body":{}}),
                )
                .await?;
            let profile = crate::connector::described(&reply, self.key(), REQUEST)
                .ok_or_else(GatewayError::unavailable)?;
            if profile["native_version"] != self.ready["version"] {
                return Err(GatewayError::unavailable());
            }
            Ok(())
        })
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "bad_ready")?;
        if self.child.exited().map_err(|_| "disconnected")? {
            return Err("disconnected");
        }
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
        self.retired.retain(Lease::busy);
        self.phase = "connected";
        Ok(())
    }
    async fn stop(&mut self) -> Result<()> {
        if self.busy() {
            return Err("wait_confirmation");
        }
        if self.phase != "releasing" && !self.child.exited().map_err(|_| "release_pending")? {
            match rpc(&mut self.child, &json!({"op":"stop"})).await {
                Ok(r) if r["stopped"] == true => {}
                // A stop or rejected grant can close the control stream before
                // exit. An ambiguous stop must never become resumable.
                Err("disconnected" | "timeout") => {}
                Ok(_) | Err("bad_ready" | "release_pending") => {
                    self.phase = "recovery_required";
                    return Err("release_pending");
                }
                Err(code) => return Err(code),
            }
            self.phase = "releasing";
        }
        // A retry only resumes draining and waiting. It must never resend stop
        // or force an adapter that has not finished its own cleanup.
        timeout(Duration::from_secs(10), self.child.wait_draining())
            .await
            .map_err(|_| "release_pending")?
            .map_err(|_| "release_pending")?;
        if let Some(s) = self.supervisor.take() {
            s.dispose().await.map_err(|_| "release_pending")?
        }
        Ok(())
    }

    async fn shutdown(mut self, state: &State, deadline: Instant) {
        // A busy lease can veto a switch, but cannot keep a departing owner
        // alive. Withdraw first, then let EOF run the adapter's final cleanup
        // even if a stop request was rejected or its reply never arrived.
        let drain_by = deadline.min(Instant::now() + Duration::from_secs(2));
        let notify = matches!(timeout_at(drain_by, self.drain(state)).await, Ok(Ok(())))
            && self.phase != "releasing";
        self.child.shutdown(notify, deadline).await;
        if let Some(supervisor) = self.supervisor.take() {
            let _ = timeout(Duration::from_secs(2), supervisor.dispose()).await;
        }
    }
}
async fn rpc(child: &mut OwnedAdapter, request: &Value) -> Result<Value> {
    // A cold DSH profile loads the full native plugin graph before ready.
    let cold_start = request["agent_id"] == "dsh" && request["schema_version"] == 1;
    let reply = timeout(
        Duration::from_secs(if cold_start {
            120
        } else if request["agent_id"] == "codex" && request["schema_version"] == 1 {
            90
        } else {
            60
        }),
        async {
            write_frame(
                child.process.stdin.as_mut().ok_or("disconnected")?,
                &request.to_string().into_bytes(),
            )
            .await
            .map_err(|_| "disconnected")?;
            read_reply(child).await
        },
    )
    .await;
    match reply {
        Ok(result) => result,
        Err(_) => {
            // There are no correlation IDs on the adapter pipe. A late reply
            // must not be consumed as the result of a subsequent command.
            drop(child.process.stdin.take());
            Err("timeout")
        }
    }
}

// Child::wait closes stdin and borrows the whole child. Keep both pipes
// separate while waiting and restore them even if the caller cancels the read.
struct ReplyPipes<'a> {
    child: &'a mut OwnedAdapter,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
}

impl Drop for ReplyPipes<'_> {
    fn drop(&mut self) {
        self.child.process.stdin = self.stdin.take();
        self.child.process.stdout = self.stdout.take();
    }
}

async fn read_reply(child: &mut OwnedAdapter) -> Result<Value> {
    let mut pipes = ReplyPipes {
        stdin: child.process.stdin.take(),
        stdout: child.process.stdout.take(),
        child,
    };
    let frame = read_frame(pipes.stdout.as_mut().ok_or("disconnected")?, 1048576);
    tokio::pin!(frame);
    let bytes = tokio::select! {
        biased;
        Ok(_) = pipes.child.process.wait() => {
            // Release the root's job now, even if a descendant holds stdout.
            // Finish the same read: it may already own part of the final frame.
            pipes.child.exited().map_err(|_| "disconnected")?;
            drop(pipes.stdin.take());
            timeout(Duration::from_secs(1), frame).await.map_err(|_| "disconnected")?
        },
        result = &mut frame => result,
    }
    .map_err(|_| "disconnected")?;
    if !rovewire_protocol::exchange::strict_json(&bytes) {
        return Err("bad_ready");
    }
    let r: Value = serde_json::from_slice(&bytes).map_err(|_| "bad_ready")?;
    if !r.is_object() || r.get("error").is_some_and(|e| !e.is_string()) {
        return Err("bad_ready");
    }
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
        self.command_with_start_cancel(request, None).await
    }

    /// Cancel only while waiting for a new process to announce readiness.
    /// Once ready, the owner needs the generation fence to roll back safely.
    pub async fn command_with_start_cancel(
        &mut self,
        request: Value,
        cancel: Option<tokio::sync::oneshot::Receiver<()>>,
    ) -> Value {
        self.apply(request, cancel)
            .await
            .unwrap_or_else(|error| json!({"error":error}))
    }

    async fn apply(
        &mut self,
        x: Value,
        mut cancel: Option<tokio::sync::oneshot::Receiver<()>>,
    ) -> Result<Value> {
        if cancel.as_mut().is_some_and(|rx| rx.try_recv().is_ok()) {
            return Err("cancelled");
        }
        let state = &self.handle.0;
        state.r3.as_ref().ok_or("gateway_unavailable")?;
        let op = x["op"].as_str().ok_or("invalid_request")?;
        let agent = x["agent_id"].as_str().ok_or("invalid_request")?;
        if !crate::host_registry::MANAGED_AGENTS.contains(&agent) {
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
            let exited = s.child.exited().map_err(|_| "disconnected")?;
            if exited && s.phase != "releasing" {
                s.withdraw(state, "recovery_required").await?;
            }
            if op == "host.status" {
                let mut status = s.status();
                if s.phase == "connected" && s.ready["provider_health"] == true {
                    let health = match s.inspect(state, &json!({"op":"health"})).await {
                        Ok(health) => health,
                        Err(_) if s.phase == "recovery_required" => return Ok(s.status()),
                        Err(code) => return Err(code),
                    };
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
                    let result = s.inspect(state, &x).await?;
                    if !result["roots"].is_array() {
                        return Err("bad_ready");
                    }
                    return Ok(result);
                }
                "host.update_grants" => {
                    if exited {
                        return Err("disconnected");
                    }
                    return s.update_grants(state, x).await;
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
        } else if op != "host.register" || !x["generation"].is_null() || !x["host_ref"].is_null() {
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
        let grants = parse_grants(&launch["workspaces"], &HashMap::new())?;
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
        let mut child = OwnedAdapter::spawn(
            Command::new(node)
                .arg(entry)
                .arg(&instance)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .env_remove("NODE_OPTIONS")
                .env_remove("NODE_PATH"),
        )
        .map_err(|_| "spawn_failed")?;
        let ready = if let Some(mut cancelled) = cancel {
            tokio::select! {
                biased;
                Ok(()) = &mut cancelled => {
                    // No ready reply, grants or published slot. Close only
                    // this uncommitted process and its owned descendants.
                    child.shutdown(false, Instant::now() + Duration::from_secs(2)).await;
                    return Err("cancelled");
                }
                reply = rpc(&mut child, &launch) => reply?,
            }
        } else {
            rpc(&mut child, &launch).await?
        };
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
                || (launch["listen"]["port"] != 0 && ready["port"] != launch["listen"]["port"])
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
                roots: grants
                    .iter()
                    .map(|g| (g.workspace_id.clone(), g.path.clone()))
                    .collect(),
                grants,
                retired: Vec::new(),
                supervisor: None,
                phase: "recovery_required",
            };
            if let Err(code) = s.commit(&handle.0).await {
                // The adapter has already announced readiness. Let it close
                // native transports even if its R3 identity check failed.
                let _ = timeout(Duration::from_secs(5), s.stop()).await;
                return Err(code);
            }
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
        // The desktop closes the owner after 15s. Share one grace period
        // across all slots and leave room for forced reaping and Pi disposal.
        let deadline = Instant::now() + Duration::from_secs(9);
        if let Some(wait) = self.pending.take() {
            wait.task.abort();
            if let Ok(Ok(Ok(slot))) = timeout_at(deadline, wait.task).await {
                self.slots.insert("codex".into(), slot);
            }
        }
        let mut stopping = tokio::task::JoinSet::new();
        for (_, slot) in self.slots.drain() {
            let handle = self.handle.clone();
            stopping.spawn(async move { slot.shutdown(&handle.0, deadline).await });
        }
        while stopping.join_next().await.is_some() {}
    }
}
