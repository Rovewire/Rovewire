//! Direct-Iroh requester for a DSH profile's owned stdio transport.

use iroh::Endpoint;
use iroh::endpoint::{Connection, presets};
use rovewire_gateway::{ALPN, EndpointAddr, EndpointId, RelayMode, SecretKey};
use serde_json::json;
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::net::SocketAddr;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const HELLO_LIMIT: usize = 16 * 1024;
const REQUEST_LIMIT: usize = 64 * 1024;
const REPLY_LIMIT: usize = 8 * 1024 * 1024;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [mode, path] if mode == "keygen" => {
            let key = SecretKey::generate();
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            let file = options.open(path)?;
            serde_json::to_writer(file, &key)?;
            println!("{}", key.public());
            Ok(())
        }
        [mode, key_path, peer, addr] if mode == "connect" => {
            let secret = serde_json::from_reader(File::open(key_path)?)?;
            let peer: EndpointId = peer.parse()?;
            let addr: SocketAddr = addr.parse()?;
            let (mut requests, eof) = stdin_frames();
            let endpoint = Endpoint::builder(presets::Minimal)
                .secret_key(secret)
                .clear_ip_transports()
                .bind_addr("0.0.0.0:0".parse::<SocketAddr>()?)?
                .relay_mode(RelayMode::Disabled)
                .bind()
                .await?;
            let connection = timeout(
                Duration::from_secs(12),
                endpoint.connect(EndpointAddr::new(peer).with_ip_addr(addr), ALPN),
            )
            .await??;
            eprintln!("Rovewire Iroh connected to PC Gateway at {addr}");
            let mut stdout = tokio::io::stdout();
            let readiness = serde_json::to_vec(
                &json!({ "address": peer.to_string(), "identity": endpoint.id().to_string() }),
            )?;
            write_frame(&mut stdout, &readiness).await?;
            tokio::select! {
                result = eof => result?,
                result = relay(&connection, &mut requests, &mut stdout) => result,
            }
        }
        _ => Err("usage: dsh_stdio_peer keygen KEY | connect KEY PEER_ID UDP_ADDRESS".into()),
    }
}
fn stdin_frames() -> (mpsc::Receiver<Vec<u8>>, oneshot::Receiver<Result<()>>) {
    let (frames, requests) = mpsc::channel(8);
    let (done, eof) = oneshot::channel();
    std::thread::spawn(move || {
        let result = (|| {
            let mut stdin = io::stdin().lock();
            let mut length = [0; 4];
            while stdin.read(&mut length[..1])? != 0 {
                stdin.read_exact(&mut length[1..])?;
                let mut frame = vec![0; frame_size(length, REQUEST_LIMIT)?];
                stdin.read_exact(&mut frame)?;
                if frames.blocking_send(frame).is_err() {
                    break;
                }
            }
            Ok(())
        })();
        let _ = done.send(result);
    });
    (requests, eof)
}

async fn relay(
    conn: &Connection,
    requests: &mut mpsc::Receiver<Vec<u8>>,
    stdout: &mut (impl AsyncWrite + Unpin),
) -> Result<()> {
    let mut hello = true;
    while let Some(request) = requests.recv().await {
        let reply_limit = if hello { HELLO_LIMIT } else { REPLY_LIMIT };
        if hello && request.len() > HELLO_LIMIT {
            return Err("Hello exceeds frame limit".into());
        }
        let (mut send, mut receive) = conn.open_bi().await?;
        write_frame(&mut send, &request).await?;
        send.finish()?;
        let reply = read_frame(&mut receive, reply_limit).await?;
        if receive.read(&mut [0]).await?.is_some() {
            return Err("trailing Native API reply data".into());
        }
        write_frame(stdout, &reply).await?;
        hello = false;
    }
    Ok(())
}

fn frame_size(length: [u8; 4], limit: usize) -> io::Result<usize> {
    let size = u32::from_be_bytes(length) as usize;
    if size > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame exceeds byte limit",
        ));
    }
    Ok(size)
}

async fn read_frame(reader: &mut (impl AsyncRead + Unpin), limit: usize) -> io::Result<Vec<u8>> {
    let mut length = [0; 4];
    reader.read_exact(&mut length).await?;
    let mut body = vec![0; frame_size(length, limit)?];
    reader.read_exact(&mut body).await?;
    Ok(body)
}

async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), body: &[u8]) -> io::Result<()> {
    writer.write_all(&(body.len() as u32).to_be_bytes()).await?;
    writer.write_all(body).await?;
    writer.flush().await
}
