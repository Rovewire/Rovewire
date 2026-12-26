#![cfg(feature = "node-core")]

use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use rovewire_core::authority::Authority;
use rovewire_gateway::{
    CoreConfig, DirectMode, EndpointId, Gateway, GatewayConfig, HelloOffer, HostRuntime,
    PiHostConfiguration, RelayMode, SecretKey,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const DEADLINE: Duration = Duration::from_secs(20);

#[path = "fixtures/media.rs"]
mod media;

fn client_config(key: SecretKey, server: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [server].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
        deadline: DEADLINE,
    }
}

fn free_address() -> SocketAddr {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.local_addr().unwrap()
}

fn fake_adapter_executable() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake-pi-adapter"))
}

fn prepare_dir(dir: &TempDir) {
    for name in ["workspace", "data", "agent", "sessions", "fake-state"] {
        std::fs::create_dir_all(dir.path().join(name)).unwrap();
    }
    std::fs::write(dir.path().join("token"), "a".repeat(64)).unwrap();
}

fn spawn_fake(dir: &TempDir, scenario: &str) -> (Child, SocketAddr) {
    let address = free_address();
    let mut command = Command::new(fake_adapter_executable());
    command
        .env("ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS", address.to_string())
        .env(
            "ROVEWIRE_FAKE_PI_ADAPTER_TOKEN_FILE",
            dir.path().join("token"),
        )
        .env("ROVEWIRE_FAKE_PI_ADAPTER_SCENARIO", scenario)
        .env("ROVEWIRE_FAKE_PI_ADAPTER_INSTANCE_ID", "pi-default")
        .env(
            "ROVEWIRE_FAKE_PI_ADAPTER_STATE_DIR",
            dir.path().join("fake-state"),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let child = command.spawn().unwrap();
    (child, address)
}

async fn wait_reachable(address: SocketAddr, duration: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + duration;
    while tokio::time::Instant::now() < deadline {
        if matches!(
            timeout(
                Duration::from_millis(200),
                tokio::net::TcpStream::connect(address)
            )
            .await,
            Ok(Ok(_))
        ) {
            return true;
        }
        sleep(Duration::from_millis(25)).await;
    }
    false
}

fn path(dir: &TempDir, name: &str) -> String {
    dir.path().join(name).to_string_lossy().into_owned()
}

fn gateway_value(
    dir: &TempDir,
    peer: EndpointId,
    address: Option<SocketAddr>,
    grants: (&[EndpointId], &[EndpointId], &[EndpointId]),
    enabled: bool,
) -> Value {
    let mut value = json!({
        "bind_addr": "127.0.0.1:0",
        "allowed_peers": [peer],
        "database": path(dir, "core.sqlite"),
        "workspaces": [{"id": "ws", "root": path(dir, "workspace"), "peers": [peer]}],
    });
    if let Some(address) = address {
        value["pi_host"] = json!({
            "enabled": enabled,
            "instance_id": "pi-default",
            "mode": "attach",
            "address": address,
            "token_file": path(dir, "token"),
            "data_dir": path(dir, "data"),
            "agent_dir": path(dir, "agent"),
            "session_dir": path(dir, "sessions"),
            "workspaces": {
                "ws": {
                    "root": path(dir, "workspace"),
                    "title": "Demo workspace",
                    "read_peers": grants.0,
                    "continue_peers": grants.1,
                    "create_peers": grants.2
                }
            }
        });
    }
    value
}

fn fake_ops(dir: &TempDir) -> Value {
    std::fs::read(dir.path().join("fake-state").join("fake-state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

fn fake_op_count(dir: &TempDir, op: &str) -> u64 {
    fake_ops(dir)[op].as_u64().unwrap_or(0)
}

async fn stop_adapter(mut adapter: Child) {
    let _ = adapter.start_kill();
    let _ = timeout(Duration::from_secs(5), adapter.wait()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_start_recovers_core_receipt_after_interrupted_journal_finish() {
    interrupted_start(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_attached_start_recovers_without_reupload_or_redispatch() {
    interrupted_start(true).await;
}

async fn start_r3_pair(
    dir: &TempDir,
    address: SocketAddr,
    key: &SecretKey,
    server_key: &SecretKey,
) -> (
    Gateway,
    Gateway,
    rovewire_gateway::Peer,
    rovewire_gateway::Peer,
) {
    let peer_id = key.public();
    let peer_name = peer_id.to_string();
    let journal_path = dir.path().join("r3.sqlite");
    let grants = [peer_id];
    let config = gateway_value(dir, peer_id, Some(address), (&grants, &grants, &[]), true);
    let pi: PiHostConfiguration = serde_json::from_value(config["pi_host"].clone()).unwrap();
    let runtime = HostRuntime::new(Arc::new(pi.activate(dir.path()).unwrap().unwrap())).unwrap();
    let mut authority = Authority::default();
    authority.add_member(&peer_name);
    authority.add_workspace("ws", dir.path().join("workspace"));
    authority.grant_workspace(&peer_name, "ws");
    let server = Gateway::bind_with_core(
        client_config(server_key.clone(), peer_id),
        CoreConfig {
            database: path(dir, "core.sqlite"),
            authority,
            executor: Some(runtime.executor()),
        },
    )
    .await
    .unwrap()
    .with_host_session(runtime)
    .await
    .unwrap()
    .with_r3(&journal_path)
    .unwrap();
    let client = Gateway::bind(client_config(key.clone(), server_key.public()))
        .await
        .unwrap();
    let (cli, srv) = (client.attach(), server.attach());
    let (p, q) = tokio::join!(
        cli.dial_with_offer(srv.addr(), HelloOffer::with_r3()),
        srv.accept()
    );
    (server, client, p.unwrap(), q.unwrap())
}

fn r3_exchange(
    n: u32,
    op: &str,
    target: Value,
    body: Value,
) -> rovewire_protocol::exchange::Exchange {
    let mut target = target;
    if op == "session.bind" {
        target["workspace_id"] = json!("ws")
    }
    let mut request = json!({
        "revision":3, "request_id":format!("16727ac3-1e59-4e99-844b-{n:012}"),
        "op":op, "target":target, "body":body
    });
    if op == "session.bind" || op.starts_with("resource.") || op == "message.submit" {
        request["if_match"] = json!({"profile_epoch":"p"})
    }
    if op == "message.submit" {
        request["if_match"]["head"] = json!("0")
    }
    serde_json::from_value(request).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_pi_checks_all_media_before_materializing_or_starting_a_turn() {
    use rovewire_core::exchange::Journal;

    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "media");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let owner = key.public().to_string();
    let (server, client, peer, _remote) =
        start_r3_pair(&dir, address, &key, &SecretKey::generate()).await;
    let host = json!({"host_ref":"pi-rovewire:0a71f1e1a8957b3bb6f53521"});
    let list = r3_exchange(1, "catalog.list", host.clone(), json!({}));
    let catalog = peer.exchange(list).await.unwrap().unwrap();
    let handle = &catalog["result"]["sessions"][0]["native_handle"];
    let open = r3_exchange(
        2,
        "session.bind",
        host,
        json!({"mode":"continue","native_handle":handle}),
    );
    let opened = peer.exchange(open).await.unwrap().unwrap();
    let bound = &opened["result"];
    let target = json!({"session_id":bound["session_id"],"binding_id":bound["binding_id"]});
    let mut journal = Journal::open(&dir.path().join("r3.sqlite")).unwrap();
    let binding = journal
        .binding(&owner, bound["session_id"].as_str().unwrap())
        .unwrap();
    let mut upload = |data: &[u8]| media::stage(&mut journal, &owner, &binding, data);
    let large = upload(&media::png((16 * 1024 * 1024 - 32770) / 3));
    let exact = upload(&media::png(32770));
    let over = upload(&media::png(32771));
    let oversized = upload(&media::png(6 * 1024 * 1024 + 1));
    let corrupt = upload(b"invalid");
    let submit = |n, ids: &[&str]| {
        let mut content = vec![json!({"type":"text","id":"prompt","text":"inspect"})];
        for (i, id) in ids.iter().enumerate() {
            content.push(json!({"type":"image","id":format!("image-{i}"),"resource_id":id}));
        }
        r3_exchange(
            n,
            "message.submit",
            target.clone(),
            json!({"mode":"start","client_message_id":"media","content":content}),
        )
    };
    let reject = async |request: rovewire_protocol::exchange::Exchange, code: &str| {
        let id = request.request_id.clone();
        let failure = peer.exchange(request).await.unwrap().unwrap_err();
        assert_eq!(failure["code"], code);
        assert_eq!(failure["effect"], "none");
        assert!(journal.lookup(&owner, &id).unwrap().is_none());
    };
    reject(r3_exchange(3, "resource.begin", target.clone(), json!({
        "kind":"image", "media_type":"image/png", "bytes":(6 * 1024 * 1024 + 1).to_string(), "sha256":"a".repeat(64)
    })), "payload_too_large").await;
    let mut steer = submit(4, &[&exact]);
    steer.body["mode"] = json!("steer");
    steer.if_match["turn_id"] = json!("turn");
    steer.if_match["attempt_id"] = json!("attempt");
    reject(steer, "unsupported_semantics").await;
    reject(submit(5, &[&oversized]), "payload_too_large").await;
    reject(submit(6, &[&exact, &corrupt]), "invalid_request").await;
    reject(submit(7, &[exact.as_str(); 9]), "payload_too_large").await;
    reject(
        submit(8, &[&large, &large, &large, &over]),
        "payload_too_large",
    )
    .await;
    let files = dir.path().join("data/turn-attachments");
    assert!(!files.exists());
    for operation in ["host_exchange", "submit", "submit_attached"] {
        assert_eq!(fake_op_count(&dir, operation), 0);
    }
    let accepted = submit(8, &[&large, &large, &large, &exact]);
    let reply = peer.exchange(accepted.clone()).await.unwrap().unwrap();
    assert_eq!(reply["result"]["receipt"]["state"], "accepted");
    assert_eq!(peer.exchange(accepted).await.unwrap().unwrap(), reply);
    assert_eq!(files.read_dir().unwrap().count(), 2);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
    assert_eq!(
        fake_op_count(&dir, "submit") + fake_op_count(&dir, "submit_attached"),
        1
    );
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stalled_pi_open_neither_blocks_discovery_nor_overrides_revocation() {
    use tokio::io::AsyncWriteExt;
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let gate = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let scenario = format!("hold-open:{}", gate.local_addr().unwrap().port());
    let (adapter, address) = spawn_fake(&dir, &scenario);
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let (server, client, peer, _remote) =
        start_r3_pair(&dir, address, &key, &SecretKey::generate()).await;
    let host = json!({"host_ref":"pi-rovewire:0a71f1e1a8957b3bb6f53521"});
    let catalog = peer
        .exchange(r3_exchange(1, "catalog.list", host.clone(), json!({})))
        .await
        .unwrap()
        .unwrap();
    let handle = &catalog["result"]["sessions"][0]["native_handle"];
    let bind = r3_exchange(
        2,
        "session.bind",
        host,
        json!({"mode":"continue","native_handle":handle}),
    );
    let (bound, ()) = tokio::join!(peer.exchange(bind), async {
        let (mut release, _) = timeout(DEADLINE, gate.accept()).await.unwrap().unwrap();
        // A different host must not have to wait for Pi to return its history.
        let check = r3_exchange(
            3,
            "host.describe",
            json!({}),
            json!({"host_refs":["other:local"]}),
        );
        let catalog = timeout(Duration::from_secs(5), peer.exchange(check))
            .await
            .expect("discovery blocked by Pi open")
            .unwrap()
            .unwrap();
        assert_eq!(catalog["result"]["hosts"], json!([]));
        timeout(Duration::from_secs(5), server.revoke_member(key.public()))
            .await
            .expect("revocation blocked by Pi open")
            .unwrap();
        release.write_all(&[1]).await.unwrap();
    });
    assert_eq!(bound.unwrap().unwrap_err()["code"], "revoked");
    assert_eq!(fake_op_count(&dir, "open"), 1);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_pi_bind_resolves_each_handle_once_and_replays_without_opening_again() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let (server, client, peer, _remote) =
        start_r3_pair(&dir, address, &key, &SecretKey::generate()).await;
    let host = json!({"host_ref":"pi-rovewire:0a71f1e1a8957b3bb6f53521"});
    let list = r3_exchange(1, "catalog.list", host.clone(), json!({}));
    let catalog = peer.exchange(list).await.unwrap().unwrap();
    let handle = &catalog["result"]["sessions"][0]["native_handle"];
    let bind = |n| {
        r3_exchange(
            n,
            "session.bind",
            host.clone(),
            json!({"mode":"continue","native_handle":handle}),
        )
    };
    let first = peer.exchange(bind(2)).await.unwrap().unwrap();
    assert!(first["result"]["session_id"].is_string());
    assert_eq!(peer.exchange(bind(2)).await.unwrap().unwrap(), first);
    let second = peer.exchange(bind(3)).await.unwrap().unwrap();
    for key in ["session_id", "binding_id", "view_id"] {
        assert_eq!(first["result"][key], second["result"][key]);
    }
    assert_eq!(fake_op_count(&dir, "open"), 2);
    assert_eq!(
        fake_op_count(&dir, "catalog"),
        3,
        "one list and one fresh lookup per bind"
    );

    server.revoke_member(key.public()).await.unwrap();
    assert_eq!(
        peer.exchange(bind(4)).await.unwrap().unwrap_err()["code"],
        "revoked"
    );
    assert_eq!(fake_op_count(&dir, "open"), 2);
    assert_eq!(fake_op_count(&dir, "catalog"), 3);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_pi_bind_rejects_a_changed_session_before_publishing_a_binding() {
    for (scenario, error, opens) in [
        ("foreign-catalog", "not_found", 0),
        ("moved-workspace", "grant_denied", 1),
        ("moved-session", "grant_denied", 1),
    ] {
        let dir = TempDir::new().unwrap();
        prepare_dir(&dir);
        let (adapter, address) = spawn_fake(&dir, scenario);
        assert!(wait_reachable(address, Duration::from_secs(5)).await);
        let (server, client, peer, _remote) = start_r3_pair(
            &dir,
            address,
            &SecretKey::generate(),
            &SecretKey::generate(),
        )
        .await;
        let host = json!({"host_ref":"pi-rovewire:0a71f1e1a8957b3bb6f53521"});
        let list = r3_exchange(1, "catalog.list", host.clone(), json!({}));
        let catalog = peer.exchange(list).await.unwrap().unwrap();
        let handle = &catalog["result"]["sessions"][0]["native_handle"];
        let bind = r3_exchange(
            2,
            "session.bind",
            host,
            json!({"mode":"read","native_handle":handle}),
        );
        assert_eq!(
            peer.exchange(bind).await.unwrap().unwrap_err()["code"],
            error,
            "{scenario}"
        );
        assert_eq!(fake_op_count(&dir, "open"), opens, "{scenario}");
        client.dispose().await.unwrap();
        server.dispose().await.unwrap();
        stop_adapter(adapter).await;
    }
}

async fn interrupted_start(attached: bool) {
    use rovewire_core::{
        canonical::sha256_hex,
        exchange::Journal,
        sqlite::{Connection, SqlValue},
    };

    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let peer_name = peer_id.to_string();
    let server_key = SecretKey::generate();
    let journal_path = dir.path().join("r3.sqlite");
    let start = || start_r3_pair(&dir, address, &key, &server_key);
    let (server, client, peer, remote) = start().await;
    let exchange = r3_exchange;
    let host = json!({"host_ref":"pi-rovewire:0a71f1e1a8957b3bb6f53521"});
    let catalog = peer
        .exchange(exchange(1, "catalog.list", host.clone(), json!({})))
        .await
        .unwrap()
        .unwrap();
    let handle = &catalog["result"]["sessions"][0]["native_handle"];
    let opened = peer
        .exchange(exchange(
            2,
            "session.bind",
            host,
            json!({"mode":"continue","native_handle":handle}),
        ))
        .await
        .unwrap()
        .unwrap();
    let b = &opened["result"];
    let target = json!({"session_id":b["session_id"],"binding_id":b["binding_id"]});
    let mut content = vec![json!({"type":"text","id":"p","text":"hello"})];
    if attached {
        let upload = async |n, op: &str, body| {
            peer.exchange(exchange(n, op, target.clone(), body))
                .await
                .unwrap()
                .unwrap()["result"]
                .clone()
        };
        let hash = sha256_hex(b"abc");
        let resource = upload(
            6,
            "resource.begin",
            json!({
                "kind":"file", "media_type":"application/octet-stream", "bytes":"3",
                "name":"test.bin", "sha256":hash
            }),
        )
        .await;
        let id = &resource["upload_id"];
        upload(
            7,
            "resource.write",
            json!({
                "upload_id":id,"offset":"0","data":"YWJj","chunk_sha256":hash
            }),
        )
        .await;
        upload(8, "resource.finish", json!({"upload_id":id})).await;
        content.push(json!({"type":"file","id":"file","resource_id":id}));
    }
    let count = || fake_op_count(&dir, "submit") + fake_op_count(&dir, "submit_attached");
    let submit = |n| {
        exchange(
            n,
            "message.submit",
            target.clone(),
            json!({"mode":"start","client_message_id":"original","content":content}),
        )
    };
    let request = submit(3);
    // Fail only the final journal write. Core must still admit and execute.
    let sql = Connection::open(journal_path.to_str().unwrap()).unwrap();
    sql.execute_batch(
        "CREATE TRIGGER fail_finish BEFORE UPDATE OF reply ON ledger
        BEGIN SELECT RAISE(ABORT, 'interrupted finish'); END;",
    )
    .unwrap();
    let err = peer.exchange(request.clone()).await.unwrap().unwrap_err();
    assert_eq!(err["code"], "outcome_unknown");
    sql.execute_batch("DROP TRIGGER fail_finish").unwrap();
    let task = timeout(DEADLINE, async {
        loop {
            let v = peer
                .exchange(exchange(
                    99,
                    "request.lookup",
                    json!({}),
                    json!({"original_request_id":request.request_id}),
                ))
                .await
                .unwrap()
                .unwrap();
            if v["result"]["receipt"]["state"] == "accepted" {
                break v["result"]["receipt"]["entity_id"].clone();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    drop((peer, remote));
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
    assert_eq!(count(), 1);

    // Same durable state as a crash just after begin, before Core saw it.
    let j = Journal::open(&journal_path).unwrap();
    let (original_digest, route, reply) =
        j.lookup(&peer_name, &request.request_id).unwrap().unwrap();
    assert!(reply.is_none());
    let pending = submit(4);
    let digest = sha256_hex(&serde_json::to_vec(&serde_json::to_value(&pending).unwrap()).unwrap());
    j.begin(&peer_name, &pending.request_id, &digest, &route)
        .unwrap();
    drop(j);
    // Recovery must use the durable receipt, not resolve old attachments.
    sql.execute_batch("DELETE FROM payloads; DELETE FROM blobs;")
        .unwrap();

    let (server, client, peer, _remote) = start().await;
    let lookup = |id: &str| {
        exchange(
            5,
            "request.lookup",
            json!({}),
            json!({"original_request_id":id}),
        )
    };
    let recovered = peer
        .exchange(lookup(&request.request_id))
        .await
        .unwrap()
        .unwrap();
    let receipt = &recovered["result"]["receipt"];
    assert_eq!(receipt["entity_id"], task);
    assert!(receipt["attempt_id"].is_string());
    assert_eq!(receipt["state"], "accepted");
    assert_eq!(receipt["client_message_id"], "original");
    assert_eq!(receipt["receipt_id"], request.request_id);
    assert_eq!(recovered["result"]["result"]["receipt"], *receipt);
    assert_eq!(
        peer.exchange(request.clone()).await.unwrap().unwrap()["result"]["receipt"],
        *receipt
    );
    let mut changed = request.clone();
    changed.body["client_message_id"] = json!("other");
    assert_eq!(
        peer.exchange(changed).await.unwrap().unwrap_err()["code"],
        "conflict"
    );

    let unknown = |id: &str| json!({"found":true,"receipt":{"receipt_id":id,"state":"outcome_unknown","effect":"unknown"}});
    assert_eq!(
        peer.exchange(lookup(&pending.request_id))
            .await
            .unwrap()
            .unwrap()["result"],
        unknown(&pending.request_id)
    );
    assert_eq!(
        peer.exchange(pending).await.unwrap().unwrap_err()["code"],
        "outcome_unknown"
    );
    // Neither a different digest nor missing legacy provenance may
    // claim the task, even with its exact key and binding.
    for edit in [
        "UPDATE ledger SET digest=lower(hex(zeroblob(32))) WHERE reply IS NULL",
        "UPDATE ledger SET route=json_remove(route, '$.start_client_message_id') WHERE reply IS NULL",
    ] {
        sql.execute_batch(edit).unwrap();
        assert_eq!(
            peer.exchange(lookup(&request.request_id))
                .await
                .unwrap()
                .unwrap()["result"],
            unknown(&request.request_id)
        );
        sql.run(
            "UPDATE ledger SET digest=?, route=? WHERE peer=? AND id=?",
            &[
                SqlValue::text(&original_digest),
                SqlValue::text(route.to_string()),
                SqlValue::text(&peer_name),
                SqlValue::text(&request.request_id),
            ],
        )
        .unwrap();
    }
    server.revoke_member(peer_id).await.unwrap();
    assert_eq!(
        peer.exchange(lookup(&request.request_id))
            .await
            .unwrap()
            .unwrap_err()["code"],
        "revoked"
    );
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
    assert_eq!(count(), 1);
    stop_adapter(adapter).await;
}
