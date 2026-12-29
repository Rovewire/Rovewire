#![cfg(feature = "node-core")]
//! Owner pipe -> private R3 fixture -> authenticated Gateway peer. All data and
//! installation paths are synthetic. No native agent or account is required.
use rovewire_core::exchange::Journal;
use rovewire_gateway::{
    DirectMode, EndpointAddr, Gateway, GatewayConfig, Peer, RelayMode, SecretKey,
    host_registry::MANAGED_AGENTS,
};
use rovewire_protocol::{exchange::Exchange, manifest::enabled};
use serde_json::{Value, json};
use std::{fs, path::Path, process::Stdio, time::Duration};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::timeout,
};

#[path = "fixtures/media.rs"]
mod media;

const NEW_AGENTS: [&str; 10] = [
    "zcode",
    "kimi-code",
    "opencode",
    "copilot",
    "hermes",
    "minimax-code",
    "cline",
    "kilo",
    "qoder",
    "cursor",
];

const CONTROL_KEYS: [&str; 4] = [
    "session.permissions",
    "session.model",
    "session.interactions",
    "session.mode",
];

fn assert_state_kinds(profile: &Value, expected: &[&str]) {
    for op in ["state.read", "state.wait"] {
        assert!(enabled(profile, op), "{op}");
        assert_eq!(profile["operations"][op]["kinds"], json!(expected), "{op}");
    }
}

struct Harness {
    owner: Child,
    client: Gateway,
    peer: Peer,
    root: TempDir,
}

async fn owner_frame(owner: &mut Child) -> Value {
    timeout(Duration::from_secs(35), async {
        let pipe = owner.stdout.as_mut().unwrap();
        let size = pipe.read_u32().await.unwrap() as usize;
        assert!((1..=1024 * 1024).contains(&size));
        let mut bytes = vec![0; size];
        pipe.read_exact(&mut bytes).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    })
    .await
    .expect("owner must answer")
}

impl Harness {
    async fn start() -> Self {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let key = SecretKey::generate();
        fs::create_dir(dir.join("workspace")).unwrap();
        fs::create_dir(dir.join("state")).unwrap();
        fs::write(dir.join("state/access"), "a".repeat(64)).unwrap();
        fs::write(dir.join("managed-fixture"), []).unwrap();
        let config = dir.join("gateway.json");
        fs::write(
            &config,
            json!({
                "allowed_peers":[key.public()], "bind_addr":"127.0.0.1:0", "relay":false,
                "database":dir.join("core.db")
            })
            .to_string(),
        )
        .unwrap();
        // Isolate both the journal and inherited static grants, including on
        // machines where a development Gateway already has its own data root.
        let mut owner = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
            .arg(config)
            .arg("--owned")
            .env("ROVEWIRE_GATEWAY_DATA_DIR", dir)
            .env_remove("ROVEWIRE_R3_CONTROL_GRANTS")
            .env("TOKIO_WORKER_THREADS", "2")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let addr: EndpointAddr = serde_json::from_value(owner_frame(&mut owner).await).unwrap();
        let client = Gateway::bind(GatewayConfig {
            secret_key: Some(key),
            allowed_peers: [addr.id].into(),
            relay_mode: RelayMode::Disabled,
            direct: DirectMode::Bind("127.0.0.1:0".parse().unwrap()),
            deadline: Duration::from_secs(15),
        })
        .await
        .unwrap();
        let peer = client.attach().dial(addr).await.unwrap();
        Self {
            owner,
            client,
            peer,
            root,
        }
    }

    fn grant(&self, write: bool) -> Value {
        let peer = self.client.attach().addr().id;
        json!({
            "workspace_id":"w", "path":self.root.path().join("workspace"),
            "read":[peer], "write":if write {vec![peer]} else {vec![]}, "create":[]
        })
    }

    async fn send(&mut self, request: Value) {
        let bytes = serde_json::to_vec(&request).unwrap();
        let pipe = self.owner.stdin.as_mut().unwrap();
        pipe.write_u32(bytes.len() as u32).await.unwrap();
        pipe.write_all(&bytes).await.unwrap();
        pipe.flush().await.unwrap();
    }

    async fn command(&mut self, request: Value) -> Value {
        self.send(request).await;
        owner_frame(&mut self.owner).await
    }

    async fn register(&mut self, agent: &str, scenario: &str, grants: Value) -> Value {
        self.command(self.registration(agent, scenario, grants))
            .await
    }

    fn registration(&self, agent: &str, scenario: &str, grants: Value) -> Value {
        let dir = self.root.path();
        let exe = Path::new(env!("CARGO_BIN_EXE_fake-pi-adapter"));
        json!({
            "op":"host.register", "agent_id":agent, "node":exe,
            "adapter":dir.join("managed-fixture"),
            "launch":{
                "schema_version":1,"runtime_env":"native","agent_id":agent,
                "installation_id":scenario,"installation":{"kind":"native","entry_path":exe},
                "state_dir":dir.join("state"),"token_file":dir.join("state/access"),
                "listen":{"host":"127.0.0.1","port":0},"workspaces":grants
            }
        })
    }

    async fn exchange(
        &self,
        id: u32,
        op: &str,
        target: &Value,
        body: Value,
        pre: Value,
    ) -> Result<Value, Value> {
        let request = Exchange {
            revision: self.peer.session_revision(),
            request_id: format!("16727ac3-1e59-4e99-844b-{id:012}"),
            op: op.into(),
            target: target.clone(),
            body,
            requires: vec![],
            if_match: pre,
        };
        self.peer
            .exchange(request)
            .await
            .unwrap()
            .map(|mut reply| reply["result"].take())
    }

    async fn read(&self, id: u32, op: &str, target: &Value, body: Value) -> Value {
        self.exchange(id, op, target, body, Value::Null)
            .await
            .unwrap()
    }

    async fn bind(&self, id: u32, mode: &str) -> (Value, Value) {
        let described = self.read(id, "host.describe", &json!({}), json!({})).await;
        let host = &described["hosts"][0];
        assert!(!enabled(host, "permission.list"));
        assert!(!enabled(host, "mode.list"));
        assert_state_kinds(host, &[]);
        let opened = self
            .exchange(
                id + 1,
                "session.bind",
                &json!({"host_ref":host["host_ref"],"workspace_id":"w"}),
                json!({"mode":mode,"native_handle":"opaque"}),
                json!({"profile_epoch":host["profile_epoch"]}),
            )
            .await
            .unwrap();
        let target = json!({"session_id":opened["session_id"],"binding_id":opened["binding_id"]});
        (target, opened["manifest"].clone())
    }

    async fn close(mut self) {
        self.peer.detach();
        self.client.dispose().await.unwrap();
        drop(self.owner.stdin.take());
        let exit = timeout(Duration::from_secs(35), self.owner.wait())
            .await
            .expect("owner must exit")
            .unwrap();
        assert!(exit.success(), "{exit}");
    }
}

fn command(agent: &str, op: &str, slot: &Value) -> Value {
    json!({"agent_id":agent, "op":op, "host_ref":slot["host_ref"], "generation":slot["generation"]})
}

fn update(agent: &str, slot: &Value, workspaces: Value) -> Value {
    let mut request = command(agent, "host.update_grants", slot);
    request["expected_grants_revision"] = slot["grants_revision"].clone();
    request["grants_revision"] = json!(slot["grants_revision"].as_u64().unwrap() + 1);
    request["workspaces"] = workspaces;
    request
}

#[tokio::test]
async fn owner_cancels_only_the_pending_generation_then_accepts_a_retry() {
    let mut h = Harness::start().await;
    let ready = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut request = h.registration("dsh", "hold-start", json!([]));
    request["control_id"] = json!(31);
    request["launch"]["listen"]["port"] = json!(ready.local_addr().unwrap().port());
    h.send(request).await;
    let (mut probe, _) = timeout(Duration::from_secs(15), ready.accept())
        .await
        .expect("adapter must receive its launch before cancellation")
        .unwrap();

    let cancel = |agent: &str, id: u64, ticket: u64| {
        json!({
            "op":"host.cancel_start","control_id":id,
            "registration_id":ticket,"agent_id":agent
        })
    };
    assert_eq!(
        h.command(cancel("codex", 32, 31)).await["cancelling"],
        false
    );
    assert_eq!(h.command(cancel("dsh", 33, 30)).await["cancelling"], false);
    h.send(cancel("dsh", 34, 31)).await;
    let mut replies = timeout(Duration::from_secs(8), async {
        [
            owner_frame(&mut h.owner).await,
            owner_frame(&mut h.owner).await,
        ]
    })
    .await
    .expect("the initial 120 second handshake must be interrupted");
    replies.sort_by_key(|r| r["control_id"].as_u64().unwrap());
    assert_eq!(replies[0], json!({"control_id":31,"error":"cancelled"}));
    assert_eq!(replies[1], json!({"control_id":34,"cancelling":true}));
    let mut done = Vec::new();
    timeout(Duration::from_secs(4), probe.read_to_end(&mut done))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(done, b"released");
    let status = json!({"op":"host.status","agent_id":"dsh"});
    assert_eq!(h.command(status.clone()).await["state"], "stopped");
    let slot = h.register("dsh", "retry", json!([])).await;
    assert_eq!(slot["state"], "connected", "{slot}");
    assert_eq!(h.command(cancel("dsh", 35, 31)).await["cancelling"], false);
    assert_eq!(h.command(status).await["host_ref"], slot["host_ref"]);
    h.close().await;
}

#[tokio::test]
async fn owner_routes_each_registered_agent_and_rejects_aliases_and_stale_commands() {
    let ids: Value = serde_json::from_str(include_str!(
        "../../../scripts/distribution/adapter-ids.json"
    ))
    .unwrap();
    assert_eq!(ids["session_host"], json!(NEW_AGENTS));
    let mut expected: Vec<&str> = ids["legacy"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap())
        .chain(NEW_AGENTS)
        .collect();
    expected.sort_unstable();
    let mut managed = MANAGED_AGENTS;
    managed.sort_unstable();
    assert_eq!(managed.as_slice(), expected);
    let mut h = Harness::start().await;
    for agent in ["qoder-cn", "Qoder", "kimi", "unknown", "cursor:managed"] {
        let reply = h
            .command(json!({"op":"host.status","agent_id":agent}))
            .await;
        assert_eq!(reply["error"], "invalid_request");
    }
    let mut previous = Value::Null;
    for (index, agent) in NEW_AGENTS.into_iter().enumerate() {
        assert!(MANAGED_AGENTS.contains(&agent));
        let slot = h.register(agent, "normal", json!([])).await;
        assert_eq!(slot["state"], "connected", "{agent}: {slot}");
        assert_eq!(slot["chat_ready"], false);
        assert!(
            slot["host_ref"]
                .as_str()
                .unwrap()
                .starts_with(&format!("{agent}:managed-"))
        );
        let status = h
            .command(json!({
                "agent_id":agent,"op":"host.status","control_id":index+1
            }))
            .await;
        assert_eq!(status["control_id"], index + 1);
        assert_eq!(status["host_ref"], slot["host_ref"]);
        let stale = h
            .command(command(agent, "host.unregister", &previous))
            .await;
        assert_eq!(stale["error"], "stale_generation");
        let inventory = h.command(command(agent, "host.inventory", &slot)).await;
        assert_eq!(inventory["roots"], json!([]));
        let drain = h.command(command(agent, "host.drain", &slot)).await;
        assert_eq!(drain["state"], "draining");
        let rejected = h.command(update(agent, &slot, json!([]))).await;
        assert_eq!(rejected["error"], "release_pending");
        let resumed = h.command(command(agent, "host.resume", &slot)).await;
        assert_eq!(resumed["state"], "connected");
        let stop = h.command(command(agent, "host.unregister", &slot)).await;
        assert_eq!(stop["state"], "stopped");
        previous = slot;
    }
    h.close().await;
}

#[tokio::test]
async fn managed_writer_routes_native_controls_and_image_by_binding() {
    let mut h = Harness::start().await;
    let agent = "opencode";
    let slot = h.register(agent, "normal", json!([])).await;
    let change = update(agent, &slot, json!([h.grant(true)]));
    let granted = h.command(change.clone()).await;
    assert_eq!(granted["chat_ready"], true);
    assert_eq!(h.command(change).await["error"], "stale_revision");

    let (target, manifest) = h.bind(1, "continue").await;
    for op in [
        "model.list",
        "model.select",
        "permission.list",
        "permission.select",
        "mode.list",
        "mode.select",
        "interaction.read",
        "interaction.respond",
        "changes.summary",
        "changes.diff",
        "input.candidates",
        "command.invoke",
        "session.resume",
        "session.rename",
        "session.archive",
        "context.compact",
    ] {
        assert!(enabled(&manifest, op), "{op}");
    }
    assert!(!enabled(&manifest, "workspace.restore"));
    assert_eq!(
        manifest["operations"]["permission.select"]["scopes"],
        json!(["session"])
    );
    assert!(!enabled(&manifest, "reasoning.select"));
    let state = h
        .read(3, "state.read", &target, json!({"keys":["session.mode"]}))
        .await;
    assert_eq!(state["profile_epoch"], manifest["profile_epoch"]);
    assert_eq!(state["controls"]["can_respond"], true);
    assert_eq!(state["controls"]["can_cancel"], false);
    assert_eq!(state["model"]["model_id"], "small");
    assert_eq!(state["mode"]["mode_id"], "plan");
    let epoch = &state["profile_epoch"];
    let renamed = h
        .exchange(
            29,
            "session.rename",
            &target,
            json!({"title":"Project"}),
            json!({"profile_epoch":epoch}),
        )
        .await
        .unwrap();
    assert_eq!(renamed["title"], "Project");
    let archive = h
        .exchange(
            30,
            "session.archive",
            &target,
            json!({"archived":false}),
            json!({"profile_epoch":epoch}),
        )
        .await
        .unwrap();
    assert_eq!(archive["archived"], false);
    let compact = h
        .exchange(
            31,
            "context.compact",
            &target,
            json!({}),
            json!({"profile_epoch":epoch,"head":"0"}),
        )
        .await
        .unwrap();
    assert_eq!(compact["receipt"]["state"], "completed");
    let models = h.read(27, "model.list", &target, json!({})).await;
    let choice = &models["models"][0];
    let selected = h.exchange(
        28, "model.select", &target,
        json!({"provider_id":choice["provider_id"], "model_id":choice["model_id"], "scope":"session"}),
        json!({"profile_epoch":epoch,"entity_revision":state["model"]["revision"]}),
    ).await.unwrap();
    assert_eq!(selected["current"]["model_id"], "group/large");
    let modes = h.read(4, "mode.list", &target, json!({})).await;
    assert_eq!(modes["current"], state["mode"]);
    let pre = json!({"profile_epoch":epoch,"entity_revision":modes["current"]["revision"]});
    let select = json!({"scope":"session","mode_id":"build"});
    let result = h
        .exchange(5, "mode.select", &target, select.clone(), pre.clone())
        .await
        .unwrap();
    assert_eq!(result["current"]["mode_id"], "build");
    // The fake accepts only the first revision. Replaying must use the ledger.
    let replay = h
        .exchange(5, "mode.select", &target, select, pre)
        .await
        .unwrap();
    assert_eq!(replay, result);
    let lookup = h
        .read(
            26,
            "request.lookup",
            &json!({}),
            json!({"original_request_id":result["receipt"]["receipt_id"]}),
        )
        .await;
    assert_eq!(lookup["result"], result);
    let changed = h
        .read(
            6,
            "state.wait",
            &target,
            json!({"after":"0","timeout_ms":1}),
        )
        .await;
    assert_eq!(changed["mode"], result["current"]);
    assert_eq!(changed["permissions"], state["permissions"]);
    assert_eq!(changed["model"], selected["current"]);

    let policy = h.read(7, "permission.list", &target, json!({})).await;
    assert_eq!(
        policy["items"],
        json!([
            {"id":"ask","label":"Ask","description":"Prompt","selectable":true},
            {"id":"native-full","label":"Full access","description":"Host preset","selectable":true},
            {"id":"admin","label":"Managed","description":"Host locked","selectable":false}
        ])
    );
    let policy_match =
        json!({"profile_epoch":epoch,"entity_revision":policy["current"]["revision"]});
    let global = h
        .exchange(
            8,
            "permission.select",
            &target,
            json!({"scope":"session_and_host_default","selection":{"preset_id":"native-full"}}),
            policy_match.clone(),
        )
        .await
        .unwrap_err();
    assert_eq!(global["code"], "grant_denied");
    let selected = h
        .exchange(
            9,
            "permission.select",
            &target,
            json!({"scope":"session","selection":{"preset_id":"native-full"}}),
            policy_match,
        )
        .await
        .unwrap();
    assert_eq!(selected["current"]["preset_id"], "native-full");
    let pending = h.read(10, "interaction.read", &target, json!({})).await;
    assert_eq!(pending["pending"], state["pending"]);
    let item = &pending["pending"][0];
    assert_eq!(item["prompt"], "Apply the proposed edit?");
    assert_eq!(
        item["available_decisions"],
        json!(["allow_once", "decline"])
    );
    let answer = h
        .exchange(
            11,
            "interaction.respond",
            &target,
            json!({"interaction_id":item["interaction_id"],"revision":item["revision"],
            "answer":{"decision":"allow_once"}}),
            json!({"profile_epoch":epoch,"interaction_revision":item["revision"]}),
        )
        .await
        .unwrap();
    assert_eq!(answer["receipt"]["state"], "completed");
    let settled = h.read(29, "state.read", &target, json!({})).await;
    assert_eq!(settled["pending"], json!([]));
    assert_eq!(settled["permissions"], selected["current"]);
    assert_eq!(settled["mode"], changed["mode"]);
    let summary = h
        .read(12, "changes.summary", &target, json!({"turn_id":"t"}))
        .await;
    let diff = h.read(13, "changes.diff", &target, json!({
        "turn_id":"t","change_id":summary["change_id"],"file_id":summary["files"][0]["file_id"]
    })).await;
    assert_eq!(diff["diff"], "+example");
    let candidates = h
        .read(
            21,
            "input.candidates",
            &target,
            json!({"kind":"command","query":"ex"}),
        )
        .await;
    let command_result = h
        .exchange(
            22,
            "command.invoke",
            &target,
            json!({"command_id":candidates["items"][0]["id"],"arguments":"a"}),
            json!({"profile_epoch":epoch,"head":"0"}),
        )
        .await
        .unwrap();
    assert_eq!(command_result["text"], "native result");

    let resource = {
        let mut journal = Journal::open(&h.root.path().join("sessions-r3.db")).unwrap();
        let requester = h.client.attach().addr().id.to_string();
        let binding = journal
            .binding(&requester, target["session_id"].as_str().unwrap())
            .unwrap();
        media::stage(&mut journal, &requester, &binding, &media::png(1024))
    };
    let message = h
        .exchange(
            14,
            "message.submit",
            &target,
            json!({"mode":"start","client_message_id":"image","content":[
                {"id":"prompt","type":"text","text":"Describe"},
                {"id":"shot","type":"image","resource_id":resource}
            ]}),
            json!({"profile_epoch":epoch,"head":"0"}),
        )
        .await
        .unwrap();
    assert_eq!(message["receipt"]["state"], "accepted");

    let (reader, read_profile) = h.bind(15, "read").await;
    for op in [
        "mode.list",
        "session.rename",
        "session.archive",
        "context.compact",
    ] {
        assert!(!enabled(&read_profile, op), "{op}");
    }
    let readonly = h
        .exchange(23, "interaction.read", &reader, json!({}), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(readonly["code"], "grant_denied");
    let downgrade = update(agent, &granted, json!([h.grant(false)]));
    let narrowed = h.command(downgrade).await;
    assert_eq!(narrowed["chat_ready"], false);
    let host = json!({"host_ref":narrowed["host_ref"]});
    let catalog = h.read(24, "catalog.list", &host, json!({})).await;
    assert_eq!(catalog["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(catalog["sessions"][0]["read_only"], true);
    for t in [&target, &reader] {
        let read = h.read(17, "state.read", t, json!({})).await;
        for field in ["mode", "model", "permissions", "pending"] {
            assert!(read.get(field).is_none(), "{field}");
        }
        assert_eq!(read["controls"]["can_respond"], false);
        assert_eq!(read["controls"]["can_submit"], false);
        for (op, body) in [
            ("mode.list", json!({})),
            ("permission.list", json!({})),
            ("interaction.read", json!({})),
            ("state.read", json!({"keys":["session.mode"]})),
            ("changes.summary", json!({"turn_id":"t"})),
        ] {
            let denied = h.exchange(18, op, t, body, Value::Null).await.unwrap_err();
            assert_eq!(denied["code"], "grant_denied", "{op}");
        }
    }
    let lookup = h
        .exchange(
            19,
            "request.lookup",
            &json!({}),
            json!({"original_request_id":result["receipt"]["receipt_id"]}),
            Value::Null,
        )
        .await
        .unwrap_err();
    assert_eq!(lookup["code"], "grant_denied");
    let revoked = h.command(update(agent, &narrowed, json!([]))).await;
    assert_eq!(revoked["grants_revision"], 3);
    let empty = h.read(25, "catalog.list", &host, json!({})).await;
    assert_eq!(empty["workspaces"], json!([]));
    assert_eq!(empty["sessions"], json!([]));
    let mut moved = h.grant(true);
    moved["path"] = json!(h.root.path().join("different"));
    let rejected = h.command(update(agent, &revoked, json!([moved]))).await;
    assert_eq!(rejected["error"], "invalid_request");
    let denied = h
        .exchange(20, "state.read", &target, json!({}), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(denied["code"], "grant_denied");
    h.close().await;
}

#[tokio::test]
async fn state_kinds_follow_binding_mode_and_live_workspace_grants() {
    let mut h = Harness::start().await;
    let agent = "opencode";
    let writable = h.grant(true);
    let slot = h.register(agent, "normal", json!([writable])).await;
    assert_eq!(slot["chat_ready"], true);
    let (writer, full) = h.bind(1, "continue").await;
    let (reader, limited) = h.bind(3, "read").await;
    assert_state_kinds(&full, &CONTROL_KEYS);
    assert_state_kinds(&limited, &[]);
    assert_ne!(full["profile_epoch"], limited["profile_epoch"]);

    // Both bindings target the same native session, even while write access exists.
    let read = h.read(5, "state.read", &reader, json!({})).await;
    assert_state_kinds(&read["capabilities"], &[]);
    assert_eq!(read["profile_epoch"], limited["profile_epoch"]);
    let denied = h
        .exchange(
            6,
            "state.wait",
            &reader,
            json!({"after":"0","timeout_ms":1,"keys":["session.permissions"]}),
            Value::Null,
        )
        .await
        .unwrap_err();
    assert_eq!(denied["code"], "grant_denied");

    let full_page = h.read(7, "history.page", &writer, json!({})).await;
    let tool = &full_page["records"][0]["payload"]["tool"];
    assert_eq!(tool["output"], "example result");
    let redacted = |page: Value| {
        let item = &page["records"][0]["payload"];
        assert_eq!(item["availability"], "restricted");
        assert_eq!(item["tool"]["arguments_state"], "restricted");
        assert_eq!(item["tool"]["status"], "completed");
        assert!(item["tool"].get("arguments").is_none());
        assert!(item["tool"].get("output").is_none());
    };
    redacted(h.read(8, "history.page", &reader, json!({})).await);
    let baseline = h.read(32, "live.baseline", &writer, json!({})).await;
    let pull = json!({"epoch":baseline["epoch"],"after":baseline["after"]});
    assert_eq!(
        h.read(33, "live.pull", &writer, pull.clone()).await["next"],
        "0"
    );
    let downgrade = update(agent, &slot, json!([h.grant(false)]));
    let narrowed = h.command(downgrade).await;
    assert_eq!(narrowed["chat_ready"], false);
    // The populated writer page now comes from the existing journal.
    redacted(h.read(9, "history.page", &writer, json!({})).await);
    for (id, op, mut body) in [
        (10, "state.read", json!({})),
        (20, "state.wait", json!({"after":"0","timeout_ms":1})),
    ] {
        let state = h.read(id, op, &writer, body.clone()).await;
        assert_state_kinds(&state["capabilities"], &[]);
        assert_eq!(state["profile_epoch"], limited["profile_epoch"]);
        assert_eq!(
            state["profile_epoch"],
            state["capabilities"]["profile_epoch"]
        );
        assert_eq!(
            state["pending_interactions_summary"]["kinds"],
            json!(["approval"])
        );
        for field in ["permissions", "model", "pending", "mode"] {
            assert!(state.get(field).is_none(), "{op} {field}");
        }
        for (index, key) in CONTROL_KEYS.iter().enumerate() {
            body["keys"] = json!([key]);
            let denied = h
                .exchange(
                    id + 1 + index as u32,
                    op,
                    &writer,
                    body.clone(),
                    Value::Null,
                )
                .await
                .unwrap_err();
            assert_eq!(denied["code"], "grant_denied", "{op} {key}");
        }
    }

    let restored = h.command(update(agent, &narrowed, json!([writable]))).await;
    assert_eq!(restored["chat_ready"], true);
    // The native epoch survived, but the authorization generation did not.
    let stale = h
        .exchange(34, "live.pull", &writer, pull.clone(), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(stale["code"], "stale_cursor");
    assert_eq!(
        h.read(35, "live.baseline", &writer, json!({})).await,
        baseline
    );
    assert_eq!(h.read(36, "live.pull", &writer, pull).await["next"], "0");
    let state = h
        .read(
            30,
            "state.wait",
            &writer,
            json!({"after":"0","timeout_ms":1,"keys":CONTROL_KEYS}),
        )
        .await;
    assert_state_kinds(&state["capabilities"], &CONTROL_KEYS);
    assert_eq!(state["profile_epoch"], full["profile_epoch"]);
    assert_eq!(state["permissions"]["preset_id"], "ask");
    assert_eq!(state["mode"]["mode_id"], "plan");
    assert_eq!(state["model"]["model_id"], "small");
    assert_eq!(
        state["pending"][0]["available_decisions"],
        json!(["allow_once", "decline"])
    );
    let read = h.read(31, "state.read", &reader, json!({})).await;
    assert_state_kinds(&read["capabilities"], &[]);
    h.close().await;
}

#[tokio::test]
async fn long_history_finishes_the_whole_cut_and_reopens_once() {
    let mut h = Harness::start().await;
    let writer = h.grant(true);
    h.register("opencode", "long-history", json!([writer]))
        .await;
    let (target, _) = h.bind(1, "continue").await;
    let mut last = 0;
    let mut id = 3;
    let page = loop {
        id += 1;
        match h
            .exchange(
                id,
                "history.page",
                &target,
                json!({"limit":50}),
                Value::Null,
            )
            .await
        {
            Ok(page) => break page,
            Err(error) => {
                assert_eq!(error["code"], "backpressure");
                assert_eq!(error["stage"], "observation");
                assert_eq!(error["effect"], "none");
                assert_eq!(error["retryable"], true);
                let pos = error["native_code"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("history_import:")
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
                assert!(pos > last && pos < 9800);
                last = pos;
            }
        }
    };
    assert!(last > 0);
    assert_eq!(page["cut"], "9800");
    assert_eq!(page["records"][0]["cursor"], "9751");
    assert_eq!(page["records"][49]["cursor"], "9800");
    let again = h
        .read(id + 1, "history.page", &target, json!({"limit":50}))
        .await;
    assert_eq!(page, again);
    h.close().await;
}

#[tokio::test]
async fn moving_a_checkpoint_without_new_records_cannot_request_continuation() {
    let mut h = Harness::start().await;
    let writer = h.grant(true);
    h.register("opencode", "stalled-history", json!([writer]))
        .await;
    let (target, _) = h.bind(1, "continue").await;
    let err = h
        .exchange(3, "history.page", &target, json!({}), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(err["code"], "backpressure");
    assert!(err.get("native_code").is_none());
    h.close().await;
}

#[tokio::test]
async fn one_large_history_event_can_be_read_without_advancing_or_repeating_it() {
    let mut h = Harness::start().await;
    let writer = h.grant(true);
    h.register("opencode", "large-history", json!([writer]))
        .await;
    let (target, _) = h.bind(1, "continue").await;
    let refused = h
        .exchange(3, "history.page", &target, json!({}), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(refused["code"], "payload_too_large");
    let page = h
        .read(
            4,
            "history.page",
            &target,
            json!({"limit":1, "max_bytes":2097152}),
        )
        .await;
    assert_eq!(page["cut"], "1");
    assert_eq!(page["has_more"], false);
    let blocks = page["records"][0]["payload"]["blocks"].as_array().unwrap();
    assert_eq!(blocks.len(), 15);
    assert_eq!(blocks[5]["text"].as_str().unwrap().len(), 60000);
    assert_eq!(
        blocks[14]["tool"]["arguments"].as_str().unwrap().len(),
        30000
    );
    h.close().await;
}

#[tokio::test]
async fn a_legacy_manifest_without_modes_still_supports_session_permissions() {
    let mut h = Harness::start().await;
    let writer = h.grant(true);
    let slot = h.register("dsh", "legacy", json!([writer])).await;
    assert_eq!(slot["state"], "connected");
    let (target, profile) = h.bind(1, "continue").await;
    assert!(profile["operations"].get("mode.list").is_none());
    assert!(profile["operations"].get("mode.select").is_none());
    assert!(enabled(&profile, "permission.list"));
    assert!(enabled(&profile, "model.list"));
    assert!(enabled(&profile, "model.select"));
    assert_eq!(
        profile["operations"]["model.select"]["scopes"],
        json!(["session_and_host_default"])
    );
    let global = h.exchange(
        5, "model.select", &target,
        json!({"scope":"session_and_host_default","provider_id":"fake","model_id":"group/large"}),
        json!({"profile_epoch":profile["profile_epoch"], "entity_revision":"r1"}),
    ).await.unwrap();
    assert_eq!(global["scope_effect"], "session_and_host_default");
    assert!(enabled(&profile, "reasoning.select"));
    let effort = h.exchange(
        7, "reasoning.select", &target,
        json!({"scope":"session_and_host_default","provider_id":"fake","model_id":"group/large","reasoning_effort":"max"}),
        json!({"profile_epoch":profile["profile_epoch"], "entity_revision":"r2"}),
    ).await.unwrap();
    assert_eq!(effort["current"]["reasoning_effort"], "max");
    assert_eq!(effort["scope_effect"], "session_and_host_default");
    let state = h.read(3, "state.read", &target, json!({})).await;
    assert_state_kinds(
        &state["capabilities"],
        &[
            "session.permissions",
            "session.model",
            "session.interactions",
        ],
    );
    assert!(state.get("mode").is_none());
    assert_eq!(state["permissions"]["preset_id"], "ask");
    let unsupported = h
        .exchange(
            6,
            "state.read",
            &target,
            json!({"keys":["session.mode"]}),
            Value::Null,
        )
        .await
        .unwrap_err();
    assert_eq!(unsupported["code"], "unsupported_capability");
    let denied = h
        .exchange(4, "mode.list", &target, json!({}), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(denied["code"], "unsupported_capability");
    h.close().await;
}

#[tokio::test]
async fn failed_grant_handshakes_stay_unpublished_and_cannot_resume() {
    let mut h = Harness::start().await;
    let agent = "cline";
    let wrong = h.register(agent, "wrong-reply", json!([])).await;
    assert_eq!(wrong["error"], "bad_ready");
    for (scenario, error, revision) in [
        ("bad-ack", "stale_revision", 0),
        ("bad-probe", "bad_ready", 1),
    ] {
        let slot = h.register(agent, scenario, json!([])).await;
        let grant = h.grant(true);
        let result = h.command(update(agent, &slot, json!([grant]))).await;
        assert_eq!(result["error"], error);
        let status = h.command(command(agent, "host.status", &slot)).await;
        assert_eq!(status["state"], "recovery_required");
        assert_eq!(status["chat_ready"], false);
        assert_eq!(status["grants_revision"], revision);
        let resume = h.command(command(agent, "host.resume", &slot)).await;
        assert_eq!(resume["error"], "release_pending");
        let hosts = h.read(1, "host.describe", &json!({}), json!({})).await;
        assert_eq!(hosts, json!({"hosts":[],"failures":[]}));
        let stop = h.command(command(agent, "host.unregister", &slot)).await;
        assert_eq!(stop["state"], "stopped");
    }
    h.close().await;
}

#[tokio::test]
async fn deferred_revocation_fences_the_old_route_until_an_acknowledged_retry() {
    let mut h = Harness::start().await;
    let agent = "cursor";
    let writer = h.grant(true);
    let slot = h.register(agent, "defer-revoke", json!([writer])).await;
    let (target, _) = h.bind(1, "continue").await;
    let duplicate = update(agent, &slot, json!([writer, writer]));
    assert_eq!(h.command(duplicate).await["error"], "invalid_request");
    let revoke = update(agent, &slot, json!([]));
    assert_eq!(
        h.command(revoke.clone()).await["error"],
        "wait_confirmation"
    );
    let status = h.command(command(agent, "host.status", &slot)).await;
    assert_eq!(status["state"], "recovery_required");
    assert_eq!(status["grants_revision"], 0);
    let resume = h.command(command(agent, "host.resume", &slot)).await;
    assert_eq!(resume["error"], "release_pending");
    let hidden = h.read(3, "host.describe", &json!({}), json!({})).await;
    assert_eq!(hidden["hosts"], json!([]));
    let revoked = h.command(revoke).await;
    assert_eq!(revoked["state"], "connected");
    assert_eq!(revoked["grants_revision"], 1);
    assert_eq!(revoked["chat_ready"], false);
    let denied = h
        .exchange(4, "state.read", &target, json!({}), Value::Null)
        .await
        .unwrap_err();
    assert_eq!(denied["code"], "grant_denied");
    h.close().await;
}

#[tokio::test]
async fn broken_control_reply_only_withdraws_the_affected_agent() {
    let mut h = Harness::start().await;
    let broken = h.register("kilo", "bad-inventory", json!([])).await;
    let healthy = h.register("hermes", "normal", json!([])).await;
    let reply = h.command(command("kilo", "host.inventory", &broken)).await;
    assert_eq!(reply["error"], "bad_ready");
    let status = h.command(command("kilo", "host.status", &broken)).await;
    assert_eq!(status["state"], "recovery_required");
    let live = h.read(1, "host.describe", &json!({}), json!({})).await;
    assert_eq!(live["hosts"].as_array().unwrap().len(), 1);
    assert_eq!(live["hosts"][0]["host_ref"], healthy["host_ref"]);
    h.close().await;
}
