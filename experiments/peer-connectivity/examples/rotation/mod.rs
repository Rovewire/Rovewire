use super::{
    FEATURE, PAIRED_ALPN, RecoveryRoute, admit_next, dispatch, offer_feature, parse_exit_receipt,
    request, send_request, validate_task_record, worker,
};
use anyhow::{Result, ensure};
use iroh::{EndpointId, SecretKey};
use std::{fs, net::SocketAddrV4, path::Path};

pub(super) async fn serve(address: SocketAddrV4, directory: &Path) -> Result<()> {
    ensure!(
        fs::read_dir(directory)?.next().is_none(),
        "expected empty workspace"
    );
    let endpoint = RecoveryRoute::Direct(address)
        .endpoint(SecretKey::generate(), PAIRED_ALPN, true)
        .await?;
    println!("worker={}", endpoint.id());
    let mut peers = String::new();
    std::io::stdin().read_line(&mut peers)?;
    let keys = peers
        .split_whitespace()
        .map(str::parse::<EndpointId>)
        .collect::<Result<Vec<_>, _>>()?;
    let [old, new] = keys.as_slice() else {
        anyhow::bail!("expected two endpoint IDs")
    };
    ensure!(old != new, "replacement must have a distinct key");
    worker(directory, "init", *old, &[])?;
    worker(directory, "grant", *old, &[])?;
    let original = admit_next(&endpoint, &[*old]).await?;
    dispatch(&original, directory).await?; // Submit.
    dispatch(&original, directory).await?; // Read the original task record.
    worker(directory, "rotate", *new, &[old.to_string()])?;
    dispatch(&original, directory).await?; // Recheck on the same authenticated connection.
    let replacement = admit_next(&endpoint, &[*new]).await?;
    dispatch(&replacement, directory).await?; // Lookup receipt.
    dispatch(&replacement, directory).await?; // Lookup record.
    replacement.closed().await;
    ensure!(
        fs::read_to_string(directory.join("starts"))?
            .lines()
            .count()
            == 1,
        "expected one start"
    );
    println!("starts=1");
    endpoint.close().await;
    Ok(())
}

pub(super) async fn verify(address: SocketAddrV4, peer: EndpointId, id: &str) -> Result<()> {
    let route = RecoveryRoute::Direct(address);
    let old = route
        .endpoint(SecretKey::generate(), PAIRED_ALPN, false)
        .await?;
    let new = route
        .endpoint(SecretKey::generate(), PAIRED_ALPN, false)
        .await?;
    println!("peers={} {}", old.id(), new.id());
    let original = old.connect(route.destination(peer), PAIRED_ALPN).await?;
    let accepted = serde_json::json!(["accepted", [FEATURE]]);
    ensure!(
        offer_feature(&original, FEATURE).await? == accepted,
        "initial negotiation failed"
    );
    let receipt = request(&original, id).await?;
    parse_exit_receipt(&receipt)?;
    let record = send_request(&original, 10, id).await?;
    validate_task_record(&record, id, &receipt)?;
    ensure!(
        send_request(&original, 10, id).await? == "denied",
        "retired connection read the record"
    );
    let replacement = new.connect(route.destination(peer), PAIRED_ALPN).await?;
    ensure!(
        offer_feature(&replacement, FEATURE).await? == accepted,
        "successor negotiation failed"
    );
    ensure!(
        send_request(&replacement, 1, id).await? == receipt,
        "receipt changed"
    );
    ensure!(
        send_request(&replacement, 10, id).await? == record,
        "record changed"
    );
    replacement.close(0u8.into(), b"verified");
    new.close().await;
    old.close().await;
    println!("retired_connection_denied=true successor_record_matched=true");
    Ok(())
}
