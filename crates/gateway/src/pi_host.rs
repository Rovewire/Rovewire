use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde::de::{self, Deserializer};
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

use crate::{EndpointId, ErrorCode, GatewayError};

const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);
const PROBE_INTERVAL: Duration = Duration::from_secs(2);

const SPAWN_MIGRATION: &str = "pi_host.mode \"spawn\" is no longer supported: the Gateway is \
attach-only and never starts, restarts, or stops a Pi adapter. Start the adapter yourself \
(e.g. `pi-rovewire serve ...`) and change the configuration to \"mode\": \"attach\".";

/// The optional top-level `pi_host` object of the Gateway JSON configuration.
///
/// This surface manages the local Pi adapter connection. It does not add a wire
/// capability and is validated only when enabled.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PiHostConfiguration {
    #[serde(default)]
    enabled: bool,
    instance_id: Option<String>,
    mode: Option<PiHostMode>,
    address: Option<SocketAddr>,
    token_file: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    agent_dir: Option<PathBuf>,
    session_dir: Option<PathBuf>,
    /// Retained only to produce an explicit migration error. The Gateway is
    /// attach-only; a spawn block is never interpreted.
    spawn: Option<serde_json::Value>,
    #[serde(default)]
    workspaces: BTreeMap<String, PiWorkspaceGrants>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PiHostMode {
    Attach,
}

impl<'de> Deserialize<'de> for PiHostMode {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        match value.as_str() {
            "attach" => Ok(Self::Attach),
            "spawn" => Err(de::Error::custom(SPAWN_MIGRATION)),
            other => Err(de::Error::custom(format!(
                "pi_host.mode {other:?} is not supported; the Gateway is attach-only and accepts only \"attach\""
            ))),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PiWorkspaceGrants {
    root: PathBuf,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    read_peers: Vec<EndpointId>,
    #[serde(default)]
    continue_peers: Vec<EndpointId>,
    #[serde(default)]
    create_peers: Vec<EndpointId>,
}

/// Validated, path-resolved configuration for the local Pi host connection.
///
/// Grants are read-only here. No operation mutates this value after loading;
/// configuration activation is by Gateway restart.
#[derive(Clone, Debug)]
pub struct PiHostSettings {
    instance_id: String,
    address: SocketAddr,
    token_file: PathBuf,
    data_dir: PathBuf,
    agent_dir: PathBuf,
    session_dir: PathBuf,
    workspaces: BTreeMap<String, PiWorkspaceSettings>,
}

#[derive(Clone, Debug)]
struct PiWorkspaceSettings {
    root: PathBuf,
    title: String,
    read_peers: Vec<EndpointId>,
    continue_peers: Vec<EndpointId>,
    create_peers: Vec<EndpointId>,
}

impl PiHostConfiguration {
    /// Validate the object and resolve paths against the configuration file's
    /// directory. Returns `None` when the host is absent or disabled.
    pub fn activate(self, config_dir: &Path) -> Result<Option<PiHostSettings>, GatewayError> {
        if self.spawn.is_some() {
            return Err(migration_error());
        }
        if !self.enabled {
            return Ok(None);
        }
        let base = absolute_base(config_dir);
        let instance_id = self
            .instance_id
            .ok_or_else(|| invalid("pi_host.instance_id is required"))?;
        if !valid_id(&instance_id, 64) {
            return Err(invalid(
                "pi_host.instance_id must be a stable opaque identifier",
            ));
        }
        self.mode
            .ok_or_else(|| invalid("pi_host.mode is required"))?;
        let address = self
            .address
            .ok_or_else(|| invalid("pi_host.address is required"))?;
        validate_address(address)?;
        let token_file = resolve(
            &base,
            self.token_file
                .ok_or_else(|| invalid("pi_host.token_file is required"))?,
        );
        validate_token_file(&token_file)?;
        let token_file = fs::canonicalize(&token_file)
            .map(normalize_path)
            .map_err(|_| invalid("pi_host.token_file could not be resolved"))?;
        let data_dir = prepare_directory(
            &resolve(
                &base,
                self.data_dir
                    .ok_or_else(|| invalid("pi_host.data_dir is required"))?,
            ),
            "pi_host.data_dir",
        )?;
        let agent_dir = prepare_directory(
            &resolve(
                &base,
                self.agent_dir
                    .ok_or_else(|| invalid("pi_host.agent_dir is required"))?,
            ),
            "pi_host.agent_dir",
        )?;
        let session_dir = prepare_directory(
            &resolve(
                &base,
                self.session_dir
                    .ok_or_else(|| invalid("pi_host.session_dir is required"))?,
            ),
            "pi_host.session_dir",
        )?;
        ensure_distinct(&[&data_dir, &agent_dir, &session_dir])?;

        let mut workspaces = BTreeMap::new();
        let mut roots = BTreeMap::new();
        for (id, grants) in self.workspaces {
            if !valid_id(&id, 128) {
                return Err(invalid(format!(
                    "pi_host.workspaces key {id:?} is not a valid workspace identifier"
                )));
            }
            let title = match grants.title {
                Some(title) => {
                    if title.trim().is_empty()
                        || title.len() > 256
                        || title.chars().any(char::is_control)
                    {
                        return Err(invalid(format!(
                            "pi_host.workspaces {id:?} title must be a bounded, non-empty single-line string"
                        )));
                    }
                    title
                }
                None => id.clone(),
            };
            let root = existing_directory(&resolve(&base, grants.root), "pi_host.workspaces root")?;
            if let Some(existing) = roots.insert(path_key(&root), id.clone()) {
                return Err(invalid(format!(
                    "pi_host.workspaces {existing:?} and {id:?} share the same root"
                )));
            }
            workspaces.insert(
                id,
                PiWorkspaceSettings {
                    root,
                    title,
                    read_peers: grants.read_peers,
                    continue_peers: grants.continue_peers,
                    create_peers: grants.create_peers,
                },
            );
        }

        Ok(Some(PiHostSettings {
            instance_id,
            address,
            token_file,
            data_dir,
            agent_dir,
            session_dir,
            workspaces,
        }))
    }
}

impl PiHostSettings {
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn token_file(&self) -> &Path {
        &self.token_file
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn agent_dir(&self) -> &Path {
        &self.agent_dir
    }

    pub fn session_dir(&self) -> &Path {
        &self.session_dir
    }

    pub fn workspace_root(&self, workspace: &str) -> Option<&Path> {
        self.workspaces
            .get(workspace)
            .map(|settings| settings.root.as_path())
    }

    pub fn workspace_title(&self, workspace: &str) -> Option<&str> {
        self.workspaces
            .get(workspace)
            .map(|settings| settings.title.as_str())
    }

    /// Workspace roots and the union of their three peer lists, for the local
    /// Core authority. Per-class host grants are rechecked by every handler.
    pub fn workspace_peers(&self) -> Vec<(String, PathBuf, Vec<EndpointId>)> {
        self.workspaces
            .iter()
            .map(|(id, settings)| {
                let mut peers: Vec<EndpointId> = Vec::new();
                for peer in settings
                    .read_peers
                    .iter()
                    .chain(&settings.continue_peers)
                    .chain(&settings.create_peers)
                {
                    if !peers.contains(peer) {
                        peers.push(*peer);
                    }
                }
                (id.clone(), settings.root.clone(), peers)
            })
            .collect()
    }

    /// The distinct peers with any host grant on this adapter. Used only for
    /// the local registry record that tells the Gateway where to send lifecycle
    /// notifications; it is never used for authorization.
    pub fn authorized_peers(&self) -> Vec<String> {
        let mut peers: Vec<EndpointId> = Vec::new();
        for settings in self.workspaces.values() {
            for peer in settings
                .read_peers
                .iter()
                .chain(&settings.continue_peers)
                .chain(&settings.create_peers)
            {
                if !peers.contains(peer) {
                    peers.push(*peer);
                }
            }
        }
        peers.into_iter().map(|peer| peer.to_string()).collect()
    }

    /// Catalog, history, detail, and subscription reads for one workspace.
    pub fn can_read(&self, workspace: &str, peer: EndpointId) -> bool {
        self.workspaces
            .get(workspace)
            .is_some_and(|settings| settings.read_peers.contains(&peer))
    }

    /// Continuation of an existing session owned by one workspace.
    pub fn can_continue(&self, workspace: &str, peer: EndpointId) -> bool {
        self.workspaces
            .get(workspace)
            .is_some_and(|settings| settings.continue_peers.contains(&peer))
    }

    /// Creation of a new session in a PC-registered workspace.
    pub fn can_create(&self, workspace: &str, peer: EndpointId) -> bool {
        self.workspaces
            .get(workspace)
            .is_some_and(|settings| settings.create_peers.contains(&peer))
    }
}

/// Monitors an operator-run Pi adapter for diagnostics.
///
/// Attach-only: this supervisor never spawns, restarts, or stops a Pi process.
/// An unreachable adapter is reported as `pi: unavailable`; the Gateway keeps
/// running.
pub struct PiHostSupervisor {
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl PiHostSupervisor {
    pub async fn start(settings: PiHostSettings) -> Result<Self, GatewayError> {
        let address = settings.address;
        let (stop, receiver) = watch::channel(false);
        let task = tokio::spawn(monitor_attach(address, receiver));
        Ok(Self { stop, task })
    }

    /// Stop the monitor only. No adapter process is touched.
    pub async fn dispose(self) -> Result<(), GatewayError> {
        let _ = self.stop.send(true);
        let mut task = self.task;
        match timeout(STOP_TIMEOUT, &mut task).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(GatewayError::new(
                ErrorCode::GatewayUnavailable,
                format!("Pi host monitor stopped unexpectedly: {error}"),
            )),
            Err(_) => {
                task.abort();
                let _ = task.await;
                Err(GatewayError::timeout())
            }
        }
    }
}

async fn probe(address: SocketAddr) -> bool {
    matches!(
        timeout(PROBE_TIMEOUT, TcpStream::connect(address)).await,
        Ok(Ok(_))
    )
}

async fn monitor_attach(address: SocketAddr, mut stop: watch::Receiver<bool>) {
    let mut reachable = probe(address).await;
    eprintln!(
        "rovewire-gateway: Pi adapter at {address} is {}",
        if reachable {
            "reachable"
        } else {
            "unreachable (attach-only; the Gateway does not start it)"
        }
    );
    loop {
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    return;
                }
            }
            _ = sleep(PROBE_INTERVAL) => {
                let now = probe(address).await;
                if now != reachable {
                    if now {
                        eprintln!("rovewire-gateway: Pi adapter at {address} is reachable");
                    } else {
                        eprintln!("rovewire-gateway: Pi adapter at {address} is unreachable");
                    }
                    reachable = now;
                }
            }
        }
    }
}

fn validate_address(address: SocketAddr) -> Result<(), GatewayError> {
    if !address.ip().is_loopback() || address.port() == 0 {
        return Err(invalid(
            "pi_host.address must be a nonzero loopback address",
        ));
    }
    Ok(())
}

fn validate_token_file(path: &Path) -> Result<(), GatewayError> {
    let metadata = fs::metadata(path).map_err(|_| invalid("pi_host.token_file is not readable"))?;
    if !metadata.is_file() {
        return Err(invalid("pi_host.token_file must be a regular file"));
    }
    let content =
        fs::read_to_string(path).map_err(|_| invalid("pi_host.token_file is not readable"))?;
    let token = content.trim();
    if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(invalid(
            "pi_host.token_file must contain exactly 64 hexadecimal characters",
        ));
    }
    Ok(())
}

fn prepare_directory(path: &Path, label: &str) -> Result<PathBuf, GatewayError> {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err(invalid(format!("{label} must be a directory"))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path)
                .map_err(|_| invalid(format!("{label} could not be created")))?;
        }
        Err(_) => return Err(invalid(format!("{label} is not accessible"))),
    }
    fs::canonicalize(path)
        .map(normalize_path)
        .map_err(|_| invalid(format!("{label} could not be resolved")))
}

fn existing_directory(path: &Path, label: &str) -> Result<PathBuf, GatewayError> {
    let metadata = fs::metadata(path).map_err(|_| invalid(format!("{label} is not accessible")))?;
    if !metadata.is_dir() {
        return Err(invalid(format!("{label} must be a directory")));
    }
    fs::canonicalize(path)
        .map(normalize_path)
        .map_err(|_| invalid(format!("{label} could not be resolved")))
}

fn ensure_distinct(paths: &[&PathBuf]) -> Result<(), GatewayError> {
    for (index, first) in paths.iter().enumerate() {
        for second in &paths[index + 1..] {
            if first == second {
                return Err(invalid(
                    "pi_host.data_dir, pi_host.agent_dir and pi_host.session_dir must be distinct",
                ));
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn path_key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

#[cfg(not(windows))]
fn path_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn resolve(base: &Path, path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        path
    } else {
        base.join(path)
    }
}

/// Strip the Windows verbatim prefix that `canonicalize` adds, so resolved
/// paths stay comparable, loggable and usable as process arguments.
#[cfg(windows)]
fn normalize_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy().into_owned();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

#[cfg(not(windows))]
fn normalize_path(path: PathBuf) -> PathBuf {
    path
}

fn absolute_base(base: &Path) -> PathBuf {
    if base.is_absolute() {
        return base.to_path_buf();
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(base))
        .unwrap_or_else(|_| base.to_path_buf())
}

fn valid_id(value: &str, max_len: usize) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    value.len() <= max_len
        && first.is_ascii_alphanumeric()
        && bytes
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

fn invalid(message: impl Into<String>) -> GatewayError {
    GatewayError::new(ErrorCode::InvalidRequest, message)
}

fn migration_error() -> GatewayError {
    invalid(SPAWN_MIGRATION)
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, Ipv6Addr};

    use serde_json::{Value, json};
    use tempfile::{TempDir, tempdir};

    use super::*;
    use crate::SecretKey;

    fn token(dir: &Path) -> PathBuf {
        let path = dir.join("token");
        fs::write(&path, "a".repeat(64)).unwrap();
        path
    }

    fn valid_config(_dir: &Path, address: SocketAddr, peers: [EndpointId; 3]) -> Value {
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
                "granted": {
                    "root": "workspace",
                    "title": "Granted workspace",
                    "read_peers": [peers[0]],
                    "continue_peers": [peers[1]],
                    "create_peers": [peers[2]]
                }
            }
        })
    }

    fn configure(dir: &TempDir, address: SocketAddr, peers: [EndpointId; 3]) -> PiHostSettings {
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let config: PiHostConfiguration =
            serde_json::from_value(valid_config(dir.path(), address, peers)).unwrap();
        config.activate(dir.path()).unwrap().unwrap()
    }

    fn peer() -> EndpointId {
        SecretKey::generate().public()
    }

    fn address() -> SocketAddr {
        SocketAddr::from((Ipv4Addr::LOCALHOST, 39001))
    }

    #[test]
    fn disabled_object_needs_no_other_fields() {
        let dir = tempdir().unwrap();
        let config: PiHostConfiguration =
            serde_json::from_value(json!({ "enabled": false })).unwrap();
        assert!(config.activate(dir.path()).unwrap().is_none());
    }

    #[test]
    fn spawn_mode_and_spawn_block_are_rejected_with_a_migration_hint() {
        let spawn_error = serde_json::from_value::<PiHostConfiguration>(json!({
            "enabled": true,
            "mode": "spawn",
            "spawn": {"command": "pi-rovewire"}
        }))
        .unwrap_err()
        .to_string();
        assert!(spawn_error.contains("attach-only"), "{spawn_error}");
        assert!(spawn_error.contains("mode"), "{spawn_error}");

        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["spawn"] = json!({"command": "pi-rovewire"});
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        let error = config.activate(dir.path()).unwrap_err();
        assert!(error.message.contains("attach-only"), "{error}");
    }

    #[test]
    fn relative_paths_resolve_against_the_config_directory() {
        let dir = tempdir().unwrap();
        let settings = configure(&dir, address(), [peer(), peer(), peer()]);
        assert_eq!(
            settings.token_file(),
            normalize_path(dir.path().join("token").canonicalize().unwrap())
        );
        assert_eq!(
            settings.data_dir(),
            normalize_path(dir.path().join("data").canonicalize().unwrap())
        );
        assert_eq!(
            settings.agent_dir(),
            normalize_path(dir.path().join("agent").canonicalize().unwrap())
        );
        assert_eq!(
            settings.session_dir(),
            normalize_path(dir.path().join("sessions").canonicalize().unwrap())
        );
        assert_eq!(
            settings.workspace_root("granted").unwrap(),
            normalize_path(dir.path().join("workspace").canonicalize().unwrap())
        );
        assert_eq!(
            settings.workspace_title("granted"),
            Some("Granted workspace")
        );
        assert_eq!(settings.instance_id(), "pi-default");
        assert_eq!(settings.address(), address());
        assert_eq!(settings.authorized_peers().len(), 3);
    }

    #[test]
    fn invalid_instance_identifiers_are_rejected() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let long = "a".repeat(65);
        for invalid in ["", " ", "..", "a/b", "a b", "-leading", long.as_str()] {
            let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
            value["instance_id"] = Value::String(invalid.into());
            let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
            assert!(
                config.activate(dir.path()).is_err(),
                "accepted instance id {invalid:?}"
            );
        }
    }

    #[test]
    fn non_loopback_and_zero_port_addresses_are_rejected() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        for address in [
            SocketAddr::from((Ipv4Addr::UNSPECIFIED, 39001)),
            SocketAddr::from(([192, 0, 2, 1], 39001)),
            SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
        ] {
            let config: PiHostConfiguration =
                serde_json::from_value(valid_config(dir.path(), address, [peer(), peer(), peer()]))
                    .unwrap();
            assert!(
                config.activate(dir.path()).is_err(),
                "accepted address {address}"
            );
        }
        let config: PiHostConfiguration = serde_json::from_value(valid_config(
            dir.path(),
            SocketAddr::from((Ipv6Addr::LOCALHOST, 39001)),
            [peer(), peer(), peer()],
        ))
        .unwrap();
        assert!(config.activate(dir.path()).unwrap().is_some());
    }

    #[test]
    fn bad_token_files_are_rejected() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let config: PiHostConfiguration = serde_json::from_value(valid_config(
            dir.path(),
            address(),
            [peer(), peer(), peer()],
        ))
        .unwrap();
        assert!(config.activate(dir.path()).is_err());

        fs::write(dir.path().join("token"), "a".repeat(63)).unwrap();
        let config: PiHostConfiguration = serde_json::from_value(valid_config(
            dir.path(),
            address(),
            [peer(), peer(), peer()],
        ))
        .unwrap();
        assert!(config.activate(dir.path()).is_err());

        fs::write(dir.path().join("token"), "g".repeat(64)).unwrap();
        let config: PiHostConfiguration = serde_json::from_value(valid_config(
            dir.path(),
            address(),
            [peer(), peer(), peer()],
        ))
        .unwrap();
        assert!(config.activate(dir.path()).is_err());
    }

    #[test]
    fn unknown_secret_like_fields_are_rejected() {
        assert!(
            serde_json::from_value::<PiHostConfiguration>(
                json!({ "enabled": false, "token": "secret" })
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<PiHostConfiguration>(json!({
                "enabled": false,
                "workspaces": { "ws": { "root": "x", "api_key": "secret" } }
            }))
            .is_err()
        );
    }

    #[test]
    fn attach_mode_requires_a_mode() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value.as_object_mut().unwrap().remove("mode");
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());
    }

    #[test]
    fn no_workspace_grants_deny_every_access_class() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let peer = peer();
        for workspaces in [json!({}), json!({"ws": {"root": "workspace"}})] {
            let mut value = valid_config(dir.path(), address(), [peer; 3]);
            value["workspaces"] = workspaces;
            let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
            let settings = config.activate(dir.path()).unwrap().unwrap();
            assert!(settings.authorized_peers().is_empty());
            assert!(!settings.can_read("ws", peer));
            assert!(!settings.can_continue("ws", peer));
            assert!(!settings.can_create("ws", peer));
        }
    }

    #[test]
    fn workspace_grants_are_independent_and_never_widen_implicitly() {
        let dir = tempdir().unwrap();
        let read = peer();
        let continue_peer = peer();
        let create = peer();
        let settings = configure(&dir, address(), [read, continue_peer, create]);

        assert!(settings.can_read("granted", read));
        assert!(!settings.can_read("granted", continue_peer));
        assert!(!settings.can_read("granted", create));

        assert!(settings.can_continue("granted", continue_peer));
        assert!(!settings.can_continue("granted", read));

        assert!(settings.can_create("granted", create));
        assert!(!settings.can_create("granted", read));
        assert!(!settings.can_create("granted", continue_peer));

        let unknown = peer();
        assert!(!settings.can_read("granted", unknown));
        assert!(!settings.can_read("missing", read));
    }

    #[test]
    fn workspace_ids_and_roots_are_validated() {
        let dir = tempdir().unwrap();
        token(dir.path());
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["workspaces"] = json!({
            "bad id": { "root": "workspace" }
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());

        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["workspaces"] = json!({
            "ws": { "root": "missing-workspace" }
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());
    }

    #[test]
    fn workspace_title_defaults_to_the_id_and_is_validated() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["workspaces"] = json!({
            "ws": { "root": "workspace" }
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        let settings = config.activate(dir.path()).unwrap().unwrap();
        assert_eq!(settings.workspace_title("ws"), Some("ws"));

        for title in ["", "   ", "line\nbreak"] {
            let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
            value["workspaces"] = json!({
                "ws": { "root": "workspace", "title": title }
            });
            let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
            assert!(
                config.activate(dir.path()).is_err(),
                "accepted title {title:?}"
            );
        }
    }

    #[test]
    fn duplicate_workspace_roots_are_rejected() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["workspaces"] = json!({
            "first": { "root": "workspace" },
            "second": { "root": "workspace" }
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());
    }

    #[test]
    fn directories_must_be_distinct() {
        let dir = tempdir().unwrap();
        token(dir.path());
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["agent_dir"] = Value::String("data".into());
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());
    }

    #[tokio::test]
    async fn attach_start_succeeds_for_an_unreachable_adapter() {
        let dir = tempdir().unwrap();
        let settings = configure(
            &dir,
            SocketAddr::from((Ipv4Addr::LOCALHOST, 9)),
            [peer(), peer(), peer()],
        );
        let supervisor = PiHostSupervisor::start(settings).await.unwrap();
        supervisor.dispose().await.unwrap();
    }
}
