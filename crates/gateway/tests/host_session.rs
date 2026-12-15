#![cfg(feature = "node-core")]

use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use rovewire_core::authority::Authority;
use rovewire_gateway::{
    ApiRequest, ApiResponse, CoreConfig, DirectMode, EndpointId, ErrorCode, Gateway, GatewayConfig,
    HOST_SESSION_V1, HelloOffer, HostAccessMode, HostRuntime, OwnedGatewayProcess,
    PiHostConfiguration, RelayMode, SecretKey,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const DEADLINE: Duration = Duration::from_secs(20);
const PROFILE: &str =
    r#"{"schema":"rovewire.agent-profile.v1","workspace_id":"ws","approval_policy":"never"}"#;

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

async fn spawn_gateway(dir: &TempDir, value: Value) -> OwnedGatewayProcess {
    let config_path = dir.path().join(format!(
        "gateway-{}.json",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::write(&config_path, value.to_string()).unwrap();
    OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &config_path)
        .await
        .unwrap()
}

async fn host_peer(client: &Gateway, process: &OwnedGatewayProcess) -> rovewire_gateway::Peer {
    client
        .attach()
        .dial_with_offer(process.addr().clone(), HelloOffer::with_host_session())
        .await
        .unwrap()
}

fn host_bind(
    request_id: &str,
    host_ref: &str,
    native: &str,
    mode: HostAccessMode,
    import_after: Option<&str>,
    max_entries: Option<u32>,
) -> ApiRequest {
    ApiRequest::HostBind {
        request_id: request_id.into(),
        host_ref: host_ref.into(),
        native_session_id: native.into(),
        mode,
        import_after: import_after.map(str::to_owned),
        max_entries,
    }
}

fn submit(request_id: &str, session_id: &str, prompt: &str) -> ApiRequest {
    ApiRequest::SubmitTurn {
        request_id: request_id.into(),
        session_id: session_id.into(),
        prompt: prompt.into(),
    }
}

fn pull(session_id: &str, cursor: u64) -> ApiRequest {
    ApiRequest::EventsAfter {
        session_id: session_id.into(),
        saved_cursor: cursor,
        max_entries: 256,
    }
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
async fn negotiation_keeps_the_frozen_name_list_and_fails_closed() {
    let server_key = SecretKey::generate();
    let client_key = SecretKey::generate();
    let server = Gateway::bind(client_config(server_key.clone(), client_key.public()))
        .await
        .unwrap();
    let client = Gateway::bind(client_config(client_key.clone(), server_key.public()))
        .await
        .unwrap();
    let server_handle = server.attach();
    let client_handle = client.attach();

    assert!(HelloOffer::default().optional.is_empty());
    assert_eq!(
        HelloOffer::with_host_session().optional,
        [HOST_SESSION_V1.to_string()]
    );

    // An old dialer sees the unchanged DSH-only Gateway.
    let mut accept = tokio::spawn({
        let handle = server_handle.clone();
        async move { handle.accept().await }
    });
    let peer = client_handle.dial(server_handle.addr()).await.unwrap();
    timeout(DEADLINE, accept).await.unwrap().unwrap().unwrap();
    assert_eq!(peer.capabilities(), ["native_api", "session_pull"]);
    assert_eq!(
        peer.call(ApiRequest::HostDescribe).await.unwrap_err().code,
        ErrorCode::UnsupportedCapability
    );
    peer.detach();

    // A new dialer offering the optional name has it omitted by a peer that
    // does not implement it, and host discovery stays disabled.
    accept = tokio::spawn({
        let handle = server_handle.clone();
        async move { handle.accept().await }
    });
    let peer = client_handle
        .dial_with_offer(server_handle.addr(), HelloOffer::with_host_session())
        .await
        .unwrap();
    timeout(DEADLINE, accept).await.unwrap().unwrap().unwrap();
    assert_eq!(peer.capabilities(), ["native_api", "session_pull"]);
    assert_eq!(
        peer.call(ApiRequest::HostCatalog {
            host_refs: Vec::new(),
            workspace_ids: Vec::new()
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::UnsupportedCapability
    );
    peer.detach();

    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_enabled_host_advertises_the_optional_name() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    std::fs::write(dir.path().join("token"), "a".repeat(64)).unwrap();
    let address = free_address();
    let client_key = SecretKey::generate();
    let config: PiHostConfiguration = serde_json::from_value(json!({
        "enabled": true,
        "instance_id": "pi-default",
        "mode": "attach",
        "address": address,
        "token_file": "token",
        "data_dir": "data",
        "agent_dir": "agent",
        "session_dir": "sessions",
        "workspaces": {"ws": {"root": "workspace"}}
    }))
    .unwrap();
    let settings = Arc::new(config.activate(dir.path()).unwrap().unwrap());
    let runtime = HostRuntime::new(settings).unwrap();

    let mut authority = Authority::default();
    authority.add_member(&client_key.public().to_string());
    let server_key = SecretKey::generate();
    let server = Gateway::bind_with_core(
        client_config(server_key, client_key.public()),
        CoreConfig {
            database: ":memory:".into(),
            authority,
            executor: None,
        },
    )
    .await
    .unwrap()
    .with_host_session(runtime)
    .await
    .unwrap();
    let server_handle = server.attach();
    let client = Gateway::bind(client_config(client_key.clone(), server_handle.addr().id))
        .await
        .unwrap();
    let accept = tokio::spawn({
        let handle = server_handle.clone();
        async move { handle.accept().await }
    });
    let peer = client
        .attach()
        .dial_with_offer(server_handle.addr(), HelloOffer::with_host_session())
        .await
        .unwrap();
    timeout(DEADLINE, accept).await.unwrap().unwrap().unwrap();
    assert!(peer.capabilities().contains(&HOST_SESSION_V1.to_string()));

    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn catalog_bind_import_create_live_and_replay_work_end_to_end() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let other_key = SecretKey::generate();
    let other_id = other_key.public();
    let members = [peer_id, other_id];
    let mut config = gateway_value(
        &dir,
        peer_id,
        Some(address),
        (&members, &members, &members),
        true,
    );
    config["allowed_peers"] = json!(members);
    config["workspaces"][0]["peers"] = json!(members);
    let process = spawn_gateway(&dir, config).await;
    let other_client = Gateway::bind(client_config(other_key, process.addr().id))
        .await
        .unwrap();
    let other = host_peer(&other_client, &process).await;
    let client = Gateway::bind(client_config(key, process.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &process).await;
    assert!(peer.capabilities().contains(&HOST_SESSION_V1.to_string()));

    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host description");
    };
    assert_eq!(describe.hosts.len(), 1);
    let host = &describe.hosts[0];
    let host_ref = host.host_ref.clone();
    assert_eq!(host_ref, "pi-default:fake-stable");
    assert_eq!(
        host.constraints["create_session"]["routing"],
        json!("explicit_required")
    );

    let ApiResponse::HostCatalog(catalog) = peer
        .call(ApiRequest::HostCatalog {
            host_refs: vec![host_ref.clone()],
            workspace_ids: Vec::new(),
        })
        .await
        .unwrap()
    else {
        panic!("expected catalog");
    };
    assert_eq!(catalog.workspaces.len(), 1);
    assert!(catalog.workspaces[0].can_read);
    assert!(catalog.workspaces[0].can_continue);
    assert!(catalog.workspaces[0].can_create);
    assert_eq!(catalog.sessions.len(), 1);
    assert_eq!(catalog.sessions[0].native_session_id, "native-a");
    assert_eq!(catalog.sessions[0].workspace_id, "ws");

    // Bounded import paging and resume.
    let ApiResponse::HostBind(first) = peer
        .call(host_bind(
            "bind-1",
            &host_ref,
            "native-a",
            HostAccessMode::Read,
            None,
            Some(2),
        ))
        .await
        .unwrap()
    else {
        panic!("expected bind");
    };
    let first_window = first.imported.clone().expect("first import page");
    assert!(first_window.has_more);
    assert_eq!(first.cursor, 2);
    let second = peer
        .call(host_bind(
            "bind-1",
            &host_ref,
            "native-a",
            HostAccessMode::Read,
            first_window.next_import_after.as_deref(),
            Some(2),
        ))
        .await
        .unwrap();
    let ApiResponse::HostBind(second) = second else {
        panic!("expected bind")
    };
    assert_eq!(second.session_id, first.session_id);
    assert_eq!(second.cursor, 4);
    assert!(second.imported.as_ref().unwrap().has_more);
    let third = peer
        .call(host_bind(
            "bind-1",
            &host_ref,
            "native-a",
            HostAccessMode::Read,
            second
                .imported
                .as_ref()
                .unwrap()
                .next_import_after
                .as_deref(),
            Some(2),
        ))
        .await
        .unwrap();
    let ApiResponse::HostBind(third) = third else {
        panic!("expected bind")
    };
    assert_eq!(third.session_id, first.session_id);
    assert_eq!(third.cursor, 5);
    assert!(!third.imported.as_ref().unwrap().has_more);
    let ApiResponse::EventsAfter(history) = peer.call(pull(&first.session_id, 0)).await.unwrap()
    else {
        panic!("expected history")
    };
    assert_eq!(
        history
            .entries
            .iter()
            .map(|entry| entry.session_cursor)
            .collect::<Vec<_>>(),
        [1, 2, 3, 4, 5]
    );
    assert_eq!(history.entries[0].event_kind, "user_input");
    assert_eq!(history.entries[1].event_kind, "agent_output");
    assert_eq!(history.entries[2].event_kind, "reasoning_text");
    assert_eq!(history.entries[3].event_kind, "tool_call");
    let tool_call = &history.entries[3];
    assert_eq!(tool_call.payload["arguments"]["command"], json!("echo hi"));
    assert_eq!(tool_call.payload["result"]["stdout"], json!("hi"));
    let detail_ref = tool_call.payload["detail_ref"]
        .as_str()
        .expect("tool call detail reference");
    let ApiResponse::GetDetail(detail) = peer
        .call(ApiRequest::GetDetail {
            session_id: first.session_id.clone(),
            detail_ref: detail_ref.to_string(),
        })
        .await
        .unwrap()
    else {
        panic!("expected tool call detail")
    };
    let content: Value = serde_json::from_str(&detail).unwrap();
    assert_eq!(content["arguments"]["command"], json!("echo hi"));
    assert_eq!(content["result"]["stdout"], json!("hi"));

    // Duplicate bind returns the same session; a changed fingerprint conflicts.
    let ApiResponse::HostBind(replay) = peer
        .call(host_bind(
            "bind-1",
            &host_ref,
            "native-a",
            HostAccessMode::Read,
            None,
            Some(2),
        ))
        .await
        .unwrap()
    else {
        panic!("expected bind replay")
    };
    assert_eq!(replay.session_id, first.session_id);
    let opens = fake_op_count(&dir, "open");
    assert_eq!(
        peer.call(host_bind(
            "bind-1",
            &host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            Some(2),
        ))
        .await
        .unwrap_err()
        .code,
        ErrorCode::Conflict
    );

    assert_eq!(fake_op_count(&dir, "open"), opens);
    let ApiResponse::HostBind(owner) = peer
        .call(host_bind(
            "owner-upgrade",
            &host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            Some(2),
        ))
        .await
        .unwrap()
    else {
        panic!("expected continue binding")
    };
    let opens = fake_op_count(&dir, "open");
    assert_eq!(
        other
            .call(host_bind(
                "other-bind",
                &host_ref,
                "native-a",
                HostAccessMode::Continue,
                None,
                Some(2)
            ))
            .await
            .unwrap_err()
            .code,
        ErrorCode::GrantDenied,
    );
    assert_eq!(fake_op_count(&dir, "open"), opens);
    assert_eq!(owner.session_id, first.session_id);
    assert_eq!(owner.binding_id, first.binding_id);
    // Submit below with the same binding, after a rejected takeover.
    // Create routing is explicit and replayable.
    let create = ApiRequest::HostCreateSession {
        request_id: "create-1".into(),
        host_ref: host_ref.clone(),
        workspace_id: "ws".into(),
        profile_json: PROFILE.into(),
    };
    let ApiResponse::HostCreateSession(created) = peer.call(create.clone()).await.unwrap() else {
        panic!("expected created session")
    };
    assert_eq!(created.state, "accepted");
    let ApiResponse::HostCreateSession(again) = peer.call(create).await.unwrap() else {
        panic!("expected created replay")
    };
    assert_eq!(again.session_id, created.session_id);
    assert_eq!(again.native_session_id, created.native_session_id);

    // A continue-binding submit runs once, and the same request id never
    // resubmits after the receipt was lost.
    let request = submit("turn-1", &created.session_id, "hello");
    let ApiResponse::SubmitTurn(turn) = peer.call(request.clone()).await.unwrap() else {
        panic!("expected turn")
    };
    assert_eq!(
        turn.state,
        rovewire_protocol::session::AgentTaskState::Completed
    );
    let ApiResponse::SubmitTurn(replay) = peer.call(request).await.unwrap() else {
        panic!("expected turn replay")
    };
    assert_eq!(replay, turn);
    assert_eq!(fake_op_count(&dir, "submit"), 1);
    let ApiResponse::SubmitTurn(owner_turn) = peer
        .call(submit("owner-turn", &owner.session_id, "still executable"))
        .await
        .unwrap()
    else {
        panic!("expected original owner turn")
    };
    assert_eq!(
        owner_turn.state,
        rovewire_protocol::session::AgentTaskState::Completed
    );
    other.detach();
    other_client.dispose().await.unwrap();
    let ApiResponse::EventsAfter(log) = peer.call(pull(&created.session_id, 0)).await.unwrap()
    else {
        panic!("expected created log")
    };
    assert!(
        log.entries
            .iter()
            .any(|entry| entry.event_kind == "agent_output"
                && entry.payload["text"] == json!("answer for hello"))
    );

    // Live frames are ephemeral and are always marked transient.
    let ApiResponse::HostLive(live) = peer
        .call(ApiRequest::HostLive {
            session_id: created.session_id.clone(),
            after_live_checkpoint: None,
            max_frames: Some(8),
        })
        .await
        .unwrap()
    else {
        panic!("expected live frames")
    };
    assert_eq!(live.frames.len(), 2);
    assert!(live.frames.iter().all(|frame| frame.transient));
    assert_eq!(live.frames[0].kind, "text_delta");
    assert_eq!(live.frames[1].tool_call_id.as_deref(), Some("call-live"));

    // No active Attempt: cancellation is not_found.
    assert_eq!(
        peer.call(ApiRequest::HostCancel {
            session_id: created.session_id.clone(),
            attempt_id: turn.attempt_id.clone().unwrap(),
            request_id: "cancel-none".into(),
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );

    peer.detach();
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

async fn active_attempt(peer: &rovewire_gateway::Peer, session_id: &str) -> String {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(ApiResponse::EventsAfter(batch)) = peer.call(pull(session_id, 0)).await {
            if let Some(attempt) = batch.entries.iter().find_map(|entry| {
                (entry.event_kind == "attempt_state"
                    && entry.payload["outcome"] == json!("running"))
                .then(|| entry.attempt_id.clone())
                .flatten()
            }) {
                return attempt;
            }
            if let Some(last) = batch.entries.last() {
                // Release the subscription window so the next poll is served.
                let _ = peer
                    .call(ApiRequest::AckCursor {
                        session_id: session_id.into(),
                        cursor: last.session_cursor,
                    })
                    .await;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no running Attempt appeared"
        );
        sleep(Duration::from_millis(25)).await;
    }
}

async fn cancel_while_running(
    scenario: &str,
) -> (Option<ErrorCode>, Child, OwnedGatewayProcess, Gateway) {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, scenario);
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let process = spawn_gateway(
        &dir,
        gateway_value(
            &dir,
            peer_id,
            Some(address),
            (&[peer_id], &[peer_id], &[peer_id]),
            true,
        ),
    )
    .await;
    let client = Gateway::bind(client_config(key, process.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &process).await;
    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host")
    };
    let host_ref = describe.hosts[0].host_ref.clone();
    let ApiResponse::HostBind(binding) = peer
        .call(host_bind(
            "bind-cancel",
            &host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            None,
        ))
        .await
        .unwrap()
    else {
        panic!("expected bind")
    };
    let session_id = binding.session_id;
    let pending = {
        let peer = peer.clone();
        let session_id = session_id.clone();
        tokio::spawn(async move { peer.call(submit("turn-cancel", &session_id, "slow")).await })
    };
    let attempt_id = active_attempt(&peer, &session_id).await;
    let code = match peer
        .call(ApiRequest::HostCancel {
            session_id: session_id.clone(),
            attempt_id,
            request_id: "cancel-1".into(),
        })
        .await
    {
        Ok(ApiResponse::HostCancel(response)) => {
            assert!(response.cancelled);
            assert_eq!(response.evidence["agent_settled_aborted"], json!(true));
            None
        }
        Ok(other) => panic!("unexpected cancellation reply {other:?}"),
        Err(error) => Some(error.code),
    };
    let turn = timeout(DEADLINE, pending).await.unwrap().unwrap().unwrap();
    assert!(matches!(turn, ApiResponse::SubmitTurn(_)));
    (code, adapter, process, client)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancellation_requires_matching_abort_evidence() {
    let (evidence, adapter, process, client) = cancel_while_running("cancel-evidence").await;
    assert_eq!(evidence, None, "evidence path returns a cancellation");
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    stop_adapter(adapter).await;

    let (no_evidence, adapter, process, client) = cancel_while_running("cancel-no-evidence").await;
    assert_eq!(no_evidence, Some(ErrorCode::Conflict));
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_busy_host_session_is_rejected_without_queueing_or_a_second_submit() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "slow");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let process = spawn_gateway(
        &dir,
        gateway_value(
            &dir,
            peer_id,
            Some(address),
            (&[peer_id], &[peer_id], &[peer_id]),
            true,
        ),
    )
    .await;
    let client = Gateway::bind(client_config(key, process.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &process).await;
    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host")
    };
    let host_ref = describe.hosts[0].host_ref.clone();
    let ApiResponse::HostBind(binding) = peer
        .call(host_bind(
            "bind-busy",
            &host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            None,
        ))
        .await
        .unwrap()
    else {
        panic!("expected bind")
    };
    let session_id = binding.session_id;
    let admit = || ApiRequest::HostSubmit {
        request_id: "turn-busy-1".into(),
        session_id: session_id.clone(),
        prompt: "first".into(),
    };
    let ApiResponse::HostSubmit(receipt) = peer.call(admit()).await.unwrap() else {
        panic!("expected a host admission receipt")
    };
    use rovewire_protocol::session::AgentTaskState;
    assert_eq!(receipt.state, AgentTaskState::Running);
    let ApiResponse::HostSubmit(replay) = peer.call(admit()).await.unwrap() else {
        panic!("expected the original host admission receipt")
    };
    assert_eq!(replay.task_id, receipt.task_id);
    assert_eq!(replay.attempt_id, receipt.attempt_id);
    assert_eq!(
        peer.call(submit("turn-busy-2", &session_id, "second"))
            .await
            .unwrap_err()
            .code,
        ErrorCode::SessionBusy
    );
    timeout(DEADLINE, async {
        loop {
            let ApiResponse::Lookup(rovewire_gateway::Lookup::Task(task)) = peer
                .call(ApiRequest::Lookup {
                    request_id: "turn-busy-1".into(),
                })
                .await
                .unwrap()
            else {
                panic!("expected the durable receipt")
            };
            assert_eq!(task.task_id, receipt.task_id);
            match task.state {
                AgentTaskState::Running => sleep(Duration::from_millis(25)).await,
                AgentTaskState::Completed => break,
                state => panic!("unexpected turn state: {state:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(fake_op_count(&dir, "submit"), 1);
    peer.detach();
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attachment_upload_resumes_on_a_new_link_and_gates_host_admission() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use rovewire_core::canonical::sha256_hex;
    use rovewire_gateway::{AttachmentRef, HOST_ATTACHMENTS_V1};

    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "normal");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let process = spawn_gateway(
        &dir,
        gateway_value(
            &dir,
            peer_id,
            Some(address),
            (&[peer_id], &[peer_id], &[peer_id]),
            true,
        ),
    )
    .await;
    let client = Gateway::bind(client_config(key, process.addr().id))
        .await
        .unwrap();
    let connect = || async {
        let mut offer = HelloOffer::with_host_session();
        offer.optional.push(HOST_ATTACHMENTS_V1.into());
        client
            .attach()
            .dial_with_offer(process.addr().clone(), offer)
            .await
            .unwrap()
    };
    let peer = connect().await;
    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host");
    };
    let ApiResponse::HostBind(binding) = peer
        .call(host_bind(
            "bind-attachment",
            &describe.hosts[0].host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            None,
        ))
        .await
        .unwrap()
    else {
        panic!("expected binding");
    };

    let attachment = AttachmentRef {
        sha256: sha256_hex(b"hello world"),
        bytes: 11,
        media_type: "application/octet-stream".into(),
        name: "note.txt".into(),
    };
    let chunk = |offset, bytes: &[u8]| ApiRequest::HostAttachmentChunk {
        session_id: binding.session_id.clone(),
        attachment: attachment.clone(),
        offset,
        data: STANDARD.encode(bytes),
    };
    let turn = ApiRequest::HostSubmitAttached {
        request_id: "attached-turn".into(),
        session_id: binding.session_id.clone(),
        prompt: "Review the attachment".into(),
        attachments: vec![attachment.clone()],
    };
    assert_eq!(
        peer.call(chunk(0, b"hello ")).await.unwrap(),
        ApiResponse::HostAttachmentChunk(6)
    );
    assert_eq!(
        peer.call(turn.clone()).await.unwrap_err().code,
        ErrorCode::InvalidRequest
    );
    assert_eq!(fake_op_count(&dir, "submit_attached"), 0);
    peer.detach();

    let peer = connect().await;
    assert_eq!(
        peer.call(chunk(0, b"hello ")).await.unwrap(),
        ApiResponse::HostAttachmentChunk(6)
    );
    assert_eq!(
        peer.call(chunk(6, b"wrong")).await.unwrap_err().code,
        ErrorCode::InvalidRequest
    );
    assert_eq!(
        peer.call(chunk(0, b"hello ")).await.unwrap(),
        ApiResponse::HostAttachmentChunk(6)
    );
    assert_eq!(
        peer.call(chunk(6, b"world")).await.unwrap(),
        ApiResponse::HostAttachmentChunk(11)
    );
    assert_eq!(
        peer.call(chunk(6, b"world")).await.unwrap(),
        ApiResponse::HostAttachmentChunk(11)
    );
    let completed = peer.call(turn.clone()).await.unwrap();
    assert!(matches!(completed, ApiResponse::HostSubmitAttached(_)));
    assert_eq!(peer.call(turn).await.unwrap(), completed);
    assert_eq!(fake_op_count(&dir, "submit_attached"), 1);

    peer.detach();
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_disabled_host_after_restart_hides_the_capability_and_cached_references() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let process = spawn_gateway(
        &dir,
        gateway_value(
            &dir,
            peer_id,
            Some(address),
            (&[peer_id], &[peer_id], &[peer_id]),
            true,
        ),
    )
    .await;
    let client = Gateway::bind(client_config(key.clone(), process.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &process).await;
    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host")
    };
    let ApiResponse::HostBind(binding) = peer
        .call(host_bind(
            "bind-restart",
            &describe.hosts[0].host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            None,
        ))
        .await
        .unwrap()
    else {
        panic!("expected bind")
    };
    peer.detach();
    client.dispose().await.unwrap();
    let original_endpoint = process.addr().id;
    process.dispose().await.unwrap();

    let disabled = spawn_gateway(
        &dir,
        gateway_value(&dir, peer_id, Some(address), (&[], &[], &[]), false),
    )
    .await;
    assert_eq!(disabled.addr().id, original_endpoint);
    let client = Gateway::bind(client_config(key, disabled.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &disabled).await;
    assert!(!peer.capabilities().contains(&HOST_SESSION_V1.to_string()));
    assert_eq!(
        peer.call(ApiRequest::HostCatalog {
            host_refs: Vec::new(),
            workspace_ids: Vec::new()
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::UnsupportedCapability
    );
    assert_eq!(
        peer.call(submit("turn-disabled", &binding.session_id, "no"))
            .await
            .unwrap_err()
            .code,
        ErrorCode::UnsupportedCapability
    );
    assert_eq!(
        peer.call(ApiRequest::GetDetail {
            session_id: binding.session_id.clone(),
            detail_ref: "sha256/missing".into(),
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::UnsupportedCapability
    );
    peer.detach();
    client.dispose().await.unwrap();
    disabled.dispose().await.unwrap();
    assert!(wait_reachable(address, Duration::from_secs(2)).await);
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn grant_classes_are_independent_and_rechecked_per_call() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let process = spawn_gateway(
        &dir,
        gateway_value(&dir, peer_id, Some(address), (&[peer_id], &[], &[]), true),
    )
    .await;
    let client = Gateway::bind(client_config(key, process.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &process).await;
    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host")
    };
    let host_ref = describe.hosts[0].host_ref.clone();
    let ApiResponse::HostCatalog(catalog) = peer
        .call(ApiRequest::HostCatalog {
            host_refs: Vec::new(),
            workspace_ids: Vec::new(),
        })
        .await
        .unwrap()
    else {
        panic!("expected catalog")
    };
    assert!(catalog.workspaces[0].can_read);
    assert!(!catalog.workspaces[0].can_continue);
    assert!(!catalog.workspaces[0].can_create);

    assert_eq!(
        peer.call(host_bind(
            "bind-continue-denied",
            &host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            None,
        ))
        .await
        .unwrap_err()
        .code,
        ErrorCode::GrantDenied
    );
    assert_eq!(
        peer.call(ApiRequest::HostCreateSession {
            request_id: "create-denied".into(),
            host_ref: host_ref.clone(),
            workspace_id: "ws".into(),
            profile_json: PROFILE.into(),
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::GrantDenied
    );
    assert_eq!(fake_op_count(&dir, "open"), 0);
    assert_eq!(fake_op_count(&dir, "create"), 0);

    let ApiResponse::HostBind(read) = peer
        .call(host_bind(
            "bind-read",
            &host_ref,
            "native-a",
            HostAccessMode::Read,
            None,
            Some(2),
        ))
        .await
        .unwrap()
    else {
        panic!("expected read bind")
    };
    assert_eq!(
        peer.call(submit("turn-read-only", &read.session_id, "no"))
            .await
            .unwrap_err()
            .code,
        ErrorCode::GrantDenied
    );
    assert_eq!(
        peer.call(ApiRequest::HostCancel {
            session_id: read.session_id.clone(),
            attempt_id: "attempt".into(),
            request_id: "cancel-read".into(),
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::GrantDenied
    );
    assert_eq!(
        peer.call(host_bind(
            "bind-after-denial",
            &host_ref,
            "native-a",
            HostAccessMode::Continue,
            None,
            None,
        ))
        .await
        .unwrap_err()
        .code,
        ErrorCode::GrantDenied
    );

    peer.detach();
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    stop_adapter(adapter).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_start_recovers_core_receipt_after_interrupted_journal_finish() {
    interrupted_start(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_attached_start_recovers_without_reupload_or_redispatch() {
    interrupted_start(true).await;
}

async fn start_r2_pair(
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
    let journal_path = dir.path().join("r2.sqlite");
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
    .with_r2(&journal_path, false, true)
    .unwrap();
    let client = Gateway::bind(client_config(key.clone(), server_key.public()))
        .await
        .unwrap();
    let (cli, srv) = (client.attach(), server.attach());
    let (p, q) = tokio::join!(
        cli.dial_with_offer(srv.addr(), HelloOffer::with_r2()),
        srv.accept()
    );
    (server, client, p.unwrap(), q.unwrap())
}

fn r2_exchange(
    n: u32,
    op: &str,
    target: Value,
    body: Value,
) -> rovewire_protocol::exchange::Exchange {
    serde_json::from_value(json!({
        "revision":2, "request_id":format!("16727ac3-1e59-4e99-844b-{n:012}"),
        "op":op, "target":target, "body":body
    }))
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_pi_bind_resolves_each_handle_once_and_replays_without_opening_again() {
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let (server, client, peer, _remote) =
        start_r2_pair(&dir, address, &key, &SecretKey::generate()).await;
    let host = json!({"host_ref":"pi-default:fake-stable"});
    let list = r2_exchange(1, "catalog.list", host.clone(), json!({}));
    let catalog = peer.exchange(list).await.unwrap().unwrap();
    let handle = &catalog["result"]["sessions"][0]["native_handle"];
    let bind = |n| {
        r2_exchange(
            n,
            "session.bind",
            host.clone(),
            json!({"mode":"continue","native_handle":handle}),
        )
    };
    let first = peer.exchange(bind(2)).await.unwrap().unwrap();
    assert!(first["result"]["binding"]["session_id"].is_string());
    assert_eq!(peer.exchange(bind(2)).await.unwrap().unwrap(), first);
    let second = peer.exchange(bind(3)).await.unwrap().unwrap();
    assert_eq!(first["result"]["binding"], second["result"]["binding"]);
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
async fn r2_pi_bind_rejects_a_changed_session_before_publishing_a_binding() {
    for (scenario, error, opens) in [
        ("foreign-catalog", "not_found", 0),
        ("moved-workspace", "grant_denied", 1),
        ("moved-session", "grant_denied", 1),
    ] {
        let dir = TempDir::new().unwrap();
        prepare_dir(&dir);
        let (adapter, address) = spawn_fake(&dir, scenario);
        assert!(wait_reachable(address, Duration::from_secs(5)).await);
        let (server, client, peer, _remote) = start_r2_pair(
            &dir,
            address,
            &SecretKey::generate(),
            &SecretKey::generate(),
        )
        .await;
        let host = json!({"host_ref":"pi-default:fake-stable"});
        let list = r2_exchange(1, "catalog.list", host.clone(), json!({}));
        let catalog = peer.exchange(list).await.unwrap().unwrap();
        let handle = &catalog["result"]["sessions"][0]["native_handle"];
        let bind = r2_exchange(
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
    use rovewire_gateway::Lookup;
    use rovewire_protocol::session::AgentTaskState;

    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let (adapter, address) = spawn_fake(&dir, "host");
    assert!(wait_reachable(address, Duration::from_secs(5)).await);
    let key = SecretKey::generate();
    let peer_id = key.public();
    let peer_name = peer_id.to_string();
    let server_key = SecretKey::generate();
    let journal_path = dir.path().join("r2.sqlite");
    let start = || start_r2_pair(&dir, address, &key, &server_key);
    let (server, client, peer, remote) = start().await;
    let exchange = r2_exchange;
    let host = json!({"host_ref":"pi-default:fake-stable"});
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
    let b = &opened["result"]["binding"];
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
            let ApiResponse::Lookup(Lookup::Task(t)) = peer
                .call(ApiRequest::Lookup {
                    request_id: request.request_id.clone(),
                })
                .await
                .unwrap()
            else {
                panic!("missing Core admission")
            };
            if t.state == AgentTaskState::Completed {
                break t;
            }
            sleep(Duration::from_millis(20)).await;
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
    assert_eq!(receipt["task_id"], task.task_id);
    assert!(receipt["attempt_id"].is_string());
    assert_eq!(receipt["state"], "running");
    assert_eq!(receipt["client_message_id"], "original");
    assert_eq!(receipt["receipt_id"], request.request_id);
    assert_eq!(recovered["result"]["outcome"]["state"], "completed");
    assert_eq!(
        peer.exchange(request.clone()).await.unwrap().unwrap()["result"],
        *receipt
    );
    let mut changed = request.clone();
    changed.body["client_message_id"] = json!("other");
    assert_eq!(
        peer.exchange(changed).await.unwrap().unwrap_err()["code"],
        "conflict"
    );

    let unknown = json!({"found":true,"outcome":{"state":"outcome_unknown"}});
    assert_eq!(
        peer.exchange(lookup(&pending.request_id))
            .await
            .unwrap()
            .unwrap()["result"],
        unknown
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
            unknown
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
