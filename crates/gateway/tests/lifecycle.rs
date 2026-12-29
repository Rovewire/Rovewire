//! End-to-end lifecycle tests for the terminal entry point, the single-instance
//! lock, and `adapter_lifecycle_v1` notifications.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rovewire_gateway::lifecycle::{InstanceLockRecord, LOCK_FILE, read_instance_lock};
use rovewire_gateway::{GatewayError, InstanceLock, LockAcquisition, SecretKey};
use rovewire_host_adapter::{AdapterLifecycleAck, AdapterLifecycleFrame};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::process::{Child, Command};

const PASSWORD_TOKEN: &str = "a";

fn token(dir: &TempDir) {
    std::fs::write(dir.path().join("token"), PASSWORD_TOKEN.repeat(64)).unwrap();
}

fn workspace(dir: &TempDir) {
    std::fs::create_dir(dir.path().join("workspace")).unwrap();
    std::fs::create_dir(dir.path().join("data")).unwrap();
    std::fs::create_dir(dir.path().join("agent")).unwrap();
    std::fs::create_dir(dir.path().join("sessions")).unwrap();
}

fn attach_config(dir: &TempDir, address: SocketAddr) -> PathBuf {
    let key = SecretKey::generate();
    let path = dir.path().join("gateway.json");
    let value = json!({
        "bind_addr": "127.0.0.1:0",
        "allowed_peers": [key.public()],
        "pi_host": {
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
                    "read_peers": [key.public()],
                    "continue_peers": [key.public()],
                    "create_peers": [key.public()]
                }
            }
        }
    });
    std::fs::write(&path, value.to_string()).unwrap();
    path
}

fn disabled_config(dir: &TempDir, address: SocketAddr) -> PathBuf {
    let key = SecretKey::generate();
    let path = dir.path().join("gateway.json");
    let value = json!({
        "bind_addr": "127.0.0.1:0",
        "allowed_peers": [key.public()],
        "pi_host": {
            "enabled": false,
            "mode": "attach",
            "address": address,
            "token_file": "missing-token",
        }
    });
    std::fs::write(&path, value.to_string()).unwrap();
    path
}

fn plain_config(dir: &TempDir) -> PathBuf {
    let key = SecretKey::generate();
    let path = dir.path().join("gateway.json");
    let value = json!({
        "bind_addr": "127.0.0.1:0",
        "allowed_peers": [key.public()],
    });
    std::fs::write(&path, value.to_string()).unwrap();
    path
}

#[tokio::test]
async fn start_reports_the_occupied_udp_address() {
    let dir = TempDir::new().unwrap();
    let held = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr = held.local_addr().unwrap();
    let config = dir.path().join("gateway.json");
    std::fs::write(
        &config,
        json!({ "bind_addr": addr, "allowed_peers": [] }).to_string(),
    )
    .unwrap();

    let mut command = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"));
    command
        .args(["start", "--config"])
        .arg(config)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .expect("Gateway should fail promptly on a bind conflict")
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(
        stderr.contains(&format!("UDP address {addr}: address already in use")),
        "{stderr}"
    );
    assert!(output.stdout.is_empty(), "no readiness frame on failure");
    drop(held);
}

struct RunningGateway {
    child: Child,
    /// The readiness frame the Gateway wrote to stdout.
    endpoint: Value,
    config: PathBuf,
}

impl RunningGateway {
    async fn start(config: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
            .arg("start")
            .arg("--config")
            .arg(config)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let endpoint = tokio::time::timeout(Duration::from_secs(40), async {
            use tokio::io::AsyncBufReadExt;
            let mut line = String::new();
            let mut reader = tokio::io::BufReader::new(&mut stdout);
            reader.read_line(&mut line).await.unwrap();
            serde_json::from_str::<Value>(line.trim()).expect("readiness endpoint")
        })
        .await
        .expect("Gateway did not announce readiness");
        Self {
            child,
            endpoint,
            config: config.to_path_buf(),
        }
    }

    async fn status(&self) -> String {
        let output = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
            .arg("status")
            .arg("--config")
            .arg(&self.config)
            .output()
            .await
            .unwrap();
        assert!(output.status.success(), "status exited with {output:?}");
        String::from_utf8(output.stdout).unwrap()
    }

    async fn stop(&self) {
        let output = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
            .arg("stop")
            .arg("--config")
            .arg(&self.config)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "stop failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[allow(dead_code)]
    async fn wait_exit(&mut self) -> std::process::ExitStatus {
        tokio::time::timeout(Duration::from_secs(30), self.child.wait())
            .await
            .expect("Gateway did not exit")
            .unwrap()
    }

    fn pid(&self) -> Option<u32> {
        self.child.id()
    }
}

struct MockAdapter {
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    log: PathBuf,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockAdapter {
    fn start(legacy: bool, log: PathBuf) -> Self {
        // Bind port zero directly: a free-then-rebind helper can lose the port
        // to a parallel test between the two binds.
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        listener.set_nonblocking(true).unwrap();
        let thread_stop = stop.clone();
        let thread_log = log.clone();
        let handle = std::thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
                        let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
                        let mut header = [0; 4];
                        if stream.read_exact(&mut header).is_err() {
                            continue; // readiness probe, not a protocol frame
                        }
                        let size = u32::from_be_bytes(header) as usize;
                        if size == 0 || size > 64 * 1024 {
                            continue;
                        }
                        let mut body = vec![0; size];
                        if stream.read_exact(&mut body).is_err() {
                            continue;
                        }
                        if let Some(frame) = AdapterLifecycleFrame::decode_body(&body) {
                            append_log(
                                &thread_log,
                                &json!({
                                    "event": frame.lifecycle.event.as_str(),
                                    "gateway_instance": frame.lifecycle.gateway_instance,
                                }),
                            );
                            if legacy {
                                let _ = write_frame(
                                    &mut stream,
                                    &json!({"ok": false, "error": {"code": "invalid_request", "message": "unsupported"}}),
                                );
                                continue;
                            }
                            let ack = AdapterLifecycleAck::accepted(frame.lifecycle.event);
                            let _ = ack.write_to(&mut stream);
                            if frame.lifecycle.event.as_str() == "gateway_recovered" {
                                // The adapter's own handshake, not a Gateway
                                // authentication result.
                                append_log(&thread_log, &json!({"event": "handshake"}));
                            }
                            continue;
                        }
                        // No RPC operation should ever be invoked by recovery.
                        let request: Value = serde_json::from_slice(&body).unwrap_or_default();
                        append_log(
                            &thread_log,
                            &json!({"event": "rpc", "op": request["request"]["op"], "raw": String::from_utf8_lossy(&body)}),
                        );
                        let _ = write_frame(
                            &mut stream,
                            &json!({"ok": false, "error": {"code": "invalid_request", "message": "mock"}}),
                        );
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            address,
            stop,
            log,
            handle: Some(handle),
        }
    }

    fn events(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.log)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    fn wait_event(&self, event: &str, duration: Duration) -> bool {
        let deadline = Instant::now() + duration;
        while Instant::now() < deadline {
            if self.events().iter().any(|value| value["event"] == event) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }
}

impl Drop for MockAdapter {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn append_log(path: &Path, value: &Value) {
    let mut line = serde_json::to_string(value).unwrap();
    line.push('\n');
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| file.write_all(line.as_bytes()));
}

fn write_frame(stream: &mut TcpStream, value: &Value) -> std::io::Result<()> {
    let body = serde_json::to_vec(value).unwrap();
    stream.write_all(&(body.len() as u32).to_be_bytes())?;
    stream.write_all(&body)?;
    stream.flush()
}

fn lock_record(dir: &TempDir) -> InstanceLockRecord {
    read_instance_lock(dir.path()).expect("instance lock")
}

fn try_start(dir: &TempDir, address: SocketAddr) -> Result<LockAcquisition, GatewayError> {
    InstanceLock::acquire(
        dir.path(),
        "test".into(),
        "gateway.json".into(),
        address,
        None,
    )
}

fn hold_instance(dir: &TempDir, address: SocketAddr) -> InstanceLock {
    match try_start(dir, address).unwrap() {
        LockAcquisition::Acquired(lock) => lock,
        LockAcquisition::AlreadyRunning(_) => panic!("unexpected existing owner"),
    }
}

fn control_command(config: &Path, op: &str) -> Command {
    let mut cli = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"));
    cli.arg(op)
        .arg("--config")
        .arg(config)
        .env_remove("ROVEWIRE_GATEWAY_DATA_DIR")
        .env_remove("ROVEWIRE_BRIDGE_LIFETIME")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cli
}

async fn assert_unconfirmed(config: &Path) {
    for op in ["status", "stop"] {
        let output =
            tokio::time::timeout(Duration::from_secs(8), control_command(config, op).output())
                .await
                .expect("control probe exceeded its deadline")
                .unwrap();
        assert!(!output.status.success(), "{op}: {output:?}");
        assert!(output.stdout.is_empty(), "{op}: {output:?}");
        assert!(!output.stderr.is_empty(), "{op}: missing diagnosis");
    }
}

#[tokio::test]
async fn control_does_not_report_an_unresponsive_owner_as_stopped() {
    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let owner = hold_instance(&dir, listener.local_addr().unwrap());
    assert_unconfirmed(&config).await;
    assert_eq!(owner.record(), &lock_record(&dir));
}

#[tokio::test]
async fn control_distinguishes_missing_or_invalid_metadata_from_a_free_directory() {
    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    let owner = hold_instance(&dir, SocketAddr::from((Ipv4Addr::LOCALHOST, 0)));
    let path = dir.path().join(LOCK_FILE);
    std::fs::remove_file(&path).unwrap();
    assert_unconfirmed(&config).await;
    drop(owner);
    std::fs::write(&path, b"{").unwrap();
    assert_unconfirmed(&config).await;
}

#[tokio::test]
async fn control_rejects_a_recycled_address_without_stopping_the_other_gateway() {
    let live = TempDir::new().unwrap();
    let mut other = RunningGateway::start(&plain_config(&live)).await;
    let stale = TempDir::new().unwrap();
    let config = plain_config(&stale);
    let current = lock_record(&live);
    let mut wrong_pid = current.clone();
    wrong_pid.pid = std::process::id();
    let mut wrong_config = current.clone();
    wrong_config.config_path = config.display().to_string();
    let mut wrong_version = current.clone();
    wrong_version.version += 1;
    for record in [wrong_pid, wrong_config, wrong_version] {
        std::fs::write(
            stale.path().join(LOCK_FILE),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        assert_unconfirmed(&config).await;
        let output = control_command(&config, "bridge")
            .arg("--attach-only")
            .output()
            .await
            .unwrap();
        assert!(!output.status.success(), "{output:?}");
        assert!(output.stdout.is_empty());
    }
    assert!(other.status().await.contains("gateway: running"));
    other.stop().await;
    assert!(other.wait_exit().await.success());
}

async fn bridge_config(dir: &TempDir) -> (PathBuf, String) {
    let config = dir.path().join("gateway.json");
    let identity = tokio::time::timeout(
        Duration::from_secs(10),
        control_command(&config, "bridge")
            .arg("--print-identity")
            .output(),
    )
    .await
    .expect("bridge identity expired")
    .unwrap();
    assert!(identity.status.success(), "{identity:?}");
    let key = String::from_utf8(identity.stdout).unwrap();
    let settings = json!({
        "allowed_peers": [key.trim()],
        "bind_addr": "127.0.0.1:0",
        "relay": false
    });
    std::fs::write(&config, settings.to_string()).unwrap();
    (config, key.trim().to_owned())
}

async fn bridge_before_hello(config: &Path, key: &str, attach_only: bool) -> Child {
    use tokio::io::AsyncReadExt;
    let mut command = control_command(config, "bridge");
    if attach_only {
        command.arg("--attach-only");
    }
    let mut bridge = command.stdin(Stdio::piped()).spawn().unwrap();
    let stdout = bridge.stdout.as_mut().unwrap();
    let ready = tokio::time::timeout(Duration::from_secs(20), async {
        let size = stdout.read_u32().await.unwrap();
        assert!(size <= 16 * 1024);
        let mut bytes = vec![0; size as usize];
        stdout.read_exact(&mut bytes).await.unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    })
    .await
    .expect("bridge readiness expired");
    assert_eq!(ready["identity"], key);
    bridge
}

#[tokio::test]
async fn bridge_child_observes_lifetime_eof_already_present_at_startup() {
    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    let (reader, writer) = std::io::pipe().unwrap();
    // The bridge can die immediately after spawn, before the child runs.
    // Keep stdout readable so a broken readiness write cannot end the test.
    drop(writer);
    let child = control_command(&config, "start")
        .env("ROVEWIRE_BRIDGE_LIFETIME", "stdin")
        .stdin(reader)
        .spawn()
        .unwrap();
    let output = tokio::time::timeout(Duration::from_secs(12), child.wait_with_output())
        .await
        .expect("Gateway ignored the closed lifetime pipe")
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(!dir.path().join(LOCK_FILE).exists());
}

#[tokio::test]
async fn host_eof_interrupts_bridge_connect_before_readiness() {
    use rovewire_gateway::{ControlServer, ControlStatus, EndpointAddr, PiStatus};
    use tokio::time::timeout;

    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    // Publish a reachable control endpoint but leave the QUIC handshake
    // unanswered. Its first datagram is the barrier for closing host stdin.
    let socket = tokio::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let endpoint = EndpointAddr::new(SecretKey::generate().public())
        .with_ip_addr(socket.local_addr().unwrap());
    let status = ControlStatus {
        gateway: "running".into(),
        pid: std::process::id(),
        instance: endpoint.id.to_string(),
        endpoint: Some(serde_json::to_string(&endpoint).unwrap()),
        config: "gateway.json".into(),
        pi: "disabled".into(),
        started_at_unix_ms: 0,
    };
    let (control, stop) =
        ControlServer::bind(Arc::new(std::sync::Mutex::new(status)), PiStatus::Disabled)
            .await
            .unwrap();
    let owner = hold_instance(&dir, control.address);
    let mut bridge = control_command(&config, "bridge")
        .arg("--attach-only")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut packet = vec![0; 65_535];
    timeout(Duration::from_secs(12), socket.recv_from(&mut packet))
        .await
        .expect("bridge never attempted to connect")
        .unwrap();
    drop(bridge.stdin.take());
    let output = timeout(Duration::from_secs(5), bridge.wait_with_output())
        .await
        .expect("host EOF did not interrupt bridge startup")
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(output.stdout.is_empty());
    assert!(!*stop.borrow());
    assert_eq!(&lock_record(&dir), owner.record());
}

#[tokio::test]
async fn killing_bridge_before_hello_releases_its_gateway() {
    let dir = TempDir::new().unwrap();
    let (config, key) = bridge_config(&dir).await;
    let mut bridge = bridge_before_hello(&config, &key, false).await;
    let owned = lock_record(&dir);
    assert_eq!(owned.status().unwrap().pid, owned.pid);

    // Keep the host input open. Only the bridge's death can close the
    // lifetime writer. The Gateway inherits stderr, so waiting for its EOF
    // also waits for the grandchild without polling a potentially reused PID.
    let _input = bridge.stdin.take().unwrap();
    bridge.start_kill().unwrap();
    let exited = tokio::time::timeout(Duration::from_secs(12), bridge.wait_with_output()).await;
    if exited.is_err() {
        let _ = owned.request_stop();
    }
    let output = exited.expect("orphaned Gateway held stderr open").unwrap();
    assert!(!output.status.success(), "{output:?}");
    assert!(!dir.path().join(LOCK_FILE).exists());
    assert!(owned.status().is_err());
}

#[tokio::test]
async fn bridge_loss_preserves_an_independently_started_gateway() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let dir = TempDir::new().unwrap();
    let (config, key) = bridge_config(&dir).await;
    // A normal terminal start must tolerate EOF on its own stdin.
    let mut gateway = control_command(&config, "start").spawn().unwrap();
    let mut stdout = BufReader::new(gateway.stdout.take().unwrap());
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(20), stdout.read_line(&mut line))
        .await
        .expect("terminal Gateway readiness expired")
        .unwrap();
    let _: Value = serde_json::from_str(&line).unwrap();
    let owner = lock_record(&dir);
    assert_eq!(gateway.id(), Some(owner.pid));
    for attach_only in [false, true] {
        let mut bridge = bridge_before_hello(&config, &key, attach_only).await;
        if attach_only {
            bridge.start_kill().unwrap();
        } else {
            drop(bridge.stdin.take());
        }
        let output = tokio::time::timeout(Duration::from_secs(12), bridge.wait_with_output())
            .await
            .expect("attached bridge did not exit")
            .unwrap();
        assert_eq!(output.status.success(), !attach_only, "{output:?}");
        assert_eq!(lock_record(&dir), owner);
        assert_eq!(owner.status().unwrap().pid, owner.pid);
    }
    owner.request_stop().unwrap();
    let status = tokio::time::timeout(Duration::from_secs(12), gateway.wait())
        .await
        .expect("terminal Gateway did not exit")
        .unwrap();
    assert!(status.success());
}

#[tokio::test]
async fn bridge_exit_keeps_the_original_owner_when_metadata_changes() {
    let live = TempDir::new().unwrap();
    let mut other = RunningGateway::start(&plain_config(&live)).await;
    let dir = TempDir::new().unwrap();
    let (config, key) = bridge_config(&dir).await;
    let mut bridge = bridge_before_hello(&config, &key, false).await;
    let owned = lock_record(&dir);
    assert_ne!(Some(owned.pid), other.pid());

    // A stale reader could otherwise stop the unrelated process on stdin EOF.
    let replacement = lock_record(&live);
    std::fs::write(
        dir.path().join(LOCK_FILE),
        serde_json::to_vec(&replacement).unwrap(),
    )
    .unwrap();
    drop(bridge.stdin.take());
    let output = tokio::time::timeout(Duration::from_secs(12), bridge.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(rovewire_gateway::probe_control(owned.control_address).is_none());
    assert_eq!(lock_record(&dir), replacement);
    assert!(other.status().await.contains("gateway: running"));
    other.stop().await;
    assert!(other.wait_exit().await.success());
}

#[tokio::test]
async fn control_stops_only_on_the_verified_connection_and_waits_for_release() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let owner = hold_instance(&dir, listener.local_addr().unwrap());
    let mut child = control_command(&config, "stop").spawn().unwrap();
    let (stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    let request = lines.next_line().await.unwrap().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&request).unwrap()["op"],
        "status"
    );
    let reply = json!({"ok": true, "status": {
        "gateway": "running", "pid": owner.record().pid, "instance": "endpoint",
        "config": owner.record().config_path, "pi": "disabled",
        "started_at_unix_ms": owner.record().started_at_unix_ms
    }});
    writer
        .write_all(format!("{reply}\n").as_bytes())
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(3), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .expect("stop must stay on the verified connection");
    assert_eq!(
        serde_json::from_str::<Value>(&request).unwrap()["op"],
        "stop"
    );
    writer.write_all(b"{\"ok\":true}\n").await.unwrap();
    drop(writer);
    drop(lines);
    drop(listener);
    // Shutdown has begun but the owner is still disposing of its adapters.
    assert!(
        tokio::time::timeout(Duration::from_millis(350), child.wait())
            .await
            .is_err()
    );
    drop(owner);
    let output = tokio::time::timeout(Duration::from_secs(4), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        "gateway: stopped"
    );
}

#[test]
fn instance_lock_survives_an_unanswered_control_probe() {
    let dir = TempDir::new().unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let owner = hold_instance(&dir, address);

    // The socket is listening but nobody reads or answers the status request.
    assert!(try_start(&dir, address).is_err());
    assert_eq!(&lock_record(&dir), owner.record());
    drop(owner);
    assert!(read_instance_lock(dir.path()).is_none());
    drop(hold_instance(&dir, address));
}

#[test]
fn instance_lock_does_not_replace_an_unresponsive_legacy_owner() {
    let dir = TempDir::new().unwrap();
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let existing = hold_instance(&dir, address).record().clone();
    std::fs::write(
        dir.path().join(LOCK_FILE),
        serde_json::to_vec(&existing).unwrap(),
    )
    .unwrap();
    assert!(try_start(&dir, address).is_err());
    assert_eq!(lock_record(&dir), existing);
}

#[test]
fn instance_lock_outlives_missing_metadata_and_preserves_a_replaced_record() {
    let dir = TempDir::new().unwrap();
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let owner = hold_instance(&dir, address);
    let path = dir.path().join(LOCK_FILE);
    std::fs::remove_file(&path).unwrap();
    assert!(try_start(&dir, address).is_err());
    let mut replacement = owner.record().clone();
    replacement.config_fingerprint = "other".into();
    std::fs::write(&path, serde_json::to_vec(&replacement).unwrap()).unwrap();
    drop(owner);
    assert_eq!(lock_record(&dir), replacement);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn instance_lock_recovers_after_the_gateway_exits_without_cleanup() {
    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    let mut first = RunningGateway::start(&config).await;
    let original = lock_record(&dir);
    first.child.kill().await.unwrap();
    assert_eq!(lock_record(&dir), original);
    std::fs::write(dir.path().join("gateway.lock.pending"), b"{").unwrap();

    let mut next = RunningGateway::start(&config).await;
    assert_eq!(Some(lock_record(&dir).pid), next.pid());
    assert!(!dir.path().join("gateway.lock.pending").exists());
    assert_eq!(next.endpoint["id"], first.endpoint["id"]);
    next.stop().await;
    assert!(next.wait_exit().await.success());
    assert!(read_instance_lock(dir.path()).is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn consecutive_starts_reuse_one_process_and_status_never_spawns() {
    let dir = TempDir::new().unwrap();
    let config = plain_config(&dir);
    let mut first = RunningGateway::start(&config).await;
    let first_pid = first.pid().unwrap();
    assert!(
        first.endpoint.get("id").is_some(),
        "readiness frame has an id"
    );
    assert_eq!(lock_record(&dir).pid, first_pid);

    let output = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
        .arg("start")
        .arg("--config")
        .arg(&config)
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "second start failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reused = String::from_utf8(output.stdout).unwrap();
    assert!(reused.contains("already running"), "{reused}");
    assert_eq!(lock_record(&dir).pid, first_pid);

    // status reads the lock and probes; it never binds or spawns. Running it
    // before a Gateway exists must leave no lock behind.
    let idle = TempDir::new().unwrap();
    let idle_config = plain_config(&idle);
    let status = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
        .arg("status")
        .arg("--config")
        .arg(&idle_config)
        .output()
        .await
        .unwrap();
    assert!(status.status.success());
    let text = String::from_utf8(status.stdout).unwrap();
    assert!(text.contains("gateway: stopped"), "{text}");
    assert!(
        !idle.path().join("gateway.lock").exists(),
        "status created an instance lock"
    );

    let running = first.status().await;
    assert!(running.contains("gateway: running"), "{running}");
    assert!(running.contains(&format!("pid: {first_pid}")), "{running}");

    first.stop().await;
    assert!(first.wait_exit().await.success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pi_unavailable_keeps_the_gateway_running_and_status_reports_it() {
    let dir = TempDir::new().unwrap();
    token(&dir);
    workspace(&dir);
    // Port 1 on loopback is reserved and never listens in these tests.
    let missing: SocketAddr = "127.0.0.1:1".parse().unwrap();
    let config = attach_config(&dir, missing);
    let mut gateway = RunningGateway::start(&config).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    let status = gateway.status().await;
    assert!(status.contains("gateway: running"), "{status}");
    assert!(status.contains("pi: unavailable"), "{status}");
    let registry: Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("adapters.json")).expect("adapter registry"),
    )
    .unwrap();
    let record = &registry["adapters"][0];
    assert_eq!(record["instance_id"], "pi-default");
    assert_eq!(record["address"], missing.to_string());
    assert_eq!(record["enabled"], true);
    assert!(record["token_file"].as_str().unwrap().ends_with("token"));
    assert!(!record["authorized_peers"].as_array().unwrap().is_empty());
    gateway.stop().await;
    assert!(gateway.wait_exit().await.success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn orderly_stop_sends_gateway_stopped_to_every_registered_adapter() {
    let dir = TempDir::new().unwrap();
    token(&dir);
    workspace(&dir);
    let log = dir.path().join("adapter.log");
    let adapter = MockAdapter::start(false, log);
    let config = attach_config(&dir, adapter.address);
    let mut gateway = RunningGateway::start(&config).await;
    gateway.stop().await;
    assert!(gateway.wait_exit().await.success());
    assert!(
        adapter.wait_event("gateway_stopped", Duration::from_secs(5)),
        "adapter did not receive gateway_stopped: {:?}",
        adapter.events()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_sends_gateway_recovered_and_the_adapter_rehandshakes_without_prompt_replay() {
    let dir = TempDir::new().unwrap();
    token(&dir);
    workspace(&dir);
    let log = dir.path().join("adapter.log");
    let adapter = MockAdapter::start(false, log);
    let config = attach_config(&dir, adapter.address);

    let mut first = RunningGateway::start(&config).await;
    first.stop().await;
    assert!(first.wait_exit().await.success());
    assert!(adapter.wait_event("gateway_stopped", Duration::from_secs(5)));

    let mut second = RunningGateway::start(&config).await;
    assert!(
        adapter.wait_event("gateway_recovered", Duration::from_secs(5)),
        "adapter did not receive gateway_recovered: {:?}",
        adapter.events()
    );
    assert!(
        adapter.wait_event("handshake", Duration::from_secs(5)),
        "adapter did not re-handshake after recovery"
    );
    let events = adapter.events();
    assert!(
        !events.iter().any(|event| event["event"] == "rpc"),
        "recovery invoked an adapter RPC or replayed a prompt: {events:?}"
    );
    let status = second.status().await;
    assert!(status.contains("gateway: running"), "{status}");
    second.stop().await;
    assert!(second.wait_exit().await.success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_old_adapter_that_ignores_lifecycle_messages_does_not_break_shutdown_or_start() {
    let dir = TempDir::new().unwrap();
    token(&dir);
    workspace(&dir);
    let log = dir.path().join("adapter.log");
    let adapter = MockAdapter::start(true, log);
    let config = attach_config(&dir, adapter.address);

    let mut first = RunningGateway::start(&config).await;
    first.stop().await;
    assert!(
        first.wait_exit().await.success(),
        "old adapter rejection broke the Gateway"
    );

    // The adapter is still running; a restart must not fail because its
    // lifecycle answer was an ordinary RPC error frame.
    let mut second = RunningGateway::start(&config).await;
    let status = second.status().await;
    assert!(status.contains("gateway: running"), "{status}");
    second.stop().await;
    assert!(second.wait_exit().await.success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn help_lists_the_documented_commands() {
    let output = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"))
        .arg("--help")
        .output()
        .await
        .unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    for expected in [
        "start",
        "status",
        "stop",
        "--config",
        "%APPDATA%",
        "XDG_CONFIG_HOME",
    ] {
        assert!(
            text.contains(expected),
            "help is missing {expected:?}: {text}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn start_discovers_the_default_configuration_without_arguments() {
    let dir = TempDir::new().unwrap();
    #[cfg(windows)]
    let config = {
        let appdata = dir.path().join("appdata");
        std::fs::create_dir_all(appdata.join("Rovewire")).unwrap();
        let config = appdata.join("Rovewire").join("gateway.json");
        let key = SecretKey::generate();
        std::fs::write(
            &config,
            json!({
                "bind_addr": "127.0.0.1:0",
                "allowed_peers": [key.public()],
            })
            .to_string(),
        )
        .unwrap();
        config
    };
    #[cfg(not(windows))]
    let config = {
        let xdg = dir.path().join("xdg");
        std::fs::create_dir_all(xdg.join("rovewire")).unwrap();
        let config = xdg.join("rovewire").join("gateway.json");
        let key = SecretKey::generate();
        std::fs::write(
            &config,
            json!({
                "bind_addr": "127.0.0.1:0",
                "allowed_peers": [key.public()],
            })
            .to_string(),
        )
        .unwrap();
        config
    };

    let mut command = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"));
    command
        .arg("start")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.env("APPDATA", dir.path().join("appdata"));
    #[cfg(not(windows))]
    command.env("XDG_CONFIG_HOME", dir.path().join("xdg"));
    let mut child = command.spawn().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(40), async {
        use tokio::io::AsyncBufReadExt;
        tokio::io::BufReader::new(&mut stdout)
            .read_line(&mut line)
            .await
            .unwrap();
    })
    .await
    .expect("default-config start did not announce readiness");
    assert!(serde_json::from_str::<Value>(line.trim()).is_ok(), "{line}");
    assert!(config.exists());

    let mut status_command = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"));
    status_command.arg("status");
    #[cfg(windows)]
    status_command.env("APPDATA", dir.path().join("appdata"));
    #[cfg(not(windows))]
    status_command.env("XDG_CONFIG_HOME", dir.path().join("xdg"));
    let status = status_command.output().await.unwrap();
    assert!(status.status.success());
    let text = String::from_utf8(status.stdout).unwrap();
    assert!(text.contains("gateway: running"), "{text}");

    let mut stop_command = Command::new(env!("CARGO_BIN_EXE_rovewire-gateway"));
    stop_command.arg("stop");
    #[cfg(windows)]
    stop_command.env("APPDATA", dir.path().join("appdata"));
    #[cfg(not(windows))]
    stop_command.env("XDG_CONFIG_HOME", dir.path().join("xdg"));
    let stop = stop_command.output().await.unwrap();
    assert!(
        stop.status.success(),
        "{}",
        String::from_utf8_lossy(&stop.stderr)
    );
    let _ = tokio::time::timeout(Duration::from_secs(30), child.wait()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enabled_false_stays_disabled_across_status_and_restart() {
    let dir = TempDir::new().unwrap();
    let log = dir.path().join("adapter.log");
    let adapter = MockAdapter::start(false, log);
    let config = disabled_config(&dir, adapter.address);

    let mut first = RunningGateway::start(&config).await;
    let status = first.status().await;
    assert!(status.contains("pi: disabled"), "{status}");
    first.stop().await;
    assert!(first.wait_exit().await.success());

    let mut second = RunningGateway::start(&config).await;
    let status = second.status().await;
    assert!(status.contains("pi: disabled"), "{status}");
    second.stop().await;
    assert!(second.wait_exit().await.success());

    assert!(
        adapter.events().is_empty(),
        "disabled pi_host was contacted: {:?}",
        adapter.events()
    );
}

#[tokio::test]
async fn desktop_bridge_rejects_a_different_running_owner_without_stopping_it() {
    let dir = TempDir::new().unwrap();
    let (config, _) = bridge_config(&dir).await;
    let mut gateway = RunningGateway::start(&config).await;
    let pid = gateway.child.id().unwrap();
    let wrong_pid = std::process::id();
    assert_ne!(pid, wrong_pid);
    let mut child = control_command(&config, "bridge")
        .args(["--attach-only", "--owner-pid", &wrong_pid.to_string()])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let input = child.stdin.take().unwrap();
    let failed = tokio::time::timeout(Duration::from_secs(20), child.wait_with_output())
        .await
        .expect("wrong owner was not rejected")
        .unwrap();
    drop(input);
    assert!(!failed.status.success());
    assert!(String::from_utf8_lossy(&failed.stderr).contains("owner changed"));
    assert!(failed.stdout.is_empty());
    assert_eq!(lock_record(&dir).status().unwrap().pid, pid);
    gateway.stop().await;
    assert!(gateway.child.wait().await.unwrap().success());
}

#[tokio::test]
async fn owner_pid_never_starts_a_gateway_and_eof_cancels_early_attachment() {
    let dir = TempDir::new().unwrap();
    let (config, _) = bridge_config(&dir).await;
    let pid = std::process::id().to_string();
    for args in [
        vec!["--owner-pid", &pid],
        vec!["--attach-only", "--owner-pid", "0"],
    ] {
        let failed = control_command(&config, "bridge")
            .args(args)
            .output()
            .await
            .unwrap();
        assert!(!failed.status.success());
        assert!(failed.stdout.is_empty());
    }
    let output = tokio::time::timeout(
        Duration::from_secs(10),
        control_command(&config, "bridge")
            .args(["--attach-only", "--owner-pid", &pid])
            .output(),
    )
    .await
    .expect("EOF must cancel waiting for the owner")
    .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(output.stdout.is_empty());
    assert!(!dir.path().join("gateway.lock").exists());
}
