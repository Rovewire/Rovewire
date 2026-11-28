use iroh::{Endpoint, RelayMode, endpoint::presets};
use protocol_negotiation::frame::exchange;
use serde_json::{Value, json};
use std::{error::Error, time::Duration};

const ALPN: &[u8] = b"rovewire/experiments/negotiation/1";
type Result<T> = std::result::Result<T, Box<dyn Error>>;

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
    let cases = [
        (
            json!({"revision":"1","required":["query"],"optional":["extra"]}),
            json!(["accepted", ["query"]]),
        ),
        (
            json!({"revision":"1","required":["extra"],"optional":[]}),
            json!(["unsupported_feature", "extra"]),
        ),
        (
            json!({"revision":"2","required":[],"optional":[]}),
            json!(["unsupported_revision"]),
        ),
    ];
    let receive = async {
        let conn = server.accept().await.ok_or("listener closed")?.await?;
        assert_eq!(conn.remote_id(), client.id());
        // A malformed stream must leave the connection available for the next hello.
        let (mut send, mut recv) = conn.accept_bi().await?;
        let malformed = recv.read_to_end(16 * 1024 + 4).await?;
        let mut rejected = Vec::new();
        let error = exchange(malformed.as_slice(), &mut rejected, &["query"]).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert!(rejected.is_empty());
        send.finish()?;
        for _ in &cases {
            let (mut send, mut recv) = conn.accept_bi().await?;
            let frame = recv.read_to_end(16 * 1024 + 4).await?;
            let mut reply = Vec::new();
            exchange(frame.as_slice(), &mut reply, &["query"])?;
            send.write_all(&reply).await?;
            send.finish()?;
        }
        conn.closed().await;
        Ok::<_, Box<dyn Error>>(())
    };
    let request = async {
        let conn = client.connect(server.addr(), ALPN).await?;
        let payload = serde_json::to_vec(&cases[0].0)?;
        let (mut send, mut recv) = conn.open_bi().await?;
        send.write_all(&(payload.len() as u32).to_be_bytes())
            .await?;
        send.write_all(&payload).await?;
        send.write_all(&[0]).await?;
        send.finish()?;
        assert!(recv.read_to_end(1024).await?.is_empty());
        for (hello, expected) in &cases {
            let payload = serde_json::to_vec(hello)?;
            let (mut send, mut recv) = conn.open_bi().await?;
            send.write_all(&(payload.len() as u32).to_be_bytes())
                .await?;
            send.write_all(&payload).await?;
            send.finish()?;
            let reply = recv.read_to_end(1024).await?;
            let (header, body) = reply.split_at_checked(4).ok_or("short reply")?;
            assert_eq!(u32::from_be_bytes(header.try_into()?) as usize, body.len());
            assert_eq!(serde_json::from_slice::<Value>(body)?, *expected);
        }
        conn.close(0u8.into(), b"verified");
        Ok::<_, Box<dyn Error>>(())
    };
    tokio::try_join!(receive, request)?;
    tokio::join!(server.close(), client.close());
    Ok(())
}

#[tokio::test]
async fn exchanges_negotiation_frames_over_authenticated_streams() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(30), run()).await?
}
