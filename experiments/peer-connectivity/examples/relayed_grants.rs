#[path = "cancellation/mod.rs"]
mod cancellation;
#[path = "rotation/mod.rs"]
mod rotation;

use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey,
    endpoint::{Connection, SendStream, presets},
};
use rovewire_protocol::events::{canonical_uuid, running_checkpoint, terminal_event_suffix};
use rovewire_protocol::receipt::{LookupReceipt, TaskOutcome};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

const ALPN: &[u8] = b"rovewire/experiments/project-test/2";

fn worker(dir: &Path, op: &str, peer: EndpointId, args: &[String]) -> Result<String> {
    let script = env::var_os("ROVEWIRE_WORKER_ADAPTER")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../identity-rotation/relay-fixture.mjs")
        });
    let result = Command::new("node")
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

#[derive(Clone, Copy)]
enum ReplyDelivery {
    Send,
    Disconnect,
}

// R0 transitional: the fault-injection ladder resets relay sockets, so acquiring a
// usable connection retries within a bounded budget. Request semantics stay
// single-shot: a lost reply is still a lost reply, and the caller re-queries it.
const TRANSPORT_BUDGET: Duration = Duration::from_secs(45);

fn retry_delay(attempt: u32) -> Duration {
    Duration::from_millis(40 * u64::from(attempt.min(8)))
}

// R0 transitional: a relay outage can outlive the first readiness wait, so the
// dial retry loop owns the backoff across the outage window instead of this call.
const ONLINE_BUDGET: Duration = Duration::from_secs(5);

// R0 transitional: one dial attempt cannot outlast the relay outage it waits on,
// so each attempt is bounded and the retry loop owns the backoff schedule.
const DIAL_BUDGET: Duration = Duration::from_secs(4);

async fn wait_online(endpoint: &Endpoint) {
    if tokio::time::timeout(ONLINE_BUDGET, endpoint.online())
        .await
        .is_err()
    {
        eprintln!("relay online timeout after {}s", ONLINE_BUDGET.as_secs());
    }
}

fn event_query_args(frame: &[u8]) -> Result<Vec<String>> {
    let (request, cursor): (String, i64) = serde_json::from_slice(frame)?;
    ensure!(request.len() <= 64, "request ID too long");
    ensure!(cursor >= 0, "invalid event cursor");
    Ok(vec![request, cursor.to_string()])
}

fn operation_name(tag: u8) -> Result<&'static str> {
    Ok(match tag {
        0 | 6 => "submit",
        7 => "cancel",
        8 => "receive-decision",
        9 => "cancel-attempt",
        1 => "lookup",
        10 => "task-record",
        2 => "manifest",
        3 => "range",
        4 => "events",
        5 => "receive-removal",
        _ => anyhow::bail!("unsupported operation"),
    })
}

// The frame is parsed before any dispatch, so a transport failure while reading
// it has no observable effect on the worker.
struct RequestFrame {
    tag: u8,
    args: Vec<String>,
}

async fn read_frame(conn: &Connection) -> Result<(RequestFrame, SendStream)> {
    let (send, mut recv) = conn.accept_bi().await?;
    let mut tag = [0u8];
    recv.read_exact(&mut tag)
        .await
        .context("missing operation")?;
    let tag = tag[0];
    operation_name(tag)?;
    let body = recv.read_to_end(if tag == 8 { 1024 } else { 192 }).await?;
    let id = body.as_slice();
    let args = if matches!(tag, 6 | 7) {
        let (request, deadline): (String, i64) = serde_json::from_slice(id)?;
        ensure!(
            !request.is_empty() && request.len() <= 64,
            "invalid request ID"
        );
        vec![request, deadline.to_string()]
    } else if tag == 9 {
        let (request, attempt): (String, String) = serde_json::from_slice(id)?;
        ensure!(
            !request.is_empty() && request.len() <= 64 && canonical_uuid(&attempt),
            "invalid stop target"
        );
        vec![request, attempt]
    } else if tag == 8 {
        vec![std::str::from_utf8(id)?.to_owned()]
    } else if tag == 5 {
        ensure!(id.len() == 128, "invalid removal envelope length");
        vec![std::str::from_utf8(id)?.to_owned()]
    } else if tag == 3 {
        let (request, offset, length): (String, u32, u32) = serde_json::from_slice(id)?;
        ensure!(request.len() <= 64, "request ID too long");
        vec![request, offset.to_string(), length.to_string()]
    } else if tag == 4 {
        event_query_args(id)?
    } else {
        ensure!(id.len() <= 64, "request ID too long");
        vec![std::str::from_utf8(id)?.to_owned()]
    };
    Ok((RequestFrame { tag, args }, send))
}

async fn dispatch_frame(dir: &Path, frame: RequestFrame, peer: EndpointId) -> Result<String> {
    let dir = dir.to_owned();
    tokio::task::spawn_blocking(move || worker(&dir, operation_name(frame.tag)?, peer, &frame.args))
        .await?
}

// A reply that cannot be written is not fatal: the requester re-queries the
// receipt, and the worker store returns the same receipt without a second start.
async fn deliver(
    conn: &Connection,
    mut send: SendStream,
    reply: &str,
    delivery: ReplyDelivery,
) -> Result<()> {
    match delivery {
        ReplyDelivery::Send => {
            send.write_all(reply.as_bytes()).await?;
            send.finish()?;
        }
        ReplyDelivery::Disconnect => conn.close(1u8.into(), b"receipt withheld"),
    }
    Ok(())
}

async fn handle(conn: &Connection, dir: &Path, delivery: ReplyDelivery) -> Result<String> {
    let (frame, send) = read_frame(conn).await?;
    let reply = dispatch_frame(dir, frame, conn.remote_id()).await?;
    if let Err(error) = deliver(conn, send, &reply, delivery).await {
        eprintln!("reply delivery failed: {error}");
    }
    Ok(reply)
}

async fn dispatch(conn: &Connection, dir: &Path) -> Result<()> {
    handle(conn, dir, ReplyDelivery::Send).await?;
    Ok(())
}

// Accept and admit the next requester connection; nothing has been requested yet.
async fn admit_next(ep: &Endpoint, peers: &[EndpointId]) -> Result<Connection> {
    let conn = ep.accept().await.context("endpoint closed")?.await?;
    if !peers.contains(&conn.remote_id()) {
        conn.close(1u8.into(), b"peer not paired");
        anyhow::bail!("peer not paired");
    }
    if !admit_connection(&conn).await? {
        conn.close(0u8.into(), b"feature unavailable");
        anyhow::bail!("requester did not offer the fixture feature");
    }
    Ok(conn)
}

// R0 transitional: the fault ladder resets relay sockets, so a connection can die
// before the request frame is complete. Re-admitting instead of exiting keeps the
// serve-* fixtures alive; the frame read is what makes the retry side-effect free.
async fn serve_request(
    ep: &Endpoint,
    peers: &[EndpointId],
    dir: &Path,
    delivery: ReplyDelivery,
    mut connection: Option<Connection>,
) -> Result<(String, Connection)> {
    let started = Instant::now();
    let mut attempt = 0;
    loop {
        let current = match connection.take() {
            Some(conn) => conn,
            None => match admit_next(ep, peers).await {
                Ok(conn) => conn,
                Err(error) => {
                    attempt += 1;
                    ensure!(
                        started.elapsed() < TRANSPORT_BUDGET,
                        "worker admission failed after {attempt} attempts: {error}"
                    );
                    eprintln!("worker admission retry {attempt}: {error}");
                    tokio::time::sleep(retry_delay(attempt)).await;
                    continue;
                }
            },
        };
        match read_frame(&current).await {
            Ok((frame, send)) => {
                let reply = dispatch_frame(dir, frame, current.remote_id()).await?;
                if let Err(error) = deliver(&current, send, &reply, delivery).await {
                    eprintln!("reply delivery failed: {error}");
                }
                return Ok((reply, current));
            }
            Err(error) => {
                attempt += 1;
                ensure!(
                    started.elapsed() < TRANSPORT_BUDGET,
                    "worker request failed after {attempt} attempts: {error}"
                );
                eprintln!("worker request retry {attempt}: {error}");
                tokio::time::sleep(retry_delay(attempt)).await;
            }
        }
    }
}

async fn compete_for_grant(
    client: &Connection,
    server: &Connection,
    dir: &Path,
) -> Result<(&'static str, String)> {
    let (one, two, (), ()) = tokio::try_join!(
        request(client, "a"),
        request(client, "b"),
        dispatch(server, dir),
        dispatch(server, dir)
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
    Ok((id, receipt))
}

async fn request(conn: &Connection, id: &str) -> Result<String> {
    send_request(conn, 0, id).await
}

async fn send_request(conn: &Connection, operation: u8, id: &str) -> Result<String> {
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&[operation]).await?;
    send.write_all(id.as_bytes()).await?;
    send.finish()?;
    Ok(String::from_utf8(
        recv.read_to_end(match operation {
            3 => 131072,
            2 | 4 | 10 => 1024,
            _ => 128,
        })
        .await?,
    )?)
}

async fn connect(a: &Endpoint, b: &Endpoint) -> Result<(Connection, Connection)> {
    let incoming =
        async { Ok::<_, anyhow::Error>(b.accept().await.context("endpoint closed")?.await?) };
    let outgoing = async { Ok::<_, anyhow::Error>(a.connect(b.addr(), ALPN).await?) };
    let (client, server) = tokio::try_join!(outgoing, incoming)?;
    ensure!(server.remote_id() == a.id(), "peer mismatch");
    Ok((client, server))
}

// The project.test fixture generates reports up to four MiB.
const MAX_FIXTURE_REPORT_BYTES: u64 = 4 * 1024 * 1024;

fn report_size(size: u64) -> Result<u64> {
    ensure!(
        (1..=MAX_FIXTURE_REPORT_BYTES).contains(&size),
        "invalid report size"
    );
    Ok(size)
}

fn report_attempt<'a>(task: &str, attempt: &'a str, expected_task: &str) -> Result<&'a str> {
    ensure!(
        canonical_uuid(task) && task == expected_task,
        "unexpected report task"
    );
    ensure!(
        canonical_uuid(attempt) && attempt != task,
        "invalid report attempt"
    );
    Ok(attempt)
}

fn verify_resumed_manifest(
    original: &rovewire_protocol::report::ReportManifest,
    wire: &str,
) -> Result<()> {
    let current = rovewire_protocol::report::ReportManifest::decode(wire)?;
    ensure!(
        current == *original,
        "terminal report manifest changed on reconnect"
    );
    Ok(())
}

// Keep this handle for the whole transfer, including reconnection and publication.
// A stable lock file prevents a new staging inode from acquiring a separate lock.
fn lock_report_receiver(directory: &Path) -> Result<fs::File> {
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(".report-receiver.lock"))?;
    lock.try_lock()?;
    Ok(lock)
}

fn publish_report(
    partial: &Path,
    directory: &Path,
    artifact: &rovewire_protocol::report::ReportArtifact,
) -> Result<()> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut checksum = Sha256::new();
    let mut input = fs::File::open(partial)?;
    ensure!(
        input.metadata()?.len() == artifact.size,
        "unexpected report length"
    );
    let mut block = [0u8; 65536];
    loop {
        let n = input.read(&mut block)?;
        if n == 0 {
            break;
        }
        checksum.update(&block[..n]);
    }
    drop(input);
    let digest = data_encoding::HEXLOWER.encode(&checksum.finalize());
    if digest != artifact.sha256 {
        fs::remove_file(partial)?;
        anyhow::bail!("report integrity mismatch");
    }
    // Open the directory before publication so an open failure leaves the original intact.
    #[cfg(unix)]
    let parent = fs::File::open(directory)?;
    fs::rename(partial, directory.join(digest))?;
    #[cfg(unix)]
    parent
        .sync_all()
        .context("report renamed but directory sync failed")?;
    Ok(())
}

async fn append_until(
    client: &Connection,
    server: &Connection,
    workspace: &Path,
    partial: &Path,
    request_id: &str,
    end: u64,
) -> Result<()> {
    append_ranges(partial, request_id, end, async |range: String| {
        let (reply, ()) =
            tokio::try_join!(send_request(client, 3, &range), dispatch(server, workspace))?;
        Ok(reply)
    })
    .await
}

async fn append_ranges(
    partial: &Path,
    request_id: &str,
    end: u64,
    fetch: impl AsyncFn(String) -> Result<String>,
) -> Result<()> {
    use std::io::Write;
    let mut output = fs::OpenOptions::new().append(true).open(partial)?;
    let mut position = output.metadata()?.len();
    ensure!(position <= end, "invalid saved offset");
    while position < end {
        let length = (end - position).min(65536);
        let range = serde_json::to_string(&(request_id, position, length))?;
        let reply = fetch(range).await?;
        let bytes = data_encoding::HEXLOWER.decode(reply.as_bytes())?;
        ensure!(bytes.len() as u64 == length, "incomplete report range");
        output.write_all(&bytes)?;
        position += length;
    }
    output.sync_data()?;
    Ok(())
}

/// Verify contiguous ranges on the resumed connection before reporting observed bytes.
async fn serve_resumed_ranges(conn: &Connection, dir: &Path, prefix: u64, size: u64) -> Result<()> {
    let mut cursor = prefix;
    let mut first_offset = None;
    while cursor < size {
        let (frame, send) = read_frame(conn).await?;
        ensure!(
            operation_name(frame.tag)? == "range",
            "expected resumed range"
        );
        let offset: u64 = frame.args[1].parse()?;
        let length: u64 = frame.args[2].parse()?;
        ensure!(
            offset == cursor && length > 0 && length <= size - cursor,
            "noncontiguous or invalid resumed range"
        );
        let reply = dispatch_frame(dir, frame, conn.remote_id()).await?;
        ensure!(reply.len() as u64 == length * 2, "incomplete encoded range");
        deliver(conn, send, &reply, ReplyDelivery::Send).await?;
        first_offset.get_or_insert(offset);
        cursor += length;
    }
    let first = first_offset.context("no resumed ranges")?;
    println!("resumed_offset={first} resumed_bytes={}", cursor - first);
    Ok(())
}

/// Simulate an authenticated worker returning a valid-length but incorrect range.
async fn send_corrupt_range(conn: &Connection, workspace: &Path) -> Result<()> {
    let (frame, mut send) = read_frame(conn).await?;
    ensure!(
        operation_name(frame.tag)? == "range",
        "expected range request"
    );
    let reply = dispatch_frame(workspace, frame, conn.remote_id()).await?;
    let mut bytes = data_encoding::HEXLOWER.decode(reply.as_bytes())?;
    *bytes.last_mut().context("empty range reply")? ^= 1;
    send.write_all(data_encoding::HEXLOWER.encode(&bytes).as_bytes())
        .await?;
    send.finish()?;
    Ok(())
}

async fn live_events(
    observer: &Connection,
    worker: &Connection,
    dir: &Path,
    cursor: i64,
) -> Result<Vec<serde_json::Value>> {
    let frame = serde_json::to_string(&("live", cursor))?;
    let (reply, ()) = tokio::try_join!(send_request(observer, 4, &frame), dispatch(worker, dir))?;
    Ok(serde_json::from_str(&reply)?)
}

// A private root in ROVEWIRE_RELAY_CA_DER keeps relay TLS private for every
// fixture endpoint, matching the probe's own relay configuration.
async fn relay_endpoint(url: &RelayUrl, key: SecretKey, alpn: &[u8]) -> Result<Endpoint> {
    let builder = Endpoint::builder(presets::Minimal).secret_key(key);
    let builder = match env::var_os("ROVEWIRE_RELAY_CA_DER") {
        Some(path) => {
            ensure!(url.scheme() == "https", "private CA requires HTTPS");
            let certificate = fs::read(path)?;
            builder.ca_tls_config(iroh_relay::tls::CaTlsConfig::custom_roots([
                certificate.into()
            ]))
        }
        None => builder,
    };
    Ok(builder
        .clear_ip_transports()
        .relay_mode(RelayMode::Custom(url.clone().into()))
        // A restarted worker serves both the paired negotiation protocol and the
        // stream protocol used by the retry probes against the same task store.
        .alpns(if alpn == PAIRED_ALPN {
            vec![alpn.to_vec(), ALPN.to_vec()]
        } else {
            vec![alpn.to_vec()]
        })
        .bind()
        .await?)
}

async fn exchange(
    client: &Connection,
    server: &Connection,
    dir: &Path,
    tag: u8,
    frame: &str,
) -> Result<String> {
    let (reply, ()) = tokio::try_join!(send_request(client, tag, frame), dispatch(server, dir))?;
    Ok(reply)
}

const BULK_BLOCKS: usize = 512;
const BULK_BLOCK_SIZE: usize = 65536;

async fn transfer_background_report(
    server: &Connection,
    client: &Connection,
    received: &std::cell::Cell<usize>,
) -> Result<()> {
    use sha2::{Digest, Sha256};
    let send = async {
        let mut stream = server.open_uni().await?;
        stream
            .write_all(&((BULK_BLOCKS * BULK_BLOCK_SIZE) as u64).to_be_bytes())
            .await?;
        // Pace the fixture payload so local control exchanges see sustained traffic.
        for index in 0..BULK_BLOCKS {
            tokio::time::sleep(Duration::from_millis(8)).await;
            stream
                .write_all(&vec![index as u8; BULK_BLOCK_SIZE])
                .await?;
        }
        stream.finish()?;
        Ok::<_, anyhow::Error>(())
    };
    let receive = async {
        let mut stream = client.accept_uni().await?;
        let mut size = [0; 8];
        stream.read_exact(&mut size).await?;
        ensure!(u64::from_be_bytes(size) == (BULK_BLOCKS * BULK_BLOCK_SIZE) as u64);
        let mut block = vec![0; BULK_BLOCK_SIZE];
        let mut checksum = Sha256::new();
        for index in 0..BULK_BLOCKS {
            stream.read_exact(&mut block).await?;
            checksum.update(&block);
            received.set((index + 1) * BULK_BLOCK_SIZE);
        }
        ensure!(stream.read_to_end(0).await?.is_empty());
        let digest = data_encoding::HEXLOWER.encode(&checksum.finalize());
        ensure!(
            digest == "23e725cac5fd7866ef5fdc8c3cfa150bd9e9d43ae9f5b460799af0f3c517c0a3",
            "background artifact digest mismatch"
        );
        println!(
            "background_verified_bytes={} sha256={digest}",
            received.get()
        );
        Ok(())
    };
    tokio::try_join!(send, receive)?;
    Ok(())
}

async fn approval_round_trip(
    server: &Connection,
    client: &Connection,
    received: &std::cell::Cell<usize>,
) -> Result<()> {
    let request = async {
        let before = received.get();
        let start = std::time::Instant::now();
        let (mut tx, mut rx) = server.open_bi().await?;
        tx.write_all(b"1 fixture.report sample-a").await?;
        tx.finish()?;
        ensure!(rx.read_to_end(64).await? == b"1 approved");
        println!(
            "approval_ack_us={} approval_bytes_before={} approval_bytes_after={}",
            start.elapsed().as_micros(),
            before,
            received.get()
        );
        Ok::<_, anyhow::Error>(())
    };
    let policy = async {
        let (mut tx, mut rx) = client.accept_bi().await?;
        ensure!(rx.read_to_end(64).await? == b"1 fixture.report sample-a");
        tx.write_all(b"1 approved").await?;
        tx.finish()?;
        Ok(())
    };
    tokio::try_join!(request, policy)?;
    Ok(())
}

async fn multiplex_stop(
    client: &Connection,
    server: &Connection,
    dir: &Path,
    loaded: bool,
) -> Result<()> {
    use sha2::{Digest, Sha256};

    async fn wait_for_start(dir: &Path) -> Result<String> {
        loop {
            let ledger = dir.join("starts");
            if ledger.exists() {
                let task = fs::read_to_string(ledger)?;
                if canonical_uuid(task.trim()) {
                    return Ok(task.trim().to_owned());
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    let survivor = dir.join("survivor");
    fs::create_dir(&survivor)?;
    worker(&survivor, "init", server.remote_id(), &[])?;
    worker(&survivor, "grant", server.remote_id(), &[])?;
    // Each workspace has its own one-use grant. Wait for admission before
    // assigning the next incoming fixture stream to its workspace.
    let second = async {
        wait_for_start(dir).await?;
        exchange(client, server, &survivor, 0, "survivor").await
    };
    let received = std::cell::Cell::new(0);
    let control = async {
        let survivor_task = wait_for_start(&survivor).await?;
        let mut attempts = Vec::new();
        for (workspace, id) in [(dir, "stopped"), (survivor.as_path(), "survivor")] {
            let frame = serde_json::to_string(&(id, 0))?;
            let reply = exchange(client, server, workspace, 4, &frame).await?;
            let events: Vec<serde_json::Value> = serde_json::from_str(&reply)?;
            ensure!(
                events.len() == 2
                    && events[0]["kind"] == "accepted"
                    && events[1]["kind"] == "started"
            );
            attempts.push(
                events[1]["attempt"]
                    .as_str()
                    .context("missing attempt")?
                    .to_owned(),
            );
        }
        ensure!(attempts[0] != attempts[1] && attempts.iter().all(|id| canonical_uuid(id)));
        let target = serde_json::to_string(&("stopped", &attempts[0]))?;
        while loaded && received.get() == 0 {
            tokio::task::yield_now().await;
        }
        let before = received.get();
        let start = std::time::Instant::now();
        let stop = async {
            ensure!(exchange(client, server, dir, 9, &target).await? == "stop_requested");
            Ok::<_, anyhow::Error>(start.elapsed())
        };
        let (delivered, ()) =
            tokio::try_join!(stop, approval_round_trip(server, client, &received))?;
        let stopped_task = wait_for_start(dir).await?;
        loop {
            let receipt = exchange(client, server, dir, 1, "stopped").await?;
            if receipt == format!("{stopped_task} 125") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let confirmed = start.elapsed();
        let after = received.get();
        ensure!(
            !loaded || (before < after && after < BULK_BLOCKS * BULK_BLOCK_SIZE),
            "background transfer did not overlap cancellation"
        );
        println!("bulk_bytes_before={before} bulk_bytes_after={after}");
        ensure!(
            exchange(client, server, &survivor, 1, "survivor").await?
                == format!("{survivor_task} running")
        );
        fs::write(survivor.join(format!("{}.release", attempts[1])), [])?;
        println!(
            "stop_delivery_us={} exit_confirmation_us={}",
            delivered.as_micros(),
            confirmed.as_micros()
        );
        Ok::<_, anyhow::Error>((stopped_task, survivor_task, attempts))
    };
    let background = async {
        if loaded {
            transfer_background_report(server, client, &received).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    let (stopped, completed, (stopped_task, survivor_task, attempts), ()) = tokio::try_join!(
        exchange(client, server, dir, 0, "stopped"),
        second,
        control,
        background
    )?;
    ensure!(stopped == format!("{stopped_task} 125") && completed == format!("{survivor_task} 0"));
    ensure!(exchange(client, server, dir, 2, "stopped").await? == "not_found");
    let wire = exchange(client, server, &survivor, 2, "survivor").await?;
    let report = rovewire_protocol::report::ReportManifest::decode(&wire)?;
    ensure!(report.task == survivor_task && report.exit_code == 0);
    ensure!(report.attempt == attempts[1] && report.artifact.size <= 65536);
    let range = serde_json::to_string(&("survivor", 0, report.artifact.size))?;
    let hex = exchange(client, server, &survivor, 3, &range).await?;
    let bytes = data_encoding::HEXLOWER.decode(hex.as_bytes())?;
    ensure!(
        bytes.len() as u64 == report.artifact.size
            && data_encoding::HEXLOWER.encode(&Sha256::digest(&bytes)) == report.artifact.sha256
    );
    for (workspace, task) in [(dir, stopped_task), (survivor.as_path(), survivor_task)] {
        ensure!(
            fs::read_to_string(workspace.join("starts"))?
                .lines()
                .eq([task.as_str()])
        );
    }
    println!(
        "tasks=2 starts=2 stopped_exit=125 survivor_exit=0 verified_bytes={} sha256={}",
        bytes.len(),
        report.artifact.sha256
    );
    Ok(())
}

async fn live_observation(url: RelayUrl, dir: &Path, mode: &str) -> Result<()> {
    let stop = mode == "stop-live";
    ensure!(
        fs::read_dir(dir)?.next().is_none(),
        "workspace must be empty"
    );
    ensure!(
        env::var("ROVEWIRE_WAIT_FOR_RELEASE").as_deref() == Ok("1"),
        "live fixture requires a held worker"
    );
    let [client_key, server_key] = [(); 2].map(|_| SecretKey::generate());
    println!(
        "relay_allowlist={},{}",
        client_key.public(),
        server_key.public()
    );
    let endpoint = |key| relay_endpoint(&url, key, ALPN);
    let (client, server) = tokio::try_join!(endpoint(client_key), endpoint(server_key))?;
    tokio::join!(client.online(), server.online());
    if stop {
        let expires_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_secs()
            + 60;
        worker(dir, "init", client.id(), &[expires_at.to_string()])?;
    } else {
        worker(dir, "init", client.id(), &[])?;
    }
    worker(dir, "grant", client.id(), &[])?;
    let (submission, execution) = connect(&client, &server).await?;
    if matches!(mode, "stop-multiplexed" | "stop-under-load") {
        multiplex_stop(&submission, &execution, dir, mode == "stop-under-load").await?;
        tokio::join!(client.close(), server.close());
        return Ok(());
    }
    let (observer, observation) = connect(&client, &server).await?;
    let observe = async {
        loop {
            let events = live_events(&observer, &observation, dir, 0).await?;
            if events.len() >= 2 {
                let (attempt, cursor) = running_checkpoint(&events)?;
                let (receipt, ()) = tokio::try_join!(
                    send_request(&observer, 1, "live"),
                    dispatch(&observation, dir)
                )?;
                let task = fs::read_to_string(dir.join("starts"))?;
                ensure!(
                    receipt == format!("{} running", task.trim()),
                    "live receipt mismatch"
                );
                if stop {
                    let target = serde_json::to_string(&("live", attempt))?;
                    let (reply, ()) = tokio::try_join!(
                        send_request(&observer, 9, &target),
                        dispatch(&observation, dir)
                    )?;
                    ensure!(reply == "stop_requested", "unexpected stop acknowledgement");
                }
                observer.close(0u8.into(), b"observer disconnected");
                observation.closed().await;
                if !stop {
                    fs::write(dir.join(format!("{attempt}.release")), [])?;
                }
                return Ok::<_, anyhow::Error>((attempt.to_owned(), cursor));
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    let (receipt, (), (attempt, cursor)) = tokio::try_join!(
        request(&submission, "live"),
        dispatch(&execution, dir),
        observe
    )?;
    let expected_exit = if stop { 125 } else { 0 };
    ensure!(
        receipt
            == format!(
                "{} {expected_exit}",
                fs::read_to_string(dir.join("starts"))?.trim()
            ),
        "receipt mismatch"
    );
    let (resumed, serving) = connect(&client, &server).await?;
    let replay = live_events(&resumed, &serving, dir, cursor).await?;
    ensure!(
        replay.len() == 1
            && replay[0]["kind"] == "exited"
            && replay[0]["attempt"] == attempt
            && replay[0]["cursor"].as_i64() == Some(cursor + 1),
        "exit replay mismatch"
    );
    if stop {
        ensure!(
            replay[0]["reason"] == "cooperative_stop",
            "missing child stop observation"
        );
        println!("stop_requested=true exit={expected_exit}");
    }
    println!("live_events=accepted,started replay=exited starts=1 live_receipt=running");
    tokio::join!(client.close(), server.close());
    Ok(())
}

async fn verify_failed_report(url: RelayUrl, directory: &Path) -> Result<()> {
    ensure!(
        fs::read_dir(directory)?.next().is_none(),
        "workspace must be empty"
    );
    let a = relay_endpoint(&url, SecretKey::generate(), ALPN).await?;
    let b = relay_endpoint(&url, SecretKey::generate(), ALPN).await?;
    tokio::join!(a.online(), b.online());
    let workspace = directory.join("worker");
    fs::create_dir(&workspace)?;
    worker(&workspace, "init", a.id(), &[])?;
    worker(&workspace, "grant", a.id(), &[])?;
    let id = "failed-report";
    let (client, server) = connect(&a, &b).await?;
    let (lost, persisted) = tokio::join!(
        request(&client, id),
        handle(&server, &workspace, ReplyDelivery::Disconnect)
    );
    ensure!(lost.is_err(), "unexpected submission reply");
    let original = persisted?;
    let (client, server) = connect(&a, &b).await?;
    let (receipt, ()) =
        tokio::try_join!(send_request(&client, 1, id), dispatch(&server, &workspace))?;
    let (task, code) = parse_exit_receipt(&receipt)?;
    ensure!(
        receipt == original && code == 17,
        "expected the failed fixture receipt"
    );
    let (record, ()) =
        tokio::try_join!(send_request(&client, 10, id), dispatch(&server, &workspace))?;
    let (manifest, ()) =
        tokio::try_join!(send_request(&client, 2, id), dispatch(&server, &workspace))?;
    let report = rovewire_protocol::report::ReportManifest::decode(&manifest)?;
    report_size(report.artifact.size)?;
    verify_report_binding(&report, &record, id, &receipt)?;
    let _lock = lock_report_receiver(directory)?;
    let partial = directory.join("received-report.partial");
    fs::File::create_new(&partial)?;
    append_until(
        &client,
        &server,
        &workspace,
        &partial,
        id,
        report.artifact.size,
    )
    .await?;
    publish_report(&partial, directory, &report.artifact)?;
    let body: serde_json::Value =
        serde_json::from_slice(&fs::read(directory.join(&report.artifact.sha256))?)?;
    ensure!(body["task"] == task && body["attempt"] == report.attempt && body["exit_code"] == code);
    ensure!(
        fs::read_to_string(workspace.join("starts"))?
            .lines()
            .eq([task])
    );
    ensure!(
        client
            .paths()
            .iter()
            .any(|path| path.is_selected() && path.is_relay())
    );
    println!(
        "route=relay exit_code={code} starts=1 verified_report_bytes={}",
        report.artifact.size
    );
    a.close().await;
    b.close().await;
    Ok(())
}

async fn run(url: RelayUrl, dir: PathBuf) -> Result<()> {
    let keys = [(); 5].map(|_| SecretKey::generate());
    let ids = keys.each_ref().map(|key| key.public().to_string());
    println!("relay_allowlist={}", ids.join(","));
    let [first, serving, foreign, successor, retained] = keys;
    let builder = |key| relay_endpoint(&url, key, ALPN);
    let a = builder(first).await?;
    let b = builder(serving).await?;
    tokio::join!(a.online(), b.online());
    let (client, server) = connect(&a, &b).await?;
    worker(&dir, "init", a.id(), &[])?;
    let (denied, ()) = tokio::try_join!(request(&client, "membership"), dispatch(&server, &dir))?;
    ensure!(
        denied == "denied" && !dir.join("starts").exists(),
        "membership authorized a start"
    );
    // Isolate the single-request control from the fresh grant used for contention.
    let control_dir = dir.join("single-request-control");
    fs::create_dir(&control_dir)?;
    worker(&control_dir, "init", a.id(), &[])?;
    let (before_grant, ()) =
        tokio::try_join!(request(&client, "control"), dispatch(&server, &control_dir))?;
    ensure!(before_grant == "denied" && !control_dir.join("starts").exists());
    let control_grant = worker(&control_dir, "sign-grant", a.id(), &[])?;
    let (ack, ()) = tokio::try_join!(
        send_request(&client, 8, &control_grant),
        dispatch(&server, &control_dir)
    )?;
    ensure!(ack == "applied");
    let (after_grant, ()) =
        tokio::try_join!(request(&client, "control"), dispatch(&server, &control_dir))?;
    let (control_task, code) = parse_exit_receipt(&after_grant)?;
    ensure!(
        code == 0
            && fs::read_to_string(control_dir.join("starts"))?
                .lines()
                .eq([control_task])
    );
    println!("single_request_control=denied_then_exited starts_before=0 starts_after=1");
    let revoked_dir = dir.join("revoked-before-delivery");
    fs::create_dir(&revoked_dir)?;
    worker(&revoked_dir, "init", a.id(), &[])?;
    let stale = worker(&revoked_dir, "sign-grant", a.id(), &[])?;
    let revocation = worker(&revoked_dir, "sign-revocation", a.id(), &[])?;
    for (decision, envelope) in [("revocation", &revocation), ("stale_grant", &stale)] {
        let sent = std::time::Instant::now();
        let (ack, ()) = tokio::try_join!(
            send_request(&client, 8, envelope),
            dispatch(&server, &revoked_dir)
        )?;
        ensure!(ack == "applied", "signed decision delivery failed");
        println!(
            "decision={decision} acknowledged_us={}",
            sent.elapsed().as_micros()
        );
    }
    let submitted = std::time::Instant::now();
    let (after_replay, ()) =
        tokio::try_join!(request(&client, "queued"), dispatch(&server, &revoked_dir))?;
    let denial_latency = submitted.elapsed();
    ensure!(
        after_replay == "denied" && !revoked_dir.join("starts").exists(),
        "delayed grant restored dispatch authority"
    );
    println!("route=relay signed_revocation_before_grant=denied starts=0");
    println!(
        "revoked_submission_denied_us={}",
        denial_latency.as_micros()
    );
    let grant = worker(&dir, "sign-grant", a.id(), &[])?;
    let (ack, ()) = tokio::try_join!(send_request(&client, 8, &grant), dispatch(&server, &dir))?;
    ensure!(
        ack == "applied",
        "worker did not acknowledge the signed grant"
    );
    let (missing, ()) = tokio::try_join!(
        send_request(&client, 1, "unsubmitted"),
        dispatch(&server, &dir)
    )?;
    validate_lookup_receipt(&missing, None)?;
    ensure!(
        missing == "not_found" && !dir.join("starts").exists(),
        "lookup of an unsubmitted request must return not_found without starting work"
    );
    println!("unsubmitted_lookup=not_found starts=0");
    let other = builder(foreign).await?;
    other.online().await;
    let (other_client, other_server) = connect(&other, &b).await?;
    let claimed_identity = a.id().to_string();
    let (impersonation, ()) = tokio::try_join!(
        request(&other_client, &claimed_identity),
        dispatch(&other_server, &dir)
    )?;
    ensure!(
        impersonation == "denied" && !dir.join("starts").exists(),
        "request bytes conferred authority"
    );
    let (id, receipt) = compete_for_grant(&client, &server, &dir).await?;
    let (foreign_receipt, ()) =
        tokio::try_join!(request(&other_client, id), dispatch(&other_server, &dir))?;
    ensure!(
        foreign_receipt == "denied",
        "receipt crossed authenticated peer identities"
    );
    println!("foreign_grant_denied=true foreign_receipt_denied=true");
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
    let bounded = dir.join("bounded");
    fs::create_dir(&bounded)?;
    worker(&bounded, "init", a.id(), &[])?;
    worker(&bounded, "grant", a.id(), &[])?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs();
    let bounded_request = async |tag, id: &str, deadline| {
        let frame = serde_json::to_string(&(id, deadline))?;
        let (reply, ()) = tokio::try_join!(
            send_request(&client, tag, &frame),
            dispatch(&server, &bounded)
        )?;
        Ok::<_, anyhow::Error>(reply)
    };
    ensure!(
        bounded_request(6, "bounded-test", now - 1).await? == "invalid_deadline"
            && !bounded.join("starts").exists(),
        "expired request reached execution"
    );
    for tag in [7, 7, 6] {
        ensure!(
            bounded_request(tag, "early-cancel", now + 120).await? == "cancelled_before_acceptance",
            "early cancellation did not survive replay"
        );
    }
    ensure!(
        bounded_request(6, "early-cancel", now + 121).await? == "conflict"
            && !bounded.join("starts").exists(),
        "cancelled submission reached execution"
    );
    worker(&bounded, "enroll-control", other.id(), &[])?;
    let foreign_cancel = serde_json::to_string(&("bounded-test", now + 120))?;
    let (cancelled, ()) = tokio::try_join!(
        send_request(&other_client, 7, &foreign_cancel),
        dispatch(&other_server, &bounded)
    )?;
    ensure!(
        cancelled == "cancelled_before_acceptance",
        "control peer cancellation failed"
    );
    let receipt = bounded_request(6, "bounded-test", now + 120).await?;
    let (foreign_lookup, ()) = tokio::try_join!(
        send_request(&other_client, 1, "bounded-test"),
        dispatch(&other_server, &bounded)
    )?;
    ensure!(
        foreign_lookup == "not_found",
        "control peer could read another peer's task"
    );
    let (foreign_record, ()) = tokio::try_join!(
        send_request(&other_client, 10, "bounded-test"),
        dispatch(&other_server, &bounded)
    )?;
    ensure!(
        foreign_record == "not_found",
        "task record crossed peer identities"
    );
    other_client.close(0u8.into(), b"verified");
    other.close().await;

    ensure!(
        parse_exit_receipt(&receipt)?.1 == 0,
        "expected successful task"
    );
    ensure!(
        bounded_request(6, "bounded-test", now + 121).await? == "conflict",
        "changed deadline accepted"
    );
    ensure!(
        bounded_request(6, "bounded-test", now + 120).await? == receipt
            && fs::read_to_string(bounded.join("starts"))?.lines().count() == 1,
        "deadline replay mismatch"
    );
    ensure!(
        bounded_request(7, "bounded-test", now + 120).await? == receipt,
        "late cancellation changed receipt"
    );
    println!("early_cancel_starts=0 late_cancel_preserved_receipt=true");
    println!("expired_starts=0 bounded_starts=1 extended_deadline=conflict");
    let recovery_dir = dir.join("recovery");
    fs::create_dir(&recovery_dir)?;
    worker(&recovery_dir, "init", a.id(), &[])?;
    worker(&recovery_dir, "grant", a.id(), &[])?;
    let request_id = "lost-reply";
    let (lost, persisted) = tokio::join!(
        request(&client, request_id),
        handle(&server, &recovery_dir, ReplyDelivery::Disconnect)
    );
    let original = persisted?;
    ensure!(lost.is_err(), "client received the withheld receipt");
    let (reconnected, serving) = connect(&a, &b).await?;
    let (recovered, ()) = tokio::try_join!(
        send_request(&reconnected, 1, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    let starts = fs::read_to_string(recovery_dir.join("starts"))?;
    ensure!(
        starts.lines().count() == 1
            && recovered == original
            && parse_exit_receipt(&recovered)?.0 == starts.trim(),
        "lost-reply recovery mismatch"
    );
    ensure!(
        reconnected
            .paths()
            .iter()
            .any(|p| p.is_selected() && p.is_relay()),
        "unexpected recovery path"
    );
    println!("reconnected=relay original_reply_lost=true recovered_receipt=true total_starts=1");
    let (manifest, ()) = tokio::try_join!(
        send_request(&reconnected, 2, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    let report = rovewire_protocol::report::ReportManifest::decode(&manifest)?;
    let size = report_size(report.artifact.size)?;
    ensure!(
        report.exit_code == parse_exit_receipt(&recovered)?.1
            && report.artifact.name == "report.json"
            && report.artifact.sha256.len() == 64
            && data_encoding::HEXLOWER
                .decode(report.artifact.sha256.as_bytes())
                .is_ok(),
        "invalid terminal report manifest"
    );
    let attempt = report_attempt(&report.task, &report.attempt, starts.trim())?;
    let (record, ()) = tokio::try_join!(
        send_request(&reconnected, 10, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    verify_report_binding(&report, &record, request_id, &recovered)?;
    println!("task_record_recovered=true foreign_record_visible=false");
    let event_query = serde_json::to_string(&(request_id, 0))?;
    let (history, ()) = tokio::try_join!(
        send_request(&reconnected, 4, &event_query),
        dispatch(&serving, &recovery_dir)
    )?;
    let events: Vec<serde_json::Value> = serde_json::from_str(&history)?;
    let expected = ["accepted", "started", "exited"]
        .into_iter()
        .enumerate()
        .map(|(index, kind)| serde_json::json!({"attempt":attempt, "cursor":index+1, "kind":kind}))
        .collect::<Vec<_>>();
    ensure!(events == expected, "unexpected attempt history");
    // Simulate a consumer that committed only its first event before disconnecting.
    let cursor_file = dir.join("event-cursor");
    fs::write(&cursor_file, events[0]["cursor"].to_string())?;
    let _receiver_lock = lock_report_receiver(&dir)?;
    let partial = dir.join("received-report.partial");
    fs::File::create_new(&partial)?;
    let cut = (size / 2).min(70001);
    append_until(
        &reconnected,
        &serving,
        &recovery_dir,
        &partial,
        request_id,
        cut,
    )
    .await?;
    reconnected.close(0u8.into(), b"interrupt report transfer");
    let (reconnected, serving) = connect(&a, &b).await?;
    let cursor: i64 = fs::read_to_string(&cursor_file)?.parse()?;
    let event_query = serde_json::to_string(&(request_id, cursor))?;
    let (replay, ()) = tokio::try_join!(
        send_request(&reconnected, 4, &event_query),
        dispatch(&serving, &recovery_dir)
    )?;
    let replay: Vec<serde_json::Value> = serde_json::from_str(&replay)?;
    ensure!(
        replay == expected[1..],
        "replay skipped or duplicated events"
    );
    println!("event_cursor={cursor} replayed_events={}", replay.len());
    let saved_prefix = fs::read(&partial)?;
    let conflicting_manifest = async {
        let (frame, send) = read_frame(&serving).await?;
        ensure!(frame.tag == 2, "expected a manifest request");
        let wire = dispatch_frame(&recovery_dir, frame, serving.remote_id()).await?;
        let mut changed: serde_json::Value = serde_json::from_str(&wire)?;
        let mut digest = changed["artifact"]["sha256"]
            .as_str()
            .context("missing report digest")?
            .to_owned();
        ensure!(
            digest.len() == 64 && digest.is_ascii(),
            "invalid source digest"
        );
        let replacement = if digest.starts_with('0') { "1" } else { "0" };
        digest.replace_range(..1, replacement);
        changed["artifact"]["sha256"] = digest.into();
        deliver(
            &serving,
            send,
            &serde_json::to_string(&changed)?,
            ReplyDelivery::Send,
        )
        .await
    };
    let (conflict, ()) = tokio::try_join!(
        send_request(&reconnected, 2, request_id),
        conflicting_manifest
    )?;
    rovewire_protocol::report::ReportManifest::decode(&conflict)?;
    ensure!(
        verify_resumed_manifest(&report, &conflict).is_err(),
        "changed manifest accepted"
    );
    ensure!(
        fs::read(&partial)? == saved_prefix,
        "saved report prefix changed"
    );
    println!(
        "conflicting_manifest_rejected=true preserved_prefix_bytes={}",
        saved_prefix.len()
    );
    let (resumed_manifest, ()) = tokio::try_join!(
        send_request(&reconnected, 2, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    verify_resumed_manifest(&report, &resumed_manifest)?;
    let offset = fs::metadata(&partial)?.len();
    ensure!(offset == cut, "unexpected prefix length");
    append_until(
        &reconnected,
        &serving,
        &recovery_dir,
        &partial,
        request_id,
        size,
    )
    .await?;
    publish_report(&partial, &dir, &report.artifact)?;
    println!("verified_report_bytes={size} resumed_at={offset}");
    // Resume a second download with one corrupt byte from the same worker.
    let published = dir.join(&report.artifact.sha256);
    fs::copy(&published, &partial)?;
    let suffix_offset = size.checked_sub(1).context("empty report fixture")?;
    let range = serde_json::to_string(&(request_id, suffix_offset, 1))?;
    let (suffix, ()) = tokio::try_join!(
        send_request(&reconnected, 3, &range),
        send_corrupt_range(&serving, &recovery_dir)
    )?;
    let suffix = data_encoding::HEXLOWER.decode(suffix.as_bytes())?;
    ensure!(suffix.len() == 1, "expected one report byte");
    {
        use std::io::Write;
        let mut staged = fs::OpenOptions::new().append(true).open(&partial)?;
        staged.set_len(suffix_offset)?;
        staged.write_all(&suffix)?;
        staged.sync_data()?;
    }
    let rejected = publish_report(&partial, &dir, &report.artifact)
        .err()
        .context("corrupt report was published")?;
    ensure!(
        rejected.to_string() == "report integrity mismatch",
        "unexpected rejection: {rejected}"
    );
    ensure!(!partial.exists(), "corrupt staged report survived");
    use sha2::{Digest, Sha256};
    let digest = data_encoding::HEXLOWER.encode(&Sha256::digest(fs::read(published)?));
    ensure!(digest == report.artifact.sha256, "published report changed");
    println!("corrupt_suffix_rejected=true published_digest_preserved=true");
    let replacement = builder(successor).await?;
    replacement.online().await;
    worker(
        &recovery_dir,
        "rotate",
        replacement.id(),
        &[a.id().to_string()],
    )?;
    let (old_reply, ()) = tokio::try_join!(
        request(&reconnected, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    ensure!(old_reply == "denied", "rotated key retrieved a receipt");
    let (new_client, new_server) = connect(&replacement, &b).await?;
    let (new_reply, ()) = tokio::try_join!(
        request(&new_client, request_id),
        dispatch(&new_server, &recovery_dir)
    )?;
    let (retired_lookup, ()) = tokio::try_join!(
        send_request(&reconnected, 1, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    ensure!(
        retired_lookup == "denied",
        "retired key retained read access"
    );
    let (retired_record, ()) = tokio::try_join!(
        send_request(&reconnected, 10, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    ensure!(
        retired_record == "denied",
        "retired key retained task record access"
    );
    let (successor_record, ()) = tokio::try_join!(
        send_request(&new_client, 10, request_id),
        dispatch(&new_server, &recovery_dir)
    )?;
    ensure!(
        serde_json::from_str::<serde_json::Value>(&successor_record)?
            == serde_json::from_str::<serde_json::Value>(&record)?,
        "task record changed after transport key rotation"
    );
    let (retired_manifest, ()) = tokio::try_join!(
        send_request(&reconnected, 2, request_id),
        dispatch(&serving, &recovery_dir)
    )?;
    ensure!(
        retired_manifest == "denied",
        "retired key retained manifest access"
    );
    let (successor_manifest, ()) = tokio::try_join!(
        send_request(&new_client, 2, request_id),
        dispatch(&new_server, &recovery_dir)
    )?;
    ensure!(
        successor_manifest == manifest,
        "successor received a different manifest"
    );
    let (successor_lookup, ()) = tokio::try_join!(
        send_request(&new_client, 1, request_id),
        dispatch(&new_server, &recovery_dir)
    )?;
    ensure!(
        successor_lookup == original,
        "successor lookup lost the receipt"
    );
    ensure!(
        new_reply == original && fs::read_to_string(recovery_dir.join("starts"))? == starts,
        "rotated node lost its receipt or repeated execution"
    );
    ensure!(
        new_client
            .paths()
            .iter()
            .any(|p| p.is_selected() && p.is_relay()),
        "expected relayed successor"
    );
    println!(
        "rotation=relay old_connection_denied=true successor_receipt_recovered=true total_starts=1"
    );
    let control = builder(retained).await?;
    control.online().await;
    worker(&recovery_dir, "enroll-control", control.id(), &[])?;
    let (control_client, control_server) = connect(&control, &b).await?;
    let (control_receipt, ()) = tokio::try_join!(
        request(&control_client, request_id),
        dispatch(&control_server, &recovery_dir)
    )?;
    let two_starts = fs::read_to_string(recovery_dir.join("starts"))?;
    ensure!(
        two_starts.starts_with(&starts)
            && two_starts.lines().count() == 2
            && control_receipt == format!("{} 0", two_starts.lines().last().unwrap())
            && control_receipt != original,
        "control peer did not receive its own task receipt"
    );
    worker(&recovery_dir, "snapshot", replacement.id(), &[])?;
    let signed = worker(&recovery_dir, "sign-removal", replacement.id(), &[])?;
    control_client.close(0u8.into(), b"courier offline");
    control_server.closed().await;
    let (courier, receiver) = connect(&control, &b).await?;
    let mut altered = data_encoding::BASE64.decode(signed.as_bytes())?;
    *altered.last_mut().context("missing signature")? ^= 1;
    let invalid = data_encoding::BASE64.encode(&altered);
    let (denial, ()) = tokio::try_join!(
        send_request(&courier, 5, &invalid),
        dispatch(&receiver, &recovery_dir)
    )?;
    ensure!(denial == "denied", "invalid removal was accepted");
    let (before, ()) = tokio::try_join!(
        send_request(&new_client, 1, request_id),
        dispatch(&new_server, &recovery_dir)
    )?;
    ensure!(
        before == original,
        "membership changed before valid delivery"
    );
    let (lost, applied) = tokio::join!(
        send_request(&courier, 5, &signed),
        handle(&receiver, &recovery_dir, ReplyDelivery::Disconnect)
    );
    ensure!(
        applied? == "applied" && lost.is_err(),
        "expected a lost acknowledgment"
    );
    let (after, ()) = tokio::try_join!(
        send_request(&new_client, 1, request_id),
        dispatch(&new_server, &recovery_dir)
    )?;
    ensure!(
        after == "denied",
        "lost acknowledgment reversed the removal"
    );
    let reloaded = worker(&recovery_dir, "reload-removal", replacement.id(), &[])?;
    ensure!(reloaded == signed, "persisted removal changed");
    let (control_client, control_server) = connect(&control, &b).await?;
    let (ack, ()) = tokio::try_join!(
        send_request(&control_client, 5, &reloaded),
        dispatch(&control_server, &recovery_dir)
    )?;
    ensure!(ack == "applied", "replayed removal was not acknowledged");
    for operation in ["redelivery", "restore", "reconcile"] {
        if operation != "redelivery" {
            worker(&recovery_dir, operation, replacement.id(), &[])?;
        }
        let (reply, ()) = tokio::try_join!(
            request(&new_client, request_id),
            dispatch(&new_server, &recovery_dir)
        )?;
        ensure!(
            reply == "denied",
            "removed peer retrieved receipt after {operation}"
        );
        let (control_reply, ()) = tokio::try_join!(
            request(&control_client, request_id),
            dispatch(&control_server, &recovery_dir)
        )?;
        let expected = if operation == "restore" {
            "denied"
        } else {
            &control_receipt
        };
        ensure!(
            control_reply == expected,
            "unexpected control receipt after {operation}"
        );
    }
    ensure!(
        fs::read_to_string(recovery_dir.join("starts"))? == two_starts,
        "worker restarted the task"
    );
    println!(
        "removal=denied stale_restore=denied reconciled=denied control_receipt_recovered=true total_starts=2"
    );
    control_client.close(0u8.into(), b"verified");
    control.close().await;
    new_client.close(0u8.into(), b"verified");
    replacement.close().await;
    reconnected.close(0u8.into(), b"verified");
    tokio::join!(a.close(), b.close());
    Ok(())
}

const PAIRED_ALPN: &[u8] = b"rovewire/experiments/negotiated-project-test/1";
const FEATURE: &str = "project.test";

async fn admit_connection(conn: &Connection) -> Result<bool> {
    use rovewire_protocol::{Decision, frame::exchange_decision};
    let (mut send, mut recv) = conn.accept_bi().await?;
    let offer = recv
        .read_to_end(rovewire_protocol::frame::MAX_HELLO_FRAME_BYTES)
        .await?;
    let mut response = Vec::new();
    let decision = exchange_decision(offer.as_slice(), &mut response, &[FEATURE])?;
    send.write_all(&response).await?;
    send.finish()?;
    send.stopped().await?;
    Ok(matches!(decision, Decision::Accepted(features) if features.iter().any(|f| f == FEATURE)))
}

async fn offer_feature(conn: &Connection, feature: &str) -> Result<serde_json::Value> {
    let hello = serde_json::to_vec(&serde_json::json!({
        "revision": "1", "required": [feature], "optional": []
    }))?;
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&(hello.len() as u32).to_be_bytes()).await?;
    send.write_all(&hello).await?;
    send.finish()?;
    let reply = recv.read_to_end(1024).await?;
    let (size, body) = reply
        .split_at_checked(4)
        .context("short negotiation reply")?;
    ensure!(
        u32::from_be_bytes(size.try_into()?) as usize == body.len(),
        "invalid reply length"
    );
    Ok(serde_json::from_slice(body)?)
}

fn parse_exit_receipt(receipt: &str) -> Result<(&str, i32)> {
    LookupReceipt::decode(receipt)?
        .exit()
        .context("expected an exit receipt")
}

fn validate_lookup_receipt(receipt: &str, checkpoint: Option<i64>) -> Result<()> {
    let outcome = LookupReceipt::decode(receipt)?;
    ensure!(
        outcome != LookupReceipt::NotFound || checkpoint.is_none(),
        "checkpoint request not found"
    );
    Ok(())
}

fn validate_task_record(record: &str, request: &str, receipt: &str) -> Result<()> {
    if receipt == "not_found" {
        ensure!(record == "not_found", "unexpected task record");
        return Ok(());
    }
    validate_bound_record(&serde_json::from_str(record)?, request, receipt)
}

fn verify_report_binding(
    report: &rovewire_protocol::report::ReportManifest,
    record: &str,
    request: &str,
    receipt: &str,
) -> Result<()> {
    let record = serde_json::from_str(record)?;
    validate_bound_record(&record, request, receipt)?;
    ensure!(
        record["state"] == "exited"
            && record["task"] == report.task
            && record["attempt"] == report.attempt
            && record["exit_code"] == report.exit_code,
        "task record differs from recovered receipt and manifest"
    );
    Ok(())
}

fn validate_bound_record(value: &serde_json::Value, request: &str, receipt: &str) -> Result<()> {
    use sha2::{Digest, Sha256};
    // submit-peer sends the fixed project.test request without an acceptance deadline.
    let submission = br#"{"capability":"project.test","grant":"one-test"}"#;
    let digest = data_encoding::HEXLOWER.encode(&Sha256::digest(submission));
    rovewire_protocol::task_record::validate_binding(
        value,
        request,
        &digest,
        LookupReceipt::decode(receipt)?,
    )?;
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Followup {
    None,
    Query,
    Events,
    Replay,
    Report,
    CorruptReport,
}

enum PairedRole<'a> {
    RecoverRecord {
        directory: &'a Path,
    },
    Worker {
        directory: &'a Path,
        followup: Followup,
    },
    RestartWorker {
        directory: &'a Path,
    },
    Requester {
        request_id: &'a str,
        replay: bool,
    },
}

fn valid_request_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

enum RecoveryRoute {
    Direct(std::net::SocketAddrV4),
    Relay(RelayUrl),
}

impl std::str::FromStr for RecoveryRoute {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        if let Ok(address) = value.parse() {
            return Ok(Self::Direct(address));
        }
        Ok(Self::Relay(value.parse()?))
    }
}

impl RecoveryRoute {
    async fn endpoint(&self, key: SecretKey, alpn: &[u8], listen: bool) -> Result<Endpoint> {
        match self {
            Self::Relay(url) => relay_endpoint(url, key, alpn).await,
            Self::Direct(address) => {
                let mut builder = Endpoint::builder(presets::Minimal)
                    .secret_key(key)
                    .relay_mode(RelayMode::Disabled)
                    .alpns(vec![alpn.to_vec()]);
                if listen {
                    builder = builder.clear_ip_transports().bind_addr(*address)?;
                }
                Ok(builder.bind().await?)
            }
        }
    }

    fn destination(&self, peer: EndpointId) -> EndpointAddr {
        match self {
            Self::Direct(address) => EndpointAddr::new(peer).with_ip_addr((*address).into()),
            Self::Relay(url) => EndpointAddr::new(peer).with_relay_url(url.clone()),
        }
    }
}

async fn paired_exchange(route: RecoveryRoute, role: PairedRole<'_>, key: SecretKey) -> Result<()> {
    let ep = route
        .endpoint(
            key,
            PAIRED_ALPN,
            !matches!(role, PairedRole::Requester { .. }),
        )
        .await?;
    println!("id={}", ep.id());
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    let peer: EndpointId = line.trim().parse()?;
    if matches!(route, RecoveryRoute::Relay(_)) {
        ep.online().await;
    }
    match role {
        PairedRole::RecoverRecord { directory } => {
            ensure!(
                directory.join("worker.sqlite").is_file(),
                "missing worker store"
            );
            let connection = admit_next(&ep, &[peer]).await?;
            for expected in [1, 10] {
                let (frame, send) = read_frame(&connection).await?;
                ensure!(
                    frame.tag == expected,
                    "expected a receipt and task record lookup"
                );
                let reply = dispatch_frame(directory, frame, connection.remote_id()).await?;
                deliver(&connection, send, &reply, ReplyDelivery::Send).await?;
            }
            connection.closed().await;
        }
        PairedRole::RestartWorker { directory: dir } => {
            // A restarted worker reopens the persisted store; the controller
            // stops it with a file once its recovery checks are complete.
            ensure!(
                dir.join("worker.sqlite").is_file(),
                "restart requires a persisted worker"
            );
            let stop = dir.join("stop");
            let mut served = 0u32;
            while !stop.exists() {
                // No polling timeout here: cancelling an in-flight admission
                // would drop a live recovery connection. The controller writes
                // the stop file and issues one final lookup to release the loop.
                let (_, conn) = serve_request(&ep, &[peer], dir, ReplyDelivery::Send, None).await?;
                served += serve_requests(&conn, dir).await?;
            }
            let starts = fs::read_to_string(dir.join("starts"))?.lines().count();
            println!("restart_served={served} starts={starts}");
        }
        PairedRole::Worker {
            directory: dir,
            followup,
        } => {
            ensure!(
                fs::read_dir(dir)?.next().is_none(),
                "workspace must be empty"
            );
            worker(dir, "init", peer, &[])?;
            worker(dir, "grant", peer, &[])?;
            let (original, _) =
                serve_request(&ep, &[peer], dir, ReplyDelivery::Disconnect, None).await?;
            let (recovered, mut next) =
                serve_request(&ep, &[peer], dir, ReplyDelivery::Send, None).await?;
            if followup != Followup::None {
                let (_, followup) =
                    serve_request(&ep, &[peer], dir, ReplyDelivery::Send, Some(next)).await?;
                next = followup;
            }
            if matches!(followup, Followup::Report | Followup::CorruptReport) {
                let manifest = handle(&next, dir, ReplyDelivery::Send).await?;
                let report = rovewire_protocol::report::ReportManifest::decode(&manifest)?;
                let size = report_size(report.artifact.size)?;
                let prefix = size.min(REPORT_CHECKPOINT);
                for index in 0..prefix.div_ceil(65536) {
                    if index == 0 && followup == Followup::CorruptReport {
                        send_corrupt_range(&next, dir).await?;
                    } else {
                        dispatch(&next, dir).await?;
                    }
                }
                if prefix < size {
                    // A killed requester cannot send a close frame. Admit its replacement immediately.
                    let resumed = admit_next(&ep, &[peer]).await?;
                    // A replacement requester revalidates the receipt, task and manifest.
                    for _ in 0..3 {
                        dispatch(&resumed, dir).await?;
                    }
                    serve_resumed_ranges(&resumed, dir, prefix, size).await?;
                    next = resumed;
                }
            }
            let outcome = LookupReceipt::decode(&recovered)?;
            if followup == Followup::Events
                && matches!(
                    outcome,
                    LookupReceipt::Task {
                        outcome: TaskOutcome::OutcomeUnknown,
                        ..
                    }
                )
            {
                // Plain event lookups close here. Attempt-bound lookups also fetch the task record.
                tokio::select! {
                    biased;
                    _ = next.closed() => {}
                    result = dispatch(&next, dir) => {
                        if let Err(error) = result && next.close_reason().is_none() {
                            return Err(error);
                        }
                    }
                }
            }
            next.closed().await;
            if followup == Followup::Replay {
                let (_, resumed) =
                    serve_request(&ep, &[peer], dir, ReplyDelivery::Send, None).await?;
                resumed.closed().await;
            }
            let recovered_task = match outcome {
                LookupReceipt::Task {
                    id,
                    outcome: TaskOutcome::OutcomeUnknown,
                } if followup == Followup::Events => id,
                _ => parse_exit_receipt(&recovered)?.0,
            };
            let starts = fs::read_to_string(dir.join("starts"))?;
            ensure!(
                starts.lines().count() == 1
                    && original == recovered
                    && recovered_task == starts.trim(),
                "receipt recovery mismatch"
            );
            println!("receipt_matched=true starts=1");
        }
        PairedRole::Requester { request_id, replay } => {
            let address = route.destination(peer);
            let interrupted = ep.connect(address.clone(), PAIRED_ALPN).await?;
            interrupted.close(0u8.into(), b"requester disconnected");
            let rejected = ep.connect(address.clone(), PAIRED_ALPN).await?;
            ensure!(
                offer_feature(&rejected, "unknown").await?
                    == serde_json::json!(["unsupported_feature", "unknown"]),
                "missing feature rejection"
            );
            rejected.close(0u8.into(), b"rejection received");
            let first = ep.connect(address.clone(), PAIRED_ALPN).await?;
            let accepted = serde_json::json!(["accepted", [FEATURE]]);
            ensure!(
                offer_feature(&first, FEATURE).await? == accepted,
                "submission negotiation failed"
            );
            ensure!(
                request(&first, request_id).await.is_err(),
                "expected lost reply"
            );
            let next = ep.connect(address.clone(), PAIRED_ALPN).await?;
            ensure!(
                offer_feature(&next, FEATURE).await? == accepted,
                "lookup negotiation failed"
            );
            let receipt = send_request(&next, 1, request_id).await?;
            ensure!(
                parse_exit_receipt(&receipt)?.1 == 0,
                "missing successful receipt"
            );
            println!("lookup_exit=0");
            if replay {
                let history = event_request(&next, request_id, 0).await?;
                let (task, code) = parse_exit_receipt(&receipt)?;
                let cursor = 2;
                let expected = terminal_event_suffix(&history, cursor, task, code)?;
                next.close(0u8.into(), b"resume from checkpoint");
                let start = Instant::now();
                let resumed = ep.connect(address, PAIRED_ALPN).await?;
                ensure!(
                    offer_feature(&resumed, FEATURE).await? == accepted,
                    "replay negotiation failed"
                );
                let suffix = event_request(&resumed, request_id, cursor).await?;
                ensure!(suffix == expected, "reconnected event suffix mismatch");
                println!(
                    "replayed_events={} reconnect_to_exit_us={}",
                    suffix.len(),
                    start.elapsed().as_micros()
                );
                resumed.close(0u8.into(), b"replay verified");
            } else {
                next.close(0u8.into(), b"receipt received");
            }
        }
    }
    ep.close().await;
    Ok(())
}

async fn event_request(
    conn: &Connection,
    request: &str,
    cursor: i64,
) -> Result<Vec<serde_json::Value>> {
    let frame = serde_json::to_string(&(request, cursor))?;
    Ok(serde_json::from_str(&send_request(conn, 4, &frame).await?)?)
}

fn event_cursor(value: &serde_json::Value) -> Result<i64> {
    value["cursor"].as_i64().context("missing event cursor")
}

fn event_kind(value: &serde_json::Value) -> Result<&str> {
    value["kind"].as_str().context("missing event kind")
}

// Accept replayed events only in strict cursor order, so a gap or a duplicate
// fails the run instead of silently advancing the consumer.
fn advance_replay(
    events: &[serde_json::Value],
    attempt: &str,
    cursor: &mut i64,
    received: &mut usize,
) -> Result<usize> {
    let event = match events {
        [] => return Ok(0),
        [event] => event,
        _ => anyhow::bail!("expected at most one terminal event"),
    };
    ensure!(
        event["attempt"] == attempt,
        "event from a different attempt"
    );
    let next = cursor.checked_add(1).context("event cursor exhausted")?;
    ensure!(
        event_cursor(event)? == next,
        "event cursor gap or duplicate"
    );
    ensure!(event_kind(event)? == "exited", "unexpected replay kind");
    *cursor = next;
    *received += 1;
    Ok(1)
}

// Connect, negotiate admission and return the connection. Retries acquire a new
// connection only; nothing has been requested yet at this point.
async fn admit_stream(endpoint: &Endpoint, destination: EndpointAddr) -> Result<Connection> {
    let started = Instant::now();
    let mut attempt = 0;
    loop {
        let step = async {
            let conn =
                tokio::time::timeout(DIAL_BUDGET, endpoint.connect(destination.clone(), ALPN))
                    .await
                    .context("peer dial timed out")??;
            ensure!(
                offer_feature(&conn, FEATURE).await? == serde_json::json!(["accepted", [FEATURE]]),
                "stream negotiation failed"
            );
            Ok::<_, anyhow::Error>(conn)
        };
        match step.await {
            Ok(conn) => return Ok(conn),
            Err(error) => {
                attempt += 1;
                ensure!(
                    started.elapsed() < TRANSPORT_BUDGET,
                    "stream negotiation failed after {attempt} attempts: {error}"
                );
                eprintln!("stream negotiation retry {attempt}: {error}");
                tokio::time::sleep(retry_delay(attempt)).await;
            }
        }
    }
}

// Serve the request streams a requester opens on one connection until it leaves.
async fn serve_requests(conn: &Connection, dir: &Path) -> Result<u32> {
    let mut served = 0;
    loop {
        match handle(conn, dir, ReplyDelivery::Send).await {
            Ok(_) => served += 1,
            Err(error) => {
                eprintln!("request stream ended after {served} requests: {error}");
                return Ok(served);
            }
        }
    }
}

async fn stream_service(route: RecoveryRoute, dir: &Path) -> Result<()> {
    ensure!(
        fs::read_dir(dir)?.next().is_none(),
        "workspace must be empty"
    );
    ensure!(
        env::var("ROVEWIRE_WAIT_FOR_RELEASE").as_deref() == Ok("1"),
        "stream fixture requires a held worker"
    );
    let [requester_key, worker_key] = [(); 2].map(|_| SecretKey::generate());
    let requester = requester_key.public();
    worker(dir, "init", requester, &[])?;
    worker(dir, "grant", requester, &[])?;
    let endpoint = route.endpoint(worker_key, ALPN, true).await?;
    println!("id={}", endpoint.id());
    // The controller supplies this ephemeral key to the requester on standard input.
    println!(
        "requester_key={}",
        data_encoding::HEXLOWER.encode(&requester_key.to_bytes())
    );
    std::io::Write::flush(&mut std::io::stdout())?;
    if matches!(route, RecoveryRoute::Relay(_)) {
        endpoint.online().await;
    }
    // A stop file keeps shutdown deterministic without a blocking stdin reader,
    // so the fixture always exits when the controller asks it to.
    let stop = dir.join("stop");
    let mut connections = 0u32;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(100)) => {
                if stop.exists() {
                    break;
                }
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break };
                connections += 1;
                let dir = dir.to_owned();
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    if admit_connection(&conn).await.unwrap_or(false) {
                        let _ = serve_requests(&conn, &dir).await;
                    } else {
                        conn.close(0u8.into(), b"feature unavailable");
                    }
                });
            }
        }
    }
    println!("stream_connections={connections}");
    endpoint.close().await;
    Ok(())
}

async fn stream_client(
    route: RecoveryRoute,
    peer: EndpointId,
    request_id: &str,
    marker: &Path,
) -> Result<()> {
    use std::io::Read;
    let mut key = [0; 32];
    std::io::stdin().read_exact(&mut key)?;
    let endpoint = route
        .endpoint(SecretKey::from_bytes(&key), ALPN, false)
        .await?;
    println!("id={}", endpoint.id());
    std::io::Write::flush(&mut std::io::stdout())?;
    if matches!(route, RecoveryRoute::Relay(_)) {
        wait_online(&endpoint).await;
    }
    let destination = route.destination(peer);
    // The submission reply arrives only once the child exits, so it uses its own
    // connection and runs beside the event stream. A relay outage can still lose
    // that reply, so the task falls back to looking the receipt up by request ID.
    let submission = {
        let endpoint = endpoint.clone();
        let destination = destination.clone();
        let request_id = request_id.to_owned();
        tokio::spawn(async move {
            let conn = admit_stream(&endpoint, destination.clone()).await?;
            let started = Instant::now();
            match request(&conn, &request_id).await {
                Ok(receipt) => {
                    println!("submit_reply_us={}", started.elapsed().as_micros());
                    Ok::<_, anyhow::Error>(receipt)
                }
                Err(error) => {
                    eprintln!("submission reply lost: {error}");
                    let receipt = recover_receipt(&endpoint, destination, &request_id).await?;
                    println!("submit_recovered_us={}", started.elapsed().as_micros());
                    Ok(receipt)
                }
            }
        })
    };
    let observer = admit_stream(&endpoint, destination.clone()).await?;
    let initial = {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let events = event_request(&observer, request_id, 0).await?;
            if events.len() >= 2 {
                break events;
            }
            ensure!(
                Instant::now() < deadline,
                "worker did not report a running attempt"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    let (attempt, mut cursor) = running_checkpoint(&initial)?;
    let mut received = initial.len();
    println!("initial_events={received}");
    println!("initial_cursor={cursor}");
    // Drop mid-stream: the requester keeps its identity but abandons this connection.
    observer.close(1u8.into(), b"drop mid-stream");
    observer.closed().await;
    // The cursor is committed here. A fixture that arms a long outage writes the
    // go file once the relay is unreachable and the requester must back off.
    let gate = marker.with_extension("gate");
    let go = marker.with_extension("go");
    fs::write(&gate, [])?;
    let armed = Instant::now() + Duration::from_secs(120);
    while !go.exists() {
        ensure!(Instant::now() < armed, "controller never armed the outage");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let reconnected = Instant::now();

    let mut replay = admit_stream(&endpoint, destination.clone()).await?;
    // Release the held child only after the cursor is committed and the new
    // connection is serving, so the exit is genuinely incremental.
    let mut exited = advance_replay(
        &events_from(
            &endpoint,
            destination.clone(),
            &mut replay,
            request_id,
            cursor,
        )
        .await?,
        attempt,
        &mut cursor,
        &mut received,
    )?;
    fs::write(marker, [])?;
    println!("reconnect_us={}", reconnected.elapsed().as_micros());
    let deadline = Instant::now() + Duration::from_secs(60);
    while exited == 0 {
        ensure!(Instant::now() < deadline, "exit replay timed out");
        tokio::time::sleep(Duration::from_millis(50)).await;
        exited += advance_replay(
            &events_from(
                &endpoint,
                destination.clone(),
                &mut replay,
                request_id,
                cursor,
            )
            .await?,
            attempt,
            &mut cursor,
            &mut received,
        )?;
    }
    println!("exit_replay_us={}", reconnected.elapsed().as_micros());
    println!("final_cursor={cursor}");
    println!("replayed_events={exited}");
    println!("gaps=0 duplicates=0 order=accepted,started,exited");
    let receipt = submission.await.context("submission task failed")??;
    let (task, code) = parse_exit_receipt(&receipt)?;
    ensure!(code == 0, "stream task failed");
    println!("receipt={receipt}");
    println!("attempt={attempt} task={task}");
    replay.close(0u8.into(), b"stream complete");
    endpoint.close().await;
    Ok(())
}

// Query from the committed cursor, re-admitting the stream when the relay drops.
// Re-reading the same cursor cannot duplicate an event: history is cursor-ordered.
async fn events_from(
    endpoint: &Endpoint,
    destination: EndpointAddr,
    conn: &mut Connection,
    request: &str,
    cursor: i64,
) -> Result<Vec<serde_json::Value>> {
    let started = Instant::now();
    let mut attempt = 0;
    loop {
        match event_request(conn, request, cursor).await {
            Ok(events) => return Ok(events),
            Err(error) => {
                attempt += 1;
                ensure!(
                    started.elapsed() < TRANSPORT_BUDGET,
                    "event stream failed after {attempt} attempts: {error}"
                );
                eprintln!("event stream re-admission {attempt}: {error}");
                tokio::time::sleep(retry_delay(attempt)).await;
                *conn = admit_stream(endpoint, destination.clone()).await?;
            }
        }
    }
}

// Recover a receipt whose reply was lost with the transport. The lookup repeats
// until the store records a terminal status, so a running attempt is not accepted.
async fn recover_receipt(
    endpoint: &Endpoint,
    destination: EndpointAddr,
    request: &str,
) -> Result<String> {
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut attempt = 0;
    loop {
        let conn = admit_stream(endpoint, destination.clone()).await?;
        match send_request(&conn, 1, request).await {
            Ok(receipt) => {
                if parse_exit_receipt(&receipt).is_ok() {
                    return Ok(receipt);
                }
                eprintln!("receipt not terminal yet: {receipt}");
            }
            Err(error) => {
                attempt += 1;
                eprintln!("receipt lookup retry {attempt}: {error}");
            }
        }
        ensure!(Instant::now() < deadline, "receipt recovery timed out");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// Submit one request, race a duplicate submission on a second connection, then
// look the receipt up. Only the worker store decides whether a task starts.
async fn race_revocation(url: RelayUrl, peer: EndpointId, id: &str) -> Result<()> {
    use std::io::Read;
    let mut input = std::io::stdin().lock();
    let mut key = [0; 32];
    input.read_exact(&mut key)?;
    let mut envelope = String::new();
    input.take(1025).read_to_string(&mut envelope)?;
    ensure!(
        !envelope.is_empty() && envelope.len() <= 1024,
        "invalid signed decision length"
    );

    let endpoint = relay_endpoint(&url, SecretKey::from_bytes(&key), PAIRED_ALPN).await?;
    wait_online(&endpoint).await;
    let destination = EndpointAddr::new(peer).with_relay_url(url);
    let (control, work) = tokio::try_join!(
        admit_stream(&endpoint, destination.clone()),
        admit_stream(&endpoint, destination),
    )?;
    let revoke = async {
        let sent = Instant::now();
        let ack = send_request(&control, 8, &envelope).await?;
        ensure!(ack == "applied", "signed decision was not acknowledged");
        Ok::<_, anyhow::Error>(sent.elapsed())
    };
    let (ack_round_trip, receipt) = tokio::try_join!(revoke, request(&work, id))?;
    println!("revocation_ack_us={}", ack_round_trip.as_micros());
    println!("submit_receipt={receipt}");
    endpoint.close().await;
    Ok(())
}

async fn submit_retry(url: RelayUrl, peer: EndpointId, id: &str) -> Result<()> {
    use std::io::Read;
    let mut key = [0; 32];
    std::io::stdin().read_exact(&mut key)?;
    let endpoint = relay_endpoint(&url, SecretKey::from_bytes(&key), PAIRED_ALPN).await?;
    println!("id={}", endpoint.id());
    std::io::Write::flush(&mut std::io::stdout())?;
    wait_online(&endpoint).await;
    let destination = EndpointAddr::new(peer).with_relay_url(url);
    // A submission whose connection or fixture adapter fails is retried; the
    // request ID alone decides whether the worker starts a task.
    let submit = || {
        let endpoint = endpoint.clone();
        let destination = destination.clone();
        let id = id.to_owned();
        async move {
            let started = Instant::now();
            let mut attempt = 0;
            loop {
                let outcome = async {
                    let conn = admit_stream(&endpoint, destination.clone()).await?;
                    let receipt = request(&conn, &id).await?;
                    conn.close(0u8.into(), b"submission complete");
                    Ok::<_, anyhow::Error>(receipt)
                }
                .await;
                match outcome {
                    Ok(receipt) => return Ok(receipt),
                    Err(error) => {
                        attempt += 1;
                        ensure!(
                            started.elapsed() < TRANSPORT_BUDGET,
                            "submission failed after {attempt} attempts: {error}"
                        );
                        eprintln!("submission retry {attempt}: {error}");
                        tokio::time::sleep(retry_delay(attempt)).await;
                    }
                }
            }
        }
    };
    // Both submissions carry the same request ID at the same time.
    let (first, duplicate) = tokio::try_join!(submit(), submit())?;
    let lookup = admit_stream(&endpoint, destination).await?;
    let receipt = send_request(&lookup, 1, id).await?;
    lookup.close(0u8.into(), b"receipt received");
    let task_of = |receipt: &str| receipt.split(' ').next().unwrap_or_default().to_owned();
    let same = task_of(&first) == task_of(&duplicate) && task_of(&first) == task_of(&receipt);
    println!("submit_receipt={first}");
    println!("duplicate_receipt={duplicate}");
    println!("receipt={receipt}");
    println!("same_task={same}");
    endpoint.close().await;
    Ok(())
}

// Serve independent requester connections until the controller writes `stop`.
async fn concurrent_service(url: RelayUrl, dir: &Path, count: usize) -> Result<()> {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};
    ensure!(
        fs::read_dir(dir)?.next().is_none(),
        "workspace must be empty"
    );
    ensure!(count > 0, "expected at least one requester");
    let worker_key = SecretKey::generate();
    let requester_keys = (0..count)
        .map(|_| SecretKey::generate())
        .collect::<Vec<_>>();
    for key in &requester_keys {
        println!(
            "requester_key={}",
            data_encoding::HEXLOWER.encode(&key.to_bytes())
        );
    }
    let peers = requester_keys
        .iter()
        .map(|key| key.public())
        .collect::<Vec<_>>();
    // The fixture store binds one member at init; further members are enrolled.
    worker(dir, "init", peers[0], &[])?;
    worker(dir, "grant", peers[0], &[])?;
    for peer in &peers[1..] {
        worker(dir, "enroll-control", *peer, &[])?;
    }
    let endpoint = relay_endpoint(&url, worker_key, ALPN).await?;
    println!("id={}", endpoint.id());
    std::io::Write::flush(&mut std::io::stdout())?;
    endpoint.online().await;
    let stop = dir.join("stop");
    let served = Arc::new(AtomicU32::new(0));
    let mut connections = 0u32;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(100)) => {
                if stop.exists() {
                    break;
                }
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break };
                connections += 1;
                let dir = dir.to_owned();
                let peers = peers.clone();
                let served = served.clone();
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else { return };
                    if !peers.contains(&conn.remote_id()) {
                        conn.close(0u8.into(), b"unexpected requester");
                        return;
                    }
                    if admit_connection(&conn).await.unwrap_or(false) {
                        if let Ok(count) = serve_requests(&conn, &dir).await {
                            served.fetch_add(count, Ordering::Relaxed);
                        }
                    } else {
                        eprintln!("requester admission failed");
                        conn.close(0u8.into(), b"feature unavailable");
                    }
                });
            }
        }
    }
    println!("concurrent_connections={connections}");
    println!("concurrent_requests={}", served.load(Ordering::Relaxed));
    endpoint.close().await;
    Ok(())
}

const REPORT_CHECKPOINT: u64 = 70_001;

/// Owns only the staging file created by this download. Older partials may
/// belong to an interrupted process and have no authenticated resume metadata.
struct ReportStagingFile(PathBuf);

impl ReportStagingFile {
    fn create(directory: &Path) -> std::io::Result<Self> {
        for index in 0..=u32::MAX {
            let path = directory.join(format!("received-report-{index}.partial"));
            match fs::File::create_new(&path) {
                Ok(_) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "no available report staging name",
        ))
    }
}

impl Drop for ReportStagingFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

async fn receive_peer_report(
    endpoint: &Endpoint,
    destination: EndpointAddr,
    conn: &Connection,
    id: &str,
    (receipt, record): (&str, &str),
    directory: &Path,
    mode: &str,
) -> Result<()> {
    let manifest = send_request(conn, 2, id).await?;
    let report = rovewire_protocol::report::ReportManifest::decode(&manifest)?;
    let size = report_size(report.artifact.size)?;
    verify_report_binding(&report, record, id, receipt)?;
    let _lock = lock_report_receiver(directory)?;
    let staging = ReportStagingFile::create(directory)?;
    let partial = staging.0.as_path();
    let prefix = size.min(REPORT_CHECKPOINT);
    use sha2::{Digest, Sha256};
    let binding = serde_json::to_vec(&(
        endpoint.id().to_string(),
        conn.remote_id().to_string(),
        id,
        &manifest,
    ))?;
    let token = data_encoding::HEXLOWER.encode(&Sha256::digest(binding));
    let checkpoint = directory.join(format!(".report-{token}.checkpoint"));
    if mode == "resume-report" {
        let metadata =
            fs::symlink_metadata(&checkpoint).context("missing bound report checkpoint")?;
        ensure!(
            metadata.is_file() && metadata.len() == prefix && prefix < size,
            "invalid report checkpoint"
        );
        fs::copy(&checkpoint, partial)?;
        append_ranges(partial, id, size, async |range: String| {
            send_request(conn, 3, &range).await
        })
        .await?;
        ensure!(
            conn.paths()
                .iter()
                .any(|path| path.is_selected() && path.is_relay()),
            "expected resumed relay path"
        );
        publish_report(partial, directory, &report.artifact)?;
        fs::remove_file(checkpoint)?;
        println!("resumed_offset={prefix} resumed_bytes={}", size - prefix);
        println!("verified_bytes={size} sha256={}", report.artifact.sha256);
        return Ok(());
    }
    append_ranges(partial, id, prefix, async |range: String| {
        send_request(conn, 3, &range).await
    })
    .await?;
    ensure!(
        conn.paths()
            .iter()
            .any(|path| path.is_selected() && path.is_relay()),
        "expected relay path"
    );
    if mode == "checkpoint-report" {
        ensure!(prefix < size, "report does not require a checkpoint");
        // Android shell storage can deny hard links. Reserve the checkpoint name
        // exclusively and acknowledge it only after the complete prefix is synced.
        let mut saved = fs::File::create_new(&checkpoint)?;
        let persisted = (|| -> Result<()> {
            let copied = std::io::copy(&mut fs::File::open(partial)?, &mut saved)?;
            ensure!(copied == prefix, "incomplete report checkpoint");
            saved.sync_all()?;
            Ok(())
        })();
        drop(saved);
        if let Err(error) = persisted {
            fs::remove_file(&checkpoint)?;
            return Err(error);
        }
        drop(staging);
        #[cfg(unix)]
        fs::File::open(directory)?.sync_all()?;
        println!("checkpoint_bytes={prefix}");
        if env::var_os("ROVEWIRE_HOLD_REPORT_CHECKPOINT").is_some() {
            // Keep the connection and receiver lock live for the process-loss fixture.
            std::future::pending::<()>().await;
        }
        return Ok(());
    }
    if prefix < size {
        conn.close(0u8.into(), b"resume from checkpoint");
        let resumed = endpoint.connect(destination, PAIRED_ALPN).await?;
        ensure!(
            offer_feature(&resumed, FEATURE).await? == serde_json::json!(["accepted", [FEATURE]])
        );
        let current_receipt = send_request(&resumed, 1, id).await?;
        let current_record = send_request(&resumed, 10, id).await?;
        validate_task_record(&current_record, id, &current_receipt)?;
        verify_report_binding(&report, &current_record, id, &current_receipt)?;
        verify_resumed_manifest(&report, &send_request(&resumed, 2, id).await?)?;
        ensure!(
            fs::metadata(partial)?.len() == prefix,
            "unexpected checkpoint length"
        );
        append_ranges(partial, id, size, async |range: String| {
            send_request(&resumed, 3, &range).await
        })
        .await?;
        ensure!(
            resumed
                .paths()
                .iter()
                .any(|path| path.is_selected() && path.is_relay()),
            "expected resumed relay path"
        );
        resumed.close(0u8.into(), b"report received");
        println!("resumed_offset={prefix} resumed_bytes={}", size - prefix);
    }
    publish_report(partial, directory, &report.artifact)?;
    println!("verified_bytes={size} sha256={}", report.artifact.sha256);
    Ok(())
}

// The fixture controller supplies the same ephemeral 32-byte key to each process.
async fn requester_step(
    route: RecoveryRoute,
    peer: EndpointId,
    id: &str,
    mode: &str,
    checkpoint: Option<i64>,
    report_dir: Option<&Path>,
) -> Result<()> {
    use std::io::Read;
    let mut key = [0; 32];
    std::io::stdin().read_exact(&mut key)?;
    let endpoint = route
        .endpoint(SecretKey::from_bytes(&key), PAIRED_ALPN, false)
        .await?;
    println!("id={}", endpoint.id());
    if matches!(route, RecoveryRoute::Relay(_)) {
        wait_online(&endpoint).await;
    }
    let destination = route.destination(peer);
    // Negotiation has no observable effect on the worker, so it retries as a unit.
    let admitted = {
        let started = Instant::now();
        let mut attempt = 0;
        loop {
            let step = async {
                let conn = tokio::time::timeout(
                    DIAL_BUDGET,
                    endpoint.connect(destination.clone(), PAIRED_ALPN),
                )
                .await
                .context("peer dial timed out")??;
                if checkpoint.is_some() && env::var_os("ROVEWIRE_TRACE_LOOKUP_CONNECT").is_some() {
                    println!("lookup_connected");
                }
                let response = offer_feature(&conn, FEATURE).await;
                if let Some(iroh::endpoint::ConnectionError::ApplicationClosed(close)) =
                    conn.close_reason()
                    && close.error_code == 1u8.into()
                    && close.reason.as_ref() == b"peer not paired"
                {
                    return Ok(None);
                }
                ensure!(
                    response? == serde_json::json!(["accepted", [FEATURE]]),
                    "request negotiation failed"
                );
                Ok::<_, anyhow::Error>(Some(conn))
            };
            match step.await {
                Ok(Some(conn)) => break (conn, started.elapsed()),
                Ok(None) => anyhow::bail!("peer not paired"),
                Err(error) => {
                    attempt += 1;
                    ensure!(
                        started.elapsed() < TRANSPORT_BUDGET,
                        "requester negotiation failed after {attempt} attempts: {error}"
                    );
                    eprintln!("requester negotiation retry {attempt}: {error}");
                    tokio::time::sleep(retry_delay(attempt)).await;
                }
            }
        }
    };
    let (conn, negotiated) = admitted;
    // Timings go to standard error so the receipt contract on standard output stays fixed.
    eprintln!("negotiated_us={}", negotiated.as_micros());
    if mode == "race-stop" {
        cancellation::observe(&conn, id).await?;
        conn.close(0u8.into(), b"stop verified");
    } else if mode == "submit-peer" {
        let started = Instant::now();
        ensure!(request(&conn, id).await.is_err(), "expected lost reply");
        eprintln!("submit_us={}", started.elapsed().as_micros());
        println!("submission_reply_lost=true");
    } else if mode == "submit-conflict" {
        // A deadline changes the submission fingerprint, so the recorded acceptance
        // must answer with a conflict instead of starting a second attempt.
        let deadline = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_secs() as i64
            + 120;
        let frame = serde_json::to_string(&(id, deadline))?;
        let reply = send_request(&conn, 6, &frame).await?;
        println!("submission_reply={reply}");
        ensure!(reply == "conflict", "conflicting retry was not refused");
    } else {
        let started = Instant::now();
        let receipt = send_request(&conn, 1, id).await?;
        validate_lookup_receipt(&receipt, checkpoint)?;
        eprintln!("lookup_us={}", started.elapsed().as_micros());
        println!("receipt={receipt}");
        if mode == "lookup-task-record" || report_dir.is_some() {
            let record = send_request(&conn, 10, id).await?;
            validate_task_record(&record, id, &receipt)?;
            if let Some(dir) = report_dir
                && let Err(error) = receive_peer_report(
                    &endpoint,
                    destination,
                    &conn,
                    id,
                    (&receipt, &record),
                    dir,
                    mode,
                )
                .await
            {
                conn.close(1u8.into(), b"report transfer failed");
                endpoint.close().await;
                return Err(error);
            }
            println!("record={record}");
        }
        if let Some(cursor) = checkpoint {
            let terminal = parse_exit_receipt(&receipt).ok();
            let uncertain = matches!(
                LookupReceipt::decode(&receipt)?,
                LookupReceipt::Task {
                    outcome: TaskOutcome::OutcomeUnknown,
                    ..
                }
            ) && mode == "lookup-attempt-events";
            let from = if terminal.is_some() || uncertain {
                0
            } else {
                cursor
            };
            let query = serde_json::to_string(&(id, from))?;
            let events = send_request(&conn, 4, &query).await?;
            if let Some((task, code)) = terminal {
                let history: Vec<serde_json::Value> = serde_json::from_str(&events)?;
                let suffix = terminal_event_suffix(&history, cursor, task, code)?;
                if mode == "lookup-attempt-events" {
                    let attempt = history[0]["attempt"]
                        .as_str()
                        .context("missing attempt identity")?;
                    println!("attempt={attempt}");
                }
                println!("events={}", serde_json::to_string(suffix)?);
            } else if uncertain {
                let record = send_request(&conn, 10, id).await?;
                let record: serde_json::Value = serde_json::from_str(&record)?;
                validate_bound_record(&record, id, &receipt)?;
                let task = record["task"].as_str().context("missing task identity")?;
                let attempt = record["attempt"]
                    .as_str()
                    .context("missing attempt identity")?;
                let history: Vec<serde_json::Value> = serde_json::from_str(&events)?;
                let suffix = rovewire_protocol::events::uncertain_event_suffix(
                    &history, cursor, task, attempt,
                )?;
                println!("attempt={attempt}");
                println!("events={}", serde_json::to_string(suffix)?);
            } else {
                ensure!(
                    mode != "lookup-attempt-events",
                    "attempt lookup requires a terminal receipt"
                );
                println!("events={events}");
            }
        }
        conn.close(0u8.into(), b"receipt received");
    }
    endpoint.close().await;
    Ok(())
}

// The controller supplies the same disposable endpoint keys to both process lifetimes.
async fn restarted_cancellation(
    url: RelayUrl,
    dir: &Path,
    deadline: i64,
    cancel: bool,
) -> Result<()> {
    use std::io::Read;
    let mut keys = [[0; 32]; 2];
    for key in &mut keys {
        std::io::stdin().read_exact(key)?;
    }
    let endpoint = |key| {
        Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(key))
            .clear_ip_transports()
            .relay_mode(RelayMode::Custom(url.clone().into()))
            .alpns(vec![ALPN.to_vec()])
    };
    let requester = endpoint(&keys[0]).bind().await?;
    let worker_node = endpoint(&keys[1]).bind().await?;
    if cancel {
        worker(dir, "init", requester.id(), &[])?;
        worker(dir, "grant", requester.id(), &[])?;
    }
    tokio::join!(requester.online(), worker_node.online());
    let (client, server) = connect(&requester, &worker_node).await?;
    let payload = serde_json::to_string(&("restart-test", deadline))?;
    let tag = if cancel { 7 } else { 6 };
    let (response, ()) =
        tokio::try_join!(send_request(&client, tag, &payload), dispatch(&server, dir))?;
    ensure!(
        response == "cancelled_before_acceptance",
        "unexpected cancellation response"
    );
    ensure!(!dir.join("starts").try_exists()?, "cancelled task started");
    println!(
        "requester={} worker={} response={response}",
        requester.id(),
        worker_node.id()
    );
    tokio::join!(requester.close(), worker_node.close());
    Ok(())
}

// The public listener submits work to its authenticated dialer.
async fn direct_contention(
    address: std::net::SocketAddrV4,
    workspace: Option<&Path>,
) -> Result<()> {
    let mut builder = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .alpns(vec![PAIRED_ALPN.to_vec()]);
    if workspace.is_none() {
        builder = builder.clear_ip_transports().bind_addr(address)?;
    }
    let endpoint = builder.bind().await?;
    println!("id={}", endpoint.id());
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    let peer: EndpointId = line.trim().parse()?;
    if let Some(dir) = workspace {
        ensure!(
            fs::read_dir(dir)?.next().is_none(),
            "workspace must be empty"
        );
        worker(dir, "init", peer, &[])?;
        worker(dir, "grant", peer, &[])?;
        let destination = EndpointAddr::new(peer).with_ip_addr(address.into());
        let conn = endpoint.connect(destination.clone(), PAIRED_ALPN).await?;
        ensure!(
            admit_connection(&conn).await?,
            "expected feature negotiation"
        );
        tokio::try_join!(dispatch(&conn, dir), dispatch(&conn, dir))?;
        let retry = handle(&conn, dir, ReplyDelivery::Send).await?;
        conn.closed().await;
        let resumed = endpoint.connect(destination, PAIRED_ALPN).await?;
        ensure!(
            admit_connection(&resumed).await?,
            "expected recovery negotiation"
        );
        let lookup = handle(&resumed, dir, ReplyDelivery::Send).await?;
        ensure!(
            lookup == retry,
            "read-only lookup returned a different receipt"
        );
        let starts = fs::read_to_string(dir.join("starts"))?;
        let expected = std::env::var("ROVEWIRE_EXPECT_EXIT")
            .ok()
            .map(|v| v.parse::<i32>())
            .transpose()?
            .unwrap_or(0);
        ensure!(
            starts.lines().count() == 1 && retry == format!("{} {expected}", starts.trim()),
            "retry did not match the sole recorded start"
        );
        resumed.closed().await;
        println!("starts=1 exit={expected}");
    } else {
        let accept_worker = || async {
            let conn = endpoint.accept().await.context("endpoint closed")?.await?;
            ensure!(conn.remote_id() == peer, "unexpected worker");
            ensure!(
                offer_feature(&conn, FEATURE).await? == serde_json::json!(["accepted", [FEATURE]])
            );
            Ok::<_, anyhow::Error>(conn)
        };
        let conn = accept_worker().await?;
        let first_id = "00000000000000000000000000000001";
        let second_id = "00000000000000000000000000000002";
        let (a, b) = tokio::try_join!(request(&conn, first_id), request(&conn, second_id))?;
        let (winner, receipt) = match (a.as_str(), b.as_str()) {
            ("denied", receipt) => (second_id, receipt),
            (receipt, "denied") => (first_id, receipt),
            _ => anyhow::bail!("expected one denied request"),
        };
        let expected = std::env::var("ROVEWIRE_EXPECT_EXIT")
            .ok()
            .map(|v| v.parse::<i32>())
            .transpose()?
            .unwrap_or(0);
        ensure!(
            parse_exit_receipt(receipt)?.1 == expected,
            "unexpected fixture exit code"
        );
        ensure!(
            request(&conn, winner).await? == receipt,
            "winner receipt changed"
        );
        ensure!(
            conn.paths()
                .iter()
                .any(|path| path.is_selected() && !path.is_relay())
        );
        conn.close(0u8.into(), b"reopen for lookup");
        let resumed = accept_worker().await?;
        ensure!(
            send_request(&resumed, 1, winner).await? == receipt,
            "lookup receipt changed"
        );
        println!("route=direct denied=1 receipt_matched=true lookup_matched=true reconnected=true");
        resumed.close(0u8.into(), b"verified");
    }
    endpoint.close().await;
    Ok(())
}

const BENCHMARK_SAMPLES: usize = 11;
const AUTHORITY_RETRY_DELAYS_MS: [u64; 3] = [250, 500, 1000];

async fn submit_waiting_for_authority(conn: &Connection, id: &str) -> Result<(String, usize)> {
    let mut reply = request(conn, id).await?;
    let mut retries = 0;
    for delay in AUTHORITY_RETRY_DELAYS_MS {
        if reply != "awaiting_authority" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(delay)).await;
        retries += 1;
        reply = request(conn, id).await?;
    }
    Ok((reply, retries))
}

// Each workspace has an independent single-use grant, provisioned before timing.
async fn benchmark_tasks(route: &str, directory: Option<&Path>) -> Result<()> {
    let serving = directory.is_some();
    let mut builder = Endpoint::builder(presets::Minimal).alpns(vec![PAIRED_ALPN.to_vec()]);
    let address = if let Ok(address) = route.parse::<std::net::SocketAddrV4>() {
        builder = builder.relay_mode(RelayMode::Disabled);
        if serving {
            builder = builder.clear_ip_transports().bind_addr(address)?;
        }
        Some(address)
    } else {
        let relay: RelayUrl = route.parse()?;
        builder = builder
            .clear_ip_transports()
            .relay_mode(RelayMode::Custom(relay.into()));
        None
    };
    let endpoint = builder.bind().await?;
    println!("id={}", endpoint.id());
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    let peer: EndpointId = line.trim().parse()?;
    if address.is_none() {
        endpoint.online().await;
    }
    if let Some(directory) = directory {
        let mut workspaces = Vec::new();
        for index in 0..BENCHMARK_SAMPLES {
            let path = directory.join(index.to_string());
            fs::create_dir(&path)?;
            worker(&path, "init", peer, &[])?;
            worker(&path, "grant", peer, &[])?;
            workspaces.push(path);
        }
        let conn = endpoint.accept().await.context("endpoint closed")?.await?;
        ensure!(
            conn.remote_id() == peer && admit_connection(&conn).await?,
            "unexpected requester or feature"
        );
        for path in workspaces {
            let mut receipt = handle(&conn, &path, ReplyDelivery::Send).await?;
            for _ in AUTHORITY_RETRY_DELAYS_MS {
                if receipt != "awaiting_authority" {
                    break;
                }
                ensure!(
                    !path.join("starts").exists(),
                    "pending authorization started a child"
                );
                receipt = handle(&conn, &path, ReplyDelivery::Send).await?;
            }
            if receipt == "awaiting_authority" {
                ensure!(
                    !path.join("starts").exists(),
                    "pending authorization started a child"
                );
                conn.closed().await;
                anyhow::bail!("benchmark incomplete: request still awaiting authority");
            }
            let starts = fs::read_to_string(path.join("starts"))?;
            ensure!(
                starts.lines().count() == 1 && receipt == format!("{} 0", starts.trim()),
                "worker receipt mismatch"
            );
        }
        conn.closed().await;
    } else {
        let destination = match address {
            Some(ip) => EndpointAddr::new(peer).with_ip_addr(ip.into()),
            None => EndpointAddr::new(peer).with_relay_url(route.parse()?),
        };
        let conn = endpoint.connect(destination, PAIRED_ALPN).await?;
        ensure!(offer_feature(&conn, FEATURE).await? == serde_json::json!(["accepted", [FEATURE]]));
        let mut seen = std::collections::HashSet::new();
        for index in 0..BENCHMARK_SAMPLES {
            let id = format!("{index:032x}");
            let start = std::time::Instant::now();
            let (receipt, retries) = submit_waiting_for_authority(&conn, &id).await?;
            let elapsed = start.elapsed();
            if receipt == "awaiting_authority" {
                println!("request_id={id} state=awaiting_authority retries={retries}");
                conn.close(0u8.into(), b"authority retry limit reached");
                endpoint.close().await;
                anyhow::bail!("benchmark incomplete: authority retry limit reached");
            }
            ensure!(
                parse_exit_receipt(&receipt)?.1 == 0,
                "expected a successful task"
            );
            ensure!(seen.insert(receipt), "duplicate task receipt");
            ensure!(
                conn.paths()
                    .iter()
                    .any(|p| p.is_selected() && p.is_relay() == address.is_none()),
                "unexpected route"
            );
            println!(
                "sample={index} elapsed_us={} authority_retries={retries}",
                elapsed.as_micros()
            );
        }
        conn.close(0u8.into(), b"verified");
    }
    endpoint.close().await;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [mode, address, directory] if mode == "rotation-worker" => {
            return tokio::time::timeout(
                Duration::from_secs(90),
                rotation::serve(address.parse()?, Path::new(directory)),
            )
            .await?;
        }
        [mode, address, peer, id] if mode == "rotation-requester" => {
            ensure!(
                valid_request_id(id),
                "expected a 128-bit hexadecimal request ID"
            );
            return tokio::time::timeout(
                Duration::from_secs(90),
                rotation::verify(address.parse()?, peer.parse()?, id),
            )
            .await?;
        }
        [mode, route, rest @ ..] if mode == "benchmark-tasks" => {
            let directory = match rest {
                [] => None,
                [dir] => Some(Path::new(dir)),
                _ => anyhow::bail!("usage: benchmark-tasks ROUTE [EMPTY_WORKER_DIRECTORY]"),
            };
            return tokio::time::timeout(
                Duration::from_secs(90),
                benchmark_tasks(route, directory),
            )
            .await?;
        }

        [mode, url, dir] if mode == "verify-failed-report" => {
            return tokio::time::timeout(
                Duration::from_secs(60),
                verify_failed_report(url.parse()?, Path::new(dir)),
            )
            .await?;
        }
        [mode, address, rest @ ..] if mode == "direct-contention" => {
            let workspace = match rest {
                [] => None,
                [dir] => Some(Path::new(dir)),
                _ => anyhow::bail!("usage: direct-contention IPv4:PORT [EMPTY_WORKER_DIRECTORY]"),
            };
            return tokio::time::timeout(
                Duration::from_secs(60),
                direct_contention(address.parse()?, workspace),
            )
            .await?;
        }

        [mode, url, dir, deadline]
            if matches!(
                mode.as_str(),
                "cancel-before-restart" | "submit-after-restart"
            ) =>
        {
            return tokio::time::timeout(
                Duration::from_secs(60),
                restarted_cancellation(
                    url.parse()?,
                    Path::new(dir),
                    deadline.parse()?,
                    mode == "cancel-before-restart",
                ),
            )
            .await?;
        }
        [mode, url, peer, id, dir]
            if matches!(
                mode.as_str(),
                "fetch-report" | "checkpoint-report" | "resume-report"
            ) =>
        {
            ensure!(valid_request_id(id), "invalid request ID");
            return tokio::time::timeout(
                Duration::from_secs(300),
                requester_step(
                    url.parse()?,
                    peer.parse()?,
                    id,
                    mode,
                    None,
                    Some(Path::new(dir)),
                ),
            )
            .await?;
        }
        [mode, dir, order] if mode == "serve-stop-race" => {
            return tokio::time::timeout(
                Duration::from_secs(60),
                cancellation::serve(Path::new(dir), order),
            )
            .await?;
        }
        [mode, url, peer, id, tail @ ..]
            if matches!(
                mode.as_str(),
                "submit-peer"
                    | "submit-conflict"
                    | "race-stop"
                    | "lookup-peer"
                    | "lookup-task-record"
                    | "lookup-events"
                    | "lookup-attempt-events"
            ) =>
        {
            let checkpoint = match (mode.as_str(), tail) {
                ("lookup-events" | "lookup-attempt-events", [value]) => {
                    let cursor: i64 = value.parse()?;
                    ensure!(cursor >= 0, "negative event cursor");
                    Some(cursor)
                }
                (
                    "submit-peer" | "submit-conflict" | "race-stop" | "lookup-peer"
                    | "lookup-task-record",
                    [],
                ) => None,
                _ => anyhow::bail!("unexpected lookup arguments"),
            };
            ensure!(
                valid_request_id(id),
                "expected a 128-bit lowercase hexadecimal request ID"
            );
            return tokio::time::timeout(
                Duration::from_secs(60),
                requester_step(url.parse()?, peer.parse()?, id, mode, checkpoint, None),
            )
            .await?;
        }
        [mode, url, dir, count] if mode == "serve-concurrent" => {
            return tokio::time::timeout(
                Duration::from_secs(180),
                concurrent_service(url.parse()?, Path::new(dir), count.parse()?),
            )
            .await?;
        }
        [mode, url, peer, id] if mode == "race-revocation" => {
            ensure!(valid_request_id(id), "invalid request ID");
            return tokio::time::timeout(
                Duration::from_secs(120),
                race_revocation(url.parse()?, peer.parse()?, id),
            )
            .await?;
        }
        [mode, url, peer, id] if mode == "submit-retry" => {
            ensure!(
                valid_request_id(id),
                "expected a 128-bit lowercase hexadecimal request ID"
            );
            return tokio::time::timeout(
                Duration::from_secs(120),
                submit_retry(url.parse()?, peer.parse()?, id),
            )
            .await?;
        }
        [mode, url, dir]
            if matches!(
                mode.as_str(),
                "observe-live" | "stop-live" | "stop-multiplexed" | "stop-under-load"
            ) =>
        {
            return tokio::time::timeout(
                Duration::from_secs(60),
                live_observation(url.parse()?, Path::new(dir), mode),
            )
            .await?;
        }
        [mode, url, ids @ ..] if matches!(mode.as_str(), "query-peer" | "resume-events") => {
            let request_id = match ids {
                [] => "paired-recovery",
                [id] if valid_request_id(id) => id,
                _ => anyhow::bail!("expected one 128-bit lowercase hexadecimal request ID"),
            };
            return tokio::time::timeout(
                Duration::from_secs(60),
                paired_exchange(
                    url.parse()?,
                    PairedRole::Requester {
                        request_id,
                        replay: mode == "resume-events",
                    },
                    SecretKey::generate(),
                ),
            )
            .await?;
        }
        [mode, url, dir] if mode == "serve-stream" => {
            return tokio::time::timeout(
                Duration::from_secs(120),
                stream_service(url.parse()?, Path::new(dir)),
            )
            .await?;
        }
        [mode, url, peer, id, marker] if mode == "stream-events" => {
            ensure!(
                valid_request_id(id),
                "expected a 128-bit lowercase hexadecimal request ID"
            );
            return tokio::time::timeout(
                Duration::from_secs(180),
                stream_client(url.parse()?, peer.parse()?, id, Path::new(marker)),
            )
            .await?;
        }
        [mode, url, dir]
            if matches!(mode.as_str(), "serve-keyed-record" | "recover-keyed-record") =>
        {
            use std::io::Read;
            let mut key = [0; 32];
            std::io::stdin().read_exact(&mut key)?;
            let directory = Path::new(dir);
            let role = if mode == "recover-keyed-record" {
                PairedRole::RecoverRecord { directory }
            } else {
                PairedRole::Worker {
                    directory,
                    followup: Followup::Query,
                }
            };
            return tokio::time::timeout(
                Duration::from_secs(60),
                paired_exchange(url.parse()?, role, SecretKey::from_bytes(&key)),
            )
            .await?;
        }
        [mode, url, dir]
            if matches!(
                mode.as_str(),
                "serve-peer"
                    | "serve-events"
                    | "serve-record"
                    | "serve-replay"
                    | "serve-report"
                    | "serve-corrupt-report"
                    | "serve-restart"
            ) =>
        {
            let followup = match mode.as_str() {
                "serve-peer" => Followup::None,
                "serve-events" => Followup::Events,
                "serve-replay" => Followup::Replay,
                "serve-report" => Followup::Report,
                "serve-corrupt-report" => Followup::CorruptReport,
                _ => Followup::Query,
            };
            return tokio::time::timeout(
                Duration::from_secs(
                    if matches!(
                        mode.as_str(),
                        "serve-report" | "serve-corrupt-report" | "serve-restart"
                    ) {
                        300
                    } else {
                        60
                    },
                ),
                paired_exchange(
                    url.parse()?,
                    if mode == "serve-restart" {
                        PairedRole::RestartWorker {
                            directory: Path::new(dir),
                        }
                    } else {
                        PairedRole::Worker {
                            directory: Path::new(dir),
                            followup,
                        }
                    },
                    SecretKey::generate(),
                ),
            )
            .await?;
        }
        _ => {}
    }
    ensure!(
        args.len() == 2,
        "usage: relayed_grants RELAY_URL EMPTY_DIRECTORY"
    );
    let dir = PathBuf::from(&args[1]);
    ensure!(
        fs::read_dir(&dir)?.next().is_none(),
        "workspace must be empty"
    );
    tokio::time::timeout(Duration::from_secs(180), run(args[0].parse()?, dir)).await?
}

#[cfg(test)]
mod tests {
    #[test]
    fn python_receiver_observes_rust_transfer_lock() -> anyhow::Result<()> {
        let directory = std::env::temp_dir().join(format!(
            "rove-lock-{}",
            iroh::SecretKey::generate().public()
        ));
        std::fs::create_dir(&directory)?;
        let probe = |expected: &str| -> anyhow::Result<()> {
            let output =
                std::process::Command::new(if cfg!(windows) { "python" } else { "python3" })
                    .current_dir(
                        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../artifacts"),
                    )
                    .args([
                        "-B",
                        "-c",
                        r#"
import sys
from pathlib import Path
from test_resume import Manifest, Receiver

receiver = Receiver(Path(sys.argv[1]), Manifest(0, "0" * 64))
try:
    with receiver.exclusive_access():
        outcome = "acquired"
except BlockingIOError:
    outcome = "busy"
assert outcome == sys.argv[2], outcome
"#,
                    ])
                    .arg(&directory)
                    .arg(expected)
                    .output()?;
            anyhow::ensure!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            Ok(())
        };
        let owner = super::lock_report_receiver(&directory)?;
        probe("busy")?;
        drop(owner);
        probe("acquired")?;
        std::fs::remove_dir_all(directory)?;
        Ok(())
    }

    #[test]
    fn retry_preserves_preexisting_partials() -> anyhow::Result<()> {
        let directory = std::env::temp_dir().join(format!(
            "rove-retry-{}",
            iroh::SecretKey::generate().public()
        ));
        std::fs::create_dir(&directory)?;
        let legacy = directory.join("received-report.partial");
        let abandoned = directory.join("received-report-0.partial");
        for path in [&legacy, &abandoned] {
            std::fs::write(path, b"existing")?;
        }
        for _ in 0..2 {
            let staging = super::ReportStagingFile::create(&directory)?;
            let path = staging.0.clone();
            std::fs::write(&path, b"unverified")?;
            drop(staging);
            assert!(!path.exists());
        }
        for path in [&legacy, &abandoned] {
            assert_eq!(std::fs::read(path)?, b"existing");
        }
        std::fs::remove_dir_all(directory)?;
        Ok(())
    }

    #[test]
    fn corrupted_download_preserves_published_report() -> anyhow::Result<()> {
        use super::publish_report;
        use sha2::{Digest, Sha256};
        use std::fs;

        let directory = std::env::temp_dir().join(format!(
            "rove-report-{}",
            iroh::SecretKey::generate().public()
        ));
        fs::create_dir(&directory)?;
        let partial = directory.join("download.partial");
        let original = b"verified";
        let artifact = serde_json::from_value(serde_json::json!({
            "name": "report.json",
            "size": original.len(),
            "sha256": data_encoding::HEXLOWER.encode(&Sha256::digest(original))
        }))?;
        fs::write(&partial, original)?;
        publish_report(&partial, &directory, &artifact)?;
        fs::write(&partial, b"verifieX")?;
        let error = publish_report(&partial, &directory, &artifact).unwrap_err();
        assert_eq!(error.to_string(), "report integrity mismatch");
        assert!(!partial.exists());
        assert_eq!(fs::read(directory.join(&artifact.sha256))?, original);
        fs::remove_dir_all(directory)?;
        Ok(())
    }

    #[tokio::test]
    async fn direct_grant_competition_starts_one_child() -> anyhow::Result<()> {
        use super::*;
        let directory =
            env::temp_dir().join(format!("rove-grant-{}", SecretKey::generate().public()));
        fs::create_dir(&directory)?;
        let result = tokio::time::timeout(Duration::from_secs(30), async {
            let endpoint = || {
                Endpoint::builder(presets::Minimal)
                    .relay_mode(RelayMode::Disabled)
                    .alpns(vec![ALPN.to_vec()])
                    .bind()
            };
            let (a, b) = tokio::try_join!(endpoint(), endpoint())?;
            worker(&directory, "init", a.id(), &[])?;
            worker(&directory, "grant", a.id(), &[])?;
            let (client, server) = connect(&a, &b).await?;
            let (winner, receipt) = compete_for_grant(&client, &server, &directory).await?;
            let (retry, ()) =
                tokio::try_join!(request(&client, winner), dispatch(&server, &directory))?;
            ensure!(
                parse_exit_receipt(&retry)?.1 == 0,
                "winner did not exit successfully"
            );
            ensure!(retry == receipt);
            let starts = fs::read_to_string(directory.join("starts"))?;
            ensure!(starts.lines().count() == 1 && receipt == format!("{} 0", starts.trim()));
            ensure!(
                client
                    .paths()
                    .iter()
                    .any(|path| path.is_selected() && !path.is_relay())
            );
            tokio::join!(a.close(), b.close());
            Ok::<_, anyhow::Error>(())
        })
        .await;
        fs::remove_dir_all(directory)?;
        result?
    }

    use super::{advance_replay, event_query_args, operation_name};

    #[test]
    fn report_resume_requires_the_same_manifest() -> anyhow::Result<()> {
        use serde_json::json;

        let original = json!({
            "task": "task-a", "attempt": "attempt-a", "exit_code": 0,
            "artifact": {"name": "report.json", "size": 128, "sha256": "ab".repeat(32)}
        });
        let wire = serde_json::to_string_pretty(&original)?;
        let decoded = rovewire_protocol::report::ReportManifest::decode(&wire)?;
        super::verify_resumed_manifest(&decoded, &wire)?;
        for (pointer, value) in [
            ("/task", json!("task-b")),
            ("/attempt", json!("attempt-b")),
            ("/exit_code", json!(17)),
            ("/artifact/name", json!("other.json")),
            ("/artifact/size", json!(129)),
            ("/artifact/sha256", json!("cd".repeat(32))),
        ] {
            let mut changed = original.clone();
            *changed.pointer_mut(pointer).unwrap() = value;
            assert!(super::verify_resumed_manifest(&decoded, &changed.to_string()).is_err());
        }
        assert!(super::verify_resumed_manifest(&decoded, "not_found").is_err());
        Ok(())
    }

    #[test]
    fn report_attempt_requires_distinct_canonical_ids_and_the_expected_task() {
        let task = "f7d1fac3-7e81-41fd-afeb-b47daf02639e";
        let attempt = "2f70c384-0805-4435-b610-d157159f77bb";
        assert_eq!(super::report_attempt(task, attempt, task).unwrap(), attempt);
        assert!(super::report_attempt(task, attempt, attempt).is_err());
        for invalid in [task, &attempt.to_uppercase(), ""] {
            assert!(super::report_attempt(task, invalid, task).is_err());
        }
        assert!(super::report_attempt("short", attempt, "short").is_err());
    }

    #[test]
    fn report_size_rejects_invalid_lengths_before_receiving_ranges() {
        use super::{MAX_FIXTURE_REPORT_BYTES, report_size};

        for size in [1, MAX_FIXTURE_REPORT_BYTES] {
            assert_eq!(report_size(size).unwrap(), size);
        }
        for invalid in [0, MAX_FIXTURE_REPORT_BYTES + 1, u64::MAX] {
            assert!(report_size(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn unsupported_operations_are_rejected_before_dispatch() {
        for tag in [0u8, 1, 2, 3, 4, 6, 7, 10] {
            assert!(operation_name(tag).is_ok(), "tag {tag}");
        }
        assert_eq!(operation_name(9).unwrap(), "cancel-attempt");
        assert_eq!(operation_name(5).unwrap(), "receive-removal");
        assert_eq!(operation_name(8).unwrap(), "receive-decision");
        for tag in [11u8, 255] {
            assert!(operation_name(tag).is_err(), "tag {tag}");
        }
    }

    #[test]
    fn task_record_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../crates/protocol/fixtures/task-records-v1.json"
        ))
        .unwrap();
        let request = vectors["binding"]["requestId"].as_str().unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            let record = &case["record"];
            let payload = match record.as_str() {
                Some(sentinel) => sentinel.to_owned(),
                None => record.to_string(),
            };
            let receipt = case["receipt"].as_str().unwrap();
            let valid = super::validate_task_record(&payload, request, receipt).is_ok();
            assert_eq!(valid, case["valid"].as_bool().unwrap(), "{}", case["name"]);
        }
    }

    #[test]
    fn terminal_replay_contract_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../crates/protocol/fixtures/terminal-replay-v1.json"
        ))
        .unwrap();
        assert_eq!(vectors["version"], 1);
        for case in vectors["cases"].as_array().unwrap() {
            let (task, code) =
                super::parse_exit_receipt(case["receipt"].as_str().unwrap()).unwrap();
            assert_eq!(task, vectors["task"].as_str().unwrap());
            let events = case["events"].as_array().unwrap();
            assert_eq!(events[0]["attempt"], vectors["attempt"]);
            let result = super::terminal_event_suffix(events, 0, task, code);
            assert_eq!(
                result.is_ok(),
                case["valid"].as_bool().unwrap(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn terminal_checkpoint_requires_a_distinct_consistent_attempt() {
        let task = "00000000-0000-0000-0000-000000000001";
        let attempt = "00000000-0000-0000-0000-000000000002";
        let mut history: Vec<_> = ["accepted", "started", "exited"]
            .iter()
            .enumerate()
            .map(|(i, kind)| serde_json::json!({"cursor": i + 1, "attempt": attempt, "kind": kind}))
            .collect();
        assert_eq!(
            super::terminal_event_suffix(&history, 2, task, 0).unwrap(),
            &history[2..]
        );
        assert!(super::terminal_event_suffix(&history, 3, attempt, 0).is_err());
        history[1]["attempt"] = serde_json::json!(task);
        assert!(super::terminal_event_suffix(&history, 3, task, 0).is_err());
    }

    #[test]
    fn report_recovery_requires_the_original_submission_and_attempt() -> anyhow::Result<()> {
        let task = "00000000-0000-0000-0000-000000000001";
        let attempt = "00000000-0000-0000-0000-000000000002";
        let manifest = serde_json::json!({"task":task,"attempt":attempt,"exit_code":0,
            "artifact":{"name":"report.json","size":1,"sha256":"ab".repeat(32)}});
        let report = rovewire_protocol::report::ReportManifest::decode(&manifest.to_string())?;
        let valid = serde_json::json!({"version":1,"request":"r","task":task,"attempt":attempt,
            "exit_code":0,"state":"exited",
            "submission_digest":"6b4cd6c66f11841bb9cda412c1f7ac62d695bf910f7bad78338cd078caacd4f6"});
        let check = |record: &serde_json::Value| {
            super::verify_report_binding(&report, &record.to_string(), "r", &format!("{task} 0"))
        };
        check(&valid)?;
        let mut missing = valid.clone();
        missing.as_object_mut().unwrap().remove("submission_digest");
        assert!(check(&missing).is_err());
        for (key, value) in [
            ("submission_digest", "ff".repeat(32)),
            ("attempt", "00000000-0000-0000-0000-000000000003".to_owned()),
        ] {
            let mut changed = valid.clone();
            changed[key] = value.into();
            assert!(check(&changed).is_err());
        }
        Ok(())
    }

    #[test]
    fn recovered_task_record_agrees_with_the_lookup_outcome() {
        let task = "f7d1fac3-7e81-41fd-afeb-b47daf02639e";
        let mut record = serde_json::json!({"version":1, "request":"r", "task":task,
            "attempt":"2f70c384-0805-4435-b610-d157159f77bb", "state":"outcome_unknown",
            "submission_digest":"6b4cd6c66f11841bb9cda412c1f7ac62d695bf910f7bad78338cd078caacd4f6"});
        let accepts = |record: &serde_json::Value, outcome: &str| {
            super::validate_task_record(&record.to_string(), "r", &format!("{task} {outcome}"))
                .is_ok()
        };
        assert!(accepts(&record, "outcome_unknown"));
        let mut different_submission = record.clone();
        different_submission["submission_digest"] = "00".repeat(32).into();
        assert!(!accepts(&different_submission, "outcome_unknown"));
        assert!(!accepts(&record, "0"));
        record["exit_code"] = serde_json::Value::Null;
        assert!(!accepts(&record, "outcome_unknown"));
        record["exit_code"] = 17.into();
        record["state"] = "exited".into();
        assert!(accepts(&record, "17"));
        assert!(!accepts(&record, "0"));
        record["attempt"] = serde_json::Value::Null;
        assert!(accepts(&record, "17"));
        record["attempt"] = task.into();
        assert!(!accepts(&record, "17"));
    }

    #[test]
    fn lookup_matches_shared_receipt_vectors() {
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!("../../authorization/lookup-receipts-v1.json"))
                .unwrap();
        for receipt in vectors["receipts"].as_object().unwrap().values() {
            super::validate_lookup_receipt(receipt.as_str().unwrap(), None).unwrap();
        }
        super::validate_lookup_receipt("not_found", None).unwrap();
        for cursor in [0, 1, 3] {
            assert!(super::validate_lookup_receipt("not_found", Some(cursor)).is_err());
        }
        for receipt in vectors["invalidReceipts"].as_array().unwrap() {
            assert!(
                super::validate_lookup_receipt(receipt.as_str().unwrap(), None).is_err(),
                "{receipt}"
            );
        }
    }

    #[test]
    fn successful_receipts_require_a_canonical_task_id() {
        let task = "f7d1fac3-7e81-41fd-afeb-b47daf02639e";
        assert_eq!(
            super::parse_exit_receipt(&format!("{task} 0")).unwrap(),
            (task, 0)
        );
        for malformed in [
            " 0".to_owned(),
            "not_found 0".to_owned(),
            format!("{task} bogus 0"),
            format!("{task}\n{task} 0"),
            format!("{} 0", task.replace('-', "")),
            format!("{} 0", task.to_uppercase()),
        ] {
            assert!(
                super::parse_exit_receipt(&malformed).is_err(),
                "{malformed:?}"
            );
        }
    }

    #[test]
    fn rejects_extra_terminal_events_without_advancing_the_checkpoint() {
        let first = serde_json::json!({"attempt": "a", "kind": "exited", "cursor": 3});
        for second_cursor in [3, 4] {
            let second =
                serde_json::json!({"attempt": "a", "kind": "exited", "cursor": second_cursor});
            let mut cursor = 2;
            let mut received = 2;
            assert!(
                advance_replay(&[first.clone(), second], "a", &mut cursor, &mut received).is_err()
            );
            assert_eq!((cursor, received), (2, 2));
        }
    }

    #[test]
    fn replay_reaches_the_last_cursor_without_wrapping() {
        let events = [serde_json::json!({"attempt": "a", "kind": "exited", "cursor": i64::MAX})];
        let mut cursor = i64::MAX - 1;
        let mut received = 0;
        assert_eq!(
            advance_replay(&events, "a", &mut cursor, &mut received).unwrap(),
            1
        );
        assert_eq!(
            advance_replay(&[], "a", &mut cursor, &mut received).unwrap(),
            0
        );
        assert!(advance_replay(&events, "a", &mut cursor, &mut received).is_err());
        assert_eq!((cursor, received), (i64::MAX, 1));
    }

    #[test]
    fn event_cursors_preserve_the_worker_integer_range() {
        for cursor in [0, i64::from(u32::MAX) + 1, i64::MAX] {
            let frame = serde_json::to_vec(&("live", cursor)).unwrap();
            assert_eq!(
                event_query_args(&frame).unwrap(),
                ["live", &cursor.to_string()]
            );
        }
        for frame in [
            r#"["live",-1]"#,
            r#"["live",9223372036854775808]"#,
            r#"["live",1.5]"#,
        ] {
            assert!(event_query_args(frame.as_bytes()).is_err());
        }
    }
}
