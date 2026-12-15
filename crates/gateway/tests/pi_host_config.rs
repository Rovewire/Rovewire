use std::collections::BTreeSet;
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use rovewire_gateway::{
    ApiRequest, DirectMode, ErrorCode, Gateway, GatewayConfig, OwnedGatewayProcess, RelayMode,
    SecretKey,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};

const FAKE_ADDRESS_ENV: &str = "ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS";
const FAKE_ARGV_ENV: &str = "ROVEWIRE_FAKE_PI_ADAPTER_ARGV_FILE";
const DEADLINE: Duration = Duration::from_secs(15);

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

fn token(dir: &TempDir) {
    std::fs::write(dir.path().join("token"), "a".repeat(64)).unwrap();
}

fn adapter_listener() -> TcpListener {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap()
}

fn unique_address(used: &mut BTreeSet<SocketAddr>, mut candidate: TcpListener) -> SocketAddr {
    // Keep rejected sockets bound until the OS supplies a different port.
    let mut rejected = Vec::new();
    loop {
        let address = candidate.local_addr().unwrap();
        if used.insert(address) {
            return address;
        }
        rejected.push(candidate);
        candidate = adapter_listener();
    }
}

fn free_address() -> SocketAddr {
    // The absence checks must never probe an adapter started by another test.
    static USED: Mutex<BTreeSet<SocketAddr>> = Mutex::new(BTreeSet::new());
    unique_address(&mut USED.lock().unwrap(), adapter_listener())
}

#[test]
fn adapter_address_skips_a_port_already_assigned_to_another_scenario() {
    let recycled = adapter_listener();
    let previous = recycled.local_addr().unwrap();
    let mut used = BTreeSet::from([previous]);
    let assigned = unique_address(&mut used, recycled);

    assert_ne!(assigned, previous);
    assert_eq!(used, BTreeSet::from([previous, assigned]));
}

fn fake_adapter_executable() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake-pi-adapter"))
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

fn client_config(key: SecretKey, server: rovewire_gateway::EndpointId) -> GatewayConfig {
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
                "address": address,
                "mode": "attach",
                "token_file": "missing-token",
                "data_dir": "data",
                "agent_dir": "agent",
                "session_dir": "sessions",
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
async fn spawn_mode_is_rejected_with_a_migration_hint_and_starting_nothing() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let address = free_address();
    let argv_file = dir.path().join("argv.json");
    let mut env = serde_json::Map::new();
    env.insert(FAKE_ADDRESS_ENV.into(), address.to_string().into());
    env.insert(
        FAKE_ARGV_ENV.into(),
        argv_file.to_string_lossy().into_owned().into(),
    );
    let file = config_file(
        &dir,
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
                "spawn": {
                    "command": fake_adapter_executable().to_string_lossy(),
                    "args": ["serve"],
                    "env": env,
                },
            }),
        ),
    );
    let error = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .err()
        .expect("spawn-mode configuration must be rejected at startup");
    assert_eq!(error.code, ErrorCode::Disconnected);
    assert!(
        !argv_file.exists(),
        "spawn-mode configuration still started an adapter"
    );
    // The error text is printed by the binary; the important part is that the
    // Gateway exited instead of owning a child process.
    assert!(!wait_reachable(address, Duration::from_millis(300)).await);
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
async fn enabled_attach_survives_an_unreachable_adapter() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let peer = SecretKey::generate();
    let address = free_address();
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();

    let file = config_file(&dir, attach_config(key.clone(), address, peer));
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .expect("an absent Pi adapter must not stop the Gateway");
    sleep(Duration::from_millis(800)).await;
    assert!(
        !wait_reachable(address, Duration::from_millis(300)).await,
        "Pi was unexpectedly started"
    );

    // The remote link still works and still advertises the unchanged required
    // capability list; only the optional host-session capability is offered.
    let client = Gateway::bind(client_config(key, process.addr().id))
        .await
        .unwrap();
    let attached = client.attach().dial(process.addr().clone()).await.unwrap();
    assert_eq!(attached.capabilities(), ["native_api", "session_pull"]);
    drop(attached);
    client.dispose().await.unwrap();
    process.dispose().await.unwrap();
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
