#![cfg(feature = "node-core")]

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use iroh::Endpoint;
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh_relay::server::{RelayConfig, Server, ServerConfig};
use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::host::{AttemptContext, CanonicalEvent, Projection};
use rovewire_gateway::{
    ALPN, CoreAction, CoreClient, CoreConfig, CoreResult, DeliveryIngress, DirectMode, EndpointId,
    ErrorCode, Executor, Gateway, GatewayConfig, GatewayHandle, HelloOffer, Lookup, RelayMode,
    SecretKey,
};
use rovewire_protocol::session::AgentTaskState;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PROFILE: &str = r#"{"schema":"roverire.agent-profile.v1","software":"fixture","permissions":{"workspace_write":false,"network":false,"approval_policy":"never"}}"#;
const DEADLINE: Duration = Duration::from_secs(15);

fn config(key: SecretKey, peer: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [peer].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
        deadline: DEADLINE,
    }
}

fn core(peer: EndpointId, executor: Option<Box<dyn Executor>>) -> CoreConfig {
    let peer = peer.to_string();
    let mut authority = Authority::default();
    authority.add_member(&peer);
    authority.add_workspace("test", std::env::current_dir().unwrap());
    authority.grant_workspace(&peer, "test");
    CoreConfig {
        database: ":memory:".into(),
        authority,
        executor,
    }
}

fn create(request_id: &str) -> CoreAction {
    CoreAction::CreateSession {
        request_id: request_id.into(),
        workspace_id: "test".into(),
        profile_json: PROFILE.into(),
    }
}

async fn session(peer: &CoreClient, request_id: &str) -> String {
    let CoreResult::CreateSession(record) = peer.call(create(request_id)).await.unwrap() else {
        panic!("expected Session record");
    };
    record.session_id
}

fn submit(session_id: &str, request_id: &str) -> CoreAction {
    CoreAction::SubmitTurn {
        request_id: request_id.into(),
        session_id: session_id.into(),
        prompt: "fixture input".into(),
    }
}

fn pull(session_id: &str, saved_cursor: u64, max_entries: u32) -> CoreAction {
    CoreAction::EventsAfter {
        session_id: session_id.into(),
        saved_cursor,
        max_entries,
    }
}

fn snapshot_request(session_id: &str, after_cursor: u64, max_entries: u32) -> CoreAction {
    CoreAction::GetSessionSnapshot {
        session_id: session_id.into(),
        after_cursor,
        max_entries,
    }
}

fn ack(session_id: &str, cursor: u64) -> CoreAction {
    CoreAction::AckCursor {
        session_id: session_id.into(),
        cursor,
    }
}

fn lookup(request_id: &str) -> CoreAction {
    CoreAction::Lookup {
        request_id: request_id.into(),
    }
}

async fn peers(
    dialer: &GatewayHandle,
    acceptor: &GatewayHandle,
) -> (rovewire_gateway::Peer, rovewire_gateway::Peer) {
    let (outgoing, incoming) = tokio::join!(
        dialer.dial(acceptor.addr()),
        tokio::time::timeout(DEADLINE, acceptor.accept()),
    );
    (outgoing.unwrap(), incoming.unwrap().unwrap())
}

struct FixtureExecutor {
    invocations: Arc<AtomicUsize>,
    events: usize,
    event_bytes: usize,
}

impl Executor for FixtureExecutor {
    fn execute(
        &mut self,
        _: &AttemptContext,
        delivery: &mut DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError> {
        self.invocations.fetch_add(1, Ordering::Relaxed);
        delivery.detail("fixture/detail", "verified lazy detail")?;
        for _ in 0..self.events {
            delivery.event(Projection::Canonical(CanonicalEvent::Output {
                text: "x".repeat(self.event_bytes),
            }))?;
        }
        Ok(())
    }
}

async fn authenticated_local_core(relay: Option<RelayMode>) {
    let server_key = SecretKey::generate();
    let client_key = SecretKey::generate();
    let mut server_config = config(server_key.clone(), client_key.public());
    let mut client_config = config(client_key.clone(), server_key.public());
    if let Some(mode) = &relay {
        server_config.direct = DirectMode::Disabled;
        client_config.direct = DirectMode::Disabled;
        server_config.relay_mode = mode.clone();
        client_config.relay_mode = mode.clone();
    }
    let invocations = Arc::new(AtomicUsize::new(0));
    let server = Gateway::bind_with_core(
        server_config,
        core(
            client_key.public(),
            Some(Box::new(FixtureExecutor {
                invocations: invocations.clone(),
                events: 1,
                event_bytes: 8,
            })),
        ),
    )
    .await
    .unwrap();
    let client = Gateway::bind_with_core(client_config, core(server_key.public(), None))
        .await
        .unwrap();
    let server_handle = server.attach();
    let client_handle = client.attach();
    if relay.is_some() {
        let (server_online, client_online) =
            tokio::join!(server_handle.online(), client_handle.online());
        server_online.unwrap();
        client_online.unwrap();
        for address in [server_handle.addr(), client_handle.addr()] {
            assert_eq!(address.ip_addrs().count(), 0);
            assert_eq!(address.relay_urls().count(), 1);
        }
    }
    let (dialer, acceptor) = peers(&client_handle, &server_handle).await;
    assert_eq!(dialer.id(), server_key.public());
    assert_eq!(acceptor.id(), client_key.public());
    assert_eq!(
        dialer.capabilities(),
        &["host_session_v1_r3", "host_session_v1_r4"]
    );
    assert_eq!(acceptor.capabilities(), dialer.capabilities());

    let (dialer, acceptor) = (acceptor.local_core(), dialer.local_core());
    let reverse = session(&acceptor, "reverse").await;
    assert_eq!(
        acceptor
            .call(submit(&reverse, "no-executor"))
            .await
            .unwrap_err()
            .code,
        ErrorCode::GatewayUnavailable
    );

    let id = session(&dialer, "create").await;
    assert_eq!(session(&dialer, "create").await, id);
    let denied = dialer
        .call(CoreAction::CreateSession {
            request_id: "denied".into(),
            workspace_id: "missing".into(),
            profile_json: PROFILE.into(),
        })
        .await
        .unwrap_err();
    assert_eq!(denied.code, ErrorCode::GrantDenied);
    let request = submit(&id, "turn");
    let response = dialer.call(request.clone()).await.unwrap();
    let CoreResult::SubmitTurn(turn) = &response else {
        panic!("expected turn outcome")
    };
    assert_eq!(turn.state, AgentTaskState::Completed);
    assert_eq!(dialer.call(request).await.unwrap(), response);
    assert_eq!(invocations.load(Ordering::Relaxed), 1);

    let CoreResult::EventsAfter(first) = dialer.call(pull(&id, 0, 2)).await.unwrap() else {
        panic!("expected event batch");
    };
    assert_eq!(
        first
            .entries
            .iter()
            .map(|entry| entry.session_cursor)
            .collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(
        dialer.call(pull(&id, 0, 1)).await.unwrap_err().code,
        ErrorCode::Backpressure
    );
    assert_eq!(
        dialer.call(ack(&id, 1)).await.unwrap(),
        CoreResult::AckCursor
    );
    assert_eq!(
        dialer.call(pull(&id, 1, 1)).await.unwrap_err().code,
        ErrorCode::Backpressure
    );
    assert_eq!(
        dialer.call(ack(&id, 2)).await.unwrap(),
        CoreResult::AckCursor
    );
    assert_eq!(
        dialer.call(ack(&id, 1)).await.unwrap_err().code,
        ErrorCode::StaleCursor
    );
    assert_eq!(
        dialer
            .call(pull(&id, first.latest_cursor + 1, 1))
            .await
            .unwrap_err()
            .code,
        ErrorCode::StaleCursor
    );

    assert_eq!(
        dialer.call(pull(&id, u64::MAX, 1)).await.unwrap_err().code,
        ErrorCode::StaleCursor
    );

    let CoreResult::EventsAfter(tail) = dialer.call(pull(&id, 2, u32::MAX)).await.unwrap() else {
        panic!("expected event batch");
    };
    assert_eq!(tail.entries[0].session_cursor, 3);
    assert_eq!(tail.entries[0].event_kind, "agent_output");
    assert_eq!(
        tail.entries.last().unwrap().session_cursor,
        tail.latest_cursor
    );
    let CoreResult::GetSessionSnapshot(snapshot) =
        dialer.call(snapshot_request(&id, 0, 256)).await.unwrap()
    else {
        panic!("expected snapshot")
    };
    assert_eq!(snapshot.snapshot_cursor, tail.latest_cursor);
    assert!(!snapshot.has_more);
    assert_eq!(snapshot.next_cursor, tail.latest_cursor);
    assert_eq!(snapshot.log, [first.entries, tail.entries].concat());
    assert_eq!(
        snapshot.tasks[0].attempts[0].attempt_id,
        *turn.attempt_id.as_ref().unwrap()
    );
    assert_eq!(
        dialer
            .call(ack(&id, snapshot.snapshot_cursor))
            .await
            .unwrap(),
        CoreResult::AckCursor
    );
    for _ in 0..2 {
        let CoreResult::EventsAfter(empty) = dialer
            .call(pull(&id, snapshot.snapshot_cursor, 256))
            .await
            .unwrap()
        else {
            panic!("expected empty tail");
        };
        assert!(empty.entries.is_empty());
    }

    assert_eq!(
        dialer
            .call(CoreAction::GetDetail {
                session_id: id.clone(),
                detail_ref: "fixture/detail".into(),
            })
            .await
            .unwrap(),
        CoreResult::GetDetail("verified lazy detail".into())
    );
    assert!(
        matches!(dialer.call(lookup("create")).await.unwrap(), CoreResult::Lookup(Lookup::SessionCreated(record)) if record.session_id == id)
    );
    assert!(
        matches!(dialer.call(lookup("turn")).await.unwrap(), CoreResult::Lookup(Lookup::Task(receipt)) if receipt.task_id == turn.task_id)
    );
    assert_eq!(
        dialer.call(lookup("absent")).await.unwrap(),
        CoreResult::Lookup(Lookup::NotFound)
    );

    dialer.detach();
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authenticated_local_core_loopback() {
    authenticated_local_core(None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authenticated_local_core_local_relay_only() {
    let mut config = ServerConfig::default();
    config.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let relay = Server::spawn(config).await.unwrap();
    let url = format!("http://{}", relay.http_addr().unwrap())
        .parse()
        .unwrap();
    authenticated_local_core(Some(RelayMode::custom([url]))).await;
    relay.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn negotiation_and_identity_fail_closed() {
    let client_key = SecretKey::generate();
    let server_key = SecretKey::generate();
    let client = Gateway::bind(config(client_key.clone(), server_key.public()))
        .await
        .unwrap();
    let server = Gateway::bind(config(server_key, client_key.public()))
        .await
        .unwrap();
    let client_handle = client.attach();
    let server_handle = server.attach();
    let mut offer = HelloOffer::default();
    offer.required.push("unknown_required".into());
    let (outgoing, incoming) = tokio::join!(
        client_handle.dial_with_offer(server_handle.addr(), offer),
        tokio::time::timeout(DEADLINE, server_handle.accept()),
    );
    assert_eq!(
        outgoing.err().unwrap().code,
        ErrorCode::UnsupportedCapability
    );
    assert_eq!(
        incoming.unwrap().err().unwrap().code,
        ErrorCode::UnsupportedCapability
    );

    for offer in [
        HelloOffer {
            revision: "4".into(),
            ..HelloOffer::default()
        },
        HelloOffer {
            required: vec!["host_session_v1_r4".into()],
            optional: vec![],
            ..HelloOffer::default()
        },
        HelloOffer {
            required: vec![],
            optional: vec!["host_session_v1_r3".into(), "host_session_v1_r4".into()],
            ..HelloOffer::default()
        },
    ] {
        let (outgoing, incoming) = tokio::join!(
            client_handle.dial_with_offer(server_handle.addr(), offer),
            tokio::time::timeout(DEADLINE, server_handle.accept()),
        );
        assert_eq!(
            outgoing.err().unwrap().code,
            ErrorCode::UnsupportedCapability
        );
        assert_eq!(
            incoming.unwrap().err().unwrap().code,
            ErrorCode::UnsupportedCapability
        );
    }

    let intruder = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let reject = async {
        let conn = intruder.connect(server_handle.addr(), ALPN).await.unwrap();
        let (mut tx, mut rx) = conn.open_bi().await.unwrap();
        send_frame(&mut tx, &HelloOffer::default()).await;
        tx.finish().unwrap();
        let reply: Value = receive(&mut rx).await;
        assert_eq!(error_code(&reply), "authentication");
    };
    let ((), denial) = tokio::join!(
        reject,
        tokio::time::timeout(DEADLINE, server_handle.accept())
    );
    assert_eq!(
        denial.unwrap().err().unwrap().code,
        ErrorCode::Authentication
    );
    intruder.close().await;
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

async fn send_frame(tx: &mut SendStream, value: &impl serde::Serialize) {
    let bytes = serde_json::to_vec(value).unwrap();
    AsyncWriteExt::write_u32(tx, u32::try_from(bytes.len()).unwrap())
        .await
        .unwrap();
    AsyncWriteExt::write_all(tx, &bytes).await.unwrap();
}

async fn receive<T: DeserializeOwned>(rx: &mut RecvStream) -> T {
    let count = AsyncReadExt::read_u32(rx).await.unwrap();
    receive_body(rx, count).await
}

async fn receive_body<T: DeserializeOwned>(rx: &mut RecvStream, count: u32) -> T {
    let mut body = vec![0; count as usize];
    AsyncReadExt::read_exact(rx, &mut body).await.unwrap();
    assert_eq!(rx.read(&mut [0; 1]).await.unwrap(), None);
    serde_json::from_slice(&body).unwrap()
}

async fn raw_link(
    client: &Endpoint,
    server: &GatewayHandle,
    offer: HelloOffer,
) -> (Connection, rovewire_gateway::Peer) {
    let connect = async {
        let conn = client.connect(server.addr(), ALPN).await.unwrap();
        let (mut tx, mut rx) = conn.open_bi().await.unwrap();
        send_frame(&mut tx, &offer).await;
        tx.finish().unwrap();
        let reply: Value = receive(&mut rx).await;
        assert_eq!(reply["status"], "ok");
        conn
    };
    let (connection, peer) = tokio::join!(connect, tokio::time::timeout(DEADLINE, server.accept()));
    (connection, peer.unwrap().unwrap())
}

async fn raw_call(conn: &Connection, value: &Value) -> Value {
    let (mut tx, mut rx) = conn.open_bi().await.unwrap();
    send_frame(&mut tx, value).await;
    tx.finish().unwrap();
    receive(&mut rx).await
}

#[tokio::test]
async fn r4_correlates_invalid_exchanges_and_rejects_mixed_revisions_before_dispatch() {
    let client = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let server = Gateway::bind(config(SecretKey::generate(), client.id()))
        .await
        .unwrap()
        .with_r3(&tmp.path().join("sessions.db"))
        .unwrap();
    let handle = server.attach();
    let (conn, peer) = raw_link(&client, &handle, HelloOffer::default()).await;
    assert_eq!(peer.session_revision(), 4);
    let request = json!({"method":"host_exchange","revision":4,
        "request_id":"16727ac3-1e59-4e99-844b-000000000003",
        "op":"history.page","target":{"session_id":"s","binding_id":"b"},"body":{}});
    for (key, value, expected) in [
        ("revision", json!(3), "unsupported_capability"),
        ("revision", json!(5), "unsupported_capability"),
        ("revision", json!("4"), "invalid_request"),
        ("target", json!({"session_id":"s"}), "invalid_request"),
        (
            "target",
            json!({"session_id":"","binding_id":"b"}),
            "invalid_request",
        ),
        (
            "body",
            json!({"view_id":"v","before":"1"}),
            "invalid_request",
        ),
        ("projection", json!({}), "invalid_request"),
        ("route", json!({"mode":"continue"}), "invalid_request"),
        ("body", json!({}), "stale_binding"),
    ] {
        let mut invalid = request.clone();
        invalid[key] = value;
        let wire = raw_call(&conn, &invalid).await;
        assert_eq!(wire["status"], "ok", "{invalid} -> {wire}");
        assert_eq!(wire["body"]["method"], "host_exchange");
        let data = &wire["body"]["data"];
        assert_eq!(data["revision"], 4);
        assert_eq!(data["op"], request["op"]);
        assert_eq!(data["request_id"], request["request_id"]);
        assert_eq!(data["error"]["code"], expected, "{invalid} -> {wire}");
        assert!(data.get("projection").is_none() && data.get("result").is_none());
    }
    let mut describe = request;
    describe["op"] = json!("host.describe");
    describe["target"] = json!({});
    let reply = raw_call(&conn, &describe).await;
    assert_eq!(reply["body"]["data"]["revision"], 4);
    assert_eq!(reply["body"]["data"]["result"]["hosts"], json!([]));
    assert!(reply["body"]["data"].get("projection").is_none());
    client.close().await;
    server.dispose().await.unwrap();
}

#[tokio::test]
async fn default_dialer_talks_to_an_r3_only_server_and_checks_selected_reply_revision() {
    // Match the dialer's loopback-only transport. A wildcard endpoint can
    // advertise only LAN addresses on Windows, leaving no usable route.
    let server = Endpoint::builder(presets::Minimal)
        .clear_ip_transports()
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let client = Gateway::bind(config(SecretKey::generate(), server.id()))
        .await
        .unwrap();
    let handle = client.attach();
    let legacy = async {
        let conn = server.accept().await.unwrap().await.unwrap();
        let (mut tx, mut rx) = conn.accept_bi().await.unwrap();
        let hello: Value = receive(&mut rx).await;
        assert_eq!(
            hello,
            json!({"revision":"1","required":["host_session_v1_r3"],"optional":["host_session_v1_r4"]})
        );
        send_frame(
            &mut tx,
            &json!({"status":"ok","body":["host_session_v1_r3"]}),
        )
        .await;
        tx.finish().unwrap();
        conn
    };
    let (peer, conn) = tokio::join!(
        handle.dial(server.addr()),
        tokio::time::timeout(DEADLINE, legacy)
    );
    let peer = peer.unwrap();
    let conn = conn.expect("R3 server did not complete the handshake");
    assert_eq!(peer.session_revision(), 3);
    for revision in [3, 4] {
        let request = serde_json::from_value(json!({"revision":peer.session_revision(),
            "op":"host.describe","request_id":"16727ac3-1e59-4e99-844b-000000000004",
            "target":{},"body":{}}))
        .unwrap();
        let respond = async {
            let (mut tx, mut rx) = conn.accept_bi().await.unwrap();
            let x: Value = receive(&mut rx).await;
            assert_eq!(x["revision"], 3);
            let reply = json!({"status":"ok","body":{"method":"host_exchange","data":{
                "revision":revision,"request_id":x["request_id"],"op":x["op"],
                "result":{"hosts":[],"failures":[]}}}});
            send_frame(&mut tx, &reply).await;
            tx.finish().unwrap();
        };
        let (reply, sent) = tokio::join!(
            peer.exchange(request),
            tokio::time::timeout(DEADLINE, respond)
        );
        sent.expect("R3 server did not receive and answer the exchange");
        if revision == 3 {
            assert_eq!(reply.unwrap().unwrap()["revision"], 3);
        } else {
            assert_eq!(reply.unwrap_err().code, ErrorCode::InvalidRequest);
        }
    }
    client.dispose().await.unwrap();
    server.close().await;
}

fn error_code(reply: &Value) -> &str {
    assert_eq!(reply["status"], "error", "{reply}");
    reply["body"]["code"].as_str().unwrap()
}
#[cfg(target_os = "linux")]
#[tokio::test]
async fn owned_startup_reaps_a_child_with_truncated_or_oversized_readiness() {
    use rovewire_gateway::OwnedGatewayProcess;
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let pid = dir.path().join("pid");
    let command = dir.path().join("gateway-command");
    for (frame, expected) in [
        (r"\000\000\000\002{", ErrorCode::Disconnected),
        (r"\000\000\100\001", ErrorCode::PayloadTooLarge),
    ] {
        let command_source = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$$\" > \"$1\"\nprintf '{frame}'\nexec 1>&-\nexec sleep 30\n"
        );
        std::fs::write(&command, command_source).unwrap();
        std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o700)).unwrap();
        let error = OwnedGatewayProcess::spawn(&command, &pid)
            .await
            .err()
            .unwrap();
        assert_eq!(error.code, expected);
        let pid = std::fs::read_to_string(&pid).unwrap();
        assert!(!std::path::Path::new("/proc").join(pid.trim()).exists());
    }
}

#[tokio::test]
async fn rejects_old_hello_and_direct_calls_before_business_dispatch() {
    let client = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let server = Gateway::bind_with_core(
        config(SecretKey::generate(), client.id()),
        core(client.id(), None),
    )
    .await
    .unwrap();
    let h = server.attach();
    let attempt = async {
        let conn = client.connect(h.addr(), ALPN).await.unwrap();
        let reply=raw_call(&conn,&json!({"revision":"1","required":["native_api","session_pull"],"optional":["host_session_v1"]})).await;
        assert_eq!(error_code(&reply), "unsupported_capability");
    };
    let (_, rejection) = tokio::join!(attempt, h.accept());
    assert!(rejection.is_err());
    let (conn, peer) = raw_link(&client, &h, HelloOffer::with_r3()).await;
    assert_eq!(peer.session_revision(), 3);
    let unnegotiated = raw_call(
        &conn,
        &json!({"method":"host_exchange","revision":4,
        "op":"host.describe","request_id":"16727ac3-1e59-4e99-844b-000000000005",
        "target":{},"body":{}}),
    )
    .await;
    assert_eq!(error_code(&unnegotiated), "unsupported_capability");
    let local = peer.local_core();
    for method in [
        "dsh_session",
        "host_describe",
        "host_catalog",
        "host_bind",
        "host_create_session",
        "host_submit",
        "host_input_candidates",
        "host_live",
        "host_cancel",
        "host_read",
        "host_admit",
        "host_attachment_chunk",
        "host_submit_attached",
        "create_session",
        "submit_turn",
        "events_after",
        "ack_cursor",
        "get_session_snapshot",
        "get_detail",
        "lookup",
    ] {
        let reply=raw_call(&conn,&json!({"method":method,"request_id":"forbidden","workspace_id":"test","profile_json":PROFILE})).await;
        assert_eq!(reply["status"], "error", "{method}");
    }
    let reply=raw_call(&conn,&json!({"method":"host_exchange","revision":1,"request_id":"16727ac3-1e59-4e99-844b-000000000001","target":{"host_ref":"dsh:local","workspace_id":"test"},"op":"session.create","body":{"profile":{}}})).await;
    assert_eq!(error_code(&reply), "unsupported_capability");
    assert_eq!(
        local.call(lookup("forbidden")).await.unwrap(),
        CoreResult::Lookup(Lookup::NotFound)
    );
    client.close().await;
    server.dispose().await.unwrap();
}
