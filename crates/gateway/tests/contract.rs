#![cfg(feature = "node-core")]

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use iroh::Endpoint;
use iroh::endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, VarInt, presets};
use iroh_relay::server::{RelayConfig, Server, ServerConfig};
use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::host::{AttemptContext, CanonicalEvent, Projection};
use rovewire_core::store::NodeCore;
use rovewire_gateway::{
    ALPN, ApiRequest, ApiResponse, CoreConfig, DeliveryIngress, DirectMode, EndpointId, ErrorCode,
    Executor, Gateway, GatewayConfig, GatewayError, GatewayHandle, HelloOffer, Lookup,
    OwnedGatewayProcess, Peer, RelayMode, SecretKey,
};
use rovewire_protocol::session::{AgentAttemptOutcome, AgentTaskState, MAX_BATCH_ENTRIES};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;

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

fn create(request_id: &str) -> ApiRequest {
    ApiRequest::CreateSession {
        request_id: request_id.into(),
        workspace_id: "test".into(),
        profile_json: PROFILE.into(),
    }
}

async fn session(peer: &Peer, request_id: &str) -> String {
    let ApiResponse::CreateSession(record) = peer.call(create(request_id)).await.unwrap() else {
        panic!("expected Session record");
    };
    record.session_id
}

fn submit(session_id: &str, request_id: &str) -> ApiRequest {
    ApiRequest::SubmitTurn {
        request_id: request_id.into(),
        session_id: session_id.into(),
        prompt: "fixture input".into(),
    }
}

fn pull(session_id: &str, saved_cursor: u64, max_entries: u32) -> ApiRequest {
    ApiRequest::EventsAfter {
        session_id: session_id.into(),
        saved_cursor,
        max_entries,
    }
}

fn snapshot_request(session_id: &str, after_cursor: u64, max_entries: u32) -> ApiRequest {
    ApiRequest::GetSessionSnapshot {
        session_id: session_id.into(),
        after_cursor,
        max_entries,
    }
}

fn ack(session_id: &str, cursor: u64) -> ApiRequest {
    ApiRequest::AckCursor {
        session_id: session_id.into(),
        cursor,
    }
}

fn lookup(request_id: &str) -> ApiRequest {
    ApiRequest::Lookup {
        request_id: request_id.into(),
    }
}

async fn peers(dialer: &GatewayHandle, acceptor: &GatewayHandle) -> (Peer, Peer) {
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

async fn native_contract(relay: Option<RelayMode>) {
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
    assert_eq!(dialer.capabilities(), &["native_api", "session_pull"]);
    assert_eq!(acceptor.capabilities(), dialer.capabilities());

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
        .call(ApiRequest::CreateSession {
            request_id: "denied".into(),
            workspace_id: "missing".into(),
            profile_json: PROFILE.into(),
        })
        .await
        .unwrap_err();
    assert_eq!(denied.code, ErrorCode::GrantDenied);
    let request = submit(&id, "turn");
    let response = dialer.call(request.clone()).await.unwrap();
    let ApiResponse::SubmitTurn(turn) = &response else {
        panic!("expected turn outcome")
    };
    assert_eq!(turn.state, AgentTaskState::Completed);
    assert_eq!(dialer.call(request).await.unwrap(), response);
    assert_eq!(invocations.load(Ordering::Relaxed), 1);

    let ApiResponse::EventsAfter(first) = dialer.call(pull(&id, 0, 2)).await.unwrap() else {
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
        ApiResponse::AckCursor
    );
    assert_eq!(
        dialer.call(pull(&id, 1, 1)).await.unwrap_err().code,
        ErrorCode::Backpressure
    );
    assert_eq!(
        dialer.call(ack(&id, 2)).await.unwrap(),
        ApiResponse::AckCursor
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

    let ApiResponse::EventsAfter(tail) = dialer.call(pull(&id, 2, u32::MAX)).await.unwrap() else {
        panic!("expected event batch");
    };
    assert_eq!(tail.entries[0].session_cursor, 3);
    assert_eq!(tail.entries[0].event_kind, "agent_output");
    assert_eq!(
        tail.entries.last().unwrap().session_cursor,
        tail.latest_cursor
    );
    let ApiResponse::GetSessionSnapshot(snapshot) =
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
        ApiResponse::AckCursor
    );
    for _ in 0..2 {
        let ApiResponse::EventsAfter(empty) = dialer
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
            .call(ApiRequest::GetDetail {
                session_id: id.clone(),
                detail_ref: "fixture/detail".into(),
            })
            .await
            .unwrap(),
        ApiResponse::GetDetail("verified lazy detail".into())
    );
    assert!(
        matches!(dialer.call(lookup("create")).await.unwrap(), ApiResponse::Lookup(Lookup::SessionCreated(record)) if record.session_id == id)
    );
    assert!(
        matches!(dialer.call(lookup("turn")).await.unwrap(), ApiResponse::Lookup(Lookup::Task(receipt)) if receipt.task_id == turn.task_id)
    );
    assert_eq!(
        dialer.call(lookup("absent")).await.unwrap(),
        ApiResponse::Lookup(Lookup::NotFound)
    );

    dialer.detach();
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_contract_loopback() {
    native_contract(None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_contract_local_relay_only() {
    let mut config = ServerConfig::default();
    config.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let relay = Server::spawn(config).await.unwrap();
    let url = format!("http://{}", relay.http_addr().unwrap())
        .parse()
        .unwrap();
    native_contract(Some(RelayMode::custom([url]))).await;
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

    let mut offer = HelloOffer::default();
    offer.required.retain(|name| name != "session_pull");
    offer.optional.push("unknown_optional".into());
    let (outgoing, incoming) = tokio::join!(
        client_handle.dial_with_offer(server_handle.addr(), offer),
        tokio::time::timeout(DEADLINE, server_handle.accept()),
    );
    let outgoing = outgoing.unwrap();
    let _incoming = incoming.unwrap().unwrap();
    assert_eq!(outgoing.capabilities(), &["native_api"]);
    assert_eq!(
        outgoing
            .call(pull("irrelevant", 0, 1))
            .await
            .unwrap_err()
            .code,
        ErrorCode::UnsupportedCapability
    );
    outgoing.detach();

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

async fn raw_link(client: &Endpoint, server: &GatewayHandle) -> (Connection, Peer) {
    let connect = async {
        let conn = client.connect(server.addr(), ALPN).await.unwrap();
        let (mut tx, mut rx) = conn.open_bi().await.unwrap();
        send_frame(&mut tx, &HelloOffer::default()).await;
        tx.finish().unwrap();
        let reply: Value = receive(&mut rx).await;
        assert_eq!(reply["status"], "ok");
        conn
    };
    let (connection, peer) = tokio::join!(connect, tokio::time::timeout(DEADLINE, server.accept()));
    (connection, peer.unwrap().unwrap())
}

async fn raw_call(conn: &Connection, value: &ApiRequest) -> Value {
    let (mut tx, mut rx) = conn.open_bi().await.unwrap();
    send_frame(&mut tx, value).await;
    tx.finish().unwrap();
    receive(&mut rx).await
}

fn error_code(reply: &Value) -> &str {
    assert_eq!(reply["status"], "error", "{reply}");
    reply["body"]["code"].as_str().unwrap()
}

fn response(reply: Value) -> ApiResponse {
    assert_eq!(reply["status"], "ok");
    serde_json::from_value(reply["body"].clone()).unwrap()
}

async fn raw_case(executor: FixtureExecutor) -> (Gateway, Endpoint, Connection) {
    let client_key = SecretKey::generate();
    let server_key = SecretKey::generate();
    let server = Gateway::bind_with_core(
        config(server_key, client_key.public()),
        core(client_key.public(), Some(Box::new(executor))),
    )
    .await
    .unwrap();
    let client = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .secret_key(client_key)
        .transport_config(
            QuicTransportConfig::builder()
                .stream_receive_window(VarInt::from_u32(16 * 1024))
                .receive_window(VarInt::from_u32(64 * 1024))
                .build(),
        )
        .bind()
        .await
        .unwrap();
    let (connection, _) = raw_link(&client, &server.attach()).await;
    (server, client, connection)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn slow_consumer_has_one_bounded_batch_and_explicit_ack() {
    let fixture = FixtureExecutor {
        invocations: Arc::default(),
        events: 300,
        event_bytes: 4096,
    };
    let (server, client, conn) = raw_case(fixture).await;
    let ApiResponse::CreateSession(record) = response(raw_call(&conn, &create("create")).await)
    else {
        panic!("expected Session record");
    };
    let id = &record.session_id;
    assert!(matches!(
        response(raw_call(&conn, &submit(id, "turn")).await),
        ApiResponse::SubmitTurn(_)
    ));
    let (mut tx, mut slow_rx) = conn.open_bi().await.unwrap();
    send_frame(&mut tx, &pull(id, 0, 1000)).await;
    tx.finish().unwrap();
    let bytes = AsyncReadExt::read_u32(&mut slow_rx).await.unwrap();
    assert!(bytes > 512 * 1024);
    for _ in 0..12 {
        assert_eq!(
            error_code(&raw_call(&conn, &pull(id, 0, 256)).await),
            "backpressure"
        );
    }
    let early_ack = raw_call(&conn, &ack(id, MAX_BATCH_ENTRIES as u64)).await;
    assert_eq!(error_code(&early_ack), "backpressure");
    assert_eq!(
        early_ack["body"]["message"],
        "session batch still being written"
    );

    let ApiResponse::EventsAfter(batch) = response(receive_body(&mut slow_rx, bytes).await) else {
        panic!("expected event batch");
    };
    assert_eq!(batch.entries.len(), MAX_BATCH_ENTRIES);
    assert_eq!(batch.entries.first().unwrap().session_cursor, 1);
    assert!(batch.latest_cursor > MAX_BATCH_ENTRIES as u64);
    assert_eq!(
        response(raw_call(&conn, &ack(id, 256)).await),
        ApiResponse::AckCursor
    );
    let ApiResponse::EventsAfter(next) = response(raw_call(&conn, &pull(id, 256, 256)).await)
    else {
        panic!("expected next event batch");
    };
    assert_eq!(next.entries[0].session_cursor, 257);
    assert_eq!(
        next.entries.last().unwrap().session_cursor,
        batch.latest_cursor
    );

    client.close().await;
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn subscription_window_capacity_is_reusable() {
    let fixture = FixtureExecutor {
        invocations: Arc::default(),
        events: 0,
        event_bytes: 0,
    };
    let (server, client, conn) = raw_case(fixture).await;
    let mut ids = Vec::new();
    for index in 0..17 {
        let ApiResponse::CreateSession(record) =
            response(raw_call(&conn, &create(&format!("c{index}"))).await)
        else {
            panic!("expected Session record");
        };
        let id = record.session_id;
        response(raw_call(&conn, &submit(&id, &format!("t{index}"))).await);
        ids.push(id);
    }
    for id in &ids[..16] {
        assert!(matches!(
            response(raw_call(&conn, &pull(id, 0, 1)).await),
            ApiResponse::EventsAfter(_)
        ));
    }
    assert_eq!(
        error_code(&raw_call(&conn, &pull(&ids[16], 0, 1)).await),
        "backpressure"
    );
    assert_eq!(
        response(raw_call(&conn, &ack(&ids[0], 1)).await),
        ApiResponse::AckCursor
    );
    assert!(matches!(
        response(raw_call(&conn, &pull(&ids[16], 0, 1)).await),
        ApiResponse::EventsAfter(_)
    ));

    client.close().await;
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn snapshot_pages_resume_across_the_page_limit() {
    let fixture = FixtureExecutor {
        invocations: Arc::default(),
        events: 300,
        event_bytes: 8,
    };
    let (server, client, conn) = raw_case(fixture).await;
    let ApiResponse::CreateSession(record) = response(raw_call(&conn, &create("create")).await)
    else {
        panic!("expected Session record");
    };
    let id = &record.session_id;
    assert!(matches!(
        response(raw_call(&conn, &submit(id, "turn")).await),
        ApiResponse::SubmitTurn(_)
    ));

    // The same retained log, assembled from the incremental pull path.
    let mut expected = Vec::new();
    let mut cursor = 0;
    loop {
        let ApiResponse::EventsAfter(batch) =
            response(raw_call(&conn, &pull(id, cursor, 256)).await)
        else {
            panic!("expected event batch");
        };
        let Some(last) = batch.entries.last() else {
            break;
        };
        cursor = last.session_cursor;
        expected.extend(batch.entries);
        let watermark = batch.latest_cursor;
        response(raw_call(&conn, &ack(id, cursor)).await);
        if cursor == watermark {
            break;
        }
    }
    assert!(expected.len() > MAX_BATCH_ENTRIES);

    let mut assembled = Vec::new();
    let mut after_cursor = 0;
    let mut watermark = None;
    let mut pages = 0;
    loop {
        let ApiResponse::GetSessionSnapshot(page) =
            response(raw_call(&conn, &snapshot_request(id, after_cursor, u32::MAX)).await)
        else {
            panic!("expected snapshot page");
        };
        pages += 1;
        assert!(page.log.len() <= MAX_BATCH_ENTRIES);
        assert_eq!(
            page.next_cursor,
            page.log.last().map_or(after_cursor, |e| e.session_cursor)
        );
        assert_eq!(page.has_more, page.next_cursor < page.snapshot_cursor);
        assert_eq!(
            page.snapshot_cursor,
            *watermark.get_or_insert(page.snapshot_cursor)
        );
        after_cursor = page.next_cursor;
        assembled.extend(page.log);
        if !page.has_more {
            break;
        }
    }
    assert!(pages > 1, "expected more than one snapshot page");
    assert_eq!(after_cursor, watermark.unwrap());
    assert_eq!(assembled, expected);
    assert_eq!(
        error_code(&raw_call(&conn, &snapshot_request(id, after_cursor + 1, 256)).await),
        "stale_cursor"
    );

    client.close().await;
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn request_fin_drains_response_and_trailing_data_fails_closed() {
    let fixture = FixtureExecutor {
        invocations: Arc::default(),
        events: 0,
        event_bytes: 0,
    };
    let (server, client, conn) = raw_case(fixture).await;
    let (mut tx, mut rx) = conn.open_bi().await.unwrap();
    send_frame(&mut tx, &create("before-fin")).await;
    assert_eq!(
        response(raw_call(&conn, &lookup("before-fin")).await),
        ApiResponse::Lookup(Lookup::NotFound)
    );
    tx.finish().unwrap();
    assert!(matches!(
        response(receive(&mut rx).await),
        ApiResponse::CreateSession(_)
    ));

    let (mut tx, mut rx) = conn.open_bi().await.unwrap();
    send_frame(&mut tx, &create("trailing")).await;
    AsyncWriteExt::write_all(&mut tx, b"x").await.unwrap();
    tx.finish().unwrap();
    assert_eq!(error_code(&receive(&mut rx).await), "invalid_request");
    assert_eq!(
        response(raw_call(&conn, &lookup("trailing")).await),
        ApiResponse::Lookup(Lookup::NotFound)
    );

    client.close().await;
    server.dispose().await.unwrap();
}

struct BlockOnce {
    started: Option<oneshot::Sender<()>>,
    release: std::sync::mpsc::Receiver<()>,
}

impl Executor for BlockOnce {
    fn execute(
        &mut self,
        _: &AttemptContext,
        _: &mut DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError> {
        if let Some(started) = self.started.take() {
            let _ = started.send(());
            self.release
                .recv_timeout(DEADLINE)
                .map_err(|_| CoreError::HostFailed("fixture timed out".into()))?;
        }
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disconnected_pending_call_does_not_cancel_admitted_turn() {
    interrupted_turn(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn expired_pending_call_has_typed_timeout_and_can_be_recovered_by_lookup() {
    interrupted_turn(true).await;
}

async fn interrupted_turn(expire: bool) {
    let (started, wait) = oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let executor = BlockOnce {
        started: Some(started),
        release: gate,
    };
    let client_key = SecretKey::generate();
    let server_key = SecretKey::generate();
    let mut client_config = config(client_key.clone(), server_key.public());
    if expire {
        client_config.deadline = Duration::from_secs(3);
    }
    let server = Gateway::bind_with_core(
        config(server_key, client_key.public()),
        core(client_key.public(), Some(Box::new(executor))),
    )
    .await
    .unwrap();
    let client = Gateway::bind(client_config).await.unwrap();
    let (peer, _) = peers(&client.attach(), &server.attach()).await;
    let id = session(&peer, "create").await;
    let pending = {
        let peer = peer.clone();
        tokio::spawn(async move { peer.call(submit(&id, "interrupted")).await })
    };
    tokio::time::timeout(DEADLINE, wait).await.unwrap().unwrap();
    if !expire {
        peer.clone().detach();
    }
    let expected = if expire {
        ErrorCode::Timeout
    } else {
        ErrorCode::Disconnected
    };
    let error = pending.await.unwrap().unwrap_err();
    assert_eq!(error.code, expected);
    release.send(()).unwrap();
    peer.detach();

    let (reconnected, _) = peers(&client.attach(), &server.attach()).await;
    assert!(
        matches!(reconnected.call(lookup("interrupted")).await.unwrap(), ApiResponse::Lookup(Lookup::Task(receipt)) if receipt.state == AgentTaskState::Completed)
    );
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owned_process_disposes_and_attached_peer_only_detaches() {
    let key = SecretKey::generate();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("gateway.json");
    let database = dir.path().join("core.db");
    let owner = key.public().to_string();
    let session_id = {
        let mut authority = Authority::default();
        authority.add_member(&owner);
        authority.add_workspace("test", dir.path().to_path_buf());
        authority.grant_workspace(&owner, "test");
        let core = NodeCore::open(database.to_str().unwrap()).unwrap();
        let session_id = core
            .create_session(&owner, "create", "test", PROFILE, &authority)
            .unwrap()
            .session_id;
        let turn = core
            .admit_turn(&owner, "seed", &session_id, "fixture", &authority)
            .unwrap();
        core.finish_attempt(
            &owner,
            &turn.dispatch.unwrap(),
            AgentAttemptOutcome::Completed,
            &authority,
        )
        .unwrap();
        session_id
    };
    std::fs::write(
        &file,
        json!({
            "bind_addr": "127.0.0.1:0",
            "allowed_peers": [key.public()],
            "database": database,
            "workspaces": [{"id": "test", "root": dir.path(), "peers": [key.public()]}],
        })
        .to_string(),
    )
    .unwrap();
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file)
        .await
        .unwrap();
    let mut cfg = config(key, process.addr().id);
    cfg.deadline = DEADLINE;
    let node = Gateway::bind(cfg).await.unwrap();
    let first = node.attach().dial(process.addr().clone()).await.unwrap();
    assert_eq!(
        first.call(lookup("absent")).await.unwrap(),
        ApiResponse::Lookup(Lookup::NotFound)
    );
    let ApiResponse::EventsAfter(batch) = first.call(pull(&session_id, 0, 1)).await.unwrap() else {
        panic!("expected the first event batch");
    };
    assert_eq!(batch.entries[0].session_cursor, 1);
    assert_eq!(
        first.call(pull(&session_id, 1, 1)).await.unwrap_err().code,
        ErrorCode::Backpressure,
    );
    assert_eq!(
        first.call(ack(&session_id, 1)).await.unwrap(),
        ApiResponse::AckCursor
    );
    assert!(matches!(first.call(pull(&session_id, 1, 1)).await.unwrap(),
        ApiResponse::EventsAfter(batch) if batch.entries[0].session_cursor == 2));
    first.detach();
    let second = node.attach().dial(process.addr().clone()).await.unwrap();
    assert_eq!(
        second.call(lookup("absent")).await.unwrap(),
        ApiResponse::Lookup(Lookup::NotFound)
    );
    assert!(
        matches!(second.call(pull(&session_id, 0, 1)).await.unwrap(),
        ApiResponse::EventsAfter(batch) if batch.entries[0].session_cursor == 1)
    );
    process.dispose().await.unwrap();
    let error: GatewayError = second.call(lookup("absent")).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::Disconnected);

    let attached = node.attach();
    attached.clone().detach();
    assert!(!attached.is_closed());
    node.dispose().await.unwrap();
    assert!(attached.is_closed());
    assert_eq!(
        attached.accept().await.err().unwrap().code,
        ErrorCode::GatewayUnavailable
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn owned_startup_reaps_a_child_with_truncated_or_oversized_readiness() {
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

#[cfg(target_os = "linux")]
#[tokio::test]
async fn owned_dispose_kills_and_reaps_a_child_that_ignores_stdin() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let command = dir.path().join("gateway-command");
    let readiness = dir.path().join("readiness");
    let address = rovewire_gateway::EndpointAddr::new(SecretKey::generate().public());
    let payload = serde_json::to_vec(&address).unwrap();
    let header = u32::try_from(payload.len()).unwrap().to_be_bytes();
    std::fs::write(&readiness, [header.as_slice(), payload.as_slice()].concat()).unwrap();
    std::fs::write(
        &command,
        "#!/bin/sh\nprintf '%s\\n' \"$$\" > \"$1.pid\"\ncat \"$1\"\nexec sleep 30\n",
    )
    .unwrap();
    std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o700)).unwrap();

    let child = OwnedGatewayProcess::spawn(&command, &readiness)
        .await
        .unwrap();
    assert_eq!(child.addr(), &address);
    let error = child.dispose().await.unwrap_err();
    assert_eq!(error.code, ErrorCode::Timeout);
    let pid = std::fs::read_to_string(readiness.with_extension("pid")).unwrap();
    assert!(!std::path::Path::new("/proc").join(pid.trim()).exists());
}
