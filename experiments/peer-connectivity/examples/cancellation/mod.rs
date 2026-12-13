//! Coordinate two authenticated connections at the same running attempt.

use super::{
    Connection, EndpointId, PAIRED_ALPN, RecoveryRoute, ReplyDelivery, RequestFrame, SecretKey,
    SendStream, admit_next, deliver, dispatch_frame, event_request, parse_exit_receipt, read_frame,
    running_checkpoint, send_request, terminal_event_suffix, valid_request_id,
    validate_bound_record, worker,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{env, fs, io, net::SocketAddr, path::Path};

pub(super) async fn observe(conn: &Connection, id: &str) -> Result<()> {
    let initial = event_request(conn, id, 0).await?;
    let (attempt, cursor) = running_checkpoint(&initial)?;
    let target = serde_json::to_string(&(id, attempt))?;
    let ack = send_request(conn, 9, &target).await?;

    // A stop acknowledgement alone cannot establish that the child exited.
    let receipt = send_request(conn, 1, id).await?;
    let (task, code) = parse_exit_receipt(&receipt)?;
    ensure!(
        ack == "stop_requested" || ack == receipt,
        "unexpected stop reply"
    );
    let record: Value = serde_json::from_str(&send_request(conn, 10, id).await?)?;
    validate_bound_record(&record, id, &receipt)?;
    let history = event_request(conn, id, 0).await?;
    let suffix = terminal_event_suffix(&history, cursor, task, code)?;
    ensure!(
        record["attempt"] == attempt && history.starts_with(&initial) && suffix.len() == 1,
        "stop reply changed attempt history"
    );
    ensure!(
        send_request(conn, 9, &target).await? == receipt,
        "late stop changed the receipt"
    );
    println!(
        "{}",
        json!({"ack": ack, "receipt": receipt, "record": record, "events": history})
    );
    Ok(())
}

async fn answer(
    conn: &Connection,
    dir: &Path,
    frame: (RequestFrame, SendStream),
) -> Result<String> {
    let (request, send) = frame;
    let reply = dispatch_frame(dir, request, conn.remote_id()).await?;
    deliver(conn, send, &reply, ReplyDelivery::Send).await?;
    Ok(reply)
}

async fn pending_stop(
    conn: &Connection,
    dir: &Path,
    id: &str,
) -> Result<(RequestFrame, SendStream)> {
    let query = read_frame(conn).await?;
    ensure!(
        query.0.tag == 4 && query.0.args == [id, "0"],
        "expected initial event query"
    );
    let initial: Vec<Value> = serde_json::from_str(&answer(conn, dir, query).await?)?;
    let (attempt, _) = running_checkpoint(&initial)?;
    let stop = read_frame(conn).await?;
    ensure!(
        stop.0.tag == 9 && stop.0.args == [id, attempt],
        "wrong stop target"
    );
    Ok(stop)
}

async fn reconcile(conn: &Connection, dir: &Path) -> Result<()> {
    for tag in [1, 10, 4, 9] {
        let frame = read_frame(conn).await?;
        ensure!(frame.0.tag == tag, "unexpected recovery operation");
        answer(conn, dir, frame).await?;
    }
    conn.closed().await;
    Ok(())
}

pub(super) async fn serve(dir: &Path, order: &str) -> Result<()> {
    use io::Write;
    ensure!(
        matches!(order, "stop-first" | "exit-first"),
        "unknown stop order"
    );
    ensure!(
        fs::read_dir(dir)?.next().is_none(),
        "workspace must be empty"
    );
    ensure!(
        env::var("ROVEWIRE_WAIT_FOR_RELEASE").as_deref() == Ok("1"),
        "expected a held worker"
    );
    let route = RecoveryRoute::Direct("127.0.0.1:0".parse()?);
    let ep = route
        .endpoint(SecretKey::generate(), PAIRED_ALPN, true)
        .await?;
    let address = ep
        .bound_sockets()
        .into_iter()
        .find(SocketAddr::is_ipv4)
        .context("no IPv4 socket")?;
    println!("id={}", ep.id());
    println!("port={}", address.port());
    io::stdout().flush()?;

    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    let peer: EndpointId = line.trim().parse()?;
    worker(dir, "init", peer, &[])?;
    worker(dir, "grant", peer, &[])?;
    let submitter = admit_next(&ep, &[peer]).await?;
    let (request, send) = read_frame(&submitter).await?;
    ensure!(
        request.tag == 0 && valid_request_id(&request.args[0]),
        "expected submission"
    );
    let id = request.args[0].clone();
    let execution = dispatch_frame(dir, request, peer);
    tokio::pin!(execution);
    let collect = async {
        let left = admit_next(&ep, &[peer]).await?;
        let right = admit_next(&ep, &[peer]).await?;
        let (a, b) = tokio::try_join!(
            pending_stop(&left, dir, &id),
            pending_stop(&right, dir, &id)
        )?;
        ensure!(a.0.args == b.0.args, "clients targeted different attempts");
        Ok::<_, anyhow::Error>((left, right, a, b))
    };
    // Hold both complete frames at the worker before letting either change the journal.
    let (left, right, a, b) = tokio::select! {
        result = &mut execution => anyhow::bail!("worker exited before both stops: {}", result?),
        stops = collect => stops?,
    };
    let receipt = if order == "exit-first" {
        fs::write(dir.join(format!("{}.release", a.0.args[1])), [])?;
        let receipt = execution.await?;
        tokio::try_join!(answer(&left, dir, a), answer(&right, dir, b))?;
        receipt
    } else {
        tokio::try_join!(answer(&left, dir, a), answer(&right, dir, b), execution)?.2
    };
    deliver(&submitter, send, &receipt, ReplyDelivery::Disconnect).await?;
    tokio::try_join!(reconcile(&left, dir), reconcile(&right, dir))?;
    println!("receipt={receipt}");
    ep.close().await;
    Ok(())
}
