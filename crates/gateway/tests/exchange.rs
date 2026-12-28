use rovewire_gateway::{
    DirectMode, DshHost, EndpointId, Gateway, GatewayConfig, HelloOffer, RelayMode, SecretKey,
};
use rovewire_protocol::exchange::Exchange;
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn config(key: SecretKey, peer: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [peer].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind("127.0.0.1:0".parse().unwrap()),
        deadline: Duration::from_secs(10),
    }
}

#[path = "fixtures/media.rs"]
mod media;
#[path = "fixtures/profile.rs"]
mod profile;
fn exchange(n: u32, op: &str, target: Value, body: Value) -> Exchange {
    let mut target = target;
    if op == "session.bind" {
        target["workspace_id"] = json!("w")
    }
    let mut data = json!({"revision":3,"op":op,"request_id":format!("16727ac3-1e59-4e99-844b-{n:012}"),"target":target,"body":body});
    if op == "session.bind" {
        data["if_match"] = json!({"profile_epoch":"p"})
    }
    if op == "message.submit" {
        data["if_match"] = json!({"profile_epoch":"p","head":"0","queue_revision":"q"})
    }
    serde_json::from_value(data).unwrap()
}

#[tokio::test]
async fn r3_on_paired_link_scopes_bindings_and_never_replays_admission() {
    let a = SecretKey::generate();
    let b = SecretKey::generate();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bridge = DshHost::new(
        listener.local_addr().unwrap(),
        "a".repeat(64),
        HashMap::new(),
    )
    .unwrap()
    .scoped(HashMap::from([("w".into(), vec![b.public()])]));
    let id = b.public().to_string();
    let task = tokio::spawn(async move {
        let mut calls = 0;
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let n = socket.read_u32().await.unwrap();
            let mut buf = vec![0; n as usize];
            socket.read_exact(&mut buf).await.unwrap();
            let frame: Value = serde_json::from_slice(&buf).unwrap();
            assert_eq!(frame["peer"], id);
            let req = &frame["command"];
            let response = match req["op"].as_str().unwrap() {
                "hello" => {
                    json!({"revision":3,"capability":"host_session_v1_r3","method":"host_exchange"})
                }
                "host_exchange" => {
                    let x = &req["exchange"];
                    let entry = json!({"native_handle":"opaque","workspace_id":"w","title":"test","read_only":false,"occupancy":"detached_idle","state":"idle","pending_interactions_summary":{"count":0,"blocking":false,"claimable":false,"unclaimed":false,"kinds":[]}});
                    let queued = |id: &Value| json!({"receipt":{"state":"queued","effect":"admitted","receipt_id":id,"client_message_id":"e1"},"queue_revision":"q","queue_id":"q1","placement":"next_turn","persistence":"ephemeral"});
                    let result = match x["op"].as_str().unwrap() {
                        "host.describe" => {
                            json!({"hosts":[profile::profile("dsh:local","queue")],"failures":[]})
                        }
                        "catalog.list" => {
                            json!({"workspaces":[{"workspace_id":"w","label":"workspace"}],"sessions":[entry],"has_more":false})
                        }
                        "session.bind" => {
                            json!({"receipt":{"state":"completed","effect":"applied","receipt_id":x["request_id"]},"session_id":"private","binding_id":"native-private","session":entry,"mode":x["body"]["mode"],"manifest":profile::profile("dsh:local","queue"),"head":"0","view_id":"v","persisted":true})
                        }
                        "message.submit" => {
                            calls += 1;
                            assert_eq!(x["route"]["session"], "native-private");
                            assert_eq!(x["body"]["mode"], "queue");
                            assert_eq!(x["body"]["content"][0]["text"], "hello");
                            assert_eq!(
                                x["body"]["client_message_id"],
                                if calls == 1 { "e1" } else { "bad-echo" }
                            );
                            assert!(calls <= 2);
                            queued(&x["request_id"])
                        }
                        "request.lookup" => {
                            assert_eq!(x["route"]["digest"].as_str().unwrap().len(), 64);
                            if calls == 1 {
                                json!({"found":true,"result":queued(&x["body"]["original_request_id"])})
                            } else {
                                json!({"found":false})
                            }
                        }
                        "history.page" => {
                            assert_eq!(x["route"]["native_window"], 4);
                            let pos = if x["body"]["before"] == "2005480" {
                                "2005479"
                            } else {
                                "2005480"
                            };
                            json!({"checkpoint":{"window_revision":4,"head":"2005480","extent":"3000000","first":pos,"source":"f".repeat(64)},
                            "records":[{"key":pos,"kind":"message.committed","entity_id":"m","payload":{"message_id":"m","role":"assistant","blocks":[]}}],"has_more":true})
                        }
                        "sync.snapshot" | "sync.pull" => {
                            json!({"checkpoint":"first","records":[{"key":"k","kind":"message.committed","entity_id":"m","payload":{"message_id":"m","role":"assistant","blocks":[]}}],"has_more":false})
                        }
                        _ => panic!(),
                    };
                    json!({"revision":3,"op":x["op"],"request_id":x["request_id"],"result":result})
                }
                _ => panic!(),
            };
            let bytes = serde_json::to_vec(&json!({"status":"ok","body":response})).unwrap();
            socket.write_u32(bytes.len() as u32).await.unwrap();
            socket.write_all(&bytes).await.unwrap();
        }
    });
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
    let peer = p.unwrap();
    let _remote = q.unwrap();
    assert!(
        peer.capabilities()
            .iter()
            .any(|s| s == "host_session_v1_r3")
    );
    let request = |n, op: &str, t, b| peer.exchange(exchange(n, op, t, b));
    let cat = request(
        1,
        "catalog.list",
        json!({"host_ref":"dsh:local"}),
        json!({}),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!cat.to_string().contains("private"));
    let handle = &cat["result"]["sessions"][0]["native_handle"];
    let open = request(
        2,
        "session.bind",
        json!({"host_ref":"dsh:local"}),
        json!({"mode":"continue","native_handle":handle}),
    )
    .await
    .unwrap()
    .unwrap();
    let lookup = request(
        100,
        "request.lookup",
        json!({}),
        json!({"original_request_id":open["request_id"]}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(lookup["result"]["result"], open["result"]);
    let again = request(
        9,
        "session.bind",
        json!({"host_ref":"dsh:local"}),
        json!({"mode":"continue","native_handle":handle}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(again["result"]["binding_id"], open["result"]["binding_id"]);
    let binding = &open["result"];
    let t = json!({"binding_id":binding["binding_id"],"session_id":binding["session_id"]});
    let body = json!({"mode":"queue","client_message_id":"e1","content":[{"id":"1","type":"text","text":"hello"}]});
    let sql = rovewire_core::sqlite::Connection::open(tmp.path().join("r3.db").to_str().unwrap())
        .unwrap();
    sql.execute_batch("CREATE TRIGGER fail_finish BEFORE UPDATE OF reply ON ledger BEGIN SELECT RAISE(ABORT,'fault'); END;").unwrap();
    assert_eq!(
        request(3, "message.submit", t.clone(), body.clone())
            .await
            .unwrap()
            .unwrap_err()["code"],
        "outcome_unknown"
    );
    sql.execute_batch("DROP TRIGGER fail_finish").unwrap();
    let result = request(3, "message.submit", t.clone(), body.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["result"]["receipt"]["state"], "queued");
    assert_eq!(
        request(3, "message.submit", t.clone(), body.clone())
            .await
            .unwrap()
            .unwrap(),
        result
    );
    let mut changed = body.clone();
    changed["client_message_id"] = json!("changed");
    assert_eq!(
        request(3, "message.submit", t.clone(), changed)
            .await
            .unwrap()
            .unwrap_err()["code"],
        "conflict"
    );
    let mut mismatch = body.clone();
    mismatch["client_message_id"] = json!("bad-echo");
    for _ in 0..2 {
        let error = request(8, "message.submit", t.clone(), mismatch.clone())
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error["code"], "outcome_unknown");
        assert_eq!(error["effect"], "unknown");
    }
    let snap = request(4, "sync.snapshot", t.clone(), json!({}))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap["result"]["snapshot_cursor"], "1");
    let tail = request(
        5,
        "sync.pull",
        t.clone(),
        json!({"view_id":snap["result"]["view_id"],"after":"1"}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(tail["result"]["events"], json!([]));
    let read = request(
        6,
        "session.bind",
        json!({"host_ref":"dsh:local"}),
        json!({"mode":"read","native_handle":handle}),
    )
    .await
    .unwrap()
    .unwrap();
    let r = &read["result"];
    let target = json!({"binding_id":r["binding_id"],"session_id":r["session_id"]});
    let page = request(101, "history.page", target.clone(), json!({"limit":1}))
        .await
        .unwrap()
        .unwrap();
    let first = &page["result"];
    assert_eq!(first["next"], "2005480");
    assert!(first.get("checkpoint").is_none());
    let before = request(
        102,
        "history.page",
        target,
        json!({"limit":1,"view_id":first["view_id"],"through":first["cut"],"before":first["next"]}),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(before["result"]["records"][0]["cursor"], "2005479");
    assert_eq!(
        request(
            7,
            "message.submit",
            json!({"binding_id":r["binding_id"],"session_id":r["session_id"]}),
            body
        )
        .await
        .unwrap()
        .unwrap_err()["code"],
        "grant_denied"
    );
    task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_framed_media_obeys_limits_and_replays_without_redispatch() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use rovewire_core::exchange::{Binding, Journal};
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::sync::Semaphore;

    let a = SecretKey::generate();
    let b = SecretKey::generate();
    let owner = b.public().to_string();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("r3.db");
    let mut journal = Journal::open(&path).unwrap();
    let mut profile = profile::profile("dsh:local", "queue");
    profile["content"] = json!(["text", "image"]);
    profile["operations"]["resource.begin"]["kinds"] = json!(["image"]);
    let mut binding = Binding::new("dsh:local", "w", "native", "local", "adapter", "continue");
    binding.generation = profile["profile_id"].as_str().unwrap().into();
    let binding = journal.bind(&owner, &binding).unwrap();
    let target = json!({"session_id":binding.session, "binding_id":binding.binding});
    let profile = Arc::new(Mutex::new(profile));
    let mut upload = |data: &[u8]| media::stage(&mut journal, &owner, &binding, data);
    const LARGE: usize = 8 * 1024 * 1024 - 16384;
    let large = upload(&media::png(LARGE));
    let exact = upload(&media::png(32768));
    let over = upload(&media::png(32769));
    let corrupt = upload(b"invalid");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bridge = DshHost::new(
        listener.local_addr().unwrap(),
        "a".repeat(64),
        HashMap::new(),
    )
    .unwrap()
    .scoped(HashMap::from([("w".into(), vec![b.public()])]));
    let sent = Arc::new(AtomicUsize::new(0));
    let waiting = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let controller = {
        let signals = (
            sent.clone(),
            waiting.clone(),
            release.clone(),
            profile.clone(),
        );
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let (sent, waiting, release, profile) = signals.clone();
                tokio::spawn(async move {
                    let n = socket.read_u32().await.unwrap() as usize;
                    assert!(n <= 24 * 1024 * 1024);
                    let mut frame = vec![0; n];
                    socket.read_exact(&mut frame).await.unwrap();
                    let request: Value = serde_json::from_slice(&frame).unwrap();
                    let x = &request["command"]["exchange"];
                    let response = if request["command"]["op"] == "hello" {
                        json!({"revision":3,"capability":"host_session_v1_r3","method":"host_exchange"})
                    } else {
                        let result = match x["op"].as_str().unwrap() {
                            "host.describe" => {
                                json!({"hosts":[profile.lock().unwrap().clone()],"failures":[]})
                            }
                            "message.submit" => {
                                sent.fetch_add(1, Ordering::SeqCst);
                                let client = x["body"]["client_message_id"].as_str().unwrap();
                                if client == "budget" {
                                    assert_eq!(x["resources"].as_object().unwrap().len(), 3);
                                    for (id, len) in
                                        [("part-0", LARGE), ("part-1", LARGE), ("part-2", 32768)]
                                    {
                                        let part = &x["resources"][id];
                                        assert_eq!(part["media_type"], "image/png");
                                        assert_eq!(
                                            STANDARD
                                                .decode(part["data"].as_str().unwrap())
                                                .unwrap()
                                                .len(),
                                            len
                                        );
                                    }
                                } else if client.starts_with("hold") {
                                    waiting.add_permits(1);
                                    release.acquire().await.unwrap().forget();
                                }
                                json!({"receipt":{"state":"queued","effect":"admitted","receipt_id":x["request_id"],"client_message_id":client},"queue_revision":"q","queue_id":"q1","placement":"next_turn","persistence":"ephemeral"})
                            }
                            unexpected => panic!("unexpected operation {unexpected}"),
                        };
                        json!({"revision":3,"op":x["op"],"request_id":x["request_id"],"result":result})
                    };
                    let bytes =
                        serde_json::to_vec(&json!({"status":"ok","body":response})).unwrap();
                    socket.write_u32(bytes.len() as u32).await.unwrap();
                    socket.write_all(&bytes).await.unwrap();
                });
            }
        })
    };

    let server = Gateway::bind(config(a.clone(), b.public()))
        .await
        .unwrap()
        .with_dsh_host(bridge)
        .unwrap()
        .with_r3(&path)
        .unwrap();
    let client = Gateway::bind(config(b, a.public())).await.unwrap();
    let (srv, cli) = (server.attach(), client.attach());
    let (p, q) = tokio::join!(
        cli.dial_with_offer(srv.addr(), HelloOffer::with_r3()),
        srv.accept()
    );
    let (peer, _remote) = (p.unwrap(), q.unwrap());
    let submit = |n, client: &str, ids: &[&str]| {
        let mut content = vec![json!({"type":"text","id":"p","text":"check"})];
        for (i, id) in ids.iter().enumerate() {
            content.push(json!({"type":"image","id":format!("part-{i}"),"resource_id":id}));
        }
        exchange(
            n,
            "message.submit",
            target.clone(),
            json!({"mode":"queue","client_message_id":client,"content":content}),
        )
    };
    let reject = async |x: Exchange, code: &str| {
        let id = x.request_id.clone();
        let err = peer.exchange(x).await.unwrap().unwrap_err();
        assert_eq!(err["code"], code);
        assert_eq!(err["effect"], "none");
        assert!(journal.lookup(&owner, &id).unwrap().is_none());
    };
    profile.lock().unwrap()["content"] = json!(["text"]);
    reject(submit(20, "text-only", &[&exact]), "unsupported_semantics").await;
    profile.lock().unwrap()["content"] = json!(["text", "image"]);
    profile.lock().unwrap()["limits"]["transfer_bytes"] = json!(32768);
    reject(submit(21, "narrow", &[&over]), "payload_too_large").await;
    profile.lock().unwrap()["limits"]["transfer_bytes"] = json!(8388608);
    reject(submit(22, "bad", &[&corrupt]), "invalid_request").await;
    reject(
        submit(23, "nine", &[exact.as_str(); 9]),
        "payload_too_large",
    )
    .await;
    reject(
        submit(24, "budget", &[&large, &large, &over]),
        "payload_too_large",
    )
    .await;
    let mut duplicate = submit(25, "duplicate", &[&exact, &over]);
    duplicate.body["content"][2]["id"] = json!("part-0");
    assert_eq!(duplicate.validate(), Err("invalid_request"));
    assert_eq!(sent.load(Ordering::SeqCst), 0);

    let request = submit(24, "budget", &[&large, &large, &exact]);
    let response = peer.exchange(request.clone()).await.unwrap().unwrap();
    assert_eq!(response["result"]["receipt"]["state"], "queued");
    assert_eq!(peer.exchange(request).await.unwrap().unwrap(), response);
    assert_eq!(sent.load(Ordering::SeqCst), 1);

    let third = submit(28, "third", &[exact.as_str(); 8]);
    let (left, right, ()) = tokio::join!(
        peer.exchange(submit(26, "hold-a", &[&exact])),
        peer.exchange(submit(27, "hold-b", &[&over])),
        async {
            tokio::time::timeout(Duration::from_secs(5), waiting.acquire_many(2))
                .await
                .unwrap()
                .unwrap()
                .forget();
            reject(third.clone(), "backpressure").await;
            peer.exchange(submit(29, "plain", &[]))
                .await
                .unwrap()
                .unwrap();
            release.add_permits(2);
        }
    );
    left.unwrap().unwrap();
    right.unwrap().unwrap();
    peer.exchange(third).await.unwrap().unwrap();
    assert_eq!(sent.load(Ordering::SeqCst), 5);
    controller.abort();
}
