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
    let transfer = || async {
        let mut stream = client.open_uni().await?;
        for index in 0..CHUNKS {
            stream.write_all(&[index as u8; CHUNK]).await?;
        }
        stream.finish()?;
        Ok::<_, anyhow::Error>(())
    };
    let receive = || async {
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
    let respond = || async {
        let (mut send, mut recv) = server.accept_bi().await?;
        ensure!(recv.read_to_end(8).await? == b"status");
        send.write_all(b"ok").await?;
        send.finish()?;
        Ok(())
    };
    let query = |loaded: bool| {
        let (progress, client) = (&progress, &client);
        async move {
            while loaded && progress.load(order) == 0 {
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
        }
    };
    let approval_policy = || async {
        ensure!(client.remote_id() == receiver.id(), "unexpected requester");
        for _ in 0..2 {
            let (mut send, mut recv) = client.accept_bi().await?;
            let (id, capability, input): (u32, String, String) =
                serde_json::from_slice(&recv.read_to_end(256).await?)?;
            let allowed = capability == "fixture.report" && input == "sample-a";
            send.write_all(&serde_json::to_vec(&(id, allowed))?).await?;
            send.finish()?;
        }
        Ok(())
    };
    let approval_requests = |loaded: bool| {
        let (progress, server) = (&progress, &server);
        async move {
            while loaded && progress.load(order) == 0 {
                tokio::task::yield_now().await;
            }
            for (id, input, expected) in [(1u32, "sample-b", false), (2, "sample-a", true)] {
                let before = progress.load(order);
                let start = Instant::now();
                let (mut send, mut recv) = server.open_bi().await?;
                send.write_all(&serde_json::to_vec(&(id, "fixture.report", input))?)
                    .await?;
                send.finish()?;
                let reply = recv.read_to_end(64).await?;
                let elapsed = start.elapsed();
                let after = progress.load(order);
                ensure!(serde_json::from_slice::<(u32, bool)>(&reply)? == (id, expected));
                ensure!(after < CHUNKS, "approval arrived after bulk completion");
                println!(
                    "bulk_active={loaded} policy_allowed={expected} round_trip_us={} chunks_before={before} chunks_after={after}",
                    elapsed.as_micros()
                );
            }
            Ok(())
        }
    };
    let (_, (_, _, idle_status), _, _) = tokio::try_join!(
        respond(),
        query(false),
        approval_policy(),
        approval_requests(false)
    )?;
    println!("idle_control_us={}", idle_status.as_micros());
    let transfer_start = Instant::now();
    let (_, _, _, (before, after, elapsed), _, _) = tokio::try_join!(
        transfer(),
        receive(),
        respond(),
        query(true),
        approval_policy(),
        approval_requests(true)
    )?;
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
    // Use the opposite unidirectional stream direction for the cancellable transfer.
    let cancellation = |loaded: bool| {
        let (client, server, progress) = (&client, &server, &progress);
        async move {
            const CANCEL: u32 = 17;
            let cancel_sender = async {
                let mut data = server.open_uni().await?;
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
                let (mut reply, mut request) = server.accept_bi().await?;
                ensure!(request.read_to_end(8).await? == b"status");
                reply.write_all(b"stopped").await?;
                reply.finish()?;
                Ok::<_, anyhow::Error>(observed)
            };
            let cancel_receiver = async {
                let mut data = client.accept_uni().await?;
                let mut prefix = vec![0; CHUNK];
                data.read_exact(&mut prefix).await?;
                ensure!(prefix.iter().all(|byte| *byte == 0x5a));
                while loaded && progress.load(order) == 0 {
                    tokio::task::yield_now().await;
                }
                let before = progress.load(order);
                let issued = Instant::now();
                data.stop(CANCEL.into())?;
                let (mut request, mut reply) = client.open_bi().await?;
                request.write_all(b"status").await?;
                request.finish()?;
                ensure!(reply.read_to_end(8).await? == b"stopped");
                Ok((issued, issued.elapsed(), before, progress.load(order)))
            };
            let (observed, (issued, confirmed, before, after)) =
                tokio::try_join!(cancel_sender, cancel_receiver)?;
            ensure!(
                !loaded || after < CHUNKS,
                "cancel confirmed after background transfer"
            );
            println!(
                "bulk_active={loaded} chunks_before={before} chunks_after={after} cancel_prefix_bytes={CHUNK} stop_code={CANCEL} sender_observed_us={} confirmed_us={}",
                observed.duration_since(issued).as_micros(),
                confirmed.as_micros()
            );
            Ok::<_, anyhow::Error>(())
        }
    };
    progress.store(0, order);
    cancellation(false).await?;
    tokio::try_join!(transfer(), receive(), cancellation(true))?;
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
