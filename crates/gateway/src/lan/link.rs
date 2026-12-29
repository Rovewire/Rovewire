use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use iroh::endpoint::{Connection, RecvStream, SendStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::task::JoinSet;
use tokio::time::timeout;

use super::ipc::Event;
use super::network::{Network, Session};
use super::{MAX_FRAME, SHUTDOWN_TIMEOUT};

const BEFORE_ALLOW: usize = 4096;
const FRAME_TIMEOUT: Duration = Duration::from_secs(60);

struct Queued {
    data: String,
    _bytes: OwnedSemaphorePermit,
}

pub(super) struct Link {
    conn: Connection,
    allowed: Arc<AtomicBool>,
    writes: Option<(mpsc::Sender<Queued>, oneshot::Sender<()>)>,
}

impl Link {
    pub fn start(
        link: u64,
        network: Network,
        session: Session,
        events: mpsc::Sender<Event>,
        inbound: Arc<Semaphore>,
        tasks: &mut JoinSet<u64>,
    ) -> Self {
        let (tx, rx) = mpsc::channel(128);
        let (close, closing) = oneshot::channel();
        let allowed = Arc::new(AtomicBool::new(false));
        let handle = Self {
            conn: session.conn.clone(),
            allowed: allowed.clone(),
            writes: Some((tx, close)),
        };
        tasks.spawn(async move {
            // Neither half waits for the other half's I/O. On any error, cancel
            // both halves and retire the whole stream, never a partial frame.
            tokio::select! {
                _ = read_frames(session.recv, link, allowed, inbound, events) => {}
                _ = pump_writes(&session.conn, session.send, rx, closing) => {}
                _ = network.watch_paths(&session.conn) => {}
                _ = session.conn.accept_bi() => {}
            }
            session.conn.close(0u32.into(), b"");
            link
        });
        handle
    }

    pub fn allow(&self) {
        self.allowed.store(true, Ordering::Release);
    }

    pub fn send(&self, data: String, outbound: &Arc<Semaphore>) {
        let Some((tx, _)) = &self.writes else { return };
        // Never block the command loop on a stalled remote. A queue overflow
        // closes the link rather than silently dropping an ordered message.
        if data.len() <= MAX_FRAME
            && let Ok(bytes) = outbound.clone().try_acquire_many_owned(data.len() as u32)
            && tx
                .try_send(Queued {
                    data,
                    _bytes: bytes,
                })
                .is_ok()
        {
            return;
        }
        self.conn.close(1u32.into(), b"");
    }

    pub fn close(&mut self) {
        // Drain prior sends, including a final rejection from the owner.
        if let Some((tx, close)) = self.writes.take() {
            drop(tx);
            let _ = close.send(());
        }
    }
}

async fn pump_writes(
    conn: &Connection,
    send: SendStream,
    rx: mpsc::Receiver<Queued>,
    closing: oneshot::Receiver<()>,
) {
    // A close must also interrupt a writer blocked in the middle of a frame.
    let writer = async {
        if write_frames(send, rx).await.is_ok() {
            // A transport acknowledgement does not mean the peer has read the
            // last frame. Keep receiving until its FIN, close, or our deadline.
            conn.closed().await;
        }
    };
    tokio::pin!(writer);
    tokio::select! {
        _ = &mut writer => {}
        _ = closing => { let _ = timeout(SHUTDOWN_TIMEOUT, writer).await; }
    }
}

async fn write_frames(mut send: SendStream, mut rx: mpsc::Receiver<Queued>) -> Result<(), ()> {
    while let Some(queued) = rx.recv().await {
        timeout(FRAME_TIMEOUT, async {
            send.write_all(&(queued.data.len() as u32).to_be_bytes())
                .await?;
            send.write_all(queued.data.as_bytes()).await
        })
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    }
    send.finish().map_err(|_| ())?;
    match send.stopped().await {
        Ok(None) => Ok(()),
        _ => Err(()),
    }
}

async fn read_frames(
    mut recv: RecvStream,
    link: u64,
    allowed: Arc<AtomicBool>,
    inbound: Arc<Semaphore>,
    events: mpsc::Sender<Event>,
) -> Result<(), ()> {
    let mut header = [0; 4];
    loop {
        // Idle paired links are kept alive by QUIC. A partial frame, however,
        // must finish within a deadline, even when the peer still sends pings.
        recv.read_exact(&mut header[..1]).await.map_err(|_| ())?;
        let event = timeout(FRAME_TIMEOUT, async {
            recv.read_exact(&mut header[1..]).await.map_err(|_| ())?;
            // The owner can grant permission while the reader awaits the header.
            let limit = if allowed.load(Ordering::Acquire) {
                MAX_FRAME
            } else {
                BEFORE_ALLOW
            };
            let length = u32::from_be_bytes(header);
            if length as usize > limit {
                return Err(());
            }
            let bytes = inbound
                .clone()
                .acquire_many_owned(length)
                .await
                .map_err(|_| ())?;
            let mut data = vec![0; length as usize];
            recv.read_exact(&mut data).await.map_err(|_| ())?;
            Ok(Event::Message {
                link,
                data: String::from_utf8(data).map_err(|_| ())?,
                _bytes: bytes,
            })
        })
        .await
        .map_err(|_| ())??;
        events.send(event).await.map_err(|_| ())?;
    }
}
