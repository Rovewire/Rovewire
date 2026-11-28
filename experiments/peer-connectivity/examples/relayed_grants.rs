use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, EndpointId, RelayMode, RelayUrl,
    endpoint::{Connection, presets},
};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

const ALPN: &[u8] = b"rovewire/experiments/project-test/1";

fn worker(dir: &Path, op: &str, peer: EndpointId, args: &[String]) -> Result<String> {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../authorization/relay_worker.py");
    let result = Command::new("python3")
        .arg("-B")
        .arg(script)
        .arg(dir)
        .arg(op)
        .arg(peer.to_string())
        .args(args)
        .output()?;
    ensure!(
        result.status.success(),
        "worker failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(String::from_utf8(result.stdout)?.trim().to_owned())
}

async fn dispatch(conn: &Connection, dir: &Path) -> Result<()> {
    let (mut send, mut recv) = conn.accept_bi().await?;
    let id = String::from_utf8(recv.read_to_end(64).await?)?;
    let peer = conn.remote_id();
    let dir = dir.to_owned();
    let reply = tokio::task::spawn_blocking(move || worker(&dir, "submit", peer, &[id])).await??;
    send.write_all(reply.as_bytes()).await?;
    send.finish()?;
    Ok(())
}

async fn request(conn: &Connection, id: &str) -> Result<String> {
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(id.as_bytes()).await?;
    send.finish()?;
    Ok(String::from_utf8(recv.read_to_end(128).await?)?)
}

async fn run(url: RelayUrl, dir: PathBuf) -> Result<()> {
    let builder = || {
        Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .relay_mode(RelayMode::Custom(url.clone().into()))
            .alpns(vec![ALPN.to_vec()])
    };
    let a = builder().bind().await?;
    let b = builder().bind().await?;
    tokio::join!(a.online(), b.online());
    let incoming =
        async { Ok::<_, anyhow::Error>(b.accept().await.context("endpoint closed")?.await?) };
    let outgoing = async { Ok::<_, anyhow::Error>(a.connect(b.addr(), ALPN).await?) };
    let (client, server) = tokio::try_join!(outgoing, incoming)?;
    ensure!(server.remote_id() == a.id(), "peer mismatch");
    worker(&dir, "init", a.id(), &[])?;
    let (denied, ()) = tokio::try_join!(request(&client, "membership"), dispatch(&server, &dir))?;
    ensure!(
        denied == "denied" && !dir.join("starts").exists(),
        "membership authorized a start"
    );
    worker(&dir, "grant", a.id(), &[])?;
    let (one, two, (), ()) = tokio::try_join!(
        request(&client, "a"),
        request(&client, "b"),
        dispatch(&server, &dir),
        dispatch(&server, &dir)
    )?;
    ensure!(
        (one == "denied") != (two == "denied"),
        "expected one accepted request"
    );
    let (id, receipt) = if one == "denied" {
        ("b", two)
    } else {
        ("a", one)
    };
    let (retry, ()) = tokio::try_join!(request(&client, id), dispatch(&server, &dir))?;
    let starts = fs::read_to_string(dir.join("starts"))?;
    ensure!(
        retry == receipt
            && starts.lines().count() == 1
            && receipt == format!("{} 0", starts.trim()),
        "receipt or process count mismatch"
    );
    ensure!(
        client
            .paths()
            .iter()
            .any(|p| p.is_selected() && p.is_relay()),
        "expected relay path"
    );
    println!("route=relay membership_starts=0 competing_starts=1 retry_starts=0");
    client.close(0u8.into(), b"verified");
    tokio::join!(a.close(), b.close());
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    ensure!(
        args.len() == 2,
        "usage: relayed_grants RELAY_URL EMPTY_DIRECTORY"
    );
    let dir = PathBuf::from(&args[1]);
    ensure!(
        fs::read_dir(&dir)?.next().is_none(),
        "workspace must be empty"
    );
    tokio::time::timeout(Duration::from_secs(40), run(args[0].parse()?, dir)).await?
}
