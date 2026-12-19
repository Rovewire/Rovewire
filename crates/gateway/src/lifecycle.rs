//! Local Gateway lifecycle: single-instance lock, control endpoint, persistent
//! adapter registry, and `adapter_lifecycle_v1` notifications.
//!
//! Everything here is loopback-only. It never changes the remote wire, the
//! Native API, or the Hello capability list. The registry only records how to
//! reach an adapter whose previous connection was lost; it is not an
//! authentication record and a delivered notification is not proof of a
//! successful handshake.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rovewire_host_adapter::{
    AdapterLifecycleAck, AdapterLifecycleFrame, AdapterLifecycleMessage, GatewayLifecycleEvent,
};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::{ErrorCode, GatewayError};

pub const LOCK_FILE: &str = "gateway.lock";
const GUARD_FILE: &str = "gateway.lock.guard";
pub const REGISTRY_FILE: &str = "adapters.json";
pub const LOCK_VERSION: u32 = 1;
pub const REGISTRY_VERSION: u32 = 1;
pub const CONTROL_PROBE_TIMEOUT: Duration = Duration::from_millis(700);
pub const NOTIFY_TIMEOUT: Duration = Duration::from_millis(500);

/// Published Gateway status metadata. An independent file lock owns the
/// data directory even when the control endpoint is unavailable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstanceLockRecord {
    pub version: u32,
    pub pid: u32,
    pub control_address: SocketAddr,
    pub config_fingerprint: String,
    pub config_path: String,
    /// Present when `pi_host` is enabled in attach mode. `None` means disabled
    /// or absent, so `status` reports `pi: disabled` without probing anything.
    pub pi_address: Option<SocketAddr>,
    pub started_at_unix_ms: u64,
}

pub enum LockAcquisition {
    Acquired(InstanceLock),
    AlreadyRunning(InstanceLockRecord),
}

pub struct InstanceLock {
    path: PathBuf,
    record: InstanceLockRecord,
    // Never unlink the guard: another process may already have its file open.
    guard: fs::File,
}

impl InstanceLock {
    /// Hold the OS lock for the full lifetime of the Gateway. Keep its file
    /// separate from the replaceable status record so readers never need the lock.
    pub fn acquire(
        data_dir: &Path,
        config_fingerprint: String,
        config_path: String,
        control_address: SocketAddr,
        pi_address: Option<SocketAddr>,
    ) -> Result<LockAcquisition, GatewayError> {
        fs::create_dir_all(data_dir).map_err(|_| GatewayError::unavailable())?;
        let path = data_dir.join(LOCK_FILE);
        let guard = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data_dir.join(GUARD_FILE))
            .map_err(|_| GatewayError::unavailable())?;
        match guard.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => {
                // Another owner may still be publishing its control address.
                let record = wait_for_lock_record(&path).ok_or_else(GatewayError::unavailable)?;
                return Self::reuse(record);
            }
            Err(fs::TryLockError::Error(_)) => return Err(GatewayError::unavailable()),
        }

        // A Gateway started before the guard was introduced can still be live.
        if path.try_exists().map_err(|_| GatewayError::unavailable())? {
            let record = wait_for_lock_record(&path).ok_or_else(GatewayError::unavailable)?;
            if record.version != LOCK_VERSION {
                return Err(GatewayError::unavailable());
            }
            if pid_is_alive(record.pid) {
                return Self::reuse(record);
            }
        }

        let record = InstanceLockRecord {
            version: LOCK_VERSION,
            pid: std::process::id(),
            control_address,
            config_fingerprint,
            config_path,
            pi_address,
            started_at_unix_ms: unix_ms(),
        };
        let pending = data_dir.join("gateway.lock.pending");
        // A previous owner may have exited between writing and publishing.
        match fs::remove_file(&pending) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(GatewayError::unavailable()),
        }
        let bytes = serde_json::to_vec(&record).map_err(|_| GatewayError::unavailable())?;
        let mut file = fs::File::create_new(&pending).map_err(|_| GatewayError::unavailable())?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| GatewayError::unavailable())?;
        drop(file);
        fs::rename(pending, &path).map_err(|_| GatewayError::unavailable())?;
        Ok(LockAcquisition::Acquired(Self {
            path,
            record,
            guard,
        }))
    }

    fn reuse(record: InstanceLockRecord) -> Result<LockAcquisition, GatewayError> {
        record.status()?;
        Ok(LockAcquisition::AlreadyRunning(record))
    }

    pub fn record(&self) -> &InstanceLockRecord {
        &self.record
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        // Remove only our own record while the guard still excludes a successor.
        let cleanup = if read_lock_record(&self.path).as_ref() == Some(&self.record) {
            fs::remove_file(&self.path)
        } else {
            Ok(())
        };
        // Closing this handle alone can leave the lock held by an inherited duplicate.
        let release = self.guard.unlock();

        if let Err(error) = cleanup
            && error.kind() != std::io::ErrorKind::NotFound
        {
            let _ = writeln!(
                std::io::stderr(),
                "rovewire-gateway: could not remove instance record: {:?}",
                error.kind()
            );
        }
        if let Err(error) = release {
            let _ = writeln!(
                std::io::stderr(),
                "rovewire-gateway: could not unlock instance guard: {:?}",
                error.kind()
            );
        }
    }
}

/// Control-plane status. `status` reads the lock and probes the endpoint; it
/// never spawns or otherwise changes a Gateway.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlStatus {
    pub gateway: String,
    pub pid: u32,
    pub instance: String,
    pub endpoint: Option<String>,
    pub config: String,
    pub pi: String,
    pub started_at_unix_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlRequest {
    pub op: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ControlReply {
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<ControlStatus>,
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn read_lock_record(path: &Path) -> Option<InstanceLockRecord> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn wait_for_lock_record(path: &Path) -> Option<InstanceLockRecord> {
    // Give a concurrent starter time to publish its record, including
    // older Gateways that write the metadata in place.
    for _ in 0..20 {
        if let Some(record) = read_lock_record(path) {
            return Some(record);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    None
}

pub fn read_instance_lock(data_dir: &Path) -> Option<InstanceLockRecord> {
    read_lock_record(&data_dir.join(LOCK_FILE))
}

fn unconfirmed_owner() -> GatewayError {
    GatewayError::new(
        ErrorCode::GatewayUnavailable,
        "could not confirm the running Gateway at its control address",
    )
}

/// Report absence only when no live process or held directory guard remains.
/// Missing metadata can be transient during startup and shutdown.
pub fn active_instance(data_dir: &Path) -> Result<Option<InstanceLockRecord>, GatewayError> {
    let record = match fs::read(data_dir.join(LOCK_FILE)) {
        Ok(bytes) => Some(
            serde_json::from_slice::<InstanceLockRecord>(&bytes)
                .map_err(|_| unconfirmed_owner())?,
        ),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(unconfirmed_owner()),
    };
    if let Some(record) = record {
        if record.version != LOCK_VERSION
            || record.pid == 0
            || !record.control_address.ip().is_loopback()
        {
            return Err(unconfirmed_owner());
        }
        if pid_is_alive(record.pid) {
            return Ok(Some(record));
        }
    }
    match fs::File::open(data_dir.join(GUARD_FILE)) {
        Ok(guard) => guard.try_lock_shared().map_err(|_| unconfirmed_owner())?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(unconfirmed_owner()),
    }
    Ok(None)
}

impl InstanceLockRecord {
    fn verified_control(&self) -> Result<(ControlConnection, ControlStatus), GatewayError> {
        if self.version != LOCK_VERSION || self.pid == 0 {
            return Err(unconfirmed_owner());
        }
        let mut connection =
            ControlConnection::open(self.control_address).ok_or_else(unconfirmed_owner)?;
        let status = connection
            .status()
            .filter(|s| s.gateway == "running" && s.pid == self.pid && s.config == self.config_path)
            .ok_or_else(unconfirmed_owner)?;
        Ok((connection, status))
    }

    pub fn status(&self) -> Result<ControlStatus, GatewayError> {
        self.verified_control().map(|(_, status)| status)
    }

    /// A second connection could reach a replacement listener on the same port.
    pub fn request_stop(&self) -> Result<(), GatewayError> {
        let (mut connection, _) = self.verified_control()?;
        if !connection.stop() {
            return Err(GatewayError::new(
                ErrorCode::GatewayUnavailable,
                "the verified Gateway did not acknowledge the stop request",
            ));
        }
        Ok(())
    }
}

struct ControlConnection(BufReader<TcpStream>);

impl ControlConnection {
    fn open(address: SocketAddr) -> Option<Self> {
        if !address.ip().is_loopback() {
            return None;
        }
        let stream = TcpStream::connect_timeout(&address, CONTROL_PROBE_TIMEOUT).ok()?;
        stream.set_read_timeout(Some(CONTROL_PROBE_TIMEOUT)).ok()?;
        stream.set_write_timeout(Some(CONTROL_PROBE_TIMEOUT)).ok()?;
        Some(Self(BufReader::new(stream)))
    }

    fn exchange(&mut self, request: &[u8]) -> Option<ControlReply> {
        self.0.get_mut().write_all(request).ok()?;
        let mut line = String::new();
        std::io::Read::take(&mut self.0, 64 * 1024)
            .read_line(&mut line)
            .ok()?;
        if !line.ends_with('\n') {
            return None;
        }
        serde_json::from_str::<ControlReply>(&line)
            .ok()
            .filter(|reply| reply.ok)
    }

    fn status(&mut self) -> Option<ControlStatus> {
        self.exchange(b"{\"op\":\"status\"}\n")?.status
    }

    fn stop(&mut self) -> bool {
        self.exchange(b"{\"op\":\"stop\"}\n")
            .is_some_and(|reply| reply.status.is_none())
    }
}

/// Probe an explicit loopback endpoint. For discovery use the instance record.
pub fn probe_control(address: SocketAddr) -> Option<ControlStatus> {
    ControlConnection::open(address)?.status()
}

/// Stop an explicitly addressed endpoint, without consulting a data directory.
pub fn request_stop(address: SocketAddr) -> bool {
    ControlConnection::open(address).is_some_and(|mut connection| connection.stop())
}

/// Whether `pi_host` is enabled, and where to probe it. A disabled host is
/// never probed or connected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PiStatus {
    Disabled,
    Attach(SocketAddr),
}

impl PiStatus {
    pub fn address(self) -> Option<SocketAddr> {
        match self {
            Self::Disabled => None,
            Self::Attach(address) => Some(address),
        }
    }

    pub async fn current(self) -> String {
        match self {
            Self::Disabled => "disabled".into(),
            Self::Attach(address) => {
                let reachable = matches!(
                    tokio::time::timeout(
                        Duration::from_millis(500),
                        tokio::net::TcpStream::connect(address)
                    )
                    .await,
                    Ok(Ok(_))
                );
                if reachable {
                    "available".into()
                } else {
                    "unavailable".into()
                }
            }
        }
    }
}

/// Shared control-plane status updated by the running Gateway.
pub type SharedControlStatus = Arc<Mutex<ControlStatus>>;

/// The running control server. It answers status probes and can request one
/// orderly shutdown.
pub struct ControlServer {
    pub address: SocketAddr,
    task: JoinHandle<()>,
}

impl ControlServer {
    /// Bind the control endpoint before the instance lock is published, so a
    /// concurrent starter never sees a lock whose endpoint cannot answer.
    pub async fn bind(
        status: SharedControlStatus,
        pi: PiStatus,
    ) -> std::io::Result<(Self, tokio::sync::watch::Receiver<bool>)> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let address = listener.local_addr()?;
        let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);
        let mut stopped = shutdown_rx.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stopped.changed() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let status = status.clone();
                        let stop = shutdown.clone();
                        tokio::spawn(handle_control(stream, status, pi, stop));
                    }
                }
            }
        });
        Ok((Self { address, task }, shutdown_rx))
    }

    pub fn stop(self) {
        self.task.abort();
    }
}

impl Drop for ControlServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn handle_control(
    stream: tokio::net::TcpStream,
    status: SharedControlStatus,
    pi: PiStatus,
    stop: tokio::sync::watch::Sender<bool>,
) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    // A verified stop follows status on this same socket. A legacy one-shot
    // request still completes as soon as its peer closes the stream.
    for index in 0..2 {
        let mut line = String::new();
        let Ok(Ok(_)) = tokio::time::timeout(
            CONTROL_PROBE_TIMEOUT,
            tokio::io::AsyncReadExt::take(&mut reader, 1024).read_line(&mut line),
        )
        .await
        else {
            return;
        };
        if !line.ends_with('\n') {
            return;
        }
        let Ok(request) = serde_json::from_str::<ControlRequest>(&line) else {
            return;
        };
        match request.op.as_str() {
            "status" if index == 0 => {
                let mut status = status.lock().expect("control status lock").clone();
                status.pi = pi.current().await;
                let reply = ControlReply {
                    ok: true,
                    status: Some(status),
                };
                let Ok(mut bytes) = serde_json::to_vec(&reply) else {
                    return;
                };
                bytes.push(b'\n');
                if write_half.write_all(&bytes).await.is_err() {
                    return;
                }
            }
            "stop" => {
                let _ = write_half.write_all(b"{\"ok\":true}\n").await;
                let _ = stop.send(true);
                return;
            }
            _ => return,
        }
    }
}

// ---------------------------------------------------------------------------
// Persistent adapter registry
// ---------------------------------------------------------------------------

/// One adapter known to this data directory. The record contains no credential
/// value, only the path of the token file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdapterRecord {
    pub kind: String,
    pub instance_id: String,
    pub address: SocketAddr,
    pub token_file: PathBuf,
    pub enabled: bool,
    pub authorized_peers: Vec<String>,
    pub last_online_unix_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdapterRegistry {
    pub version: u32,
    #[serde(default)]
    pub adapters: Vec<AdapterRecord>,
}

impl Default for AdapterRegistry {
    fn default() -> Self {
        Self {
            version: REGISTRY_VERSION,
            adapters: Vec::new(),
        }
    }
}

impl AdapterRegistry {
    pub fn load(data_dir: &Path) -> Self {
        fs::read(data_dir.join(REGISTRY_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, data_dir: &Path) -> Result<(), GatewayError> {
        fs::create_dir_all(data_dir).map_err(|_| GatewayError::unavailable())?;
        write_json_atomic(&data_dir.join(REGISTRY_FILE), self)
    }

    pub fn upsert(&mut self, record: AdapterRecord) {
        match self.adapters.iter_mut().find(|existing| {
            existing.kind == record.kind && existing.instance_id == record.instance_id
        }) {
            Some(existing) => *existing = record,
            None => self.adapters.push(record),
        }
    }

    /// Disable every record of `kind` except `keep`, so removing an adapter
    /// from the configuration cannot leave a stale enabled record behind.
    pub fn disable_other(&mut self, kind: &str, keep: Option<&str>) {
        for record in &mut self.adapters {
            if record.kind == kind && Some(record.instance_id.as_str()) != keep {
                record.enabled = false;
            }
        }
    }

    pub fn enabled(&self) -> impl Iterator<Item = &AdapterRecord> {
        self.adapters.iter().filter(|record| record.enabled)
    }
}

/// Outcome of one lifecycle notification attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotifyOutcome {
    Delivered,
    Unreachable,
    Unsupported,
}

/// Send `gateway_stopped` or `gateway_recovered` to one registered adapter with
/// a bounded wait. This is blocking because the local contract uses
/// `std::net`; callers run it on a blocking thread or during shutdown.
pub struct LifecycleNotifier<'a> {
    pub gateway_instance: &'a str,
    pub gateway_endpoint: Option<&'a str>,
    pub timeout: Duration,
}

impl LifecycleNotifier<'_> {
    pub fn notify(&self, event: GatewayLifecycleEvent, record: &AdapterRecord) -> NotifyOutcome {
        if !record.enabled || !record.address.ip().is_loopback() || record.address.port() == 0 {
            return NotifyOutcome::Unreachable;
        }
        let Ok(token) = fs::read_to_string(&record.token_file) else {
            return NotifyOutcome::Unreachable;
        };
        let token = token.trim().to_owned();
        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return NotifyOutcome::Unreachable;
        }
        let Some(peer) = record.authorized_peers.first() else {
            return NotifyOutcome::Unreachable;
        };
        let frame = AdapterLifecycleFrame::new(
            token,
            peer.clone(),
            AdapterLifecycleMessage::new(
                event,
                self.gateway_instance.to_owned(),
                self.gateway_endpoint.map(str::to_owned),
                unix_ms(),
            ),
        );
        let Ok(bytes) = frame.encode() else {
            return NotifyOutcome::Unreachable;
        };
        let Ok(mut stream) = TcpStream::connect_timeout(&record.address, self.timeout) else {
            return NotifyOutcome::Unreachable;
        };
        let _ = stream.set_write_timeout(Some(self.timeout));
        let _ = stream.set_read_timeout(Some(self.timeout));
        if stream
            .write_all(&bytes)
            .and_then(|_| stream.flush())
            .is_err()
        {
            return NotifyOutcome::Unreachable;
        }
        match AdapterLifecycleAck::read_from(&mut stream) {
            Ok(Some(ack)) if ack.ok && ack.event == event => NotifyOutcome::Delivered,
            _ => NotifyOutcome::Unsupported,
        }
    }
}

/// Probe an adapter address without sending a lifecycle frame.
pub fn adapter_reachable(address: SocketAddr, timeout: Duration) -> bool {
    TcpStream::connect_timeout(&address, timeout).is_ok()
}

pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), GatewayError> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| GatewayError::unavailable())?;
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    fs::write(&temporary, bytes).map_err(|_| GatewayError::unavailable())?;
    // Windows `rename` does not replace an existing destination, so fall back
    // to remove-then-rename. The registry is advisory state, not a lock.
    if fs::rename(&temporary, path).is_err() {
        let _ = fs::remove_file(path);
        fs::rename(&temporary, path).map_err(|_| GatewayError::unavailable())?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Process liveness
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn pid_is_alive(pid: u32) -> bool {
    type Handle = isize;
    type Bool = i32;
    type Dword = u32;
    const PROCESS_QUERY_LIMITED_INFORMATION: Dword = 0x1000;
    const STILL_ACTIVE: Dword = 259;
    unsafe extern "system" {
        fn OpenProcess(desired_access: Dword, inherit_handle: Bool, process_id: Dword) -> Handle;
        fn GetExitCodeProcess(process: Handle, exit_code: *mut Dword) -> Bool;
        fn CloseHandle(object: Handle) -> Bool;
    }
    if pid == 0 {
        return false;
    }
    // SAFETY: plain Win32 handle lifetime; every result is checked.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle == 0 {
            return false;
        }
        let mut code = 0;
        let queried = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        queried && code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn pid_is_alive(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 performs only the existence/permission check.
    unsafe { kill(pid, 0) == 0 }
}

#[cfg(not(any(unix, windows)))]
fn pid_is_alive(_pid: u32) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn dropping_instance_releases_guard_while_duplicate_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let acquire = || {
            let address = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
            match InstanceLock::acquire(
                dir.path(),
                "test".into(),
                "gateway.json".into(),
                address,
                None,
            )
            .expect("the data directory should be available")
            {
                LockAcquisition::Acquired(owner) => owner,
                LockAcquisition::AlreadyRunning(_) => panic!("unexpected existing owner"),
            }
        };

        let first = acquire();
        // Model a descriptor inherited by a concurrent child before exec.
        let duplicate = first.guard.try_clone().unwrap();
        drop(first);
        assert!(!dir.path().join(LOCK_FILE).try_exists().unwrap());
        assert!(dir.path().join(GUARD_FILE).is_file());

        let second = acquire();
        drop(duplicate);
        assert_eq!(
            read_instance_lock(dir.path()).as_ref(),
            Some(second.record())
        );
    }
}
