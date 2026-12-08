use std::env;
use std::io::{self, Write};
use std::net::SocketAddr;
#[cfg(feature = "node-core")]
use std::path::PathBuf;
use std::sync::Arc;

#[cfg(feature = "node-core")]
use rovewire_core::authority::Authority;
#[cfg(feature = "node-core")]
use rovewire_gateway::CoreConfig;
#[cfg(feature = "node-core")]
use rovewire_gateway::HostRuntime;
use rovewire_gateway::{
    DirectMode, DshHost, EndpointId, Gateway, GatewayConfig, PiHostConfiguration, PiHostSupervisor,
    RelayMode, SecretKey,
};
use serde::Deserialize;
use tokio::sync::oneshot;
use tokio::task::JoinSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    secret_key: Option<SecretKey>,
    allowed_peers: Vec<EndpointId>,
    bind_addr: Option<SocketAddr>,
    #[serde(default)]
    relay: bool,
    dsh_host: Option<DshConfiguration>,
    pi_host: Option<PiHostConfiguration>,
    #[cfg(feature = "node-core")]
    database: Option<String>,
    #[cfg(feature = "node-core")]
    #[serde(default)]
    workspaces: Vec<Workspace>,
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

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let path = args
        .next()
        .ok_or("usage: rovewire-gateway CONFIG.json [--owned]")?;
    let owned = match args.next() {
        None => false,
        Some(flag) if flag == "--owned" && args.next().is_none() => true,
        _ => return Err("usage: rovewire-gateway CONFIG.json [--owned]".into()),
    };
    let config_path = std::path::Path::new(&path);
    let config_dir = config_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."))
        .to_path_buf();
    let configuration: Configuration = serde_json::from_reader(std::fs::File::open(config_path)?)?;
    let pi_host = match configuration.pi_host {
        Some(pi_host) => pi_host.activate(&config_dir)?,
        None => None,
    };
    let pi_settings = pi_host.map(Arc::new);
    #[cfg(feature = "node-core")]
    let host_runtime = match &pi_settings {
        Some(settings) => Some(HostRuntime::new(settings.clone())?),
        None => None,
    };
    #[cfg(not(feature = "node-core"))]
    let host_runtime = None;
    let config = GatewayConfig {
        secret_key: configuration.secret_key,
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
    #[cfg(feature = "node-core")]
    let gateway = if let Some(database) = configuration.database {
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
        if let Some(settings) = &pi_settings {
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

    let mut shutdown = Box::pin(tokio::signal::ctrl_c());
    let pi_supervisor = match pi_settings.as_ref().map(|settings| (**settings).clone()) {
        Some(settings) => Some(tokio::select! {
            result = PiHostSupervisor::start(settings) => result?,
            result = &mut shutdown => {
                result?;
                gateway.dispose().await?;
                return Ok(());
            }
        }),
        None => None,
    };

    let handle = gateway.attach();
    if configuration.relay {
        handle.online().await?;
    }
    let address = serde_json::to_vec(&handle.addr())?;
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

    let mut listeners = JoinSet::new();
    for _ in 0..4 {
        let handle = handle.clone();
        listeners.spawn(async move {
            while !handle.is_closed() {
                let _ = handle.accept().await;
            }
        });
    }
    if owned {
        tokio::select! {
            _ = stdin_closed() => {},
            result = &mut shutdown => result?,
        }
    } else {
        shutdown.await?;
    }
    // Iroh stops accepting before it reports the endpoint closed. Stop the
    // accept loops first so they cannot starve the transport during shutdown.
    listeners.shutdown().await;
    let pi_stopped = match pi_supervisor {
        Some(supervisor) => supervisor.dispose().await,
        None => Ok(()),
    };
    let gateway_stopped = gateway.dispose().await;
    pi_stopped?;
    gateway_stopped?;
    Ok(())
}

async fn stdin_closed() {
    let (done, wait) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        let _ = done.send(());
    });
    let _ = wait.await;
}
