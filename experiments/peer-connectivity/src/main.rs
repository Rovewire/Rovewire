use std::{
    env,
    io::{self, Write},
    net::SocketAddr,
    time::{Duration, Instant},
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

async fn query(conn: &Connection, id: u8, expected: &[u8]) -> Result<Duration> {
    let start = Instant::now();
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&[id]).await?;
    send.finish()?;
    let response = recv.read_to_end(128).await?;
    ensure!(
        response.split_first() == Some((&id, expected)),
        "unexpected capability reply"
    );
    let elapsed = start.elapsed();
    println!(
        "peer={} query={id} capability={}",
        conn.remote_id(),
        std::str::from_utf8(expected)?
    );
    Ok(elapsed)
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

async fn benchmark(relay: Option<&RelayUrl>) -> Result<()> {
    let client = endpoint(relay).await?;
    let server = endpoint(relay).await?;
    if relay.is_some() {
        tokio::join!(client.online(), server.online());
    }
    let serve = async {
        let conn = server.accept().await.context("endpoint closed")?.await?;
        ensure!(conn.remote_id() == client.id(), "unexpected benchmark peer");
        for _ in 0..=10 {
            respond(&conn, b"fixture.report").await?;
        }
        conn.closed().await;
        anyhow::Ok(())
    };
    let measure = async {
        let conn = client.connect(server.addr(), PROTOCOL).await?;
        let warmup = query(&conn, 0, b"fixture.report").await?;
        println!("first_query_us={}", warmup.as_micros());
        for id in 1..=10 {
            let elapsed = query(&conn, id, b"fixture.report").await?;
            let paths = conn.paths();
            let selected = paths
                .iter()
                .find(|path| path.is_selected())
                .context("no active path")?;
            ensure!(
                selected.is_relay() == relay.is_some(),
                "unexpected benchmark route"
            );
            println!("sample={id} elapsed_us={}", elapsed.as_micros());
        }
        conn.close(0u8.into(), b"verified");
        anyhow::Ok(())
    };
    tokio::try_join!(serve, measure)?;
    tokio::join!(client.close(), server.close());
    Ok(())
}

async fn run() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().is_some_and(|mode| mode == "benchmark") {
        let relay = match args.as_slice() {
            [_] => None,
            [_, flag, url] if flag == "--relay" => Some(url.parse()?),
            _ => anyhow::bail!("usage: peer-connectivity benchmark [--relay URL]"),
        };
        return tokio::time::timeout(Duration::from_secs(30), benchmark(relay.as_ref()))
            .await
            .context("benchmark timed out")?;
    }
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
    let (listen, direct, relay): (bool, Option<SocketAddr>, Option<RelayUrl>) = match args
        .as_slice()
    {
        [mode] if mode == "listen" => (true, None, None),
        [mode, address] if mode == "connect" => (false, Some(address.parse()?), None),
        [mode, flag, url] if (mode == "listen" || mode == "connect") && flag == "--relay" => {
            (mode == "listen", None, Some(url.parse()?))
        }
        _ => anyhow::bail!(
            "usage: peer-connectivity [listen | connect IP:PORT | relay URL | (listen|connect) --relay URL]"
        ),
    };
    let ep = endpoint(relay.as_ref()).await?;
    if relay.is_some() {
        tokio::time::timeout(Duration::from_secs(30), ep.online())
            .await
            .context("relay unavailable")?;
        println!("id={}", ep.id());
    } else {
        let bound = ep
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .context("no IPv4 socket")?;
        println!("id={} port={}", ep.id(), bound.port());
    }
    io::stdout().flush()?;
    // Pair out of band using the public ID supplied on standard input.
    let expected = tokio::task::spawn_blocking(|| -> Result<EndpointId> {
        let mut line = String::new();
        io::stdin().read_line(&mut line)?;
        Ok(line.trim().parse()?)
    })
    .await??;
    let exchange = async {
        if listen {
            return accept(&ep, expected).await;
        }
        let mut destination = EndpointAddr::new(expected);
        if let Some(address) = direct {
            destination = destination.with_ip_addr(address);
        }
        if let Some(url) = &relay {
            destination = destination.with_relay_url(url.clone());
        }
        dial(&ep, destination, relay.is_some()).await
    };
    let result = tokio::time::timeout(Duration::from_secs(30), exchange).await;
    ep.close().await;
    result.context("peer exchange timed out")?
}

#[tokio::main]
async fn main() -> Result<()> {
    run().await
}
