//! Test-only fake `pi-rovewire serve` process.
//!
//! With `ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS` set and no scenario, it records its
//! argv and serves the configured loopback address by accepting and dropping
//! connections (the supervisor lifecycle tests).
//!
//! With `ROVEWIRE_FAKE_PI_ADAPTER_SCENARIO` set it speaks the frozen local RPC
//! v1: one length-prefixed JSON request per connection, authenticated by the
//! token file. Only synthetic data is used.
//!
//! When `ROVEWIRE_FAKE_PI_ADAPTER_LIFECYCLE_LOG` is set, the fake adapter also
//! implements `adapter_lifecycle_v1`: it logs each received lifecycle event and
//! acknowledges it with `rehandshake: true`. This simulates a real adapter that
//! voluntarily performs its own handshake after `gateway_recovered`.

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use rovewire_host_adapter::{AdapterLifecycleAck, AdapterLifecycleFrame};

const MAX_REQUEST_BYTES: usize = 256 * 1024;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

mod managed;

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|path| std::path::Path::new(&path).ends_with("managed-fixture"))
    {
        return managed::serve();
    }
    if let Ok(path) = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_ARGV_FILE") {
        let argv: Vec<String> = std::env::args_os()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        let encoded = serde_json::to_vec(&argv).expect("encode fake adapter argv");
        std::fs::File::create(path)
            .and_then(|mut file| file.write_all(&encoded))
            .expect("record fake adapter argv");
    }
    let scenario = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_SCENARIO").ok();
    let Ok(address) = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS") else {
        return;
    };
    if let Some(scenario) = scenario {
        serve_rpc(&address, &scenario);
        return;
    }
    legacy_listen(&address);
}

fn legacy_listen(address: &str) {
    let listener = TcpListener::bind(address).expect("fake Pi adapter address");
    listener.set_nonblocking(true).unwrap();
    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(60) {
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => drop(stream),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return,
        }
    }
}

fn serve_rpc(address: &str, scenario: &str) {
    let token = std::fs::read_to_string(
        std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_TOKEN_FILE").expect("fake adapter token file"),
    )
    .expect("read fake adapter token")
    .trim()
    .to_owned();
    let instance_id =
        std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_INSTANCE_ID").unwrap_or("pi-default".into());
    let state_dir = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_STATE_DIR").ok();
    let lifecycle_log = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_LIFECYCLE_LOG").ok();
    let state = State::new(&instance_id, scenario, state_dir);
    state.publish_counts();
    let state = Arc::new(Mutex::new(state));
    let listener = TcpListener::bind(address).expect("fake Pi adapter address");
    let started = Instant::now();
    if address == "127.0.0.1:0" {
        // Report the assigned port only after binding. The listener stays open.
        let port = listener.local_addr().expect("bound fake Pi adapter").port();
        let mut ready = std::io::stdout().lock();
        ready
            .write_all(&port.to_be_bytes())
            .expect("report fake Pi port");
        ready.flush().expect("flush fake Pi port");
    }
    loop {
        if started.elapsed() > Duration::from_secs(120) {
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let token = token.clone();
                let state = state.clone();
                let lifecycle_log = lifecycle_log.clone();
                std::thread::spawn(move || {
                    handle(stream, &token, &state, lifecycle_log.as_deref())
                });
            }
            Err(_) => return,
        }
    }
}

fn handle(
    mut stream: TcpStream,
    token: &str,
    state: &Arc<Mutex<State>>,
    lifecycle_log: Option<&str>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut header = [0; 4];
    if stream.read_exact(&mut header).is_err() {
        return;
    }
    let size = u32::from_be_bytes(header) as usize;
    if size == 0 || size > MAX_REQUEST_BYTES {
        return;
    }
    let mut body = vec![0; size];
    if stream.read_exact(&mut body).is_err() {
        return;
    }
    if let Some(frame) = AdapterLifecycleFrame::decode_body(&body) {
        if let Some(path) = lifecycle_log {
            let record = json!({
                "event": frame.lifecycle.event.as_str(),
                "gateway_instance": frame.lifecycle.gateway_instance,
                "gateway_endpoint": frame.lifecycle.gateway_endpoint,
                "rehandshake": true,
            });
            let mut line = serde_json::to_string(&record).unwrap_or_default();
            line.push('\n');
            let _ = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .and_then(|mut file| file.write_all(line.as_bytes()));
        }
        let ack = AdapterLifecycleAck::accepted(frame.lifecycle.event);
        let _ = ack.write_to(&mut stream);
        return;
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return reply(&mut stream, Err(("invalid_request", "bad JSON"))),
    };
    if request["token"].as_str() != Some(token) {
        return reply(&mut stream, Err(("authentication", "bad token")));
    }
    let (result, gate) = {
        let mut held = state.lock().expect("fake adapter state");
        let gate = held
            .scenario
            .strip_prefix("hold-open:")
            .and_then(|s| s.parse::<u16>().ok());
        (held.dispatch(&request), gate)
    };
    // Hold just this RPC. Other connections can still reach the same process.
    if request["command"]["op"] == "open"
        && let Some(port) = gate
    {
        let mut release = TcpStream::connect(("127.0.0.1", port)).unwrap();
        release
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        release.read_exact(&mut [0]).unwrap();
    }
    match result {
        Ok(data) => reply(&mut stream, Ok(data)),
        Err((code, message)) => reply(&mut stream, Err((code, message))),
    }
}

fn reply(stream: &mut TcpStream, result: Result<Value, (&'static str, &'static str)>) {
    let value = match result {
        Ok(data) => json!({"ok": true, "data": data}),
        Err((code, message)) => json!({"ok": false, "error": {"code": code, "message": message}}),
    };
    let Ok(bytes) = serde_json::to_vec(&value) else {
        return;
    };
    if bytes.len() > MAX_RESPONSE_BYTES {
        return;
    }
    let _ = stream.write_all(&(bytes.len() as u32).to_be_bytes());
    let _ = stream.write_all(&bytes);
    let _ = stream.flush();
}

struct Session {
    workspace_id: String,
    title: String,
    entries: Vec<Entry>,
    head: u64,
    created_at: String,
    modified_at: String,
    busy: bool,
}

#[derive(Clone)]
struct Entry {
    id: String,
    position: u64,
    event: Value,
}

struct BindingState {
    native_session_id: String,
    workspace_id: String,
    cut: Option<String>,
    imported: u64,
    import_started: Option<Instant>,
}

struct State {
    instance_id: String,
    scenario: String,
    state_dir: Option<String>,
    sessions: BTreeMap<String, Session>,
    bindings: BTreeMap<String, BindingState>,
    requests: HashMap<String, Value>,
    created: HashMap<String, Value>,
    ops: BTreeMap<String, u64>,
}

impl State {
    fn new(instance_id: &str, scenario: &str, state_dir: Option<String>) -> Self {
        let mut sessions = BTreeMap::new();
        let entries = (1..=5)
            .map(|position| Entry {
                id: format!("e{position}"),
                position,
                event: match position {
                    1 => json!({"type": "user_input", "text": "history user"}),
                    2 => json!({"type": "agent_output", "text": "history 2"}),
                    3 => json!({"type": "reasoning_text", "text": "history reasoning"}),
                    4 => json!({
                        "type": "tool_call",
                        "tool_call_id": "call-1",
                        "step_id": "pi-step-e1",
                        "name": "bash",
                        "status": "completed",
                        "summary": "Tool call bash: completed",
                        "arguments": {"command": "echo hi"},
                        "result": {"stdout": "hi"}
                    }),
                    _ => json!({"type": "agent_output", "text": "history 5"}),
                },
            })
            .collect();
        sessions.insert(
            "native-a".into(),
            Session {
                workspace_id: "ws".into(),
                title: "Native session A".into(),
                entries,
                head: 5,
                created_at: "2026-01-01T00:00:00Z".into(),
                modified_at: "2026-01-01T00:00:05Z".into(),
                busy: false,
            },
        );
        Self {
            instance_id: instance_id.into(),
            scenario: scenario.into(),
            state_dir,
            sessions,
            bindings: BTreeMap::new(),
            requests: HashMap::new(),
            created: HashMap::new(),
            ops: BTreeMap::new(),
        }
    }

    fn host_ref(&self) -> String {
        {
            use sha2::{Digest, Sha256};
            let hash: String = Sha256::digest(self.instance_id.as_bytes())
                .iter()
                .take(12)
                .map(|b| format!("{b:02x}"))
                .collect();
            format!("pi-rovewire:{hash}")
        }
    }

    fn dispatch(&mut self, frame: &Value) -> Result<Value, (&'static str, &'static str)> {
        let request = &frame["command"];
        if request["op"] == "hello" {
            return Ok(
                json!({"revision":3,"capability":"host_session_v1_r3","method":"host_exchange"}),
            );
        }
        if request["op"] == "host_exchange" && request["exchange"]["op"] == "host.describe" {
            let mut profile = profile::profile(&self.host_ref(), "start");
            if self.scenario == "media" {
                profile["content"] = json!(["text", "image", "file"]);
                profile["operations"]["resource.begin"]["kinds"] = json!(["image", "file"]);
                profile["limits"]["transfer_bytes"] = json!(6 * 1024 * 1024);
                let send = &mut profile["operations"]["message.submit"];
                send["modes"] = json!(["start", "steer"]);
                send["placements"] = json!([{"mode":"steer","placement":"next_step","persistence":"ephemeral","requires_turn":true,"requires_queue_revision":false}]);
            }
            return Ok(
                json!({"revision":3,"request_id":request["exchange"]["request_id"],"op":"host.describe","result":{"hosts":[profile],"failures":[]}}),
            );
        }
        let op = request["op"].as_str().unwrap_or("");
        self.count(op);
        match op {
            "describe" => Ok(json!({
                "instance_id": self.instance_id,
                "host_ref": self.host_ref(),
                "display_name": "Fake Pi host",
                "operations": ["catalog", "open", "create", "read", "submit", "live", "cancel", "detail", "lookup"],
                "constraints": {
                    "import": {"max_entries": 64, "max_bytes": 1048576},
                    "live": {"supported": true, "mode": "ephemeral"},
                    "busy": {"behavior": "reject"},
                    "cancel": {"supported": self.scenario != "unsupported-cancel"},
                    "create_session": {"routing": "explicit_required"}
                }
            })),
            "catalog" => Ok(self.catalog()),
            "open" => self.open(request),
            "create" => self.create(request),
            "read" => self.read(request),
            "submit" => self.submit(request),
            "live" => self.live(request),
            "cancel" => self.cancel(request),
            _ => Err(("invalid_request", "unknown operation")),
        }
    }

    fn count(&mut self, op: &str) {
        *self.ops.entry(op.to_owned()).or_insert(0) += 1;
        self.publish_counts();
    }

    fn publish_counts(&self) {
        let Some(dir) = &self.state_dir else { return };
        let dir = std::path::Path::new(dir);
        std::fs::create_dir_all(dir).expect("create fake adapter state directory");
        // Dispatch holds the state mutex, but readers live in a separate process.
        // Publish a complete snapshot before replying, including for background reads.
        let pending = dir.join("fake-state.json.tmp");
        let bytes = serde_json::to_vec(&self.ops).expect("encode fake adapter counts");
        std::fs::write(&pending, bytes).expect("write fake adapter counts");
        std::fs::rename(pending, dir.join("fake-state.json")).expect("publish fake adapter counts");
    }

    fn catalog(&self) -> Value {
        let host_ref = if self.scenario == "foreign-catalog" && self.ops["catalog"] > 1 {
            "other:fake-stable".to_owned()
        } else {
            self.host_ref()
        };
        let sessions: Vec<Value> = self
            .sessions
            .iter()
            .map(|(id, session)| {
                json!({
                    "host_ref": host_ref,
                    "owned": true,
                    "native_session_id": id,
                    "workspace_id": session.workspace_id,
                    "title": session.title,
                    "busy": session.busy,
                    "created_at": session.created_at,
                    "modified_at": session.modified_at,
                    "message_count": session.entries.len(),
                })
            })
            .collect();
        json!({
            "workspaces": [{
                "workspace_id": "ws",
                "title": "Demo workspace",
                "can_read": true,
                "can_continue": true,
                "can_create": true
            }],
            "sessions": sessions
        })
    }

    fn open(&mut self, request: &Value) -> Result<Value, (&'static str, &'static str)> {
        let native = request["native_session_id"]
            .as_str()
            .ok_or(("invalid_request", "missing native_session_id"))?;
        if !self.sessions.contains_key(native) {
            return Err(("not_found", "native session is not registered"));
        }
        let binding_id = format!("bind-{native}");
        if !self.bindings.contains_key(&binding_id) {
            self.bindings.insert(
                binding_id.clone(),
                BindingState {
                    native_session_id: native.into(),
                    workspace_id: "ws".into(),
                    cut: None,
                    imported: 0,
                    import_started: None,
                },
            );
        }
        let requested_after = request["import_after"].as_str();
        let max_entries = request["max_entries"].as_u64().unwrap_or(64);
        let (workspace_id, entries, cut, has_more, next, imported_through) = {
            let session_cut = {
                let session = self.sessions.get(native).expect("checked session");
                if session.head == 0 {
                    None
                } else {
                    session
                        .entries
                        .get(session.head as usize - 1)
                        .map(|entry| entry.id.clone())
                }
            };
            let binding = self
                .bindings
                .get_mut(&binding_id)
                .expect("inserted binding");
            if let Some(token) = requested_after {
                let position: u64 = token
                    .strip_prefix("pos-")
                    .and_then(|value| value.parse().ok())
                    .ok_or(("invalid_request", "unknown import_after token"))?;
                if position < binding.imported {
                    return Err(("stale_cursor", "import_after regressed"));
                }
                binding.imported = position;
            }
            if max_entries == 0 {
                let cut = binding.cut.clone().or(session_cut);
                binding.cut = cut.clone();
                let cut_index = cut
                    .as_deref()
                    .and_then(|id| id.strip_prefix('e'))
                    .and_then(|value| value.parse::<u64>().ok())
                    .unwrap_or(0);
                let imported_through = Some(format!("pos-{}", binding.imported));
                let has_more = binding.imported < cut_index;
                let next = has_more.then(|| format!("pos-{}", binding.imported));
                (
                    binding.workspace_id.clone(),
                    Vec::new(),
                    cut,
                    has_more,
                    next,
                    imported_through,
                )
            } else {
                let cut = binding.cut.clone().or(session_cut);
                binding.cut = cut.clone();
                let cut_index = cut
                    .as_deref()
                    .and_then(|id| id.strip_prefix('e'))
                    .and_then(|value| value.parse::<u64>().ok())
                    .unwrap_or(0);
                if binding.imported < cut_index {
                    let started = binding.import_started.get_or_insert_with(Instant::now);
                    if started.elapsed() > Duration::from_secs(900) {
                        binding.imported = cut_index;
                        binding.import_started = None;
                        return Err(("stale_cursor", "import page expired"));
                    }
                }
                let start = binding.imported;
                let end = (start + max_entries.min(64)).min(cut_index);
                let session = self.sessions.get(native).expect("checked session");
                let page: Vec<Entry> = session
                    .entries
                    .iter()
                    .filter(|entry| entry.position > start && entry.position <= end)
                    .cloned()
                    .collect();
                binding.imported = end;
                if end == cut_index {
                    binding.import_started = None;
                }
                let has_more = end < cut_index;
                let next = has_more.then(|| format!("pos-{end}"));
                let imported_through = Some(format!("pos-{end}"));
                (
                    binding.workspace_id.clone(),
                    page,
                    cut,
                    has_more,
                    next,
                    imported_through,
                )
            }
        };
        let entries: Vec<Value> = entries.iter().map(entry_json).collect();
        Ok(json!({
            "binding_id": binding_id,
            "workspace_id": if self.scenario == "moved-workspace" { "elsewhere" } else { workspace_id.as_str() },
            "native_session_id": if self.scenario == "moved-session" { "native-b" } else { native },
            "native_head": cut,
            "imported_through": imported_through,
            "has_more": has_more,
            "next_import_after": next,
            "adaptation_complete": true,
            "gaps": [],
            "entries": entries,
        }))
    }

    fn create(&mut self, request: &Value) -> Result<Value, (&'static str, &'static str)> {
        let request_id = request["request_id"]
            .as_str()
            .ok_or(("invalid_request", "missing request_id"))?;
        let workspace_id = request["workspace_id"].as_str().unwrap_or("ws");
        if let Some(existing) = self.created.get(request_id) {
            return Ok(existing.clone());
        }
        let sequence = self.created.len() + 1;
        let native = format!("native-new-{sequence}");
        let binding_id = format!("bind-{native}");
        self.sessions.insert(
            native.clone(),
            Session {
                workspace_id: workspace_id.into(),
                title: "Created session".into(),
                entries: Vec::new(),
                head: 0,
                created_at: "2026-01-02T00:00:00Z".into(),
                modified_at: "2026-01-02T00:00:00Z".into(),
                busy: false,
            },
        );
        self.bindings.insert(
            binding_id.clone(),
            BindingState {
                native_session_id: native.clone(),
                workspace_id: workspace_id.into(),
                cut: None,
                imported: 0,
                import_started: None,
            },
        );
        let data = json!({
            "binding_id": binding_id,
            "workspace_id": workspace_id,
            "native_session_id": native,
            "native_head": null,
            "imported_through": "pos-0",
            "has_more": false,
            "next_import_after": null,
            "adaptation_complete": true,
            "gaps": [],
            "entries": [],
            "state": "accepted",
        });
        self.created.insert(request_id.into(), data.clone());
        Ok(data)
    }

    fn read(&mut self, request: &Value) -> Result<Value, (&'static str, &'static str)> {
        let binding_id = request["session_id"]
            .as_str()
            .ok_or(("invalid_request", "missing session_id"))?;
        let after = request["after_native_position"].as_u64().unwrap_or(0);
        let max = (request["max_entries"].as_u64().unwrap_or(64).min(64)) as usize;
        let binding = self
            .bindings
            .get(binding_id)
            .ok_or(("not_found", "unknown adapter binding"))?;
        let session = self
            .sessions
            .get(&binding.native_session_id)
            .ok_or(("not_found", "unknown native session"))?;
        let events: Vec<Value> = session
            .entries
            .iter()
            .filter(|entry| entry.position > after)
            .take(max)
            .map(entry_json)
            .collect();
        let next = events
            .last()
            .map(|entry| entry["native_position"].as_u64().unwrap_or(after))
            .unwrap_or(after);
        Ok(json!({
            "events": events,
            "next_native_position": next,
            "has_more": false,
            "adaptation_complete": true,
            "gaps": []
        }))
    }

    fn submit(&mut self, request: &Value) -> Result<Value, (&'static str, &'static str)> {
        let request_id = request["request_id"]
            .as_str()
            .ok_or(("invalid_request", "missing request_id"))?;
        if let Some(existing) = self.requests.get(request_id) {
            return Ok(existing.clone());
        }
        if self.scenario == "slow" || self.scenario.starts_with("cancel-") {
            std::thread::sleep(Duration::from_millis(900));
        }
        let binding_id = request["session_id"]
            .as_str()
            .ok_or(("invalid_request", "missing session_id"))?;
        let binding = self
            .bindings
            .get(binding_id)
            .ok_or(("not_found", "unknown adapter binding"))?;
        let prompt = request["prompt"].as_str().unwrap_or("");
        let session = self
            .sessions
            .get_mut(&binding.native_session_id)
            .ok_or(("not_found", "unknown native session"))?;
        let base = session.head;
        let mut events = Vec::new();
        for (offset, event) in [
            json!({"type": "agent_output", "text": format!("answer for {prompt}")}),
            json!({"type": "terminal", "outcome": "completed"}),
        ]
        .into_iter()
        .enumerate()
        {
            let position = base + offset as u64 + 1;
            let id = format!("e{position}");
            session.entries.push(Entry {
                id: id.clone(),
                position,
                event,
            });
            events.push(entry_json(session.entries.last().expect("entry")));
        }
        session.head += 2;
        session.modified_at = "2026-01-02T00:00:05Z".into();
        let data = json!({
            "state": "running",
            "cursor": base,
            "events": events,
            "gaps": [],
            "outcome": "completed",
        });
        self.requests.insert(request_id.into(), data.clone());
        Ok(data)
    }

    fn live(&self, _request: &Value) -> Result<Value, (&'static str, &'static str)> {
        Ok(json!({
            "frames": [
                {
                    "kind": "text_delta",
                    "attempt_id": "attempt-live",
                    "native_checkpoint": "live-1",
                    "transient": false,
                    "text": "streaming draft"
                },
                {
                    "kind": "tool_started",
                    "attempt_id": "attempt-live",
                    "tool_call_id": "call-live",
                    "native_checkpoint": "live-2",
                    "transient": true,
                    "status": "running"
                }
            ],
            "next_live_checkpoint": "live-2",
            "has_more": false
        }))
    }

    fn cancel(&mut self, _request: &Value) -> Result<Value, (&'static str, &'static str)> {
        match self.scenario.as_str() {
            "unsupported-cancel" => Err(("unsupported_capability", "no abort primitive")),
            "cancel-no-evidence" => Ok(json!({"cancelled": true, "evidence": {}})),
            _ => Ok(json!({
                "cancelled": true,
                "evidence": {"agent_settled_aborted": true}
            })),
        }
    }
}

fn entry_json(entry: &Entry) -> Value {
    json!({
        "native_entry_id": entry.id,
        "native_position": entry.position,
        "event": entry.event,
    })
}

mod profile;
