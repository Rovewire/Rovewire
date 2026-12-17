#![cfg(feature = "node-core")]

//! Conformance test against the real Node `pi-rovewire` adapter.
//!
//! Set PI_ROVEWIRE_REAL=1 and select this test with --ignored.
//! PI_ROVEWIRE_DIR must point to a built adapter with the pinned Pi package.

use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use rovewire_gateway::{
    ApiRequest, ApiResponse, DirectMode, EndpointId, Gateway, GatewayConfig, HOST_SESSION_V1,
    HelloOffer, HostAccessMode, OwnedGatewayProcess, RelayMode, SecretKey,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const DEADLINE: Duration = Duration::from_secs(30);
const PROVIDER_ID: &str = "dsh2pi-conformance";
const MODEL_ID: &str = "dsh2pi-conformance-model";

fn adapter_dir() -> PathBuf {
    assert_eq!(
        std::env::var("PI_ROVEWIRE_REAL").as_deref(),
        Ok("1"),
        "set PI_ROVEWIRE_REAL=1 to run real adapter conformance"
    );
    let candidate = std::env::var("PI_ROVEWIRE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../Rovewire-Adapter/packages/pi"));
    let cli = candidate.join("dist/cli.js");
    let pi_cli = candidate.join("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    let pi_pkg = candidate.join("node_modules/@earendil-works/pi-coding-agent/dist/index.js");
    let mock_provider = candidate.join("tests/support/mock-openai.mjs");
    for artifact in [cli, pi_cli, pi_pkg, mock_provider] {
        assert!(
            artifact.is_file(),
            "missing real adapter artifact: {}",
            artifact.display()
        );
    }
    candidate
}

fn free_port() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.local_addr().unwrap().port()
}

fn path(dir: &TempDir, name: &str) -> String {
    dir.path().join(name).to_string_lossy().into_owned()
}

fn prepare_dir(dir: &TempDir) {
    for name in ["workspace", "data", "agent", "sessions", "home", "state"] {
        std::fs::create_dir_all(dir.path().join(name)).unwrap();
    }
    std::fs::write(dir.path().join("token"), "a".repeat(64)).unwrap();
}

async fn wait_reachable(address: &str, duration: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + duration;
    while tokio::time::Instant::now() < deadline {
        if tokio::net::TcpStream::connect(address).await.is_ok() {
            return true;
        }
        sleep(Duration::from_millis(50)).await;
    }
    false
}

fn isolated_env(dir: &TempDir) -> Vec<(String, String)> {
    let root = dir.path().to_string_lossy().into_owned();
    vec![
        ("PI_CODING_AGENT_DIR".into(), format!("{root}/agent")),
        (
            "PI_CODING_AGENT_SESSION_DIR".into(),
            format!("{root}/sessions"),
        ),
        ("HOME".into(), format!("{root}/home")),
        ("USERPROFILE".into(), format!("{root}/home")),
        ("XDG_CONFIG_HOME".into(), format!("{root}/home/.config")),
        ("XDG_DATA_HOME".into(), format!("{root}/home/.local/share")),
        ("XDG_STATE_HOME".into(), format!("{root}/home/.local/state")),
        ("XDG_CACHE_HOME".into(), format!("{root}/home/.cache")),
    ]
}

async fn spawn_mock_openai(dir: &TempDir, adapter: &Path) -> (Child, String) {
    let mock_module = adapter.join("tests/support/mock-openai.mjs");
    let script = dir.path().join("mock-openai.mjs");
    // Node treats a drive-letter path as a URL scheme, so import it as a file
    // URL with forward slashes on every platform.
    let mock_url = format!(
        "file:///{}",
        mock_module
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    );
    let source = format!(
        "import {{ startMockOpenAI }} from {mock_url:?};\n\
         const mock = await startMockOpenAI({{ model: {:?} }});\n\
         console.log(JSON.stringify({{ baseUrl: mock.baseUrl }}));\n\
         setInterval(() => {{}}, 1000);\n",
        MODEL_ID
    );
    std::fs::write(&script, source).unwrap();
    let mut child = Command::new("node")
        .arg(&script)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut lines = BufReader::new(stdout).lines();
    let line = timeout(DEADLINE, lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .expect("mock OpenAI did not report a base URL");
    let value: Value = serde_json::from_str(&line).unwrap();
    (child, value["baseUrl"].as_str().unwrap().to_owned())
}

fn write_models(dir: &TempDir, base_url: &str) {
    let models = json!({
        "providers": {
            PROVIDER_ID: {
                "baseUrl": base_url,
                "api": "openai-completions",
                "apiKey": "dsh2pi-conformance-key",
                "models": [{
                    "id": MODEL_ID,
                    "name": "DSH2PI Conformance Mock",
                    "reasoning": false,
                    "input": ["text"],
                    "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
                    "contextWindow": 128000,
                    "maxTokens": 4096
                }]
            }
        }
    });
    std::fs::write(dir.path().join("agent/models.json"), models.to_string()).unwrap();
}

async fn spawn_real_adapter(dir: &TempDir, adapter: &Path, address: &str, peer: &str) -> Child {
    let workspace = dir.path().join("workspace");
    let workspaces = json!([{
        "id": "ws",
        "title": "Conformance workspace",
        "path": workspace,
        "read_peers": [peer],
        "continue_peers": [peer],
        "create_peers": [peer]
    }]);
    let pi_cli = adapter.join("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    let pi_pkg = adapter.join("node_modules/@earendil-works/pi-coding-agent/dist/index.js");
    let mut command = Command::new("node");
    command
        .arg(adapter.join("dist/cli.js"))
        .arg("serve")
        .arg("--address")
        .arg(address)
        .arg("--token-file")
        .arg(path(dir, "token"))
        .arg("--instance-id")
        .arg("pi-default")
        .arg("--data-dir")
        .arg(path(dir, "state"))
        .arg("--agent-dir")
        .arg(path(dir, "agent"))
        .arg("--session-dir")
        .arg(path(dir, "sessions"))
        .arg("--workspaces-json")
        .arg(workspaces.to_string())
        .arg("--pi-cli")
        .arg(pi_cli)
        .arg("--pi-package")
        .arg(pi_pkg)
        .arg("--provider")
        .arg(PROVIDER_ID)
        .arg("--model")
        .arg(MODEL_ID)
        .arg("--tools")
        .arg("bash")
        .env_clear()
        .envs(std::env::vars())
        .envs(isolated_env(dir))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    let child = command.spawn().unwrap();
    assert!(
        wait_reachable(address, Duration::from_secs(10)).await,
        "real adapter did not become reachable at {address}"
    );
    child
}

fn write_session_fixture(dir: &TempDir, workspace: &Path, native_session_id: &str) {
    let header = json!({
        "type": "session",
        "version": 3,
        "id": native_session_id,
        "timestamp": "2026-01-01T00:00:00.000Z",
        "cwd": workspace.to_string_lossy(),
    });
    let user = json!({
        "type": "message",
        "id": "entry-user",
        "parentId": null,
        "timestamp": "2026-01-01T00:00:01.000Z",
        "message": { "role": "user", "content": "state the prior question" },
    });
    let assistant = json!({
        "type": "message",
        "id": "entry-assistant",
        "parentId": "entry-user",
        "timestamp": "2026-01-01T00:00:02.000Z",
        "message": {
            "role": "assistant",
            "content": [{ "type": "text", "text": "the prior answer" }],
            "stopReason": "stop",
        },
    });
    let session_dir = dir.path().join("sessions");
    std::fs::create_dir_all(&session_dir).unwrap();
    std::fs::write(
        session_dir.join(format!("{native_session_id}.jsonl")),
        format!("{}\n{}\n{}\n", header, user, assistant),
    )
    .unwrap();
}

fn client_config(key: SecretKey, server: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [server].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind(std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
        deadline: DEADLINE,
    }
}

async fn host_peer(client: &Gateway, process: &OwnedGatewayProcess) -> rovewire_gateway::Peer {
    client
        .attach()
        .dial_with_offer(process.addr().clone(), HelloOffer::with_host_session())
        .await
        .unwrap()
}

fn gateway_config(dir: &TempDir, peer: EndpointId, address: &str) -> Value {
    let workspace = dir.path().join("workspace");
    json!({
        "bind_addr": "127.0.0.1:0",
        "allowed_peers": [peer],
        "database": path(dir, "core.sqlite"),
        "workspaces": [{
            "id": "ws",
            "root": workspace,
            "peers": [peer]
        }],
        "pi_host": {
            "enabled": true,
            "instance_id": "pi-default",
            "mode": "attach",
            "address": address,
            "token_file": path(dir, "token"),
            "data_dir": path(dir, "state"),
            "agent_dir": path(dir, "agent"),
            "session_dir": path(dir, "sessions"),
            "workspaces": {
                "ws": {
                    "root": workspace,
                    "title": "Conformance workspace",
                    "read_peers": [peer],
                    "continue_peers": [peer],
                    "create_peers": [peer]
                }
            }
        }
    })
}

async fn spawn_gateway(dir: &TempDir, value: Value) -> OwnedGatewayProcess {
    let config = dir.path().join("gateway.json");
    std::fs::write(&config, value.to_string()).unwrap();
    OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &config)
        .await
        .unwrap()
}

async fn stop(child: &mut Child) {
    let _ = child.start_kill();
    let _ = timeout(Duration::from_secs(10), child.wait()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "real Pi stack; set PI_ROVEWIRE_REAL=1 and run with --ignored"]
async fn real_adapter_host_session_shapes_conform() {
    let adapter = adapter_dir();
    let dir = TempDir::new().unwrap();
    prepare_dir(&dir);
    let client_key = SecretKey::generate();
    let peer = client_key.public();
    let adapter_port = free_port();
    let adapter_address = format!("127.0.0.1:{adapter_port}");

    let (mut mock, base_url) = spawn_mock_openai(&dir, &adapter).await;
    write_models(&dir, &base_url);
    let mut direct_adapter =
        spawn_real_adapter(&dir, &adapter, &adapter_address, &peer.to_string()).await;
    let native_session_id = "native-history";
    write_session_fixture(&dir, &dir.path().join("workspace"), native_session_id);

    let gateway_value = gateway_config(&dir, peer, &adapter_address);
    let gateway_process = spawn_gateway(&dir, gateway_value).await;
    let client = Gateway::bind(client_config(client_key.clone(), gateway_process.addr().id))
        .await
        .unwrap();
    let peer = host_peer(&client, &gateway_process).await;
    assert!(peer.capabilities().contains(&HOST_SESSION_V1.to_string()));

    let ApiResponse::HostDescribe(describe) = peer.call(ApiRequest::HostDescribe).await.unwrap()
    else {
        panic!("expected host describe");
    };
    assert_eq!(describe.hosts.len(), 1);
    let host = &describe.hosts[0];
    let host_ref = host.host_ref.clone();
    assert!(host_ref.starts_with("pi-rovewire:"));
    assert!(host.operations.iter().any(|operation| operation == "open"));
    assert_eq!(
        host.constraints["create_session"]["routing"],
        json!("explicit_required")
    );

    let ApiResponse::HostCatalog(catalog) = peer
        .call(ApiRequest::HostCatalog {
            host_refs: Vec::new(),
            workspace_ids: Vec::new(),
        })
        .await
        .unwrap()
    else {
        panic!("expected host catalog");
    };
    assert_eq!(catalog.workspaces.len(), 1);
    assert!(catalog.workspaces[0].can_read);
    assert!(catalog.workspaces[0].can_continue);
    assert!(catalog.workspaces[0].can_create);

    // The adapter's open carries the first import page. Consume both pages so
    // the test pins the real entry/checkpoint shapes, not an empty placeholder.
    let ApiResponse::HostBind(first) = peer
        .call(host_bind(
            "conformance-bind",
            &host_ref,
            native_session_id,
            HostAccessMode::Read,
            None,
            Some(2),
        ))
        .await
        .unwrap()
    else {
        panic!("expected host bind");
    };
    let mut imported = first.imported.clone().expect("first import window");
    assert!(first.cursor > 0, "bind cursor did not advance");
    let mut page_total = imported
        .next_import_after
        .as_ref()
        .map(|_| first.cursor)
        .unwrap_or(first.cursor);
    while imported.has_more {
        let ApiResponse::HostBind(next) = peer
            .call(host_bind(
                "conformance-bind",
                &host_ref,
                native_session_id,
                HostAccessMode::Read,
                imported.next_import_after.as_deref(),
                Some(2),
            ))
            .await
            .unwrap()
        else {
            panic!("expected host bind page");
        };
        imported = next.imported.expect("next import window");
        page_total = next.cursor;
    }
    assert!(
        page_total >= 2,
        "import pages did not reach the submitted turn"
    );

    let ApiResponse::HostBind(upgraded) = peer
        .call(host_bind(
            "conformance-upgrade",
            &host_ref,
            native_session_id,
            HostAccessMode::Continue,
            None,
            Some(2),
        ))
        .await
        .unwrap()
    else {
        panic!("expected continue bind");
    };
    assert_eq!(upgraded.session_id, first.session_id);
    assert_eq!(upgraded.mode, HostAccessMode::Continue);

    let ApiResponse::SubmitTurn(turn) = peer
        .call(ApiRequest::SubmitTurn {
            request_id: "conformance-turn".into(),
            session_id: upgraded.session_id.clone(),
            prompt: "give the conformance answer".into(),
        })
        .await
        .unwrap()
    else {
        panic!("expected submit turn");
    };
    assert_eq!(
        turn.state,
        rovewire_protocol::session::AgentTaskState::Completed
    );

    let ApiResponse::EventsAfter(history) = peer
        .call(ApiRequest::EventsAfter {
            session_id: upgraded.session_id.clone(),
            saved_cursor: 0,
            max_entries: 256,
        })
        .await
        .unwrap()
    else {
        panic!("expected events after");
    };
    assert!(
        history
            .entries
            .iter()
            .any(|entry| entry.event_kind == "user_input"),
        "real adapter history lost the user_input canonical kind"
    );
    assert!(
        history
            .entries
            .iter()
            .any(|entry| entry.event_kind == "agent_output"),
        "real adapter history lost the agent output"
    );

    let ApiResponse::HostCreateSession(created) = peer
        .call(ApiRequest::HostCreateSession {
            request_id: "conformance-create".into(),
            host_ref: host_ref.clone(),
            workspace_id: "ws".into(),
            profile_json: json!({ "schema": "rovewire.agent-profile.v1", "workspace_id": "ws" })
                .to_string(),
        })
        .await
        .unwrap()
    else {
        panic!("expected new session");
    };
    let mut task_ids = std::collections::BTreeSet::new();
    for index in 0..3 {
        let ApiResponse::SubmitTurn(turn) = peer
            .call(ApiRequest::SubmitTurn {
                request_id: format!("new-session-turn-{index}"),
                session_id: created.session_id.clone(),
                prompt: format!("give answer {index} for the reopened session"),
            })
            .await
            .unwrap()
        else {
            panic!("expected submitted turn");
        };
        assert_eq!(
            turn.state,
            rovewire_protocol::session::AgentTaskState::Completed
        );
        assert!(task_ids.insert(turn.task_id));
        let ApiResponse::HostBind(reopened) = peer
            .call(host_bind(
                &format!("new-session-reopen-{index}"),
                &host_ref,
                &created.native_session_id,
                HostAccessMode::Continue,
                None,
                None,
            ))
            .await
            .unwrap()
        else {
            panic!("expected reopened session");
        };
        assert_eq!(reopened.session_id, created.session_id);
        let import = reopened.imported.expect("readable session");
        assert_eq!(import.cut_native_entry_id, None);
        assert!(!import.has_more);
    }
    let ApiResponse::EventsAfter(reopened_history) = peer
        .call(ApiRequest::EventsAfter {
            session_id: created.session_id,
            saved_cursor: 0,
            max_entries: 256,
        })
        .await
        .unwrap()
    else {
        panic!("expected reopened history");
    };
    for kind in ["user_input", "agent_output"] {
        assert_eq!(
            reopened_history
                .entries
                .iter()
                .filter(|entry| entry.event_kind == kind)
                .count(),
            3,
        );
    }

    peer.detach();
    client.dispose().await.unwrap();
    gateway_process.dispose().await.unwrap();
    stop(&mut direct_adapter).await;
    stop(&mut mock).await;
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
