use iroh::{Endpoint, RelayMode, endpoint::presets};
use std::time::Duration;
#[path = "support/streams.rs"]
mod streams;
use streams::{ALPN, Result};
async fn run() -> Result<()> {
    let server = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?;
    let client = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await?;
    let receive = async {
        let conn = server.accept().await.ok_or("listener closed")?.await?;
        assert_eq!(conn.remote_id(), client.id());
        streams::receive(conn).await
    };
    let request = async {
        let conn = client.connect(server.addr(), ALPN).await?;
        streams::request(&conn).await?;
        conn.close(0u8.into(), b"verified");
        Result::Ok(())
    };
    tokio::try_join!(receive, request)?;
    tokio::join!(server.close(), client.close());
    Ok(())
}

#[tokio::test]
async fn exchanges_negotiation_frames_over_authenticated_streams() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(30), run()).await?
}
