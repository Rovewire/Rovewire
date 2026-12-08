use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

use crate::transport::deadline;
use crate::{EndpointId, ErrorCode, GatewayError};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const STOP_TIMEOUT: Duration = Duration::from_secs(15);
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);
const PROBE_INTERVAL: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const RESTART_DELAY: Duration = Duration::from_secs(1);

const SUPERVISOR_FLAGS: &[&str] = &[
    "--address",
    "--token-file",
    "--instance-id",
    "--data-dir",
    "--agent-dir",
    "--session-dir",
    "--workspaces-json",
];

const SECRET_NAMES: &[&str] = &[
    "token",
    "secret",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "credential",
    "credentials",
    "private_key",
    "privatekey",
    "access_key",
    "accesskey",
    "client_secret",
    "auth_token",
    "auth_secret",
];

/// The optional top-level `pi_host` object of the Gateway JSON configuration.
///
/// This surface manages a local Pi adapter process. It does not add a wire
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
    spawn: Option<PiSpawnConfiguration>,
    #[serde(default)]
    workspaces: BTreeMap<String, PiWorkspaceGrants>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum PiHostMode {
    Attach,
    Spawn,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PiSpawnConfiguration {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<PathBuf>,
    #[serde(default)]
    env: BTreeMap<String, String>,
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

/// Validated, path-resolved configuration for the local Pi host supervisor.
///
/// Grants are read-only here. No operation mutates this value after loading;
/// configuration activation is by Gateway restart.
#[derive(Clone, Debug)]
pub struct PiHostSettings {
    instance_id: String,
    mode: PiHostMode,
    address: SocketAddr,
    token_file: PathBuf,
    data_dir: PathBuf,
    agent_dir: PathBuf,
    session_dir: PathBuf,
    spawn: Option<PiSpawnConfiguration>,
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

#[derive(Serialize)]
struct ServeWorkspace<'a> {
    id: &'a str,
    title: &'a str,
    path: &'a str,
    read_peers: &'a [EndpointId],
    continue_peers: &'a [EndpointId],
    create_peers: &'a [EndpointId],
}

impl PiHostConfiguration {
    /// Validate the object and resolve paths against the configuration file's
    /// directory. Returns `None` when the host is absent or disabled.
    pub fn activate(self, config_dir: &Path) -> Result<Option<PiHostSettings>, GatewayError> {
        if let Some(spawn) = &self.spawn {
            spawn.validate_secrets()?;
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
        let mode = self
            .mode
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

        let spawn = match mode {
            PiHostMode::Attach => {
                if self.spawn.is_some() {
                    return Err(invalid(
                        "pi_host.spawn is only valid with pi_host.mode \"spawn\"",
                    ));
                }
                None
            }
            PiHostMode::Spawn => {
                let spawn = self
                    .spawn
                    .ok_or_else(|| invalid("pi_host.spawn is required when mode is \"spawn\""))?;
                Some(spawn.validate(&base, &data_dir)?)
            }
        };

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
            mode,
            address,
            token_file,
            data_dir,
            agent_dir,
            session_dir,
            spawn,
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

    /// Canonical `pi-rovewire serve` arguments appended after the operator's
    /// configured arguments in spawn mode.
    pub fn serve_args(&self) -> Result<Vec<String>, GatewayError> {
        let mut workspaces = Vec::with_capacity(self.workspaces.len());
        for (id, settings) in &self.workspaces {
            workspaces.push(ServeWorkspace {
                id,
                title: &settings.title,
                path: path_str(&settings.root, "workspace root")?,
                read_peers: &settings.read_peers,
                continue_peers: &settings.continue_peers,
                create_peers: &settings.create_peers,
            });
        }
        let workspaces_json = serde_json::to_string(&workspaces)
            .map_err(|_| invalid("pi_host workspaces could not be encoded"))?;
        Ok(vec![
            "--address".into(),
            self.address.to_string(),
            "--token-file".into(),
            path_str(&self.token_file, "token_file")?.into(),
            "--instance-id".into(),
            self.instance_id.clone(),
            "--data-dir".into(),
            path_str(&self.data_dir, "data_dir")?.into(),
            "--agent-dir".into(),
            path_str(&self.agent_dir, "agent_dir")?.into(),
            "--session-dir".into(),
            path_str(&self.session_dir, "session_dir")?.into(),
            "--workspaces-json".into(),
            workspaces_json,
        ])
    }

    fn spawn(&self) -> Option<&PiSpawnConfiguration> {
        self.spawn.as_ref()
    }
}

impl PiSpawnConfiguration {
    fn validate_secrets(&self) -> Result<(), GatewayError> {
        for arg in &self.args {
            if secret_argument(arg) {
                return Err(invalid(
                    "pi_host.spawn.args must not carry credential values; use a path reference",
                ));
            }
        }
        for key in self.env.keys() {
            if secret_name(key) {
                return Err(invalid(
                    "pi_host.spawn.env must not carry credential values; inherit them instead",
                ));
            }
        }
        Ok(())
    }

    fn validate(self, base: &Path, data_dir: &Path) -> Result<Self, GatewayError> {
        if self.command.trim().is_empty() || self.command.contains('\0') {
            return Err(invalid("pi_host.spawn.command must be a non-empty path"));
        }
        for arg in &self.args {
            if arg.contains('\0') {
                return Err(invalid("pi_host.spawn.args must not contain NUL"));
            }
            if reserved_argument(arg) {
                return Err(invalid(
                    "pi_host.spawn.args must not include supervisor-managed serve flags",
                ));
            }
        }
        for (key, value) in &self.env {
            if key.is_empty() || key.contains('=') || key.contains('\0') {
                return Err(invalid("pi_host.spawn.env contains an invalid name"));
            }
            if value.contains('\0') {
                return Err(invalid("pi_host.spawn.env contains NUL"));
            }
        }
        self.validate_secrets()?;
        let cwd = match self.cwd {
            Some(cwd) => existing_directory(&resolve(base, cwd), "pi_host.spawn.cwd")?,
            None => data_dir.to_path_buf(),
        };
        Ok(Self {
            command: self.command,
            args: self.args,
            cwd: Some(cwd),
            env: self.env,
        })
    }
}

/// Supervises the local Pi adapter. Attach mode probes an operator-run adapter;
/// spawn mode owns the child and restarts it until the Gateway shuts down.
pub struct PiHostSupervisor {
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl PiHostSupervisor {
    pub async fn start(settings: PiHostSettings) -> Result<Self, GatewayError> {
        let address = settings.address;
        match settings.mode {
            PiHostMode::Attach => {
                wait_for_adapter(address).await?;
                let (stop, receiver) = watch::channel(false);
                let task = tokio::spawn(monitor_attach(address, receiver));
                Ok(Self { stop, task })
            }
            PiHostMode::Spawn => {
                let mut spawn = (*settings
                    .spawn()
                    .ok_or_else(|| invalid("pi_host.spawn is required when mode is \"spawn\""))?)
                .clone();
                spawn.args.extend(settings.serve_args()?);
                let mut child = spawn_child(&spawn)?;
                if let Err(error) = wait_for_adapter(address).await {
                    stop_child(&mut child).await;
                    return Err(error);
                }
                let (stop, receiver) = watch::channel(false);
                let task = tokio::spawn(supervise_spawn(address, spawn, child, receiver));
                Ok(Self { stop, task })
            }
        }
    }

    /// Stop the supervisor. Only a Gateway-spawned adapter is killed.
    pub async fn dispose(self) -> Result<(), GatewayError> {
        let _ = self.stop.send(true);
        let mut task = self.task;
        match timeout(STOP_TIMEOUT, &mut task).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(GatewayError::new(
                ErrorCode::GatewayUnavailable,
                format!("Pi host supervisor stopped unexpectedly: {error}"),
            )),
            Err(_) => {
                task.abort();
                let _ = task.await;
                Err(GatewayError::timeout())
            }
        }
    }
}

async fn wait_for_adapter(address: SocketAddr) -> Result<(), GatewayError> {
    let started = timeout(STARTUP_TIMEOUT, async {
        loop {
            if probe(address).await {
                return;
            }
            sleep(POLL_INTERVAL).await;
        }
    })
    .await;
    started.map_err(|_| {
        GatewayError::new(
            ErrorCode::GatewayUnavailable,
            format!("Pi adapter at {address} did not become reachable"),
        )
    })
}

enum Readiness {
    Ready,
    Stopped,
    Unreachable,
}

async fn wait_for_adapter_or_stop(
    address: SocketAddr,
    stop: &mut watch::Receiver<bool>,
) -> Readiness {
    let started = timeout(STARTUP_TIMEOUT, async {
        loop {
            if *stop.borrow() {
                return Readiness::Stopped;
            }
            if probe(address).await {
                return Readiness::Ready;
            }
            tokio::select! {
                _ = sleep(POLL_INTERVAL) => {}
                changed = stop.changed() => {
                    if changed.is_err() || *stop.borrow() {
                        return Readiness::Stopped;
                    }
                }
            }
        }
    })
    .await;
    started.unwrap_or(Readiness::Unreachable)
}

async fn probe(address: SocketAddr) -> bool {
    matches!(
        timeout(PROBE_TIMEOUT, TcpStream::connect(address)).await,
        Ok(Ok(_))
    )
}

async fn monitor_attach(address: SocketAddr, mut stop: watch::Receiver<bool>) {
    let mut reachable = true;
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

async fn supervise_spawn(
    address: SocketAddr,
    spawn: PiSpawnConfiguration,
    mut child: Child,
    mut stop: watch::Receiver<bool>,
) {
    loop {
        let stopped = tokio::select! {
            changed = stop.changed() => changed.is_err() || *stop.borrow(),
            status = child.wait() => {
                match status {
                    Ok(status) => {
                        eprintln!("rovewire-gateway: Pi adapter exited ({status}); restarting");
                    }
                    Err(error) => {
                        eprintln!("rovewire-gateway: Pi adapter wait failed: {error}; restarting");
                    }
                }
                false
            }
        };
        if stopped {
            stop_child(&mut child).await;
            return;
        }
        if !wait_or_stop(&mut stop, RESTART_DELAY).await {
            return;
        }
        loop {
            match spawn_child(&spawn) {
                Ok(mut replacement) => match wait_for_adapter_or_stop(address, &mut stop).await {
                    Readiness::Ready => {
                        child = replacement;
                        break;
                    }
                    Readiness::Stopped => {
                        stop_child(&mut replacement).await;
                        return;
                    }
                    Readiness::Unreachable => {
                        eprintln!(
                            "rovewire-gateway: replacement Pi adapter at {address} did not become reachable"
                        );
                        stop_child(&mut replacement).await;
                    }
                },
                Err(error) => {
                    eprintln!("rovewire-gateway: could not respawn Pi adapter: {error}");
                }
            }
            if !wait_or_stop(&mut stop, RESTART_DELAY).await {
                return;
            }
        }
    }
}

async fn wait_or_stop(stop: &mut watch::Receiver<bool>, duration: Duration) -> bool {
    tokio::select! {
        changed = stop.changed() => !(changed.is_err() || *stop.borrow()),
        _ = sleep(duration) => !*stop.borrow(),
    }
}

fn spawn_child(spawn: &PiSpawnConfiguration) -> Result<Child, GatewayError> {
    let mut command = Command::new(&spawn.command);
    command
        .args(&spawn.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    if let Some(cwd) = &spawn.cwd {
        command.current_dir(cwd);
    }
    command.envs(&spawn.env);
    command.spawn().map_err(|error| {
        GatewayError::new(
            ErrorCode::GatewayUnavailable,
            format!("could not spawn Pi adapter: {error}"),
        )
    })
}

async fn stop_child(child: &mut Child) {
    if let Err(error) = kill_and_reap(child).await {
        eprintln!("rovewire-gateway: could not stop Pi adapter: {error}");
    }
}

async fn kill_and_reap(child: &mut Child) -> Result<(), GatewayError> {
    if child
        .try_wait()
        .map_err(|_| GatewayError::unavailable())?
        .is_some()
    {
        return Ok(());
    }
    deadline(STOP_TIMEOUT, async {
        child.kill().await.map_err(|_| GatewayError::unavailable())
    })
    .await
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
    fs::canonicalize(path).map_err(|_| invalid(format!("{label} could not be resolved")))
}

fn existing_directory(path: &Path, label: &str) -> Result<PathBuf, GatewayError> {
    let metadata = fs::metadata(path).map_err(|_| invalid(format!("{label} is not accessible")))?;
    if !metadata.is_dir() {
        return Err(invalid(format!("{label} must be a directory")));
    }
    fs::canonicalize(path).map_err(|_| invalid(format!("{label} could not be resolved")))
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

fn path_str<'a>(path: &'a Path, label: &str) -> Result<&'a str, GatewayError> {
    path.to_str()
        .ok_or_else(|| invalid(format!("pi_host {label} must be valid UTF-8")))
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

fn reserved_argument(argument: &str) -> bool {
    let name = argument.split('=').next().unwrap_or(argument);
    SUPERVISOR_FLAGS.contains(&name)
}

fn secret_argument(argument: &str) -> bool {
    if let Some(rest) = argument.strip_prefix('-') {
        let name = rest
            .trim_start_matches('-')
            .split('=')
            .next()
            .unwrap_or_default();
        return !name.is_empty() && secret_name(name);
    }
    if let Some((name, _)) = argument.split_once('=') {
        let environment_assignment = !name.is_empty()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_');
        if environment_assignment {
            return secret_name(name);
        }
    }
    false
}

fn secret_name(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase().replace('-', "_");
    if normalized.ends_with("_file")
        || normalized.ends_with("_path")
        || normalized.ends_with("_dir")
    {
        return false;
    }
    SECRET_NAMES.iter().any(|secret| {
        normalized == *secret
            || normalized
                .strip_suffix(secret)
                .is_some_and(|prefix| prefix.ends_with('_'))
    })
}

fn invalid(message: impl Into<String>) -> GatewayError {
    GatewayError::new(ErrorCode::InvalidRequest, message)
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
    fn relative_paths_resolve_against_the_config_directory() {
        let dir = tempdir().unwrap();
        let settings = configure(&dir, address(), [peer(), peer(), peer()]);
        assert_eq!(
            settings.token_file(),
            dir.path().join("token").canonicalize().unwrap()
        );
        assert_eq!(
            settings.data_dir(),
            dir.path().join("data").canonicalize().unwrap()
        );
        assert_eq!(
            settings.agent_dir(),
            dir.path().join("agent").canonicalize().unwrap()
        );
        assert_eq!(
            settings.session_dir(),
            dir.path().join("sessions").canonicalize().unwrap()
        );
        assert_eq!(
            settings.workspace_root("granted").unwrap(),
            dir.path().join("workspace").canonicalize().unwrap()
        );
        assert_eq!(
            settings.workspace_title("granted"),
            Some("Granted workspace")
        );
        assert_eq!(settings.instance_id(), "pi-default");
        assert_eq!(settings.address(), address());
    }

    #[test]
    fn spawn_cwd_relative_path_is_resolved_and_defaults_to_data_dir() {
        let dir = tempdir().unwrap();
        token(dir.path());
        let config = json!({
            "enabled": true,
            "instance_id": "pi-default",
            "mode": "spawn",
            "address": address(),
            "token_file": "token",
            "data_dir": "data",
            "agent_dir": "agent",
            "session_dir": "sessions",
            "spawn": { "command": "pi", "cwd": "workspace" }
        });
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let config: PiHostConfiguration = serde_json::from_value(config).unwrap();
        let settings = config.activate(dir.path()).unwrap().unwrap();
        assert_eq!(
            settings.spawn().unwrap().cwd.as_ref().unwrap(),
            &dir.path().join("workspace").canonicalize().unwrap()
        );

        let config = json!({
            "enabled": true,
            "instance_id": "pi-default",
            "mode": "spawn",
            "address": address(),
            "token_file": "token",
            "data_dir": "data",
            "agent_dir": "agent",
            "session_dir": "sessions",
            "spawn": { "command": "pi" }
        });
        let config: PiHostConfiguration = serde_json::from_value(config).unwrap();
        let settings = config.activate(dir.path()).unwrap().unwrap();
        assert_eq!(
            settings.spawn().unwrap().cwd.as_ref().unwrap(),
            &dir.path().join("data").canonicalize().unwrap()
        );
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
    fn secret_like_fields_and_spawn_values_are_rejected() {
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

        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        assert!(
            serde_json::from_value::<PiHostConfiguration>(json!({
                "enabled": false,
                "spawn": {
                    "command": "pi",
                    "env": { "OPENAI_API_KEY": "secret" }
                }
            }))
            .unwrap()
            .activate(dir.path())
            .is_err()
        );
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["mode"] = Value::String("spawn".into());
        value["spawn"] = json!({
            "command": "pi",
            "env": { "OPENAI_API_KEY": "secret" }
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());

        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["mode"] = Value::String("spawn".into());
        value["spawn"] = json!({
            "command": "pi",
            "args": ["--password", "secret"]
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());

        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["mode"] = Value::String("spawn".into());
        value["spawn"] = json!({
            "command": "pi",
            "args": ["--credentials-file", "token", "/tmp/secret-project"],
            "env": { "PI_TOKEN_FILE": "token", "TOKENIZERS_PARALLELISM": "false" }
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).unwrap().is_some());
    }

    #[test]
    fn attach_rejects_spawn_fields_and_spawn_requires_them() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["spawn"] = json!({ "command": "pi" });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());

        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["mode"] = Value::String("spawn".into());
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());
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
    fn serve_args_match_the_adapter_contract() {
        #[derive(serde::Serialize)]
        struct ExpectedWorkspace<'a> {
            id: &'a str,
            title: &'a str,
            path: &'a str,
            read_peers: &'a [EndpointId],
            continue_peers: &'a [EndpointId],
            create_peers: &'a [EndpointId],
        }

        let dir = tempdir().unwrap();
        let read = peer();
        let continued = peer();
        let create = peer();
        let settings = configure(&dir, address(), [read, continued, create]);
        let workspaces_json = serde_json::to_string(&vec![ExpectedWorkspace {
            id: "granted",
            title: "Granted workspace",
            path: settings
                .workspace_root("granted")
                .unwrap()
                .to_str()
                .unwrap(),
            read_peers: &[read],
            continue_peers: &[continued],
            create_peers: &[create],
        }])
        .unwrap();
        let expected = vec![
            "--address".to_string(),
            address().to_string(),
            "--token-file".to_string(),
            settings.token_file().to_str().unwrap().to_string(),
            "--instance-id".to_string(),
            "pi-default".to_string(),
            "--data-dir".to_string(),
            settings.data_dir().to_str().unwrap().to_string(),
            "--agent-dir".to_string(),
            settings.agent_dir().to_str().unwrap().to_string(),
            "--session-dir".to_string(),
            settings.session_dir().to_str().unwrap().to_string(),
            "--workspaces-json".to_string(),
            workspaces_json,
        ];
        let args = settings.serve_args().unwrap();
        assert_eq!(args, expected);
        assert!(args.iter().all(|arg| !arg.contains(&"a".repeat(64))));
        assert!(
            !args
                .iter()
                .any(|arg| matches!(arg.as_str(), "--token" | "--secret-key" | "--api-key"))
        );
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
    fn operator_args_must_not_override_supervisor_flags() {
        let dir = tempdir().unwrap();
        token(dir.path());
        fs::create_dir(dir.path().join("workspace")).unwrap();
        for flag in SUPERVISOR_FLAGS {
            let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
            value["mode"] = Value::String("spawn".into());
            value["spawn"] = json!({
                "command": "pi-rovewire",
                "args": ["serve", flag]
            });
            let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
            assert!(
                config.activate(dir.path()).is_err(),
                "accepted operator override {flag}"
            );
        }

        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["mode"] = Value::String("spawn".into());
        value["spawn"] = json!({
            "command": "pi-rovewire",
            "args": ["serve", "--address=127.0.0.1:1"]
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).is_err());

        let mut value = valid_config(dir.path(), address(), [peer(), peer(), peer()]);
        value["mode"] = Value::String("spawn".into());
        value["spawn"] = json!({
            "command": "pi-rovewire",
            "args": ["serve", "--pi-cli", "/opt/pi/cli.js", "--provider", "local"]
        });
        let config: PiHostConfiguration = serde_json::from_value(value).unwrap();
        assert!(config.activate(dir.path()).unwrap().is_some());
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
    async fn attach_start_fails_for_an_unreachable_adapter() {
        let dir = tempdir().unwrap();
        let settings = configure(
            &dir,
            SocketAddr::from((Ipv4Addr::LOCALHOST, 9)),
            [peer(), peer(), peer()],
        );
        assert!(PiHostSupervisor::start(settings).await.is_err());
    }
}
