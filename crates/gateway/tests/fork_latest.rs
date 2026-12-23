use rovewire_gateway::{
    DirectMode, DshHost, EndpointId, Gateway, GatewayConfig, HelloOffer, Peer, RelayMode, SecretKey,
};
use rovewire_protocol::exchange::Exchange;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    task::JoinHandle,
};

#[path = "fixtures/profile.rs"]
mod profile;

fn config(key: SecretKey, peer: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [peer].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind("127.0.0.1:0".parse().unwrap()),
        deadline: Duration::from_secs(10),
    }
}

/// Fake R3 host adapter. The gateway under test speaks framed host_exchange to
/// this server; nothing here is a real agent runtime.
#[derive(Default)]
struct Adapter {
    forks: AtomicUsize,
    child_states: AtomicUsize,
    fork_enabled: AtomicBool,
}

struct Harness {
    peer: Peer,
    adapter: Arc<Adapter>,
    _remote: Peer,
    _task: JoinHandle<()>,
    _tmp: tempfile::TempDir,
    _server: Gateway,
    _client: Gateway,
}

fn summary() -> Value {
    json!({"count":0,"kinds":[],"blocking":false,"claimable":false,"unclaimed":false})
}

fn entry(native: &str, title: &str, forked_from: Option<Value>) -> Value {
    let mut e = json!({
        "native_handle": native,
        "workspace_id": "w",
        "title": title,
        "read_only": false,
        "occupancy": "detached_idle",
        "state": "idle",
        "pending_interactions_summary": summary()
    });
    if let Some(origin) = forked_from {
        e["forked_from"] = origin;
    }
    e
}

fn fork_profile() -> Value {
    let mut p = profile::profile("dsh:local", "queue");
    for (op, direction) in [("session.fork_latest", "write"), ("state.read", "read")] {
        let spec = &rovewire_protocol::manifest::operations()[op];
        let f = &mut p["operations"][op];
        f["enabled"] = json!(true);
        f["directions"] = json!([direction]);
        f["receipts"] = spec["receipts"].clone();
    }
    p
}

fn request(n: u32, op: &str, target: Value, body: Value, if_match: Option<Value>) -> Exchange {
    let mut data = json!({
        "revision": 3,
        "op": op,
        "request_id": format!("16727ac3-1e59-4e99-844b-{n:012}"),
        "target": target,
        "body": body
    });
    if let Some(matched) = if_match {
        data["if_match"] = matched;
    }
    serde_json::from_value(data).unwrap()
}

async fn adapter_loop(
    listener: TcpListener,
    profile: Arc<Mutex<Value>>,
    adapter: Arc<Adapter>,
    peer_id: String,
) {
    loop {
        let (mut socket, _) = listener.accept().await.unwrap();
        let n = socket.read_u32().await.unwrap();
        let mut buf = vec![0; n as usize];
        socket.read_exact(&mut buf).await.unwrap();
        let frame: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(frame["peer"], peer_id);
        let req = &frame["command"];
        let response = match req["op"].as_str().unwrap() {
            "hello" => {
                json!({"revision":3,"capability":"host_session_v1_r3","method":"host_exchange"})
            }
            "host_exchange" => {
                let x = &req["exchange"];
                let result = match x["op"].as_str().unwrap() {
                    "host.describe" => {
                        let mut p = profile.lock().unwrap().clone();
                        p["operations"]["session.fork_latest"]["enabled"] =
                            json!(adapter.fork_enabled.load(Ordering::SeqCst));
                        json!({"hosts": [p], "failures": []})
                    }
                    "session.bind" => {
                        let mode = x["body"]["mode"].clone();
                        let mut e = entry("", "parent session", None);
                        e["native_handle"] = x["body"]["native_handle"].clone();
                        e["read_only"] = json!(mode == "read");
                        json!({
                            "receipt": {"receipt_id": x["request_id"], "state": "completed", "effect": "applied"},
                            "session_id": "parent-native",
                            "binding_id": "parent-adapter-binding",
                            "mode": mode,
                            "session": e,
                            "manifest": profile.lock().unwrap().clone(),
                            "view_id": "v-parent",
                            "head": "0",
                            "persisted": true
                        })
                    }
                    "session.fork_latest" => {
                        adapter.forks.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(x["body"], json!({}));
                        assert_eq!(x["route"]["session"], "parent-adapter-binding");
                        assert_eq!(x["route"]["mode"], "continue");
                        assert_eq!(x["route"]["workspace_id"], "w");
                        assert_eq!(x["if_match"], json!({"profile_epoch": "p"}));
                        assert_eq!(x["target"]["session_id"].as_str().unwrap().len(), 36);
                        json!({
                            "receipt": {"receipt_id": x["request_id"], "state": "completed", "effect": "applied"},
                            "session_id": "child-native",
                            "binding_id": "child-adapter-binding",
                            "mode": "continue",
                            "session": entry("child-native-handle", "forked child",
                                Some(json!({"title": "parent session", "native_id": "parent-native"}))),
                            "manifest": profile.lock().unwrap().clone(),
                            "view_id": "v-child",
                            "head": "0",
                            "persisted": true,
                            "parent_session_id": x["target"]["session_id"]
                        })
                    }
                    "state.read" => {
                        let child = x["route"]["session"] == "child-adapter-binding";
                        let mut state = json!({
                            "revision": "1",
                            "head": "0",
                            "profile_epoch": "p",
                            "occupancy": if child { "external_locked" } else { "detached_idle" },
                            "state": "idle",
                            "pending_interactions_summary": summary(),
                            "controls": {
                                "source": "native", "can_submit": true, "can_cancel": true,
                                "can_steer": true, "can_respond": true, "can_release": true
                            },
                            "capabilities": profile.lock().unwrap().clone(),
                            "truncated": false
                        });
                        if child {
                            adapter.child_states.fetch_add(1, Ordering::SeqCst);
                            state["forked_from"] =
                                json!({"title": "parent session", "native_id": "parent-native"});
                        }
                        state
                    }
                    unexpected => panic!("unexpected exchange operation {unexpected}"),
                };
                json!({"revision": 3, "op": x["op"], "request_id": x["request_id"], "result": result})
            }
            unexpected => panic!("unexpected adapter command {unexpected}"),
        };
        let bytes = serde_json::to_vec(&json!({"status": "ok", "body": response})).unwrap();
        socket.write_u32(bytes.len() as u32).await.unwrap();
        socket.write_all(&bytes).await.unwrap();
    }
}

async fn setup(create: bool) -> Harness {
    let a = SecretKey::generate();
    let b = SecretKey::generate();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let profile = Arc::new(Mutex::new(fork_profile()));
    let adapter = Arc::new(Adapter {
        fork_enabled: AtomicBool::new(true),
        ..Default::default()
    });
    let id = b.public().to_string();
    let task = tokio::spawn(adapter_loop(listener, profile.clone(), adapter.clone(), id));
    // Without a creation grant the peer may bind existing sessions but
    // may not create new ones; fork_latest must follow the create rule.
    let bridge = if create {
        DshHost::new(
            addr,
            "a".repeat(64),
            HashMap::from([("w".into(), vec![b.public()])]),
        )
        .unwrap()
    } else {
        DshHost::new(addr, "a".repeat(64), HashMap::new())
            .unwrap()
            .scoped(HashMap::from([("w".into(), vec![b.public()])]))
    };
    let tmp = tempfile::tempdir().unwrap();
    let server = Gateway::bind(config(a.clone(), b.public()))
        .await
        .unwrap()
        .with_dsh_host(bridge)
        .unwrap()
        .with_r3(&tmp.path().join("r3.db"))
        .unwrap();
    let client = Gateway::bind(config(b, a.public())).await.unwrap();
    let srv = server.attach();
    let cli = client.attach();
    let (p, q) = tokio::join!(
        cli.dial_with_offer(srv.addr(), HelloOffer::with_r3()),
        srv.accept()
    );
    Harness {
        peer: p.unwrap(),
        adapter,
        _remote: q.unwrap(),
        _task: task,
        _tmp: tmp,
        _server: server,
        _client: client,
    }
}

impl Harness {
    async fn bind(&self, n: u32, mode: &str) -> (Value, Value) {
        let opened = request(
            n,
            "session.bind",
            json!({"host_ref": "dsh:local", "workspace_id": "w"}),
            json!({"native_handle": "parent-native-handle", "mode": mode}),
            Some(json!({"profile_epoch": "p"})),
        );
        let opened = self.peer.exchange(opened).await.unwrap().unwrap();
        let result = &opened["result"];
        let target =
            json!({"session_id": result["session_id"], "binding_id": result["binding_id"]});
        (target, opened)
    }

    async fn fork(&self, n: u32, target: &Value, epoch: &str) -> Result<Value, Value> {
        let x = request(
            n,
            "session.fork_latest",
            target.clone(),
            json!({}),
            Some(json!({"profile_epoch": epoch})),
        );
        self.peer.exchange(x).await.unwrap()
    }
}

#[tokio::test]
async fn r3_fork_latest_publishes_new_binding_replays_and_passes_lineage() {
    let h = setup(true).await;
    let (parent, opened) = h.bind(1, "continue").await;
    let parent_epoch = opened["result"]["manifest"]["profile_epoch"].clone();
    assert_eq!(parent_epoch, json!("p"));
    assert_eq!(opened["result"]["binding_id"].as_str().unwrap().len(), 36);
    assert!(opened["result"]["session_id"].as_str().unwrap().len() == 36);
    assert!(opened["result"].get("parent_session_id").is_none());
    let (readonly, _) = h.bind(2, "read").await;
    assert_ne!(readonly["session_id"], parent["session_id"]);

    // A read-only binding cannot fork: the mutation requires a continue binding.
    let error = h.fork(3, &readonly, "p").await.unwrap_err();
    assert_eq!(error["code"], "grant_denied");
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 0);

    // The if_match profile epoch must still match the described host profile.
    let error = h.fork(4, &parent, "stale").await.unwrap_err();
    assert_eq!(error["code"], "stale_revision");
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 0);

    let fork = h.fork(10, &parent, "p").await.unwrap();
    let result = &fork["result"];
    assert_eq!(fork["op"], "session.fork_latest");
    assert_eq!(
        fork["request_id"],
        format!("16727ac3-1e59-4e99-844b-{:012}", 10)
    );
    assert_eq!(result["receipt"]["receipt_id"], fork["request_id"]);
    assert_eq!(result["receipt"]["state"], "completed");
    assert_eq!(result["receipt"]["effect"], "applied");
    assert_eq!(result["parent_session_id"], parent["session_id"]);
    assert_ne!(result["session_id"], parent["session_id"]);
    assert_ne!(result["binding_id"], parent["binding_id"]);
    assert_eq!(result["mode"], "continue");
    assert_eq!(result["persisted"], true);
    assert_eq!(result["head"], "0");
    assert_eq!(result["manifest"]["host_ref"], "dsh:local");
    assert_eq!(
        result["manifest"]["operations"]["session.fork_latest"]["enabled"],
        true
    );
    assert_eq!(
        result["session"]["forked_from"],
        json!({"title": "parent session", "native_id": "parent-native"})
    );
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 1);
    let child = json!({"session_id": result["session_id"], "binding_id": result["binding_id"]});

    // The published binding routes to the adapter's new native session and the
    // state.read projection keeps forked_from while external_locked clears controls.
    let state = h
        .peer
        .exchange(request(11, "state.read", child.clone(), json!({}), None))
        .await
        .unwrap()
        .unwrap();
    let s = &state["result"];
    assert_eq!(s["occupancy"], "external_locked");
    assert_eq!(
        s["forked_from"],
        json!({"title": "parent session", "native_id": "parent-native"})
    );
    for key in [
        "can_submit",
        "can_cancel",
        "can_steer",
        "can_respond",
        "can_release",
    ] {
        assert_eq!(s["controls"][key], false, "{key}");
    }
    assert_eq!(s["controls"]["source"], "native");
    assert_eq!(h.adapter.child_states.load(Ordering::SeqCst), 1);

    // The parent binding still works and has no forked_from lineage.
    let parent_state = h
        .peer
        .exchange(request(12, "state.read", parent.clone(), json!({}), None))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parent_state["result"]["occupancy"], "detached_idle");
    assert!(parent_state["result"].get("forked_from").is_none());
    assert_eq!(parent_state["result"]["controls"]["can_submit"], true);
    assert_eq!(parent_state["result"]["controls"]["can_cancel"], false);
    assert_eq!(h.adapter.child_states.load(Ordering::SeqCst), 1);

    // Replaying the same fork request returns the stored reply without another
    // host exchange, including through the replay create-permission path.
    let replay = h.fork(10, &parent, "p").await.unwrap();
    assert_eq!(replay, fork);
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 1);

    // The same request id with a different intent is a conflict, not a fork.
    let error = h.fork(10, &parent, "other").await.unwrap_err();
    assert_eq!(error["code"], "conflict");
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 1);

    // A host that stops advertising session.fork_latest cannot fork.
    h.adapter.fork_enabled.store(false, Ordering::SeqCst);
    let error = h.fork(13, &parent, "p").await.unwrap_err();
    assert_eq!(error["code"], "unsupported_capability");
    h.adapter.fork_enabled.store(true, Ordering::SeqCst);
    let after = h.fork(14, &parent, "p").await.unwrap();
    assert_eq!(after["result"]["parent_session_id"], parent["session_id"]);
    assert_eq!(after["result"]["session_id"], result["session_id"]);
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn r3_fork_latest_requires_workspace_create_grant() {
    let h = setup(false).await;
    let (parent, opened) = h.bind(1, "continue").await;
    assert_eq!(
        opened["result"]["manifest"]["operations"]["session.fork_latest"]["enabled"],
        true
    );
    let error = h.fork(2, &parent, "p").await.unwrap_err();
    assert_eq!(error["code"], "grant_denied");
    assert_eq!(error["effect"], "none");
    assert_eq!(h.adapter.forks.load(Ordering::SeqCst), 0);
}
