use std::{
    env,
    io::{self, Write},
    net::SocketAddr,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl,
    endpoint::{Connection, presets},
};

const PROTOCOL: &[u8] = b"rovewire/experiments/capabilities/1";

async fn endpoint(relay: Option<&RelayUrl>) -> Result<Endpoint> {
    let builder = Endpoint::builder(presets::Minimal);
    let builder = match relay {
        Some(url) => builder
            .clear_ip_transports()
            .relay_mode(RelayMode::Custom(url.clone().into())),
        None => builder.relay_mode(RelayMode::Disabled),
    };
    Ok(builder.alpns(vec![PROTOCOL.to_vec()]).bind().await?)
}

async fn query(conn: &Connection, id: u8, expected: &[u8]) -> Result<()> {
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&[id]).await?;
    send.finish()?;
    let response = recv.read_to_end(128).await?;
    ensure!(
        response.split_first() == Some((&id, expected)),
        "unexpected capability reply"
    );
    println!(
        "peer={} query={id} capability={}",
        conn.remote_id(),
        std::str::from_utf8(expected)?
    );
    Ok(())
}

async fn respond(conn: &Connection, capability: &[u8]) -> Result<()> {
    let (mut send, mut recv) = conn.accept_bi().await?;
    let request = recv.read_to_end(1).await?;
    ensure!(request.len() == 1, "missing query identifier");
    send.write_all(&request).await?;
    send.write_all(capability).await?;
    send.finish()?;
    Ok(())
}

async fn dial(endpoint: &Endpoint, peer: EndpointAddr, require_relay: bool) -> Result<()> {
    let conn = endpoint.connect(peer, PROTOCOL).await?;
    respond(&conn, b"fixture.report").await?;
    query(&conn, 2, b"fixture.test").await?;
    if require_relay {
        let paths = conn.paths();
        let selected = paths
            .iter()
            .find(|path| path.is_selected())
            .context("no selected path")?;
        ensure!(selected.is_relay(), "active path bypassed the relay");
        println!("route=relay");
    }
    conn.close(0u8.into(), b"verified");
    Ok(())
}

async fn accept(endpoint: &Endpoint, expected: EndpointId) -> Result<()> {
    let conn = endpoint.accept().await.context("endpoint closed")?.await?;
    ensure!(conn.remote_id() == expected, "unexpected peer identity");
    query(&conn, 1, b"fixture.report").await?;
    respond(&conn, b"fixture.test").await?;
    conn.closed().await;
    Ok(())
}

async fn local_exchange(relay: Option<&RelayUrl>) -> Result<()> {
    let a = endpoint(relay).await?;
    let b = endpoint(relay).await?;
    if relay.is_some() {
        tokio::join!(a.online(), b.online());
    }
    tokio::try_join!(dial(&a, b.addr(), relay.is_some()), accept(&b, a.id()))?;
    tokio::join!(a.close(), b.close());
    Ok(())
}

async fn run() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    if let [mode, url] = args.as_slice() {
        if mode == "relay" {
            let relay = url.parse()?;
            return tokio::time::timeout(Duration::from_secs(30), local_exchange(Some(&relay)))
                .await
                .context("relay exchange timed out")?;
        }
    }
    if args.is_empty() {
        return tokio::time::timeout(Duration::from_secs(30), local_exchange(None))
            .await
            .context("local exchange timed out")?;
    }
    let destination: Option<SocketAddr> = match args.as_slice() {
        [mode] if mode == "listen" => None,
        [mode, address] if mode == "connect" => Some(address.parse()?),
        _ => anyhow::bail!("usage: peer-connectivity [listen | connect IP:PORT | relay URL]"),
    };
    let ep = endpoint(None).await?;
    let bound = ep
        .bound_sockets()
        .into_iter()
        .find(SocketAddr::is_ipv4)
        .context("no IPv4 socket")?;
    println!("id={} port={}", ep.id(), bound.port());
    io::stdout().flush()?;
    // Pair out of band using the public ID supplied on standard input.
    let expected = tokio::task::spawn_blocking(|| -> Result<EndpointId> {
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        Ok(line.trim().parse()?)
    })
    .await??;
    let exchange = async {
        match destination {
            Some(address) => {
                dial(
                    &ep,
                    EndpointAddr::new(expected).with_ip_addr(address),
                    false,
                )
                .await
            }
            None => accept(&ep, expected).await,
        }
    };
    let result = tokio::time::timeout(Duration::from_secs(30), exchange).await;
    ep.close().await;
    result.context("peer exchange timed out")?
}

#[tokio::main]
async fn main() -> Result<()> {
    run().await
}
