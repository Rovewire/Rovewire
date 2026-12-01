use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::store::{NodeCore, SNAPSHOT_PAGE_ENTRIES};
use rovewire_protocol::session::{MAX_BATCH_ENTRIES, validate_snapshot_page};
use tokio::sync::{mpsc, oneshot};

use crate::ingress::IngressAdapter;
use crate::wire::{EncodedReply, MAX_RESPONSE_BYTES, Reply, encode};
use crate::{ApiRequest, ApiResponse, Executor, GatewayError};

const CORE_QUEUE_DEPTH: usize = 8;
pub(crate) const MAX_UNACKNOWLEDGED_SESSIONS: usize = 16;

#[derive(Default)]
pub(crate) struct Windows(Mutex<HashMap<String, Window>>);

struct Window {
    cursor: u64,
    sent: bool,
}

pub(crate) struct BatchTicket {
    windows: Arc<Windows>,
    session_id: String,
    sent: bool,
}

impl BatchTicket {
    pub(crate) fn finish(
        mut self,
        finish: impl FnOnce() -> Result<(), GatewayError>,
    ) -> Result<(), GatewayError> {
        let mut held = self.windows.0.lock().expect("subscription window lock");
        finish()?;
        held.get_mut(&self.session_id).expect("reserved batch").sent = true;
        self.sent = true;
        Ok(())
    }
}

impl Drop for BatchTicket {
    fn drop(&mut self) {
        if !self.sent {
            self.windows
                .0
                .lock()
                .expect("subscription window lock")
                .remove(&self.session_id);
        }
    }
}

pub struct CoreConfig {
    /// Opened once on the Core worker. The database must have a single writer.
    pub database: String,
    pub authority: Authority,
    pub executor: Option<Box<dyn Executor>>,
}

struct Job {
    requester: String,
    request: ApiRequest,
    windows: Arc<Windows>,
    reply: oneshot::Sender<Result<EncodedReply, GatewayError>>,
}

pub(crate) struct CoreService {
    sender: Mutex<Option<mpsc::Sender<Job>>>,
    finished: Mutex<Option<oneshot::Receiver<()>>>,
}

impl CoreService {
    pub(crate) async fn start(config: CoreConfig) -> Result<Self, GatewayError> {
        let (sender, mut receiver) = mpsc::channel::<Job>(CORE_QUEUE_DEPTH);
        let (ready_tx, ready_rx) = oneshot::channel();
        let (done_tx, done_rx) = oneshot::channel();

        std::thread::Builder::new()
            .name("rovewire-core".into())
            .spawn(move || {
                let core = NodeCore::open(&config.database);
                let ready = core
                    .as_ref()
                    .map(|_| ())
                    .map_err(|_| GatewayError::unavailable());
                if ready_tx.send(ready).is_err() {
                    return;
                }
                let Ok(core) = core else { return };
                let mut node = Node {
                    core,
                    authority: config.authority,
                    executor: config.executor,
                };
                while let Some(job) = receiver.blocking_recv() {
                    let reply = node.dispatch(&job.requester, job.request, job.windows);
                    let _ = job.reply.send(reply);
                }
                drop(node);
                let _ = done_tx.send(());
            })
            .map_err(|_| GatewayError::unavailable())?;

        ready_rx.await.map_err(|_| GatewayError::unavailable())??;
        Ok(Self {
            sender: Mutex::new(Some(sender)),
            finished: Mutex::new(Some(done_rx)),
        })
    }

    pub(crate) async fn call(
        &self,
        requester: String,
        request: ApiRequest,
        windows: Arc<Windows>,
    ) -> Result<EncodedReply, GatewayError> {
        let (reply, response) = oneshot::channel();
        self.sender
            .lock()
            .expect("core channel lock")
            .as_ref()
            .ok_or_else(GatewayError::unavailable)?
            .try_send(Job {
                requester,
                request,
                windows,
                reply,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => GatewayError::overloaded("core queue full"),
                mpsc::error::TrySendError::Closed(_) => GatewayError::unavailable(),
            })?;
        response.await.map_err(|_| GatewayError::unavailable())?
    }

    pub(crate) fn stop(&self) {
        self.sender.lock().expect("core channel lock").take();
    }

    pub(crate) async fn wait(&self) -> Result<(), GatewayError> {
        let finished = self.finished.lock().expect("core worker lock").take();
        if let Some(finished) = finished {
            finished.await.map_err(|_| GatewayError::unavailable())?;
        }
        Ok(())
    }
}

struct Node {
    core: NodeCore,
    authority: Authority,
    executor: Option<Box<dyn Executor>>,
}

impl Node {
    fn dispatch(
        &mut self,
        requester: &str,
        request: ApiRequest,
        windows: Arc<Windows>,
    ) -> Result<EncodedReply, GatewayError> {
        self.authority.check_member(requester)?;
        let response = match request {
            ApiRequest::CreateSession {
                request_id,
                workspace_id,
                profile_json,
            } => ApiResponse::CreateSession(
                self.core
                    .create_session(
                        requester,
                        &request_id,
                        &workspace_id,
                        &profile_json,
                        &self.authority,
                    )?
                    .into(),
            ),
            ApiRequest::SubmitTurn {
                request_id,
                session_id,
                prompt,
            } => {
                let executor = self
                    .executor
                    .as_deref_mut()
                    .ok_or_else(GatewayError::unavailable)?;
                let mut adapter = IngressAdapter {
                    core: &self.core,
                    executor,
                };
                ApiResponse::SubmitTurn(
                    self.core
                        .submit_turn(
                            requester,
                            &request_id,
                            &session_id,
                            &prompt,
                            &self.authority,
                            &mut adapter,
                        )?
                        .into(),
                )
            }
            ApiRequest::EventsAfter {
                session_id,
                saved_cursor,
                max_entries,
            } => {
                if windows
                    .0
                    .lock()
                    .expect("subscription window lock")
                    .contains_key(&session_id)
                {
                    return Err(GatewayError::overloaded(
                        "session batch awaiting acknowledgement",
                    ));
                }
                // SQLite stores cursors as signed integers in this Core revision.
                if i64::try_from(saved_cursor).is_err() {
                    return Err(CoreError::InvalidCursor.into());
                }
                let batch = self.core.events_after(
                    requester,
                    &session_id,
                    saved_cursor,
                    max_entries.clamp(1, MAX_BATCH_ENTRIES as u32) as usize,
                    &self.authority,
                )?;
                if saved_cursor > batch.latest_cursor {
                    return Err(CoreError::InvalidCursor.into());
                }
                let last = batch.entries.last().map(|entry| entry.session_cursor);
                let response = ApiResponse::EventsAfter(batch.into());
                let batch = if let Some(cursor) = last {
                    let mut held = windows.0.lock().expect("subscription window lock");
                    if held.len() >= MAX_UNACKNOWLEDGED_SESSIONS {
                        return Err(GatewayError::overloaded("subscription window full"));
                    }
                    held.insert(
                        session_id.clone(),
                        Window {
                            cursor,
                            sent: false,
                        },
                    );
                    drop(held);
                    Some(BatchTicket {
                        windows,
                        session_id,
                        sent: false,
                    })
                } else {
                    None
                };
                let bytes = encode(&Reply::Ok(response), MAX_RESPONSE_BYTES)?;
                return Ok(EncodedReply { bytes, batch });
            }
            ApiRequest::AckCursor { session_id, cursor } => {
                let mut held = windows.0.lock().expect("subscription window lock");
                let covers_batch = held
                    .get(&session_id)
                    .filter(|window| cursor >= window.cursor);
                if covers_batch.is_some_and(|window| !window.sent) {
                    return Err(GatewayError::overloaded(
                        "session batch still being written",
                    ));
                }
                let release = covers_batch.is_some();
                self.core
                    .ack_cursor(requester, &session_id, cursor, &self.authority)?;
                if release {
                    held.remove(&session_id);
                }
                ApiResponse::AckCursor
            }
            ApiRequest::GetSessionSnapshot {
                session_id,
                after_cursor,
                max_entries,
            } => {
                if i64::try_from(after_cursor).is_err() {
                    return Err(CoreError::InvalidCursor.into());
                }
                // Page size is bounded by the Core page limit, never by the
                // client's request, so one reply stays bounded.
                let page = self.core.get_snapshot_page(
                    requester,
                    &session_id,
                    after_cursor,
                    max_entries.clamp(1, SNAPSHOT_PAGE_ENTRIES as u32) as usize,
                    &self.authority,
                )?;
                // Fail closed instead of emitting a page that violates the
                // frozen paging contract.
                validate_snapshot_page(
                    &page.log,
                    &session_id,
                    after_cursor,
                    page.next_cursor,
                    page.snapshot_cursor,
                    page.has_more,
                )
                .map_err(|_| CoreError::Integrity)?;
                ApiResponse::GetSessionSnapshot(page.into())
            }
            ApiRequest::GetDetail {
                session_id,
                detail_ref,
            } => ApiResponse::GetDetail(self.core.get_detail(
                requester,
                &session_id,
                &detail_ref,
                &self.authority,
            )?),
            ApiRequest::Lookup { request_id } => ApiResponse::Lookup(
                self.core
                    .lookup(requester, &request_id, &self.authority)?
                    .into(),
            ),
        };
        encode(&Reply::Ok(response), MAX_RESPONSE_BYTES).map(EncodedReply::plain)
    }
}
