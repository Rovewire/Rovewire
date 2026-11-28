use std::time::Duration;

use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, RelayMode,
    endpoint::{Connection, presets},
};

const PROTOCOL: &[u8] = b"rovewire/experiments/capabilities/1";

async fn endpoint() -> Result<Endpoint> {
    Ok(Endpoint::builder(presets::Minimal)
        .alpns(vec![PROTOCOL.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await?)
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

async fn local_exchange() -> Result<()> {
    let a = endpoint().await?;
    let b = endpoint().await?;
    let dial = async {
        let conn = a.connect(b.addr(), PROTOCOL).await?;
        respond(&conn, b"fixture.report").await?;
        query(&conn, 2, b"fixture.test").await?;
        conn.close(0u8.into(), b"verified");
        anyhow::Ok(())
    };
    let accept = async {
        let conn = b.accept().await.context("endpoint closed")?.await?;
        ensure!(conn.remote_id() == a.id(), "unexpected peer identity");
        query(&conn, 1, b"fixture.report").await?;
        respond(&conn, b"fixture.test").await?;
        conn.closed().await;
        anyhow::Ok(())
    };
    tokio::try_join!(dial, accept)?;
    tokio::join!(a.close(), b.close());
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(30), local_exchange())
        .await
        .context("local peer exchange timed out")?
}
