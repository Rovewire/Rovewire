#![cfg(feature = "node-core")]
//! Real Iroh links, a temporary SQLite journal and a framed R3 connector.
use rovewire_core::{authority::Authority, exchange::Journal};
use rovewire_gateway::{
    ApiRequest, ApiResponse, CoreConfig, DirectMode, DshHost, EndpointId, Gateway, GatewayConfig,
    HelloOffer, Peer, RelayMode, SecretKey,
};
use rovewire_protocol::exchange::Exchange;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Notify,
};

#[path = "fixtures/profile.rs"]
mod profile;

fn config(key: SecretKey, peers: &[EndpointId]) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: peers.iter().copied().collect(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind("127.0.0.1:0".parse().unwrap()),
        deadline: Duration::from_secs(10),
    }
}

fn id(n: u32) -> String {
    format!("16727ac3-1e59-4e99-844b-{n:012}")
}

fn summary() -> Value {
    json!({"count":0,"kinds":[],"blocking":false,"claimable":false,"unclaimed":false})
}

fn tool() -> Value {
    json!({"block_id":"call","order":"0","revision":"1","kind":"tool_execution",
        "truncated":false,"availability":"available","detail_ref":"private-ref","text":"private-text",
        "tool":{"call_id":"call","parent_call_id":"parent","root_call_id":"program","name":"read","phase":"end","status":"completed",
        "arguments_state":"available","arguments":"private-args","output":"private-output"}})
}

fn row(n: u64) -> Value {
    json!({"key":n.to_string(),"entity_id":"call","kind":"tool.execution","payload":tool()})
}

fn baseline() -> Value {
    json!({"active":true,"epoch":"epoch","turn_id":"t","attempt_id":"a","after":"2",
        "blocks":[tool()],"pending_interactions_summary":summary(),"pending_ids":[],"gaps":[],"truncated":false})
}

fn pull(after: &str) -> Value {
    json!({"epoch":"epoch","after":after})
}

fn frames() -> Value {
    json!({"epoch":"epoch","frames":[{"epoch":"epoch","turn_id":"t","attempt_id":"a","index":"3",
        "through_index":"4","revision":"3","through_revision":"4","entity_id":"call",
        "kind":"tool.execution","payload":tool(),"truncated":false}],"next":"4","has_more":false})
}

#[derive(Default)]
struct Fixture {
    reads: Mutex<VecDeque<(&'static str, Value)>>,
    writes: AtomicUsize,
    hold_write: AtomicBool,
    waiting: Notify,
    resume: Notify,
}

impl Fixture {
    fn queue(&self, op: &'static str, result: Value) {
        self.reads.lock().unwrap().push_back((op, result));
    }

    async fn serve(&self, mut socket: TcpStream) {
        let mut bytes = vec![0; socket.read_u32().await.unwrap() as usize];
        socket.read_exact(&mut bytes).await.unwrap();
        let frame: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(frame["revision"], 3);
        let cmd = &frame["command"];
        let data = if cmd["op"] == "hello" {
            json!({"revision":3,"capability":"host_session_v1_r3","method":"host_exchange"})
        } else {
            let x = &cmd["exchange"];
            assert_eq!(x["method"], "host_exchange");
            assert_eq!(x["revision"], 3);
            assert!(x.get("projection").is_none());
            let profile = || {
                let mut m = profile::profile("dsh:local", "queue");
                for (name, dir) in [("live.baseline", "read"), ("live.pull", "subscribe")] {
                    m["operations"][name]["enabled"] = json!(true);
                    m["operations"][name]["directions"] = json!([dir]);
                }
                m
            };
            let result = match x["op"].as_str().unwrap() {
                "host.describe" => json!({"hosts":[profile()],"failures":[]}),
                "session.bind" => {
                    json!({"receipt":{"state":"completed","effect":"applied","receipt_id":x["request_id"]},
                    "session_id":"local","binding_id":"connector","mode":x["body"]["mode"],
                    "session":{"workspace_id":"w","native_handle":"opaque","read_only":x["body"]["mode"]=="read",
                        "title":"session","state":"idle","occupancy":"detached_idle","pending_interactions_summary":summary()},
                    "manifest":profile(),"head":"0","view_id":"local","persisted":true})
                }
                "message.submit" => {
                    self.writes.fetch_add(1, Ordering::SeqCst);
                    if self.hold_write.swap(false, Ordering::SeqCst) {
                        self.waiting.notify_one();
                        self.resume.notified().await;
                    }
                    json!({"receipt":{"state":"queued","effect":"admitted","receipt_id":x["request_id"],
                        "client_message_id":x["body"]["client_message_id"]},"queue_revision":"q",
                        "queue_id":"q1","placement":"next_turn","persistence":"ephemeral"})
                }
                "request.lookup" => json!({"found":false}),
                op => {
                    assert_eq!(x["route"]["session"], "connector");
                    assert!(x["route"]["view_id"].is_string());
                    if matches!(op, "history.page" | "sync.pull" | "sync.snapshot") {
                        assert_eq!(x["route"]["import"], true);
                    }
                    let (expected, result) = self
                        .reads
                        .lock()
                        .unwrap()
                        .pop_front()
                        .expect("unexpected connector read");
                    assert_eq!(expected, op);
                    if x["body"].get("wait_ms").is_some() {
                        self.waiting.notify_one();
                        self.resume.notified().await;
                    }
                    result
                }
            };
            json!({"revision":3,"op":x["op"],"request_id":x["request_id"],"result":result})
        };
        let bytes = serde_json::to_vec(&json!({"status":"ok","body":data})).unwrap();
        socket.write_u32(bytes.len() as u32).await.unwrap();
        socket.write_all(&bytes).await.unwrap();
    }
}

struct Harness {
    server: Gateway,
    client: Gateway,
    other: Gateway,
    fixture: Arc<Fixture>,
    tmp: tempfile::TempDir,
}

impl Harness {
    async fn start() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (a, b, c) = (
            SecretKey::generate(),
            SecretKey::generate(),
            SecretKey::generate(),
        );
        let peers = [b.public(), c.public()];
        let mut authority = Authority::default();
        for peer in peers {
            authority.add_member(&peer.to_string());
        }
        let bridge = DshHost::new(
            listener.local_addr().unwrap(),
            "a".repeat(64),
            HashMap::new(),
        )
        .unwrap()
        .scoped(HashMap::from([("w".into(), peers.to_vec())]));
        let fixture = Arc::new(Fixture::default());
        let responder = fixture.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let f = responder.clone();
                tokio::spawn(async move {
                    f.serve(socket).await;
                });
            }
        });
        let client = Gateway::bind(config(b, &[a.public()])).await.unwrap();
        let other = Gateway::bind(config(c, &[a.public()])).await.unwrap();
        let server = Gateway::bind_with_core(
            config(a, &peers),
            CoreConfig {
                database: ":memory:".into(),
                authority,
                executor: None,
            },
        )
        .await
        .unwrap()
        .with_dsh_host(bridge)
        .unwrap()
        .with_r3(&tmp.path().join("sessions.db"))
        .unwrap();
        Self {
            server,
            client,
            other,
            fixture,
            tmp,
        }
    }

    async fn connect(&self, client: &Gateway, offer: HelloOffer) -> Peer {
        let (c, s) = (client.attach(), self.server.attach());
        let (dialed, accepted) = tokio::join!(c.dial_with_offer(s.addr(), offer), s.accept());
        let peer = dialed.unwrap();
        assert_eq!(accepted.unwrap().capabilities(), peer.capabilities());
        peer
    }

    async fn current(&self) -> Peer {
        let peer = self.connect(&self.client, HelloOffer::default()).await;
        assert_eq!(peer.session_revision(), 4);
        peer
    }

    async fn close(self) {
        assert!(self.fixture.reads.lock().unwrap().is_empty());
        self.client.dispose().await.unwrap();
        self.other.dispose().await.unwrap();
        self.server.dispose().await.unwrap();
    }
}

async fn call(peer: &Peer, n: u32, op: &str, target: &Value, body: Value) -> Value {
    let x = Exchange {
        revision: peer.session_revision(),
        request_id: id(n),
        op: op.into(),
        target: target.clone(),
        body,
        requires: vec![],
        if_match: match op {
            "session.bind" => json!({"profile_epoch":"p"}),
            "message.submit" => json!({"profile_epoch":"p","head":"0","queue_revision":"q"}),
            _ => Value::Null,
        },
    };
    let ApiResponse::HostExchange(data) = peer
        .call(ApiRequest::HostExchange(Box::new(x)))
        .await
        .unwrap()
    else {
        panic!("unexpected response method")
    };
    assert_eq!(data["revision"], peer.session_revision());
    assert_eq!(data["request_id"], id(n));
    assert_eq!(data["op"], op);
    if peer.session_revision() == 4
        && data.get("result").is_some()
        && matches!(
            op,
            "history.page" | "sync.pull" | "live.baseline" | "live.pull"
        )
    {
        assert_eq!(
            data["projection"],
            json!({"version":1,"binding_id":target["binding_id"],
            "session_id":target["session_id"],"source":if op.starts_with("live.") {"connector"} else {"gateway"}})
        );
    } else {
        assert!(data.get("projection").is_none());
    }
    data
}

async fn bind(peer: &Peer, n: u32, mode: &str) -> (Value, Value) {
    let data = call(
        peer,
        n,
        "session.bind",
        &json!({"host_ref":"dsh:local","workspace_id":"w"}),
        json!({"mode":mode,"native_handle":"opaque"}),
    )
    .await;
    assert!(data.get("error").is_none(), "{data}");
    let r = &data["result"];
    (
        json!({"session_id":r["session_id"],"binding_id":r["binding_id"]}),
        r["view_id"].clone(),
    )
}

fn denied(data: &Value, code: &str) {
    assert_eq!(data["error"]["code"], code, "{data}");
    assert!(data.get("result").is_none() && data.get("projection").is_none());
}

fn redacted(data: &Value) {
    let text = data.to_string();
    assert!(
        text.contains(r#""parent_call_id":"parent""#)
            && text.contains(r#""root_call_id":"program""#)
    );
    assert!(
        text.contains("restricted") && !text.contains("private-"),
        "{data}"
    );
}

#[tokio::test]
async fn both_revisions_share_one_intent_and_saved_receipt() {
    let h = Harness::start().await;
    let old = h.connect(&h.client, HelloOffer::with_r3()).await;
    assert_eq!(old.capabilities(), ["host_session_v1_r3"]);
    let new = h.current().await;
    let (t, _) = bind(&old, 1, "continue").await;
    assert_eq!(bind(&new, 1, "continue").await.0, t);
    for (n, first, second) in [(2, &new, &old), (3, &old, &new)] {
        let body = json!({"mode":"queue","client_message_id":format!("client-{n}"),
            "content":[{"id":"1","type":"text","text":"hello"}]});
        let saved = call(first, n, "message.submit", &t, body.clone()).await;
        assert_eq!(saved["result"]["receipt"]["state"], "queued", "{saved}");
        let replay = call(second, n, "message.submit", &t, body.clone()).await;
        assert_eq!(replay["result"], saved["result"]);
        let lookup = call(
            &new,
            n + 10,
            "request.lookup",
            &json!({}),
            json!({"original_request_id":id(n)}),
        )
        .await;
        assert_eq!(lookup["result"]["receipt"], saved["result"]["receipt"]);
        assert_eq!(lookup["result"]["result"], saved["result"]);
        let repeated = call(second, n + 20, "message.submit", &t, body.clone()).await;
        denied(&repeated, "outcome_unknown");
        let mut different = body;
        different["content"][0]["text"] = json!("changed");
        denied(
            &call(second, n, "message.submit", &t, different).await,
            "conflict",
        );
        let db = Journal::open(&h.tmp.path().join("sessions.db")).unwrap();
        let (_, _, stored) = db
            .lookup(&h.client.attach().addr().id.to_string(), &id(n))
            .unwrap()
            .unwrap();
        let stored = stored.unwrap();
        assert_eq!(stored["revision"], 3);
        assert!(stored.get("projection").is_none());
        assert_eq!(stored["result"], saved["result"]);
    }
    assert_eq!(h.fixture.writes.load(Ordering::SeqCst), 2);
    let other = h.connect(&h.other, HelloOffer::default()).await;
    let lookup = call(
        &other,
        8,
        "request.lookup",
        &json!({}),
        json!({"original_request_id":id(2)}),
    )
    .await;
    assert_eq!(lookup["result"], json!({"found":false}));
    denied(
        &call(&other, 9, "history.page", &t, json!({})).await,
        "stale_binding",
    );
    h.close().await;
}

#[tokio::test]
async fn an_inflight_r4_write_is_only_looked_up_on_an_r3_retry() {
    let h = Harness::start().await;
    let new = h.current().await;
    let old = h.connect(&h.client, HelloOffer::with_r3()).await;
    let (t, _) = bind(&new, 1, "continue").await;
    let body = json!({"mode":"queue","client_message_id":"same",
        "content":[{"id":"1","type":"text","text":"one admission"}]});
    h.fixture.hold_write.store(true, Ordering::SeqCst);
    let retry = async {
        tokio::time::timeout(Duration::from_secs(10), h.fixture.waiting.notified())
            .await
            .unwrap();
        let pending = call(&old, 2, "message.submit", &t, body.clone()).await;
        let lookup = call(
            &old,
            3,
            "request.lookup",
            &json!({}),
            json!({"original_request_id":id(2)}),
        )
        .await;
        h.fixture.resume.notify_one();
        denied(&pending, "outcome_unknown");
        assert_eq!(lookup["result"]["receipt"]["state"], "outcome_unknown");
    };
    let (confirmed, ()) = tokio::join!(call(&new, 2, "message.submit", &t, body.clone()), retry);
    assert_eq!(confirmed["result"]["receipt"]["state"], "queued");
    let recovered = call(&old, 2, "message.submit", &t, body).await;
    assert_eq!(recovered["result"], confirmed["result"]);
    assert_eq!(h.fixture.writes.load(Ordering::SeqCst), 1);
    h.close().await;
}

#[tokio::test]
async fn authorized_pages_live_and_reset_do_not_cross_bindings_or_views() {
    let h = Harness::start().await;
    let peer = h.current().await;
    let (writer, view) = bind(&peer, 1, "continue").await;
    let (reader, other_view) = bind(&peer, 2, "read").await;
    assert_ne!(writer, reader);
    let forged = json!({"session_id":reader["session_id"],"binding_id":writer["binding_id"]});
    for (op, body) in [
        ("history.page", json!({})),
        ("sync.pull", json!({"after":"0","view_id":view})),
        ("live.baseline", json!({})),
        ("live.pull", pull("2")),
    ] {
        denied(&call(&peer, 3, op, &forged, body).await, "stale_binding");
    }
    denied(
        &call(
            &peer,
            4,
            "message.submit",
            &reader,
            json!({"mode":"queue","client_message_id":"c",
        "content":[{"id":"1","type":"text","text":"denied"}]}),
        )
        .await,
        "grant_denied",
    );
    assert_eq!(h.fixture.writes.load(Ordering::SeqCst), 0);
    let f = &h.fixture;
    let import = json!({"records":[row(1),row(2),row(3)],"has_more":false,"checkpoint":"c"});
    f.queue("history.page", import.clone());
    let first = call(&peer, 5, "history.page", &writer, json!({"limit":2})).await;
    assert_eq!(first["result"]["next"], "2", "{first}");
    assert_eq!(first["result"]["view_id"], view);
    assert!(first.to_string().contains("private-output"));
    let range = json!({"view_id":view,"before":"2","through":"3"});
    let older = call(&peer, 6, "history.page", &writer, range.clone()).await;
    assert_eq!(older["result"]["records"][0]["cursor"], "1");
    denied(
        &call(&peer, 7, "history.page", &reader, range).await,
        "stale_cursor",
    );
    denied(
        &call(
            &peer,
            8,
            "sync.pull",
            &reader,
            json!({"view_id":view,"after":"0"}),
        )
        .await,
        "stale_cursor",
    );
    f.queue("history.page", import);
    redacted(&call(&peer, 9, "history.page", &reader, json!({})).await);
    f.queue(
        "sync.pull",
        json!({"records":[],"has_more":false,"checkpoint":"c"}),
    );
    let delta = call(
        &peer,
        10,
        "sync.pull",
        &reader,
        json!({"view_id":other_view,"after":"1"}),
    )
    .await;
    assert_eq!(delta["result"]["latest_cursor"], "3");
    assert_eq!(
        delta["result"]["events"][0]["session_id"],
        reader["session_id"]
    );
    redacted(&delta);
    f.queue(
        "sync.snapshot",
        json!({"records":[],"has_more":false,"checkpoint":"c"}),
    );
    let snapshot = call(&peer, 11, "sync.snapshot", &reader, json!({})).await;
    redacted(&snapshot);
    f.queue("live.baseline", baseline());
    let base = call(&peer, 12, "live.baseline", &writer, json!({})).await;
    assert!(base.to_string().contains("private-args"), "{base}");
    denied(
        &call(&peer, 13, "live.pull", &reader, pull("2")).await,
        "stale_cursor",
    );
    f.queue("live.baseline", baseline());
    redacted(&call(&peer, 14, "live.baseline", &reader, json!({})).await);
    f.queue("live.pull", frames());
    redacted(&call(&peer, 15, "live.pull", &reader, pull("2")).await);
    denied(
        &call(&peer, 16, "live.pull", &reader, pull("2")).await,
        "stale_cursor",
    );
    f.queue(
        "live.pull",
        json!({"rebaseline_required":true,"reason":"ring_overflow"}),
    );
    let gap = call(&peer, 17, "live.pull", &reader, pull("4")).await;
    assert_eq!(gap["result"]["rebaseline_required"], true);
    denied(
        &call(&peer, 18, "live.pull", &reader, pull("4")).await,
        "stale_cursor",
    );

    let mut long = pull("2");
    long["wait_ms"] = json!(1000);
    f.queue("live.pull", frames());
    let reset = async {
        tokio::time::timeout(Duration::from_secs(10), f.waiting.notified())
            .await
            .unwrap();
        f.queue(
            "sync.pull",
            json!({"resync_required":true,"reason":"history_reverted","head":"unknown"}),
        );
        let reset = call(
            &peer,
            20,
            "sync.pull",
            &writer,
            json!({"view_id":view,"after":"3"}),
        )
        .await;
        f.resume.notify_one();
        reset
    };
    let (late, reset) = tokio::join!(call(&peer, 19, "live.pull", &writer, long), reset);
    denied(&late, "stale_cursor");
    assert_eq!(reset["result"]["resync_required"], true);
    assert_ne!(reset["result"]["view_id"], view);
    denied(
        &call(&peer, 21, "live.pull", &writer, pull("2")).await,
        "stale_cursor",
    );
    let stale = call(
        &peer,
        22,
        "history.page",
        &writer,
        json!({"view_id":view,"before":"2","through":"3"}),
    )
    .await;
    assert_eq!(stale["result"]["view_id"], reset["result"]["view_id"]);
    assert_eq!(stale["result"]["resync_required"], true);
    assert!(stale["result"].get("records").is_none());
    h.close().await;
}

#[tokio::test]
async fn bad_connector_data_does_not_advance_cursors_or_reset_the_journal() {
    let h = Harness::start().await;
    let peer = h.current().await;
    let (t, view) = bind(&peer, 1, "continue").await;
    let f = &h.fixture;
    for key in ["session_id", "binding_id", "view_id"] {
        let mut foreign = row(1);
        foreign[key] = json!("another");
        f.queue(
            "history.page",
            json!({"records":[foreign],"has_more":false,"checkpoint":"bad"}),
        );
        denied(
            &call(&peer, 2, "history.page", &t, json!({})).await,
            "adaptation_incomplete",
        );
    }
    for bad in [
        json!({"resync_required":true,"reason":"external_append","head":"x","records":[]}),
        json!({"resync_required":true,"reason":"cursor_expired","head":null}),
        json!({"resync_required":false,"reason":"cursor_expired","head":"x"}),
        json!({"resync_required":true,"reason":"wrong","head":"x"}),
        json!({"records":[row(1)],"has_more":false,"checkpoint":{"window_revision":4,
            "first":"2","head":"1","extent":"1","source":"a".repeat(64)}}),
    ] {
        f.queue("history.page", bad);
        denied(
            &call(&peer, 3, "history.page", &t, json!({})).await,
            "adaptation_incomplete",
        );
    }
    let journal = Journal::open(&h.tmp.path().join("sessions.db")).unwrap();
    let b = journal
        .binding(
            &h.client.attach().addr().id.to_string(),
            t["session_id"].as_str().unwrap(),
        )
        .unwrap();
    assert_eq!(b.view, view);
    assert_eq!(journal.tail(&b).unwrap(), 0);
    assert!(journal.checkpoint(&b).unwrap().is_null());
    f.queue(
        "history.page",
        json!({"records":[row(2)],"has_more":true,"checkpoint":{
        "window_revision":4,"first":"2","head":"2","extent":"2","source":"a".repeat(64)}}),
    );
    let first = call(&peer, 4, "history.page", &t, json!({"limit":1})).await;
    assert_eq!(first["result"]["next"], "2", "{first}");
    f.queue(
        "history.page",
        json!({"records":[row(1)],"has_more":false,"checkpoint":{
        "window_revision":4,"first":"1","head":"2","extent":"2","source":"a".repeat(64)}}),
    );
    let second = call(
        &peer,
        5,
        "history.page",
        &t,
        json!({"view_id":view,"before":"2","through":"2"}),
    )
    .await;
    assert_eq!(second["result"]["records"][0]["cursor"], "1");
    assert!(second["result"].get("checkpoint").is_none());
    let mut invalid = baseline();
    invalid["epoch"] = Value::Null;
    f.queue("live.baseline", invalid);
    denied(
        &call(&peer, 6, "live.baseline", &t, json!({})).await,
        "adaptation_incomplete",
    );
    f.queue("live.baseline", baseline());
    let base = call(&peer, 7, "live.baseline", &t, json!({})).await;
    assert_eq!(base["result"]["after"], "2", "{base}");
    for ptr in [
        "/epoch",
        "/frames/0/epoch",
        "/frames/0/turn_id",
        "/frames/0/attempt_id",
        "/frames/0/index",
        "/frames/0/through_index",
        "/next",
    ] {
        let mut bad = frames();
        *bad.pointer_mut(ptr).unwrap() = json!("1");
        f.queue("live.pull", bad);
        denied(
            &call(&peer, 8, "live.pull", &t, pull("2")).await,
            "adaptation_incomplete",
        );
    }
    let mut mixed = frames();
    mixed["rebaseline_required"] = json!(true);
    f.queue("live.pull", mixed);
    denied(
        &call(&peer, 9, "live.pull", &t, pull("2")).await,
        "adaptation_incomplete",
    );
    f.queue("live.pull", frames());
    assert_eq!(
        call(&peer, 10, "live.pull", &t, pull("2")).await["result"]["next"],
        "4"
    );
    f.queue("live.baseline", baseline());
    denied(
        &call(&peer, 11, "live.baseline", &t, json!({})).await,
        "stale_cursor",
    );
    let mut switched = baseline();
    switched["turn_id"] = json!("other");
    f.queue("live.baseline", switched);
    denied(
        &call(&peer, 12, "live.baseline", &t, json!({})).await,
        "adaptation_incomplete",
    );
    f.queue(
        "live.pull",
        json!({"epoch":"epoch","frames":[],"next":"4","has_more":false}),
    );
    assert_eq!(
        call(&peer, 13, "live.pull", &t, pull("4")).await["result"]["next"],
        "4"
    );
    let reconnected = h.current().await;
    denied(
        &call(&reconnected, 14, "live.pull", &t, pull("4")).await,
        "stale_cursor",
    );
    h.close().await;
}

#[tokio::test]
async fn revocation_during_a_live_wait_withholds_the_reply_and_future_reads() {
    let h = Harness::start().await;
    let peer = h.current().await;
    let (t, _) = bind(&peer, 1, "continue").await;
    let f = &h.fixture;
    f.queue("live.baseline", baseline());
    assert_eq!(
        call(&peer, 2, "live.baseline", &t, json!({})).await["result"]["active"],
        true
    );
    f.queue("live.pull", frames());
    let revoke = async {
        tokio::time::timeout(Duration::from_secs(10), f.waiting.notified())
            .await
            .unwrap();
        h.server
            .revoke_member(h.client.attach().addr().id)
            .await
            .unwrap();
        f.resume.notify_one();
    };
    let (late, ()) = tokio::join!(
        call(
            &peer,
            3,
            "live.pull",
            &t,
            json!({"after":"2","epoch":"epoch","wait_ms":1000})
        ),
        revoke
    );
    denied(&late, "revoked");
    denied(
        &call(&peer, 4, "history.page", &t, json!({})).await,
        "revoked",
    );
    h.close().await;
}
