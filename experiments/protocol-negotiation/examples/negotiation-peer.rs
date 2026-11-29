#[path = "../tests/support/streams.rs"]
mod streams;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, endpoint::presets};
use std::{
    env,
    io::{self, Write},
    time::Duration,
};
use streams::{ALPN, Result};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [mode, url] = args.as_slice() else {
        return Err("expected listen|connect RELAY_URL".into());
    };
    if !matches!(mode.as_str(), "listen" | "connect") {
        return Err("unknown mode".into());
    }
    let relay: RelayUrl = url.parse()?;
    let endpoint = Endpoint::builder(presets::Minimal)
        .clear_ip_transports()
        .relay_mode(RelayMode::Custom(relay.clone().into()))
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?;
    println!("id={}", endpoint.id());
    io::stdout().flush()?;
    let mut input = String::new();
    io::stdin().read_line(&mut input)?;
    let peer: EndpointId = input.trim().parse()?;
    tokio::time::timeout(Duration::from_secs(45), async {
        endpoint.online().await;
        if mode == "listen" {
            let conn = endpoint.accept().await.ok_or("listener closed")?.await?;
            if conn.remote_id() != peer {
                return Err("unexpected peer".into());
            }
            streams::receive(conn).await?;
        } else {
            let conn = endpoint
                .connect(EndpointAddr::new(peer).with_relay_url(relay), ALPN)
                .await?;
            let verified = streams::request(&conn).await?;
            if !conn.paths().iter().any(|p| p.is_selected() && p.is_relay()) {
                return Err("no selected relay".into());
            }
            println!("route=relay cases={verified}");
            conn.close(0u8.into(), b"verified");
        }
        Result::Ok(())
    })
    .await??;
    endpoint.close().await;
    Ok(())
}
