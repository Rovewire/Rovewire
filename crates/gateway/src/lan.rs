//! Private desktop transport. The owner decides which links to authorize.
//! No Gateway registry, host handlers or remote RPC dispatcher live here.

mod ipc;
mod link;
mod network;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::Duration;

use iroh::Endpoint;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinSet;
use tokio::time::timeout;

use ipc::{Command, Event};
use link::Link;
use network::{Network, Session};

const MAX_FRAME: usize = 24 * 1024 * 1024;
const MAX_LINKS: usize = 8;
const MAX_HANDSHAKES: usize = 4;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

pub async fn run() -> Result<(), ()> {
    let (key, addr) = ipc::init()?;
    let network = Network {
        loopback: addr.ip().is_loopback(),
    };
    let endpoint = network::bind(key, addr).await?;
    let sockets = endpoint.bound_sockets();
    let [SocketAddr::V4(bound)] = sockets.as_slice() else {
        return Err(());
    };
    let (events, drained) = ipc::events();
    publish(
        &events,
        Event::Ready {
            id: endpoint.id().to_string(),
            port: bound.port(),
        },
    )
    .await?;

    let result = serve(&endpoint, network, events).await;
    // Dropping serve cancels pending handshakes and all stream tasks. A lost
    // owner must not keep this child alive on either network or pipe shutdown.
    let _ = timeout(SHUTDOWN_TIMEOUT, endpoint.close()).await;
    if result.is_ok() {
        let _ = timeout(SHUTDOWN_TIMEOUT, drained).await;
    }
    result
}

// A stalled owner can fill the output queue before the command reader reaches
// EOF. Never leave the controller waiting indefinitely for a free slot.
async fn publish(events: &mpsc::Sender<Event>, event: Event) -> Result<(), ()> {
    events
        .send_timeout(event, SHUTDOWN_TIMEOUT)
        .await
        .map_err(|_| ())
}

async fn handshake(
    tag: Option<NonZeroU64>,
    connect: impl Future<Output = Option<Session>>,
) -> (Option<NonZeroU64>, Option<Session>) {
    (
        tag,
        timeout(HANDSHAKE_TIMEOUT, connect).await.ok().flatten(),
    )
}

async fn serve(
    endpoint: &Endpoint,
    network: Network,
    events: mpsc::Sender<Event>,
) -> Result<(), ()> {
    let mut commands = ipc::commands();
    let mut pending = JoinSet::new();
    let mut running = JoinSet::new();
    let mut qr_jobs = JoinSet::new();
    let mut links = HashMap::<u64, Link>::new();
    let mut next_link = 1u64;
    // Separate byte budgets across all links keep large transfers in one
    // direction from starving replies in the other.
    let inbound = Arc::new(Semaphore::new(MAX_FRAME * 2));
    let outbound = Arc::new(Semaphore::new(MAX_FRAME * 2));

    loop {
        let occupied = links.len() + pending.len();
        let event = tokio::select! {
            _ = events.closed() => return Err(()),
            command = commands.recv(), if qr_jobs.len() < 2 => match command {
                None => {
                    // A complete local QR request may immediately precede EOF.
                    while let Some(done) = qr_jobs.join_next().await {
                        publish(&events, done.map_err(|_| ())?).await?;
                    }
                    return Ok(());
                }
                Some(Command::Dial { tag, id, ip, port }) => {
                    if pending.len() < MAX_HANDSHAKES && occupied < MAX_LINKS
                        && let Some(target) = network.target(&id, &ip, port)
                        && target.id != endpoint.id()
                    {
                        pending.spawn(handshake(Some(tag), network.dial(endpoint.clone(), target)));
                        continue;
                    }
                    Event::Failed { tag }
                }
                Some(Command::Send { link, data }) => {
                    if let Some(handle) = links.get(&link) {
                        handle.send(data, &outbound);
                    }
                    continue;
                }
                Some(Command::Allow { link }) => {
                    if let Some(handle) = links.get(&link) {
                        handle.allow();
                    }
                    continue;
                }
                Some(Command::Close { link }) => {
                    if let Some(handle) = links.get_mut(&link) {
                        handle.close();
                    }
                    continue;
                }
                Some(Command::Qr { tag, text }) => {
                    qr_jobs.spawn_blocking(move || ipc::qr(tag, &text));
                    continue;
                }
            },
            incoming = endpoint.accept() => {
                let incoming = incoming.ok_or(())?;
                // Keep one handshake and one link slot available for local dials.
                if pending.len() < MAX_HANDSHAKES - 1 && occupied < MAX_LINKS - 1
                    && network.accepts(&incoming)
                {
                    pending.spawn(handshake(None, network.accept(incoming)));
                } else {
                    incoming.ignore();
                }
                continue;
            }
            Some(done) = pending.join_next() => match done.map_err(|_| ())? {
                (None, None) => continue,
                (Some(tag), None) => Event::Failed { tag },
                (tag, Some(session)) => {
                    let link = next_link;
                    next_link = next_link.checked_add(1).ok_or(())?;
                    // Publish the handle first so a buffered hello cannot overtake open.
                    publish(&events, Event::Open {
                        link, id: session.conn.remote_id().to_string(), ip: session.ip, tag,
                    }).await?;
                    let handle = Link::start(link, network, session, events.clone(), inbound.clone(), &mut running);
                    links.insert(link, handle);
                    continue;
                }
            },
            Some(done) = running.join_next() => {
                let link = done.map_err(|_| ())?;
                links.remove(&link);
                Event::Closed { link }
            }
            Some(done) = qr_jobs.join_next() => done.map_err(|_| ())?,
        };
        publish(&events, event).await?;
    }
}
