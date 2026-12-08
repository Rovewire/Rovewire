use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::executor::Executor;
use rovewire_core::host::AttemptContext;
use rovewire_core::store::{NodeCore, SNAPSHOT_PAGE_ENTRIES, TurnOutcome};
use rovewire_protocol::session::{
    AgentAttemptOutcome, AgentTaskState, MAX_BATCH_ENTRIES, validate_snapshot_page,
};
use tokio::sync::{mpsc, oneshot};

use crate::ingress::DeliveryIngress;
use crate::wire::{EncodedReply, MAX_RESPONSE_BYTES, Reply, encode};
use crate::{ApiRequest, ApiResponse, GatewayError};

const CORE_QUEUE_DEPTH: usize = 8;
const EXECUTOR_QUEUE_DEPTH: usize = 8;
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

type JobReply = oneshot::Sender<Result<EncodedReply, GatewayError>>;
type IngressJob = Box<dyn FnOnce(&Node) + Send>;

enum Job {
    Client(ClientJob),
    Ingress(IngressJob),
    RevokeMember(String, oneshot::Sender<u64>),
    Stop,
}

struct ClientJob {
    requester: String,
    request: ApiRequest,
    windows: Arc<Windows>,
    reply: JobReply,
}

struct Execution {
    requester: String,
    context: AttemptContext,
    outcome: TurnOutcome,
    reply: JobReply,
}

pub(crate) struct IngressClient(mpsc::Sender<Job>);

impl IngressClient {
    pub(crate) fn call<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&NodeCore, &Authority) -> Result<T, CoreError> + Send + 'static,
    ) -> Result<T, CoreError> {
        let unavailable = || CoreError::Storage("Core ingress unavailable".into());
        let (reply, response) = oneshot::channel();
        self.0
            .blocking_send(Job::Ingress(Box::new(move |node| {
                let _ = reply.send(operation(&node.core, &node.authority));
            })))
            .map_err(|_| unavailable())?;
        response.blocking_recv().map_err(|_| unavailable())?
    }
}

fn submit_reply(outcome: TurnOutcome) -> Result<EncodedReply, GatewayError> {
    let response = Reply::Ok(ApiResponse::SubmitTurn(outcome.into()));
    encode(&response, MAX_RESPONSE_BYTES).map(EncodedReply::plain)
}

fn execute_attempt(executor: &mut dyn Executor, client: &IngressClient, execution: Execution) {
    let Execution {
        requester,
        context,
        mut outcome,
        reply,
    } = execution;
    let execution_context = context.clone();
    let result = (|| {
        let ctx = context.clone();
        let owner = requester.clone();
        client.call(move |core, authority| core.check_attempt(&owner, &ctx, authority))?;

        let mut delivery = DeliveryIngress::new(&requester, &context, client);
        let result = catch_unwind(AssertUnwindSafe(|| {
            executor.execute(&context, &mut delivery)
        }))
        .unwrap_or_else(|_| Err(CoreError::Storage("executor stopped unexpectedly".into())));
        if let Some(terminal) = delivery.terminal() {
            outcome.state = match terminal {
                AgentAttemptOutcome::Completed => AgentTaskState::Completed,
                AgentAttemptOutcome::Failed => AgentTaskState::Failed,
                AgentAttemptOutcome::Cancelled => AgentTaskState::Cancelled,
                AgentAttemptOutcome::OutcomeUnknown => AgentTaskState::OutcomeUnknown,
                AgentAttemptOutcome::Running => return Err(CoreError::Integrity.into()),
            };
            result?;
            if terminal == AgentAttemptOutcome::Failed {
                return Err(CoreError::HostFailed("executor reported failure".into()).into());
            }
        } else {
            let terminal = match &result {
                Ok(()) => AgentAttemptOutcome::Completed,
                Err(
                    CoreError::HostFailed(_)
                    | CoreError::AdaptationGap(_)
                    | CoreError::IngressRejected,
                ) => AgentAttemptOutcome::Failed,
                Err(_) => AgentAttemptOutcome::OutcomeUnknown,
            };
            if terminal == AgentAttemptOutcome::OutcomeUnknown {
                outcome.state = client.call(move |core, _| core.abandon_attempt(&context))?;
            } else {
                outcome.state = client.call(move |core, authority| {
                    core.finish_attempt(&requester, &context, terminal, authority)
                })?;
            }
            result?;
        }
        submit_reply(outcome)
    })();
    if result.is_err() {
        // If finalization already committed, abandonment keeps that outcome.
        let _ = client.call(move |core, _| core.abandon_attempt(&execution_context));
    }
    let _ = reply.send(result);
}

struct Admission {
    sender: mpsc::Sender<Job>,
    stop_slot: mpsc::OwnedPermit<Job>,
}

pub(crate) struct CoreService {
    admission: Mutex<Option<Admission>>,
    finished: Mutex<Vec<oneshot::Receiver<()>>>,
}

impl CoreService {
    pub(crate) async fn start(config: CoreConfig) -> Result<Self, GatewayError> {
        let (sender, mut receiver) = mpsc::channel::<Job>(CORE_QUEUE_DEPTH + 1);
        // Reserve a FIFO shutdown marker even when the admission queue is full.
        let stop_slot = sender
            .clone()
            .try_reserve_owned()
            .expect("empty Core queue");
        let (ready_tx, ready_rx) = oneshot::channel();
        let (done_tx, done_rx) = oneshot::channel();
        let mut finished = vec![done_rx];
        let executor = if let Some(mut executor) = config.executor {
            let (dispatch, mut pending) = mpsc::channel(EXECUTOR_QUEUE_DEPTH);
            let (finished_tx, finished_rx) = oneshot::channel();
            let client = IngressClient(sender.clone());
            std::thread::Builder::new()
                .name("rovewire-executor".into())
                .spawn(move || {
                    while let Some(execution) = pending.blocking_recv() {
                        execute_attempt(executor.as_mut(), &client, execution);
                    }
                    let _ = finished_tx.send(());
                })
                .map_err(|_| GatewayError::unavailable())?;
            finished.push(finished_rx);
            Some(dispatch)
        } else {
            None
        };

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
                    executor,
                };
                while let Some(job) = receiver.blocking_recv() {
                    match job {
                        Job::Client(job) => node.dispatch_job(job),
                        Job::Ingress(operation) => operation(&node),
                        Job::RevokeMember(requester, reply) => {
                            let _ = reply.send(node.authority.revoke_member(&requester));
                        }
                        // The runner keeps ingress open until it drains admitted work.
                        Job::Stop => {
                            node.executor.take();
                        }
                    }
                }
                drop(node);
                let _ = done_tx.send(());
            })
            .map_err(|_| GatewayError::unavailable())?;

        let service = Self {
            admission: Mutex::new(Some(Admission { sender, stop_slot })),
            finished: Mutex::new(finished),
        };
        ready_rx.await.map_err(|_| GatewayError::unavailable())??;
        Ok(service)
    }

    pub(crate) async fn call(
        &self,
        requester: String,
        request: ApiRequest,
        windows: Arc<Windows>,
    ) -> Result<EncodedReply, GatewayError> {
        let (reply, response) = oneshot::channel();
        self.enqueue(Job::Client(ClientJob {
            requester,
            request,
            windows,
            reply,
        }))?;
        response.await.map_err(|_| GatewayError::unavailable())?
    }

    pub(crate) async fn revoke_member(&self, requester: String) -> Result<u64, GatewayError> {
        let (reply, response) = oneshot::channel();
        self.enqueue(Job::RevokeMember(requester, reply))?;
        response.await.map_err(|_| GatewayError::unavailable())
    }

    fn enqueue(&self, job: Job) -> Result<(), GatewayError> {
        self.admission
            .lock()
            .expect("core channel lock")
            .as_ref()
            .ok_or_else(GatewayError::unavailable)?
            .sender
            .try_send(job)
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => GatewayError::overloaded("core queue full"),
                mpsc::error::TrySendError::Closed(_) => GatewayError::unavailable(),
            })
    }

    pub(crate) fn stop(&self) {
        if let Some(admission) = self.admission.lock().expect("core channel lock").take() {
            admission.stop_slot.send(Job::Stop);
        }
    }

    pub(crate) async fn wait(&self) -> Result<(), GatewayError> {
        let finished = std::mem::take(&mut *self.finished.lock().expect("core worker lock"));
        for finished in finished {
            finished.await.map_err(|_| GatewayError::unavailable())?;
        }
        Ok(())
    }
}

impl Drop for CoreService {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Node {
    core: NodeCore,
    authority: Authority,
    executor: Option<mpsc::Sender<Execution>>,
}

impl Node {
    fn dispatch_job(&self, job: ClientJob) {
        let ClientJob {
            requester,
            request,
            windows,
            reply,
        } = job;
        match request {
            ApiRequest::SubmitTurn {
                request_id,
                session_id,
                prompt,
            } => {
                self.submit(requester, &request_id, &session_id, &prompt, reply);
            }
            request => {
                let _ = reply.send(self.dispatch(&requester, request, windows));
            }
        }
    }

    fn submit(
        &self,
        requester: String,
        request_id: &str,
        session_id: &str,
        prompt: &str,
        reply: JobReply,
    ) {
        let admission = (|| {
            self.authority.check_member(&requester)?;
            let executor = self
                .executor
                .as_ref()
                .ok_or_else(GatewayError::unavailable)?;
            let permit = match executor.try_reserve() {
                Ok(permit) => Some(permit),
                Err(mpsc::error::TrySendError::Full(_)) => None,
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    return Err(GatewayError::unavailable());
                }
            };
            let admission = self
                .core
                .admit_turn_with_capacity(
                    &requester,
                    request_id,
                    session_id,
                    prompt,
                    &self.authority,
                    permit.is_some(),
                )?
                .ok_or_else(|| GatewayError::overloaded("executor queue full"))?;
            Ok((admission, permit))
        })();
        match admission {
            Ok((admission, permit)) => {
                if let Some(context) = admission.dispatch {
                    permit.expect("dispatch capacity reserved").send(Execution {
                        requester,
                        context,
                        outcome: admission.outcome,
                        reply,
                    });
                } else {
                    let _ = reply.send(submit_reply(admission.outcome));
                }
            }
            Err(error) => {
                let _ = reply.send(Err(error));
            }
        }
    }

    fn dispatch(
        &self,
        requester: &str,
        request: ApiRequest,
        windows: Arc<Windows>,
    ) -> Result<EncodedReply, GatewayError> {
        self.authority.check_member(requester)?;
        let response = match request {
            ApiRequest::DshSession { .. } => {
                unreachable!("DSH requests are dispatched by the Gateway")
            }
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
            ApiRequest::SubmitTurn { .. } => unreachable!("submission is dispatched separately"),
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
