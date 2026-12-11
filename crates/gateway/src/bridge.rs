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

use crate::lifecycle::{probe_control, request_stop, read_instance_lock};
use crate::{ALPN, EndpointAddr, GatewayError, RelayMode, SecretKey};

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
}

/// Resolve (or lazily create) the requester key file for one data directory.
///
/// The file holds only the secret key JSON. It is created with owner-only
/// permissions where the platform supports them.
pub fn load_or_create_key(data_dir: &Path) -> Result<SecretKey, Box<dyn std::error::Error + Send + Sync>> {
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

    let mut owned: Option<tokio::process::Child> = None;
    let endpoint_addr = match running_endpoint(&options.data_dir) {
        Some(addr) => addr,
        None if options.attach_only => {
            return Err("no running Gateway to attach to; start it with `rovewire-gateway start`".into());
        }
        None => {
            let mut child = spawn_gateway(&options.config_path)?;
            let addr = match await_readiness(&mut child).await {
                Ok(addr) => addr,
                Err(error) => {
                    let _ = child.kill().await;
                    return Err(error);
                }
            };
            // The lock is published after readiness; wait for the control
            // endpoint so a following `status` call sees the same instance.
            await_control(&options.data_dir).await;
            owned = Some(child);
            addr
        }
    };

    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .clear_ip_transports()
        .bind_addr("127.0.0.1:0".parse::<std::net::SocketAddr>()?)?
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await?;
    let connection = timeout(STARTUP, endpoint.connect(endpoint_addr.clone(), ALPN)).await??;

    // The host reads exactly this one readiness frame before sending requests.
    let readiness = serde_json::to_vec(&json!({
        "address": endpoint_addr.id.to_string(),
        "identity": public,
    }))?;
    let mut stdout = tokio::io::stdout();
    write_frame(&mut stdout, &readiness).await?;

    let (mut requests, eof) = stdin_frames();
    let relay_result: Result<(), Box<dyn std::error::Error + Send + Sync>> = tokio::select! {
        biased;
        eof = eof => eof.map_err(|_| "stdin reader stopped")?,
        result = relay(&connection, &mut requests, &mut stdout) => result,
    };

    // Closing the link is enough for the Gateway; it does not own this
    // endpoint. Only an instance this bridge created is stopped here.
    connection.close(0u32.into(), b"bridge exit");
    endpoint.close().await;
    if let Some(mut child) = owned {
        let _ = request_stop(control_address(&options.data_dir));
        let _ = timeout(SHUTDOWN, child.wait()).await;
        let _ = child.start_kill();
    }
    relay_result
}

fn spawn_gateway(
    config_path: &Path,
) -> Result<tokio::process::Child, Box<dyn std::error::Error + Send + Sync>> {
    let exe = env::current_exe()?;
    let child = Command::new(exe)
        .arg("start")
        .arg("--config")
        .arg(config_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    Ok(child)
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

async fn await_control(data_dir: &Path) {
    for _ in 0..200 {
        if let Some(record) = read_instance_lock(data_dir) {
            if probe_control(record.control_address).is_some() {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn control_address(data_dir: &Path) -> std::net::SocketAddr {
    read_instance_lock(data_dir)
        .map(|record| record.control_address)
        .unwrap_or_else(|| "127.0.0.1:1".parse().expect("valid fallback address"))
}

fn running_endpoint(data_dir: &Path) -> Option<EndpointAddr> {
    let record = read_instance_lock(data_dir)?;
    let status = probe_control(record.control_address)?;
    let text = status.endpoint?;
    serde_json::from_str::<EndpointAddr>(&text).ok()
}

fn stdin_frames() -> (mpsc::Receiver<Vec<u8>>, oneshot::Receiver<Result<(), Box<dyn std::error::Error + Send + Sync>>>) {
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
        let _ = done.send(result.map_err(|error: io::Error| -> Box<dyn std::error::Error + Send + Sync> { error.into() }));
    });
    (requests, eof)
}

async fn relay(
    conn: &iroh::endpoint::Connection,
    requests: &mut mpsc::Receiver<Vec<u8>>,
    stdout: &mut (impl AsyncWrite + Unpin),
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut hello = true;
    while let Some(request) = requests.recv().await {
        let limit = if hello { HELLO_LIMIT } else { REPLY_LIMIT };
        if hello && request.len() > HELLO_LIMIT {
            return Err("Hello exceeds frame limit".into());
        }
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
        write_frame(stdout, &reply).await?;
        hello = false;
    }
    Ok(())
}

async fn read_frame(
    reader: &mut (impl AsyncRead + Unpin),
    limit: usize,
) -> io::Result<Vec<u8>> {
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
