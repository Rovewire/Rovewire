use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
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
const FAKE_PID_ENV: &str = "ROVEWIRE_FAKE_PI_ADAPTER_PID_FILE";
const FAKE_TEST: &str = "fake_pi_adapter_process";
const DEADLINE: Duration = Duration::from_secs(15);

/// Runs as a detached fake adapter when the supervisor spawns this test
/// binary with `--exact`. Without those variables it is an ordinary no-op test.
#[test]
fn fake_pi_adapter_process() {
    let Ok(address) = std::env::var(FAKE_ADDRESS_ENV) else {
        return;
    };
    if let Ok(pid_file) = std::env::var(FAKE_PID_ENV) {
        let _ = std::fs::write(pid_file, std::process::id().to_string());
    }
    let listener = TcpListener::bind(&address).expect("fake Pi adapter address");
    listener.set_nonblocking(true).unwrap();
    let started = std::time::Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(60) {
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => drop(stream),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return,
        }
    }
}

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

fn free_address() -> SocketAddr {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.local_addr().unwrap()
}

fn fake_pid_file(dir: &TempDir) -> PathBuf {
    dir.path().join("fake-adapter.pid")
}

fn fake_spawn_value(address: SocketAddr, pid_file: &Path) -> Value {
    let mut env = serde_json::Map::new();
    env.insert(FAKE_ADDRESS_ENV.into(), address.to_string().into());
    env.insert(
        FAKE_PID_ENV.into(),
        pid_file.to_string_lossy().into_owned().into(),
    );
    json!({
        "command": std::env::current_exe().unwrap().to_string_lossy(),
        "args": ["--exact", FAKE_TEST, "--test-threads=1"],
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
                    "read_peers": [peer.public()],
                    "continue_peers": [peer.public()],
                    "create_peers": [peer.public()]
                }
            }
        }),
    )
}

fn spawn_fake_adapter(address: SocketAddr, pid_file: &Path) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", FAKE_TEST, "--test-threads=1"])
        .env(FAKE_ADDRESS_ENV, address.to_string())
        .env(FAKE_PID_ENV, pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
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
    let pid_file = fake_pid_file(&dir);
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
                "spawn": fake_spawn_value(address, &pid_file),
            }),
        ),
    );
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    sleep(Duration::from_millis(700)).await;
    assert!(!pid_file.exists(), "disabled pi_host spawned an adapter");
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
    let pid_file = fake_pid_file(&dir);
    let mut external = spawn_fake_adapter(address, &pid_file);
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
async fn enabled_spawn_starts_the_adapter_and_shutdown_stops_it() {
    let dir = TempDir::new().unwrap();
    let key = SecretKey::generate();
    let address = free_address();
    let pid_file = fake_pid_file(&dir);
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();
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
                "spawn": fake_spawn_value(address, &pid_file),
            }),
        ),
    );
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    assert!(
        pid_file.exists(),
        "enabled pi_host did not spawn the adapter"
    );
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
    let pid_file = fake_pid_file(&dir);
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();

    let mut external = spawn_fake_adapter(address, &pid_file);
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
    let pid_file = fake_pid_file(&dir);
    token(&dir);
    std::fs::create_dir(dir.path().join("workspace")).unwrap();

    let mut external = spawn_fake_adapter(address, &pid_file);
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
