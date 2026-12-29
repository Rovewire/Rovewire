//! Local stdio bridge to an already-running or freshly started Gateway.
//!
//! `rovewire-gateway bridge` is the attach entry point used by a bundled
//! plugin. It speaks the small length-prefixed JSON stdio contract on one
//! side and the stock Iroh Native API on the other.
//!
//! Ownership follows the instance lock, never the installation path:
//!
//! - a live lock is reused and left running when the bridge exits;
//! - no live lock means the bridge starts one Gateway and stops only that
//!   instance on exit.
//!
//! The bridge stores its requester key beside the instance data and never
//! prints it. The public identity is printed only when asked for, because the
//! Gateway configuration must authorize it in `allowed_peers`.

use std::env;
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use iroh::Endpoint;
use iroh::endpoint::presets;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

use crate::lifecycle::{InstanceLockRecord, active_instance};
use crate::wire::{Reply, encode};
use crate::{ALPN, ApiResponse, EndpointAddr, GatewayError, RelayMode, SecretKey};

#[cfg(test)]
mod stream_isolation;

const HELLO_LIMIT: usize = 16 * 1024;
const REQUEST_LIMIT: usize = 64 * 1024;
const REPLY_LIMIT: usize = 8 * 1024 * 1024;
const STARTUP: Duration = Duration::from_secs(40);
const SHUTDOWN: Duration = Duration::from_secs(30);
const KEY_FILE: &str = "bridge-requester.json";

/// One resolved bridge invocation.
pub struct BridgeOptions {
    pub config_path: PathBuf,
    pub data_dir: PathBuf,
    /// Print the public requester identity and exit without connecting.
    pub print_identity: bool,
    /// Refuse to start a Gateway; only reuse a live instance.
    pub attach_only: bool,
    /// Wait for this exact desktop child to finish publishing its endpoint.
    pub owner_pid: Option<u32>,
}

/// Resolve (or lazily create) the requester key file for one data directory.
///
/// The file holds only the secret key JSON. It is created with owner-only
/// permissions where the platform supports them.
pub fn load_or_create_key(
    data_dir: &Path,
) -> Result<SecretKey, Box<dyn std::error::Error + Send + Sync>> {
    load_or_create_endpoint_key(&data_dir.join(KEY_FILE))
}

/// Load a persisted endpoint key or create an owner-only key file.
pub fn load_or_create_endpoint_key(
    path: &Path,
) -> Result<SecretKey, Box<dyn std::error::Error + Send + Sync>> {
    if let Some(parent) = path.parent().filter(|part| !part.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    match File::open(path) {
        Ok(file) => Ok(serde_json::from_reader(file)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let file = options.open(path)?;
            serde_json::to_writer(file, &key)?;
            Ok(key)
        }
        Err(error) => Err(error.into()),
    }
}

/// Run the stdio bridge until the host closes its stdin.
pub async fn run(options: BridgeOptions) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let key = load_or_create_key(&options.data_dir)?;
    let public = key.public().to_string();
    if options.print_identity {
        println!("{public}");
        return Ok(());
    }

    let running = match options.owner_pid {
        Some(_) if !options.attach_only => return Err("expected attach-only mode".into()),
        Some(_) => None,
        None => running_endpoint(&options.data_dir)?,
    };
    if running.is_none() && options.attach_only && options.owner_pid.is_none() {
        return Err(
            "no running Gateway to attach to; start it with `rovewire-gateway start`".into(),
        );
    }

    // Keep ownership outside the cancellable future. Host EOF can arrive
    // before the child publishes its lock, while connecting, or during Hello.
    let (mut requests, eof) = stdin_frames();
    let mut owned = None;
    let mut link = None;
    let serve = async {
        // Both processes can prepare their private loopback endpoints at
        // once. Only the expected owner may supply the attachment address.
        let owned_child = if running.is_none() && options.owner_pid.is_none() {
            Some(owned.insert(spawn_gateway(&options.config_path)?))
        } else {
            None
        };
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0".parse::<std::net::SocketAddr>()?)?
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await?;
        let endpoint_addr = if let Some(pid) = options.owner_pid {
            timeout(STARTUP, desktop_endpoint(&options.data_dir, pid)).await??
        } else if let Some(addr) = running {
            addr
        } else {
            let gateway = owned_child.ok_or("missing Gateway owner")?;
            let addr = await_readiness(&mut gateway.child).await?;
            // The child publishes its lock before it writes readiness. Retain that
            // exact owner so a later replacement never inherits our shutdown.
            let record = active_instance(&options.data_dir)?
                .filter(|record| Some(record.pid) == gateway.child.id())
                .ok_or("Gateway readiness does not match the published owner")?;
            gateway.owner = Some(record);
            addr
        };

        let connection = timeout(STARTUP, endpoint.connect(endpoint_addr.clone(), ALPN)).await??;
        let (_, connection) = link.insert((endpoint, connection));

        // The host reads exactly this one readiness frame before sending requests.
        let readiness = serde_json::to_vec(&json!({
            "address": endpoint_addr.id.to_string(),
            "identity": public,
        }))?;
        let mut stdout = tokio::io::stdout();
        write_frame(&mut stdout, &readiness).await?;
        relay(connection, &mut requests, &mut stdout).await
    };
    let result = tokio::select! {
        biased;
        eof = eof => eof.unwrap_or_else(|_| Err("stdin reader stopped".into())),
        result = serve => result,
    };

    if let Some((endpoint, connection)) = link {
        connection.close(0u32.into(), b"bridge exit");
        endpoint.close().await;
    }
    if let Some(gateway) = owned {
        gateway.shutdown().await?;
    }
    result
}

struct BridgeChild {
    child: tokio::process::Child,
    lifetime: io::PipeWriter,
    owner: Option<InstanceLockRecord>,
}

impl BridgeChild {
    async fn shutdown(mut self) -> io::Result<()> {
        if self.child.try_wait()?.is_some() {
            return Ok(());
        }
        if let Some(record) = self.owner {
            let _ = record.request_stop();
        }
        // No control address is needed when startup was interrupted.
        drop(self.lifetime);
        match timeout(SHUTDOWN, self.child.wait()).await {
            Ok(exit) => exit.map(|_| ()),
            Err(_) => self.child.kill().await,
        }
    }
}

fn spawn_gateway(config_path: &Path) -> io::Result<BridgeChild> {
    let exe = env::current_exe()?;
    // Both ends are non-inheritable. Pass only the reader as the child's
    // stdin. Even a hard kill closes the bridge's sole writer on both OSes.
    let (reader, lifetime) = io::pipe()?;
    let child = Command::new(exe)
        .arg("start")
        .arg("--config")
        .arg(config_path)
        .env("ROVEWIRE_BRIDGE_LIFETIME", "stdin")
        .stdin(reader)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    Ok(BridgeChild {
        child,
        lifetime,
        owner: None,
    })
}

async fn await_readiness(
    child: &mut tokio::process::Child,
) -> Result<EndpointAddr, Box<dyn std::error::Error + Send + Sync>> {
    let mut stdout = child.stdout.take().ok_or("the Gateway has no stdout")?;
    let mut line = Vec::new();
    let read = timeout(STARTUP, async {
        let mut buffer = [0u8; 1];
        loop {
            let read = stdout.read(&mut buffer).await?;
            if read == 0 {
                return Err::<(), io::Error>(io::Error::other("Gateway exited before readiness"));
            }
            if buffer[0] == b'\n' {
                return Ok(());
            }
            line.push(buffer[0]);
            if line.len() > HELLO_LIMIT {
                return Err(io::Error::other("Gateway readiness frame is too large"));
            }
        }
    })
    .await;
    match read {
        Ok(Ok(())) => {}
        Ok(Err(error)) => return Err(error.into()),
        Err(_) => return Err("Gateway did not announce readiness".into()),
    }
    Ok(serde_json::from_slice(&line)?)
}

async fn desktop_endpoint(
    data_dir: &Path,
    pid: u32,
) -> Result<EndpointAddr, Box<dyn std::error::Error + Send + Sync>> {
    // A starter takes the guard before atomically publishing its lock.
    // Wait only during startup. EOF cancels this future and never stops
    // an independently-owned Gateway.
    let mut checks = tokio::time::interval(Duration::from_millis(40));
    checks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        checks.tick().await;
        if crate::lifecycle::read_instance_lock(data_dir).is_none() {
            continue;
        }
        let Some(record) = active_instance(data_dir)? else {
            continue;
        };
        if record.pid != pid {
            return Err("Gateway owner changed during startup".into());
        }
        if let Some(endpoint) = record.status()?.endpoint {
            return Ok(serde_json::from_str(&endpoint)?);
        }
    }
}

fn running_endpoint(
    data_dir: &Path,
) -> Result<Option<EndpointAddr>, Box<dyn std::error::Error + Send + Sync>> {
    let Some(record) = active_instance(data_dir)? else {
        return Ok(None);
    };
    let endpoint = record
        .status()?
        .endpoint
        .ok_or("Gateway is still starting")?;
    Ok(Some(serde_json::from_str(&endpoint)?))
}

type FrameCompletion = oneshot::Receiver<Result<(), Box<dyn std::error::Error + Send + Sync>>>;
fn stdin_frames() -> (mpsc::Receiver<Vec<u8>>, FrameCompletion) {
    let (frames, requests) = mpsc::channel(8);
    let (done, eof) = oneshot::channel();
    std::thread::spawn(move || {
        let result = (|| {
            let mut stdin = io::stdin().lock();
            let mut length = [0; 4];
            while stdin.read(&mut length[..1])? != 0 {
                stdin.read_exact(&mut length[1..])?;
                let size = u32::from_be_bytes(length) as usize;
                if size > REQUEST_LIMIT {
                    return Err(io::Error::other("frame exceeds byte limit"));
                }
                let mut frame = vec![0; size];
                stdin.read_exact(&mut frame)?;
                if frames.blocking_send(frame).is_err() {
                    break;
                }
            }
            Ok(())
        })();
        let _ = done.send(result.map_err(
            |error: io::Error| -> Box<dyn std::error::Error + Send + Sync> { error.into() },
        ));
    });
    (requests, eof)
}

async fn relay(
    conn: &iroh::endpoint::Connection,
    requests: &mut mpsc::Receiver<Vec<u8>>,
    stdout: &mut (impl AsyncWrite + Unpin),
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // The handshake must complete before opening concurrent streams. Older
    // callers continue to receive plain FIFO frames.
    let Some(hello) = requests.recv().await else {
        return Ok(());
    };
    if hello.len() > HELLO_LIMIT {
        return Err("Hello exceeds frame limit".into());
    }
    write_frame(stdout, &roundtrip(conn, hello, HELLO_LIMIT).await?).await?;
    if std::env::var("ROVEWIRE_BRIDGE_TAGGED").as_deref() != Ok("1") {
        while let Some(request) = requests.recv().await {
            write_frame(stdout, &roundtrip(conn, request, REPLY_LIMIT).await?).await?;
        }
        return Ok(());
    }
    relay_tagged(conn, requests, stdout).await
}

async fn relay_tagged(
    conn: &iroh::endpoint::Connection,
    requests: &mut mpsc::Receiver<Vec<u8>>,
    stdout: &mut (impl AsyncWrite + Unpin),
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Only the private stdio reply carries the eight-byte sequence prefix.
    let mut calls = tokio::task::JoinSet::new();
    let mut seq = 0u32;
    loop {
        tokio::select! {
            request = requests.recv(), if calls.len() < 8 => {
                let Some(request) = request else { return Ok(()) };
                seq = seq.wrapping_add(1);
                let conn = conn.clone();
                calls.spawn(async move { (seq, roundtrip(&conn, request, REPLY_LIMIT).await) });
            }
            Some(reply) = calls.join_next(), if !calls.is_empty() => {
                let (id, reply) = reply?;
                let reply = match reply {
                    Ok(body) => body,
                    Err(error) if conn.close_reason().is_some() => return Err(error),
                    Err(_) => encode(
                        &Reply::<ApiResponse>::Error(GatewayError::disconnected()),
                        REPLY_LIMIT,
                    )?,
                };
                stdout.write_u32((reply.len() + 8) as u32).await?;
                stdout.write_all(format!("{id:08x}").as_bytes()).await?;
                stdout.write_all(&reply).await?;
                stdout.flush().await?;
            }
        }
    }
}

async fn roundtrip(
    conn: &iroh::endpoint::Connection,
    request: Vec<u8>,
    limit: usize,
) -> Result<Vec<u8>, Box<dyn std::error::Error + Send + Sync>> {
    let (mut send, mut receive) = conn
        .open_bi()
        .await
        .map_err(|_| GatewayError::disconnected())?;
    write_frame(&mut send, &request).await?;
    send.finish()?;
    let reply = read_frame(&mut receive, limit).await?;
    if receive.read(&mut [0]).await?.is_some() {
        return Err("trailing Native API reply data".into());
    }
    Ok(reply)
}

async fn read_frame(reader: &mut (impl AsyncRead + Unpin), limit: usize) -> io::Result<Vec<u8>> {
    let mut length = [0; 4];
    reader.read_exact(&mut length).await?;
    let size = u32::from_be_bytes(length) as usize;
    if size > limit {
        return Err(io::Error::other("frame exceeds byte limit"));
    }
    let mut body = vec![0; size];
    reader.read_exact(&mut body).await?;
    Ok(body)
}

async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), body: &[u8]) -> io::Result<()> {
    writer.write_all(&(body.len() as u32).to_be_bytes()).await?;
    writer.write_all(body).await?;
    writer.flush().await
}
