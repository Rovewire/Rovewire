use anyhow::{Result, ensure};
use iroh::{Endpoint, RelayMode, RelayUrl, endpoint::presets};
use std::time::{Duration, Instant};

const CHUNK: usize = 65536;
const CHUNKS: usize = 512;
const ALPN: &[u8] = b"rovewire/experiments/control-under-load/1";

async fn run(url: RelayUrl) -> Result<()> {
    let endpoint = || {
        Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .relay_mode(RelayMode::Custom(url.clone().into()))
            .alpns(vec![ALPN.to_vec()])
    };
    let sender = endpoint().bind().await?;
    let receiver = endpoint().bind().await?;
    println!("relay_allowlist={},{}", sender.id(), receiver.id());
    tokio::join!(sender.online(), receiver.online());
    let accept = async { Ok::<_, anyhow::Error>(receiver.accept().await.unwrap().await?) };
    let connect = async { Ok::<_, anyhow::Error>(sender.connect(receiver.addr(), ALPN).await?) };
    let (client, server) = tokio::try_join!(connect, accept)?;
    let progress = std::sync::atomic::AtomicUsize::new(0);
    let order = std::sync::atomic::Ordering::SeqCst;
    let transfer = async {
        let mut stream = client.open_uni().await?;
        for index in 0..CHUNKS {
            stream.write_all(&[index as u8; CHUNK]).await?;
        }
        stream.finish()?;
        Ok::<_, anyhow::Error>(())
    };
    let receive = async {
        let mut stream = server.accept_uni().await?;
        let mut buf = vec![0; CHUNK];
        for index in 0..CHUNKS {
            stream.read_exact(&mut buf).await?;
            ensure!(
                buf.iter().all(|&b| b == index as u8),
                "bulk content mismatch"
            );
            progress.store(index + 1, order);
        }
        ensure!(stream.read_to_end(0).await?.is_empty(), "extra data");
        Ok(())
    };
    let respond = async {
        let (mut send, mut recv) = server.accept_bi().await?;
        ensure!(recv.read_to_end(8).await? == b"status");
        send.write_all(b"ok").await?;
        send.finish()?;
        Ok(())
    };
    let query = async {
        while progress.load(order) == 0 {
            tokio::task::yield_now().await;
        }
        let before = progress.load(order);
        let start = Instant::now();
        let (mut send, mut recv) = client.open_bi().await?;
        send.write_all(b"status").await?;
        send.finish()?;
        ensure!(recv.read_to_end(8).await? == b"ok");
        let elapsed = start.elapsed();
        let after = progress.load(order);
        ensure!(after < CHUNKS, "response arrived after bulk completion");
        Ok((before, after, elapsed))
    };
    let transfer_start = Instant::now();
    let (_, _, _, (before, after, elapsed)) = tokio::try_join!(transfer, receive, respond, query)?;
    ensure!(
        client
            .paths()
            .iter()
            .any(|p| p.is_selected() && p.is_relay())
    );
    println!(
        "verified_bytes={} control_us={} transfer_ms={} received_before={} received_after={} route=relay",
        CHUNKS * CHUNK,
        elapsed.as_micros(),
        transfer_start.elapsed().as_millis(),
        before * CHUNK,
        after * CHUNK
    );
    // Cancel a second transfer on the same connection. The receiver initiates
    // both the stop and the follow-up control exchange.
    const CANCEL: u32 = 17;
    let cancel_sender = async {
        let mut data = client.open_uni().await?;
        let stopped = data.stopped();
        for _ in 0..CHUNKS {
            if data.write_all(&[0x5a; CHUNK]).await.is_err() {
                break;
            }
        }
        ensure!(
            stopped.await? == Some(CANCEL.into()),
            "missing cancellation code"
        );
        let observed = Instant::now();
        let (mut reply, mut request) = client.accept_bi().await?;
        ensure!(request.read_to_end(8).await? == b"status");
        reply.write_all(b"stopped").await?;
        reply.finish()?;
        Ok::<_, anyhow::Error>(observed)
    };
    let cancel_receiver = async {
        let mut data = server.accept_uni().await?;
        let mut prefix = vec![0; CHUNK];
        data.read_exact(&mut prefix).await?;
        ensure!(prefix.iter().all(|byte| *byte == 0x5a));
        let issued = Instant::now();
        data.stop(CANCEL.into())?;
        let (mut request, mut reply) = server.open_bi().await?;
        request.write_all(b"status").await?;
        request.finish()?;
        ensure!(reply.read_to_end(8).await? == b"stopped");
        Ok((issued, issued.elapsed()))
    };
    let (observed, (issued, confirmed)) = tokio::try_join!(cancel_sender, cancel_receiver)?;
    println!(
        "cancel_prefix_bytes={CHUNK} stop_code={CANCEL} sender_observed_us={} confirmed_us={}",
        observed.duration_since(issued).as_micros(),
        confirmed.as_micros()
    );
    tokio::join!(sender.close(), receiver.close());
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let url = std::env::args()
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("expected relay URL"))?;
    tokio::time::timeout(Duration::from_secs(90), run(url.parse()?)).await?
}
