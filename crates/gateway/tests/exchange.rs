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
    .unwrap();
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
