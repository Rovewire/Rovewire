use std::env;
use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[cfg(feature = "node-core")]
use rovewire_core::authority::Authority;
#[cfg(feature = "node-core")]
use rovewire_gateway::CoreConfig;
#[cfg(feature = "node-core")]
use rovewire_gateway::HostRuntime;
use rovewire_gateway::lifecycle::{
    AdapterRecord, AdapterRegistry, ControlServer, ControlStatus, InstanceLock, LifecycleNotifier,
    LockAcquisition, NOTIFY_TIMEOUT, NotifyOutcome, active_instance,
};
use rovewire_gateway::{
    DirectMode, DshHost, EndpointId, Gateway, GatewayConfig, PiHostConfiguration, PiHostSupervisor,
    PiStatus, RelayMode, SecretKey,
};
use rovewire_host_adapter::GatewayLifecycleEvent;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use tokio::task::JoinSet;

mod lan;

const USAGE: &str = "\
rovewire-gateway — Rovewire Gateway

Usage:
  rovewire-gateway start  [--config PATH]   Start the Gateway
  rovewire-gateway status [--config PATH]   Report the running instance; never starts one
  rovewire-gateway stop   [--config PATH]   Ask the running instance to shut down
  rovewire-gateway bridge [--config PATH] [--attach-only [--owner-pid PID]] [--print-identity]
                                            stdio attach proxy for a bundled plugin
  rovewire-gateway --help                   Show this help

Default configuration when --config is omitted:
  Windows  %APPDATA%\\Rovewire\\gateway.json
  Other    $XDG_CONFIG_HOME/rovewire/gateway.json
           or ~/.config/rovewire/gateway.json

The data directory (instance lock and adapter registry) defaults to the
configuration file's directory. Set ROVEWIRE_GATEWAY_DATA_DIR to override it.

Compatibility entry (not the documented path):
  rovewire-gateway CONFIG.json [--owned]

No command starts, restarts, or stops a Pi adapter. Pi is attach-only: run
`pi-rovewire serve ...` yourself and use pi_host.mode \"attach\".
";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Installation {
    device: String,
    runtime_env: String,
    install_instance: String,
    host_config: String,
    connector: PiHostConfiguration,
}

impl Installation {
    fn key(&self) -> Result<String, &'static str> {
        let parts = [
            &self.device,
            &self.runtime_env,
            &self.install_instance,
            &self.host_config,
        ];
        if parts.iter().any(|s| s.trim().is_empty() || s.len() > 128) {
            return Err("invalid installation identity");
        }
        Ok(config_fingerprint(&serde_json::to_vec(&parts).unwrap()))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    secret_key: Option<SecretKey>,
    allowed_peers: Vec<EndpointId>,
    bind_addr: Option<SocketAddr>,
    #[serde(default)]
    relay: bool,
    dsh_host: Option<DshConfiguration>,
    #[serde(default)]
    session_hosts: std::collections::BTreeMap<String, FramedConfiguration>,
    pi_host: Option<PiHostConfiguration>,
    #[serde(default)]
    pi_hosts: Vec<Installation>,
    #[cfg(feature = "node-core")]
    database: Option<String>,
    #[cfg(feature = "node-core")]
    #[serde(default)]
    workspaces: Vec<Workspace>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FramedConfiguration {
    address: SocketAddr,
    token_file: PathBuf,
    workspaces: std::collections::HashMap<String, Vec<EndpointId>>,
    creation_grants: std::collections::HashMap<String, Vec<EndpointId>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DshConfiguration {
    address: SocketAddr,
    token_file: std::path::PathBuf,
    creation_grants: std::collections::HashMap<String, Vec<EndpointId>>,
}

#[cfg(feature = "node-core")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workspace {
    id: String,
    root: PathBuf,
    peers: Vec<EndpointId>,
}

enum Command {
    Start {
        config: Option<PathBuf>,
        owned: bool,
    },
    Status {
        config: Option<PathBuf>,
    },
    Stop {
        config: Option<PathBuf>,
    },
    Bridge {
        config: Option<PathBuf>,
        print_identity: bool,
        attach_only: bool,
        owner_pid: Option<u32>,
    },
    Help,
}

fn parse_command(args: Vec<std::ffi::OsString>) -> Result<Command, String> {
    let args: Vec<String> = args
        .into_iter()
        .map(|argument| argument.to_string_lossy().into_owned())
        .collect();
    let Some(first) = args.first() else {
        return Ok(Command::Help);
    };
    let mut config = None;
    let mut owned = false;
    let mut print_identity = false;
    let mut attach_only = false;
    let mut owner_pid = None;
    let subcommand = match first.as_str() {
        "start" => Some("start"),
        "status" => Some("status"),
        "stop" => Some("stop"),
        "bridge" => Some("bridge"),
        "--help" | "-h" | "help" => return Ok(Command::Help),
        // Legacy entry: the first argument is a configuration path.
        other if !other.starts_with('-') => None,
        other => return Err(format!("unknown option {other:?}; use --help")),
    };
    let mut index = if subcommand.is_some() {
        1
    } else {
        config = Some(PathBuf::from(&args[0]));
        1
    };
    while index < args.len() {
        match args[index].as_str() {
            "--config" => {
                let Some(path) = args.get(index + 1) else {
                    return Err("--config requires a path".into());
                };
                config = Some(PathBuf::from(path));
                index += 2;
            }
            value if value.starts_with("--config=") => {
                config = Some(PathBuf::from(&value["--config=".len()..]));
                index += 1;
            }
            "--owned" if subcommand.is_none() => {
                owned = true;
                index += 1;
            }
            "--print-identity" if subcommand == Some("bridge") => {
                print_identity = true;
                index += 1;
            }
            "--owner-pid" if subcommand == Some("bridge") && owner_pid.is_none() => {
                let pid = args
                    .get(index + 1)
                    .and_then(|value| value.parse::<u32>().ok())
                    .filter(|pid| *pid != 0)
                    .ok_or("expected a positive Gateway PID")?;
                owner_pid = Some(pid);
                index += 2;
            }
            "--attach-only" if subcommand == Some("bridge") => {
                attach_only = true;
                index += 1;
            }
            "--help" | "-h" => return Ok(Command::Help),
            value => return Err(format!("unexpected argument {value:?}; use --help")),
        }
    }
    if owner_pid.is_some() && (!attach_only || print_identity) {
        return Err("--owner-pid requires --attach-only without --print-identity".into());
    }
    Ok(match subcommand {
        Some("start") => Command::Start {
            config,
            owned: false,
        },
        Some("status") => Command::Status { config },
        Some("stop") => Command::Stop { config },
        Some("bridge") => Command::Bridge {
            config,
            print_identity,
            attach_only,
            owner_pid,
        },
        None => Command::Start { config, owned },
        _ => unreachable!(),
    })
}

fn default_config_path() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        env::var_os("APPDATA").map(|base| PathBuf::from(base).join("Rovewire").join("gateway.json"))
    }
    #[cfg(not(windows))]
    {
        if let Some(base) = env::var_os("XDG_CONFIG_HOME") {
            return Some(PathBuf::from(base).join("rovewire").join("gateway.json"));
        }
        env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join(".config")
                .join("rovewire")
                .join("gateway.json")
        })
    }
}

fn resolve_config_path(explicit: Option<PathBuf>) -> Result<PathBuf, String> {
    let path = match explicit {
        Some(path) => path,
        None => default_config_path().ok_or_else(|| {
            "no default configuration directory is available; pass --config PATH".to_string()
        })?,
    };
    Ok(absolute(&path))
}

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

fn data_dir(config_path: &Path) -> PathBuf {
    if let Some(dir) = env::var_os("ROVEWIRE_GATEWAY_DATA_DIR") {
        return PathBuf::from(dir);
    }
    config_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf()
}

fn config_fingerprint(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // The desktop service owns this child. Never resolve a Gateway configuration,
    // take the instance lock or attach to a host on this entry point.
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("lan")) {
        if env::args_os().len() != 2 {
            return Err("lan accepts no arguments".into());
        }
        return lan::run()
            .await
            .map_err(|_| "LAN transport unavailable".into());
    }
    #[cfg(feature = "node-core")]
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("workspace-plan")) {
        use std::io::Read;
        let plan: rovewire_core::workspaces::WorkspacePlan =
            serde_json::from_reader(io::stdin().lock().take(4 * 1024 * 1024))?;
        serde_json::to_writer(io::stdout().lock(), &plan.resolve()?)?;
        return Ok(());
    }
    let command = match parse_command(env::args_os().skip(1).collect()) {
        Ok(command) => command,
        Err(message) => {
            eprintln!("rovewire-gateway: {message}");
            std::process::exit(2);
        }
    };
    match command {
        Command::Help => {
            print!("{USAGE}");
            return Ok(());
        }
        Command::Status { config } => run_status(config).await,
        Command::Stop { config } => run_stop(config).await,
        Command::Start { config, owned } => run_start(config, owned).await,
        Command::Bridge {
            config,
            print_identity,
            attach_only,
            owner_pid,
        } => run_bridge(config, print_identity, attach_only, owner_pid).await,
    }
}

/// `bridge`: the stdio attach proxy a bundled plugin launches.
///
/// It uses the same configuration, data directory and instance lock as
/// `start`, so a Gateway started from a terminal and one started on demand
/// are the same single instance.
async fn run_bridge(
    config: Option<PathBuf>,
    print_identity: bool,
    attach_only: bool,
    owner_pid: Option<u32>,
) -> Result<(), Box<dyn std::error::Error>> {
    let config_path = match resolve_config_path(config) {
        Ok(path) => path,
        Err(message) => {
            eprintln!("rovewire-gateway: {message}");
            std::process::exit(2);
        }
    };
    let data_dir = data_dir(&config_path);
    rovewire_gateway::bridge::run(rovewire_gateway::bridge::BridgeOptions {
        config_path,
        data_dir,
        print_identity,
        attach_only,
        owner_pid,
    })
    .await
    .map_err(|error| -> Box<dyn std::error::Error> { error })?;
    Ok(())
}

async fn run_status(config: Option<PathBuf>) -> Result<(), Box<dyn std::error::Error>> {
    let config_path = resolve_config_path(config)?;
    let dir = data_dir(&config_path);
    let Some(record) = active_instance(&dir)? else {
        println!("gateway: stopped");
        println!("config: {}", config_path.display());
        return Ok(());
    };
    let status = record.status()?;
    println!("gateway: running");
    println!("pid: {}", status.pid);
    println!("instance: {}", status.instance);
    if let Some(endpoint) = &status.endpoint {
        println!("endpoint: {endpoint}");
    }
    println!("config: {}", status.config);
    println!("control: {}", record.control_address);
    println!("pi: {}", status.pi);
    Ok(())
}

async fn run_stop(config: Option<PathBuf>) -> Result<(), Box<dyn std::error::Error>> {
    let config_path = resolve_config_path(config)?;
    let dir = data_dir(&config_path);
    let Some(record) = active_instance(&dir)? else {
        println!("gateway: not running");
        return Ok(());
    };
    record.request_stop()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
    while std::time::Instant::now() < deadline {
        if matches!(active_instance(&dir), Ok(None)) {
            println!("gateway: stopped");
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Err("the Gateway did not stop within the deadline".into())
}

async fn run_start(config: Option<PathBuf>, owned: bool) -> Result<(), Box<dyn std::error::Error>> {
    // Only the bridge's own child has this private, empty pipe. Terminal
    // starts ignore stdin and --owned keeps its separate command protocol.
    let bridge_closed = async {
        if !owned && env::var("ROVEWIRE_BRIDGE_LIFETIME").as_deref() == Ok("stdin") {
            stdin_closed().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::pin!(bridge_closed);
    let config_path = resolve_config_path(config)?;
    let config_bytes = std::fs::read(&config_path).map_err(|error| {
        format!(
            "cannot read configuration {}: {error}; use --config PATH",
            config_path.display()
        )
    })?;
    let configuration: Configuration = serde_json::from_slice(&config_bytes)?;
    let config_dir = config_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let data_dir = data_dir(&config_path);

    let mut pi_settings = vec![];
    if let Some(single) = configuration.pi_host
        && let Some(settings) = single.activate(&config_dir)?
    {
        pi_settings.push(Arc::new(settings));
    }
    for installation in configuration.pi_hosts {
        let key = installation.key()?;
        if let Some(settings) = installation.connector.activate(&config_dir)? {
            if settings.instance_id() != key
                || pi_settings.iter().any(|p| {
                    p.instance_id() == key
                        || p.address() == settings.address()
                        || p.data_dir() == settings.data_dir()
                        || p.token_file() == settings.token_file()
                })
            {
                return Err("Pi connector identity or storage collision".into());
            }
            pi_settings.push(Arc::new(settings));
        }
    }
    let pi_status = pi_settings
        .first()
        .map_or(PiStatus::Disabled, |s| PiStatus::Attach(s.address()));
    #[cfg(feature = "node-core")]
    let host_runtime = HostRuntime::group(&pi_settings)?;
    // Bind the control endpoint first, then take the per-data-directory lock.
    // A concurrent starter therefore sees either no lock or a lock whose
    // endpoint is already listening.
    let fingerprint = config_fingerprint(&config_bytes);
    let status = Arc::new(std::sync::Mutex::new(ControlStatus {
        gateway: "running".into(),
        pid: std::process::id(),
        instance: fingerprint.clone(),
        endpoint: None,
        config: config_path.display().to_string(),
        pi: "unknown".into(),
        started_at_unix_ms: unix_ms(),
    }));
    let (control, mut stop_rx) = tokio::select! {
        biased;
        _ = &mut bridge_closed => return Ok(()),
        result = ControlServer::bind(status.clone(), pi_status) => result?,
    };
    let lock_data_dir = data_dir.clone();
    let lock_fingerprint = fingerprint.clone();
    let lock_config_path = config_path.display().to_string();
    let lock_pi_address = pi_status.address();
    let control_address = control.address;
    let acquisition = tokio::task::spawn_blocking(move || {
        InstanceLock::acquire(
            &lock_data_dir,
            lock_fingerprint,
            lock_config_path,
            control_address,
            lock_pi_address,
        )
    })
    .await
    .map_err(|_| "instance lock task failed")??;
    let lock = match acquisition {
        LockAcquisition::Acquired(lock) => lock,
        LockAcquisition::AlreadyRunning(record) => {
            control.stop();
            println!(
                "gateway: already running; reusing pid {} at control {}",
                record.pid, record.control_address
            );
            if record.config_fingerprint != fingerprint {
                println!(
                    "note: the running instance uses a different configuration; restart it to apply changes"
                );
            }
            return Ok(());
        }
    };

    // Keep the advertised endpoint stable for request recovery across restarts.
    let config = GatewayConfig {
        secret_key: Some(match configuration.secret_key {
            Some(key) => key,
            None => rovewire_gateway::bridge::load_or_create_endpoint_key(
                &data_dir.join("gateway-endpoint.json"),
            )
            .map_err(|error| format!("cannot load Gateway endpoint identity: {error}"))?,
        }),
        allowed_peers: configuration.allowed_peers.iter().copied().collect(),
        relay_mode: if configuration.relay {
            RelayMode::Default
        } else {
            RelayMode::Disabled
        },
        direct: configuration
            .bind_addr
            .map_or(DirectMode::Default, DirectMode::Bind),
        ..GatewayConfig::default()
    };

    // Preserve adapters that were registered by a previous run; they are the
    // ones that need gateway_recovered after the previous connection dropped.
    let mut registry = AdapterRegistry::load(&data_dir);
    let previously_registered: Vec<String> = registry
        .adapters
        .iter()
        .map(|adapter| adapter.instance_id.clone())
        .collect();
    for record in &mut registry.adapters {
        if record.kind == "pi_host"
            && !pi_settings
                .iter()
                .any(|s| s.instance_id() == record.instance_id)
        {
            record.enabled = false;
        }
    }
    for settings in &pi_settings {
        let record = AdapterRecord {
            kind: "pi_host".into(),
            instance_id: settings.instance_id().to_owned(),
            address: settings.address(),
            token_file: settings.token_file().to_path_buf(),
            enabled: true,
            authorized_peers: settings.authorized_peers(),
            last_online_unix_ms: rovewire_gateway::lifecycle::adapter_reachable(
                settings.address(),
                std::time::Duration::from_millis(300),
            )
            .then(unix_ms),
        };
        registry.upsert(record);
    }
    let _ = registry.save(&data_dir);
    // Only adapters that existed before this start can have lost a previous
    // connection. A first start has nothing to recover.
    let previous_enabled: Vec<AdapterRecord> = registry
        .enabled()
        .filter(|adapter| previously_registered.contains(&adapter.instance_id))
        .cloned()
        .collect();

    // The bridge can disappear while binding or waiting for the relay.
    // Before publication the lock and control server clean up on drop.
    let initialize = async {
        #[cfg(feature = "node-core")]
        let gateway = if let Some(database) = configuration.database.or_else(|| {
            owned.then(|| {
                data_dir
                    .join("owner-core.db")
                    .to_string_lossy()
                    .into_owned()
            })
        }) {
            let mut authority = Authority::default();
            for peer in configuration.allowed_peers {
                authority.add_member(&peer.to_string());
            }
            for workspace in configuration.workspaces {
                authority.add_workspace(&workspace.id, workspace.root);
                for peer in workspace.peers {
                    authority.grant_workspace(&peer.to_string(), &workspace.id);
                }
            }
            // Host-bound Sessions reuse the canonical log and detail stores, so
            // their workspaces and the union of their peer lists are registered
            // here. Per-class host grants are still enforced by every handler.
            for settings in &pi_settings {
                for (workspace_id, root, peers) in settings.workspace_peers() {
                    authority.add_workspace(&workspace_id, root);
                    for peer in peers {
                        authority.grant_workspace(&peer.to_string(), &workspace_id);
                    }
                }
            }
            Gateway::bind_with_core(
                config,
                CoreConfig {
                    database,
                    authority,
                    executor: host_runtime.as_ref().map(|runtime| runtime.executor()),
                },
            )
            .await?
        } else {
            Gateway::bind(config).await?
        };
        #[cfg(not(feature = "node-core"))]
        let gateway = Gateway::bind(config).await?;

        let gateway = if let Some(dsh) = configuration.dsh_host {
            let token = std::fs::read_to_string(dsh.token_file)?;
            gateway.with_dsh_host(DshHost::new(
                dsh.address,
                token.trim().to_owned(),
                dsh.creation_grants,
            )?)?
        } else {
            gateway
        };

        #[cfg(feature = "node-core")]
        let gateway = match host_runtime {
            Some(runtime) => gateway.with_host_session(runtime).await?,
            None => gateway,
        };

        let mut gateway = gateway;
        for (key, cfg) in configuration.session_hosts {
            let token = std::fs::read_to_string(config_dir.join(cfg.token_file))?;
            gateway = gateway.with_framed_host(
                key,
                DshHost::new(cfg.address, token.trim().to_owned(), cfg.creation_grants)?
                    .scoped(cfg.workspaces),
            )?;
        }
        #[cfg(feature = "node-core")]
        let gateway = gateway.with_r3(&data_dir.join("sessions-r3.db"))?;
        let mut supervisors = Vec::new();
        for settings in pi_settings {
            supervisors.push(PiHostSupervisor::start((*settings).clone()).await?);
        }

        let handle = gateway.attach();
        if configuration.relay {
            handle.online().await?;
        }
        Ok::<_, Box<dyn std::error::Error>>((gateway, handle, supervisors))
    };
    let (gateway, handle, supervisors) = tokio::select! {
        biased;
        _ = &mut bridge_closed => return Ok(()),
        result = initialize => result?,
    };
    let mut shutdown = Box::pin(tokio::signal::ctrl_c());
    let address = serde_json::to_vec(&handle.addr())?;
    {
        let mut published = status.lock().expect("control status lock");
        published.endpoint = Some(serde_json::to_string(&handle.addr())?);
        published.instance = handle.addr().id.to_string();
    }
    {
        let mut stdout = io::stdout().lock();
        if owned {
            stdout.write_all(&u32::try_from(address.len())?.to_be_bytes())?;
            stdout.write_all(&address)?;
        } else {
            stdout.write_all(&address)?;
            writeln!(stdout)?;
        }
        stdout.flush()?;
    }

    // Notify adapters recorded before this start that the Gateway is back.
    // The notification is not authentication: each adapter re-handshakes on
    // its own, and no prompt is ever replayed because of it.
    let endpoint_text = serde_json::to_string(&handle.addr())?;
    {
        let notifier = LifecycleNotifier {
            gateway_instance: &fingerprint,
            gateway_endpoint: Some(&endpoint_text),
            timeout: NOTIFY_TIMEOUT,
        };
        for record in &previous_enabled {
            match notifier.notify(GatewayLifecycleEvent::GatewayRecovered, record) {
                NotifyOutcome::Delivered => eprintln!(
                    "rovewire-gateway: gateway_recovered delivered to adapter {}",
                    record.instance_id
                ),
                NotifyOutcome::Unsupported => eprintln!(
                    "rovewire-gateway: adapter {} does not implement adapter_lifecycle_v1; ignoring",
                    record.instance_id
                ),
                NotifyOutcome::Unreachable => eprintln!(
                    "rovewire-gateway: adapter {} is not running; gateway_recovered skipped",
                    record.instance_id
                ),
            }
        }
    }

    let mut listeners = JoinSet::new();
    for _ in 0..4 {
        let handle = handle.clone();
        listeners.spawn(async move {
            while !handle.is_closed() {
                let _ = handle.accept().await;
            }
        });
    }
    let control_stop = async move {
        let _ = stop_rx.changed().await;
    };
    tokio::pin!(control_stop);
    #[cfg(feature = "node-core")]
    let hosts = rovewire_gateway::host_registry::MANAGED_AGENTS.map(|agent| {
        (
            agent,
            Arc::new(tokio::sync::Mutex::new(rovewire_gateway::HostControl::new(
                handle.clone(),
            ))),
        )
    });
    if owned {
        #[cfg(feature = "node-core")]
        let input = owner_commands(&hosts);
        #[cfg(not(feature = "node-core"))]
        let input = stdin_closed();
        tokio::select! {
            _ = input => {},
            _ = &mut control_stop => {},
            result = &mut shutdown => result?,
        }
    } else {
        tokio::select! {
            _ = &mut bridge_closed => {},
            _ = &mut control_stop => {},
            result = &mut shutdown => result?,
        }
    }
    // Stop accepting first, then tell registered adapters that this was an
    // orderly stop. Abrupt exits cannot send this; the adapter observes the
    // closed connection instead.
    listeners.shutdown().await;
    #[cfg(feature = "node-core")]
    {
        // Each installation owns a separate pipe. One delayed exit must not
        // consume the parent's entire shutdown grace period before others stop.
        let mut stopping = JoinSet::new();
        for (_, host) in hosts {
            stopping.spawn(async move { host.lock().await.shutdown().await });
        }
        while stopping.join_next().await.is_some() {}
    }
    {
        let notifier = LifecycleNotifier {
            gateway_instance: &fingerprint,
            gateway_endpoint: Some(&serde_json::to_string(&handle.addr())?),
            timeout: NOTIFY_TIMEOUT,
        };
        for record in registry.enabled() {
            match notifier.notify(GatewayLifecycleEvent::GatewayStopped, record) {
                NotifyOutcome::Delivered => eprintln!(
                    "rovewire-gateway: gateway_stopped delivered to adapter {}",
                    record.instance_id
                ),
                NotifyOutcome::Unsupported => eprintln!(
                    "rovewire-gateway: adapter {} does not implement adapter_lifecycle_v1; ignoring",
                    record.instance_id
                ),
                NotifyOutcome::Unreachable => {}
            }
        }
    }
    let mut pi_stopped = Ok(());
    for supervisor in supervisors {
        pi_stopped = pi_stopped.and(supervisor.dispose().await);
    }
    let gateway_stopped = gateway.dispose().await;
    control.stop();
    drop(lock);
    pi_stopped?;
    gateway_stopped?;
    Ok(())
}

#[cfg(feature = "node-core")]
type AgentControl = Arc<tokio::sync::Mutex<rovewire_gateway::HostControl>>;

#[cfg(feature = "node-core")]
async fn owner_commands(hosts: &[(&str, AgentControl)]) {
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut input = tokio::io::stdin();
    let mut output = tokio::io::stdout();
    let mut replies = JoinSet::<(Option<u64>, Value)>::new();
    let mut starts = std::collections::HashMap::<u64, (&str, Option<oneshot::Sender<()>>)>::new();
    loop {
        // Keep the partial read alive when another agent finishes first.
        let read = async {
            let size = input.read_u32().await.ok()?;
            if !(1..=1048576).contains(&size) {
                return None;
            }
            let mut data = vec![0; size as usize];
            input.read_exact(&mut data).await.ok()?;
            if !rovewire_protocol::exchange::strict_json(&data) {
                return None;
            }
            serde_json::from_slice::<Value>(&data)
                .ok()
                .filter(Value::is_object)
        };
        tokio::pin!(read);
        let mut request = loop {
            tokio::select! {
                frame = &mut read, if replies.len() < 32 => match frame {
                    Some(request) => break request,
                    None => return,
                },
                reply = replies.join_next(), if !replies.is_empty() => {
                    let Some(Ok((ticket, reply))) = reply else { return };
                    if let Some(key) = ticket { starts.remove(&key); }
                    let bytes = reply.to_string();
                    if output.write_u32(bytes.len() as u32).await.is_err()
                        || output.write_all(bytes.as_bytes()).await.is_err()
                        || output.flush().await.is_err() { return; }
                }
            }
        };
        let control = hosts
            .iter()
            .find(|(agent, _)| request["agent_id"] == *agent);
        let id = request
            .as_object_mut()
            .and_then(|obj| obj.remove("control_id"));
        let mut ticket = None;
        let mut cancel = None;
        let mut immediate = None;
        if let Some((agent, _)) = control {
            if request["op"] == "host.cancel_start" {
                // A cancel must not queue behind the registration's agent lock.
                // Only the owner can reference an exact in-flight request.
                let target = request["registration_id"].as_u64();
                let sent = target
                    .and_then(|key| starts.get_mut(&key))
                    .filter(|(name, _)| name == agent)
                    .and_then(|(_, signal)| signal.take())
                    .is_some_and(|signal| signal.send(()).is_ok());
                immediate = Some(json!({"cancelling":sent}));
            } else if request["op"] == "host.register"
                && let Some(key) = id.as_ref().and_then(Value::as_u64)
            {
                use std::collections::hash_map::Entry;
                if let Entry::Vacant(entry) = starts.entry(key) {
                    let (tx, rx) = oneshot::channel();
                    entry.insert((*agent, Some(tx)));
                    ticket = Some(key);
                    cancel = Some(rx);
                } else {
                    immediate = Some(json!({"error":"invalid_request"}));
                }
            }
        }
        let channel = control.map(|(_, host)| host.clone());
        replies.spawn(async move {
            let mut reply = match (immediate, channel) {
                (Some(result), _) => result,
                (None, Some(host)) => {
                    host.lock()
                        .await
                        .command_with_start_cancel(request, cancel)
                        .await
                }
                _ => json!({"error":"invalid_request"}),
            };
            if let Some(id) = id {
                reply["control_id"] = id;
            }
            (ticket, reply)
        });
    }
}

async fn stdin_closed() {
    let (done, wait) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        let _ = done.send(());
    });
    let _ = wait.await;
}
