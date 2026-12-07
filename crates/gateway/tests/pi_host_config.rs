use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use rovewire_gateway::{
    ApiRequest, DirectMode, EndpointId, ErrorCode, Gateway, GatewayConfig, OwnedGatewayProcess,
    RelayMode, SecretKey,
};
use serde::Serialize;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const FAKE_ADDRESS_ENV: &str = "ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS";
const FAKE_ARGV_ENV: &str = "ROVEWIRE_FAKE_PI_ADAPTER_ARGV_FILE";
const DEADLINE: Duration = Duration::from_secs(15);
const PROVIDER_SENTINEL: &str = "PROVIDER_CREDENTIAL_SENTINEL_7b1c";
const OPERATOR_ARGS: &[&str] = &[
    "serve",
    "--pi-cli",
    "/opt/pi/cli.js",
    "--pi-package",
    "/opt/pi/index.js",
    "--provider",
    "local",
    "--model",
    "model-a",
    "--tools",
    "read,bash",
];

struct ConfigFile(PathBuf);

impl Drop for ConfigFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn config_file(dir: &TempDir, value: Value) -> ConfigFile {
    let path = dir.path().join("gateway.json");
    std::fs::write(&path, value.to_string()).unwrap();
    ConfigFile(path)
}

fn token_value() -> String {
    "a".repeat(64)
}

fn token(dir: &TempDir) {
    std::fs::write(dir.path().join("token"), token_value()).unwrap();
}

fn free_address() -> SocketAddr {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.local_addr().unwrap()
}

fn fake_adapter_executable() -> PathBuf {
    let directory = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let suffix = std::env::consts::EXE_SUFFIX;
    let mut candidates: Vec<PathBuf> = std::fs::read_dir(&directory)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                return false;
            };
            if !name.starts_with("fake_pi_adapter-") {
                return false;
            }
            if suffix.is_empty() {
                !name.contains('.')
            } else {
                name.ends_with(suffix)
            }
        })
        .collect();
    candidates.sort_by_key(|path| {
        path.metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
    });
    candidates
        .pop()
        .expect("fake Pi adapter test binary is missing; run `cargo test -p rovewire-gateway`")
}

fn spawn_fake_adapter(address: SocketAddr, argv_file: Option<&Path>) -> Child {
    let mut command = Command::new(fake_adapter_executable());
    command
        .arg("serve")
        .env(FAKE_ADDRESS_ENV, address.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(argv_file) = argv_file {
        command.env(FAKE_ARGV_ENV, argv_file);
    }
    command.spawn().unwrap()
}

fn fake_spawn_value(address: SocketAddr, argv_file: &Path) -> Value {
    let mut env = serde_json::Map::new();
    env.insert(FAKE_ADDRESS_ENV.into(), address.to_string().into());
    env.insert(
        FAKE_ARGV_ENV.into(),
        argv_file.to_string_lossy().into_owned().into(),
    );
    env.insert(
        "PI_PROVIDER_CONFIG".into(),
        PROVIDER_SENTINEL.to_string().into(),
    );
    let mut args = OPERATOR_ARGS
        .iter()
        .map(|argument| Value::String((*argument).to_owned()))
        .collect::<Vec<_>>();
    json!({
        "command": fake_adapter_executable().to_string_lossy(),
        "args": std::mem::take(&mut args),
        "env": env,
    })
}

fn base_config(key: SecretKey, pi_host: Value) -> Value {
    json!({
        "bind_addr": "127.0.0.1:0",
        "allowed_peers": [key.public()],
        "pi_host": pi_host,
    })
}

fn attach_config(key: SecretKey, address: SocketAddr, peer: SecretKey) -> Value {
    base_config(
        key,
        json!({
            "enabled": true,
            "instance_id": "pi-default",
            "mode": "attach",
            "address": address,
            "token_file": "token",
            "data_dir": "data",
            "agent_dir": "agent",
            "session_dir": "sessions",
            "workspaces": {
                "ws": {
                    "root": "workspace",
                    "title": "Demo workspace",
                    "read_peers": [peer.public()],
                    "continue_peers": [peer.public()],
                    "create_peers": [peer.public()]
                }
            }
        }),
    )
}

fn spawn_config(
    key: SecretKey,
    address: SocketAddr,
    argv_file: &Path,
    read: EndpointId,
    continued: EndpointId,
    create: EndpointId,
) -> Value {
    base_config(
        key,
        json!({
            "enabled": true,
            "instance_id": "pi-default",
            "mode": "spawn",
            "address": address,
            "token_file": "token",
            "data_dir": "data",
            "agent_dir": "agent",
            "session_dir": "sessions",
            "spawn": fake_spawn_value(address, argv_file),
            "workspaces": {
                "ws": {
                    "root": "workspace",
                    "title": "Demo workspace",
                    "read_peers": [read],
                    "continue_peers": [continued],
                    "create_peers": [create]
                }
            }
        }),
    )
}

#[derive(Serialize)]
struct ExpectedWorkspace<'a> {
    id: &'a str,
    title: &'a str,
    path: &'a str,
    read_peers: &'a [EndpointId],
    continue_peers: &'a [EndpointId],
    create_peers: &'a [EndpointId],
}

fn expected_spawn_argv(
    executable: &Path,
    address: SocketAddr,
    dir: &TempDir,
    read: EndpointId,
    continued: EndpointId,
    create: EndpointId,
) -> Vec<String> {
    let workspace = dir.path().join("workspace").canonicalize().unwrap();
    let workspaces_json = serde_json::to_string(&vec![ExpectedWorkspace {
        id: "ws",
        title: "Demo workspace",
        path: workspace.to_str().unwrap(),
        read_peers: &[read],
        continue_peers: &[continued],
        create_peers: &[create],
    }])
    .unwrap();
    let mut argv = vec![executable.to_string_lossy().into_owned()];
    argv.extend(OPERATOR_ARGS.iter().map(|argument| (*argument).to_owned()));
    argv.extend([
        "--address".to_owned(),
        address.to_string(),
        "--token-file".to_owned(),
        dir.path().join("token").to_string_lossy().into_owned(),
        "--instance-id".to_owned(),
        "pi-default".to_owned(),
        "--data-dir".to_owned(),
        dir.path()
            .join("data")
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        "--agent-dir".to_owned(),
        dir.path()
            .join("agent")
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        "--session-dir".to_owned(),
        dir.path()
            .join("sessions")
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        "--workspaces-json".to_owned(),
        workspaces_json,
    ]);
    argv
}

async fn wait_reachable(address: SocketAddr, duration: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + duration;
    while tokio::time::Instant::now() < deadline {
        if matches!(
            timeout(Duration::from_millis(200), TcpStream::connect(address)).await,
            Ok(Ok(_))
        ) {
            return true;
        }
        sleep(Duration::from_millis(50)).await;
    }
    false
}

async fn wait_unreachable(address: SocketAddr, duration: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + duration;
    while tokio::time::Instant::now() < deadline {
        if matches!(
            timeout(Duration::from_millis(200), TcpStream::connect(address)).await,
            Ok(Err(_))
        ) {
            return true;
        }
        sleep(Duration::from_millis(50)).await;
    }
    false
}

async fn wait_file(path: &Path, duration: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + duration;
    while tokio::time::Instant::now() < deadline {
        if path.is_file() {
            return true;
        }
        sleep(Duration::from_millis(25)).await;
    }
    false
}

fn client_config(key: SecretKey, server: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [server].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
        deadline: DEADLINE,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_config_without_pi_host_still_starts() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let file = config_file(
        &dir,
        json!({
            "bind_addr": "127.0.0.1:0",
            "allowed_peers": [key.public()],
        }),
    );
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    process.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabled_pi_host_neither_spawns_nor_connects() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let address = free_address();
    let argv_file = dir.path().join("argv.json");
    let file = config_file(
        &dir,
        base_config(
            key,
            json!({
                "enabled": false,
                "mode": "spawn",
                "address": address,
                "token_file": "missing-token",
                "data_dir": "data",
                "agent_dir": "agent",
                "session_dir": "sessions",
                "spawn": fake_spawn_value(address, &argv_file),
            }),
        ),
    );
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    sleep(Duration::from_millis(700)).await;
    assert!(!argv_file.exists(), "disabled pi_host spawned an adapter");
    assert!(
        !wait_reachable(address, Duration::from_millis(400)).await,
        "disabled pi_host connected to the configured address"
    );
    process.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabled_pi_host_does_not_stop_an_external_adapter() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let address = free_address();
    let mut external = spawn_fake_adapter(address, None);
    assert!(wait_reachable(address, Duration::from_secs(5)).await);

    let file = config_file(
        &dir,
        base_config(
            key,
            json!({
                "enabled": false,
                "address": address,
                "mode": "attach",
            }),
        ),
    );
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    process.dispose().await.unwrap();
    assert!(
        wait_reachable(address, Duration::from_secs(2)).await,
        "disabled pi_host stopped an external adapter"
    );

    let _ = external.start_kill();
    let _ = external.wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn enabled_spawn_starts_the_adapter_with_the_canonical_argv_and_stops_it() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let address = free_address();
    let argv_file = dir.path().join("argv.json");
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();
    let read = SecretKey::generate().public();
    let continued = SecretKey::generate().public();
    let create = SecretKey::generate().public();
    let gateway_secret = SecretKey::generate();
    let gateway_secret_json = serde_json::to_value(&gateway_secret).unwrap();
    let mut value = spawn_config(key, address, &argv_file, read, continued, create);
    value["secret_key"] = gateway_secret_json.clone();

    let file = config_file(&dir, value);
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    assert!(
        wait_file(&argv_file, Duration::from_secs(2)).await,
        "enabled pi_host did not spawn the fake adapter"
    );
    let recorded: Vec<String> =
        serde_json::from_slice(&std::fs::read(&argv_file).unwrap()).unwrap();
    assert_eq!(
        recorded,
        expected_spawn_argv(
            &fake_adapter_executable(),
            address,
            &dir,
            read,
            continued,
            create
        )
    );

    let token_value = token_value();
    assert!(
        recorded
            .iter()
            .all(|argument| !argument.contains(&token_value)),
        "token value leaked into adapter argv"
    );
    assert!(
        recorded
            .iter()
            .all(|argument| !argument.contains(PROVIDER_SENTINEL)),
        "provider credential leaked into adapter argv"
    );
    let gateway_secret_text = gateway_secret_json
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| gateway_secret_json.to_string());
    assert!(
        recorded
            .iter()
            .all(|argument| !argument.contains(&gateway_secret_text)),
        "Gateway secret key leaked into adapter argv"
    );
    assert!(!recorded.iter().any(|argument| matches!(
        argument.as_str(),
        "--token" | "--secret-key" | "--api-key" | "--password"
    )));

    assert!(wait_reachable(address, Duration::from_secs(2)).await);
    process.dispose().await.unwrap();
    assert!(
        wait_unreachable(address, Duration::from_secs(5)).await,
        "Gateway shutdown left its spawned adapter running"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn enabled_attach_never_kills_an_external_adapter() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let peer = SecretKey::generate();
    let address = free_address();
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();

    let mut external = spawn_fake_adapter(address, None);
    assert!(wait_reachable(address, Duration::from_secs(5)).await);

    let file = config_file(&dir, attach_config(key, address, peer));
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    assert!(wait_reachable(address, Duration::from_secs(2)).await);
    process.dispose().await.unwrap();
    assert!(
        wait_reachable(address, Duration::from_secs(2)).await,
        "Gateway shutdown killed an external adapter"
    );

    let _ = external.start_kill();
    let _ = external.wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_peers_see_no_new_capability_and_cannot_mutate_the_config() {
    let dir = TempDir::new().unwrap();
    let client_key = SecretKey::generate();
    let address = free_address();
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();

    let mut external = spawn_fake_adapter(address, None);
    assert!(wait_reachable(address, Duration::from_secs(5)).await);

    let file = config_file(
        &dir,
        attach_config(client_key.clone(), address, client_key.clone()),
    );
    let original = std::fs::read(&file.0).unwrap();
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();

    let client = Gateway::bind(client_config(client_key, process.addr().id))
        .await
        .unwrap();
    let peer = client.attach().dial(process.addr().clone()).await.unwrap();
    assert_eq!(peer.capabilities(), ["native_api", "session_pull"]);
    assert_eq!(
        peer.call(ApiRequest::Lookup {
            request_id: "remote-request".into()
        })
        .await
        .unwrap_err()
        .code,
        ErrorCode::GatewayUnavailable
    );
    drop(peer);

    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
    assert_eq!(std::fs::read(&file.0).unwrap(), original);
    assert!(
        wait_reachable(address, Duration::from_secs(2)).await,
        "remote activity stopped the external adapter"
    );

    let _ = external.start_kill();
    let _ = external.wait().await;
}
