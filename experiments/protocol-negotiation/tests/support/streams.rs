use iroh::endpoint::Connection;
use rovewire_protocol::frame::exchange;
use serde_json::{Value, json};
use std::error::Error;
pub const ALPN: &[u8] = b"rovewire/experiments/negotiation/1";
pub type Result<T> = std::result::Result<T, Box<dyn Error>>;
fn cases() -> [(Value, Value); 4] {
    [
        (json!(["1", [], []]), json!(["invalid_hello"])),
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
    ]
}
pub async fn receive(conn: Connection) -> Result<()> {
    // A malformed stream must leave the connection available for the next hello.
    let (mut send, mut recv) = conn.accept_bi().await?;
    let malformed = recv
        .read_to_end(rovewire_protocol::frame::MAX_HELLO_FRAME_BYTES)
        .await?;
    let mut rejected = Vec::new();
    let error = exchange(malformed.as_slice(), &mut rejected, &["query"]).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
    assert!(rejected.is_empty());
    send.finish()?;
    for _ in &cases() {
        let (mut send, mut recv) = conn.accept_bi().await?;
        let frame = recv
            .read_to_end(rovewire_protocol::frame::MAX_HELLO_FRAME_BYTES)
            .await?;
        let mut reply = Vec::new();
        exchange(frame.as_slice(), &mut reply, &["query"])?;
        send.write_all(&reply).await?;
        send.finish()?;
    }
    conn.closed().await;
    Ok(())
}
pub async fn request(conn: &Connection) -> Result<usize> {
    let cases = cases();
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
    Ok(1 + cases.len())
}
