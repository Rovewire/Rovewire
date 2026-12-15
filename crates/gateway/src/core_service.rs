use std::collections::{HashMap, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::canonical::{canonical_json, sha256_hex};
use rovewire_core::executor::Executor;
use rovewire_core::host::AttemptContext;
use rovewire_core::store::{
    HostBindMode, HostImportEntry, MAX_DETAIL_BYTES, NodeCore, SNAPSHOT_PAGE_ENTRIES, TurnOutcome,
};
use rovewire_host_adapter::{NativeEvent, NativeToolCall, ToolStatus};
use rovewire_protocol::session::{
    AgentAttemptOutcome, AgentTaskState, MAX_BATCH_ENTRIES, validate_snapshot_page,
};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::host_bridge::{AdapterEntry, HostRuntime, OpenData, import_page_within_bounds};
use crate::ingress::DeliveryIngress;
use crate::wire::{EncodedReply, MAX_RESPONSE_BYTES, Reply, encode};
use crate::{
    ApiRequest, ApiResponse, EndpointId, ErrorCode, GatewayError, HOST_SESSION_V1, HostAccessMode,
    HostBindResponse, HostCancelResponse, HostCatalog, HostCatalogBinding, HostCatalogSession,
    HostCreated, HostDescription, HostDescriptionList, HostImportWindow, HostLiveFrame,
    HostLiveResponse, HostWorkspaceAccess,
};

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
    InstallHost(HostRuntime, oneshot::Sender<()>),
    Stop,
}

/// Only the in-process exchange route can supply a catalog selection.
/// Native-ID requests must resolve their own workspace on the Core worker.
enum BindTarget<'a> {
    NativeId(&'a str),
    Catalog(&'a HostCatalogSession),
}

struct ClientJob {
    r2_origin: Option<String>,
    requester: String,
    selected: Vec<String>,
    request: ApiRequest,
    windows: Arc<Windows>,
    reply: JobReply,
}

struct Execution {
    requester: String,
    context: AttemptContext,
    outcome: TurnOutcome,
    attached: bool,
    reply: Option<JobReply>,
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

fn submit_reply(outcome: TurnOutcome, attached: bool) -> Result<EncodedReply, GatewayError> {
    let response = Reply::Ok(if attached {
        ApiResponse::HostSubmitAttached(outcome.into())
    } else {
        ApiResponse::SubmitTurn(outcome.into())
    });
    encode(&response, MAX_RESPONSE_BYTES).map(EncodedReply::plain)
}

fn execute_attempt(executor: &mut dyn Executor, client: &IngressClient, execution: Execution) {
    let Execution {
        requester,
        context,
        mut outcome,
        attached,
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
        submit_reply(outcome, attached)
    })();
    if result.is_err() {
        // If finalization already committed, abandonment keeps that outcome.
        let _ = client.call(move |core, _| core.abandon_attempt(&execution_context));
    }
    if let Some(reply) = reply {
        let _ = reply.send(result);
    }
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
                    host: None,
                };
                while let Some(job) = receiver.blocking_recv() {
                    match job {
                        Job::Client(job) => node.dispatch_job(job),
                        Job::Ingress(operation) => operation(&node),
                        Job::RevokeMember(requester, reply) => {
                            let _ = reply.send(node.authority.revoke_member(&requester));
                        }
                        Job::InstallHost(host, reply) => {
                            node.host = Some(host);
                            let _ = reply.send(());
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
        selected: Vec<String>,
        request: ApiRequest,
        windows: Arc<Windows>,
    ) -> Result<EncodedReply, GatewayError> {
        let (reply, response) = oneshot::channel();
        self.enqueue(Job::Client(ClientJob {
            r2_origin: None,
            requester,
            selected,
            request,
            windows,
            reply,
        }))?;
        response.await.map_err(|_| GatewayError::unavailable())?
    }

    pub(crate) async fn bind_catalog_session(
        &self,
        requester: String,
        request_id: String,
        session: HostCatalogSession,
        mode: HostAccessMode,
        max_entries: Option<u32>,
    ) -> Result<EncodedReply, GatewayError> {
        let (tx, rx) = oneshot::channel();
        self.enqueue(Job::Ingress(Box::new(move |node| {
            let result = (|| {
                node.authority.check_member(&requester)?;
                let response = node.host_bind(
                    &requester,
                    &request_id,
                    &session.host_ref,
                    BindTarget::Catalog(&session),
                    mode,
                    None,
                    max_entries,
                )?;
                encode(&Reply::Ok(response), MAX_RESPONSE_BYTES).map(EncodedReply::plain)
            })();
            let _ = tx.send(result);
        })))?;
        rx.await.map_err(|_| GatewayError::unavailable())?
    }

    pub(crate) async fn r2_receipt(
        &self,
        requester: String,
        request_id: String,
        session_id: String,
        origin: String,
    ) -> Result<Option<crate::TurnOutcome>, GatewayError> {
        let (tx, rx) = oneshot::channel();
        self.enqueue(Job::Ingress(Box::new(move |node| {
            let result = node.core.correlated_host_receipt(
                &requester,
                &request_id,
                &session_id,
                &origin,
                &node.authority,
            );
            let _ = tx.send(result.map(|receipt| receipt.map(Into::into)));
        })))?;
        Ok(rx.await.map_err(|_| GatewayError::unavailable())??)
    }

    pub(crate) async fn r2_admit(
        &self,
        requester: String,
        selected: Vec<String>,
        request: ApiRequest,
        origin: String,
    ) -> Result<EncodedReply, GatewayError> {
        let (reply, response) = oneshot::channel();
        self.enqueue(Job::Client(ClientJob {
            requester,
            request,
            reply,
            r2_origin: Some(origin),
            selected,
            windows: Arc::default(),
        }))?;
        response.await.map_err(|_| GatewayError::unavailable())?
    }
    pub(crate) async fn check_r2(&self, peer: String) -> Result<(), GatewayError> {
        let (tx, rx) = oneshot::channel();
        self.enqueue(Job::Ingress(Box::new(move |node| {
            let _ = tx.send(
                node.authority
                    .check_member(&peer)
                    .map_err(GatewayError::from),
            );
        })))?;
        rx.await.map_err(|_| GatewayError::unavailable())?
    }

    pub(crate) async fn revoke_member(&self, requester: String) -> Result<u64, GatewayError> {
        let (reply, response) = oneshot::channel();
        self.enqueue(Job::RevokeMember(requester, reply))?;
        response.await.map_err(|_| GatewayError::unavailable())
    }

    pub(crate) async fn install_host(&self, host: HostRuntime) -> Result<(), GatewayError> {
        let (reply, response) = oneshot::channel();
        self.enqueue(Job::InstallHost(host, reply))?;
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
    host: Option<HostRuntime>,
}

impl Node {
    fn dispatch_job(&self, job: ClientJob) {
        let ClientJob {
            r2_origin,
            requester,
            selected,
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
                self.submit(
                    requester,
                    &selected,
                    &request_id,
                    &session_id,
                    &prompt,
                    false,
                    None,
                    None,
                    reply,
                );
            }
            ApiRequest::HostSubmit {
                request_id,
                session_id,
                prompt,
            } => {
                self.submit(
                    requester,
                    &selected,
                    &request_id,
                    &session_id,
                    &prompt,
                    true,
                    None,
                    r2_origin.as_deref(),
                    reply,
                );
            }
            ApiRequest::HostSubmitAttached {
                request_id,
                session_id,
                prompt,
                attachments,
            } => {
                self.submit(
                    requester,
                    &selected,
                    &request_id,
                    &session_id,
                    &prompt,
                    r2_origin.is_some(),
                    Some(&attachments),
                    r2_origin.as_deref(),
                    reply,
                );
            }
            request => {
                let _ = reply.send(self.dispatch(&requester, &selected, request, windows));
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn submit(
        &self,
        requester: String,
        selected: &[String],
        request_id: &str,
        session_id: &str,
        prompt: &str,
        admit_only: bool,
        attachments: Option<&[crate::AttachmentRef]>,
        r2_origin: Option<&str>,
        reply: JobReply,
    ) {
        let admission = (|| {
            self.authority.check_member(&requester)?;
            let host_binding = self.core.host_binding(session_id)?;
            if admit_only && host_binding.is_none() {
                return Err(GatewayError::new(
                    ErrorCode::UnsupportedCapability,
                    "not a Core-backed host session",
                ));
            }
            if let Some(binding) = &host_binding {
                if !selected
                    .iter()
                    .any(|capability| capability == HOST_SESSION_V1)
                {
                    return Err(GatewayError::new(
                        ErrorCode::UnsupportedCapability,
                        HOST_SESSION_V1,
                    ));
                }
                let host = self.host.as_ref().ok_or_else(|| {
                    GatewayError::new(ErrorCode::UnsupportedCapability, HOST_SESSION_V1)
                })?;
                if binding.mode != rovewire_core::store::HostBindMode::Continue {
                    return Err(GatewayError::new(
                        ErrorCode::GrantDenied,
                        "host binding is read-only",
                    ));
                }
                if !host.settings().can_continue(
                    &binding.workspace_id,
                    requester.parse().map_err(|_| {
                        GatewayError::new(ErrorCode::GrantDenied, "invalid requester identity")
                    })?,
                ) {
                    return Err(GatewayError::new(
                        ErrorCode::GrantDenied,
                        "workspace does not allow continuation",
                    ));
                }
                if host.adapter_binding(session_id).is_none() {
                    host.remember_binding(session_id, &requester, &binding.binding_id);
                }
            }
            let ready = if let Some(items) = attachments {
                let root = self.attachment_root(&requester, session_id)?;
                crate::attachments::resolve(root, &requester, session_id, items)?
            } else {
                Vec::new()
            };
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
            let manifest = attachments
                .map(|items| serde_json::to_vec(items).map(|data| sha256_hex(&data)))
                .transpose()
                .map_err(|_| CoreError::Integrity)?;
            let admission = if let Some(origin) = r2_origin {
                self.core.admit_correlated_host_turn(
                    &requester,
                    request_id,
                    session_id,
                    prompt,
                    manifest.as_deref(),
                    origin,
                    &self.authority,
                    permit.is_some(),
                )?
            } else if let Some(manifest) = manifest {
                self.core.admit_attached_host_turn(
                    &requester,
                    request_id,
                    session_id,
                    prompt,
                    &manifest,
                    &self.authority,
                    permit.is_some(),
                )?
            } else if host_binding.is_some() {
                self.core.admit_host_turn_with_capacity(
                    &requester,
                    request_id,
                    session_id,
                    prompt,
                    &self.authority,
                    permit.is_some(),
                )?
            } else {
                self.core.admit_turn_with_capacity(
                    &requester,
                    request_id,
                    session_id,
                    prompt,
                    &self.authority,
                    permit.is_some(),
                )?
            };
            admission
                .map(|admission| (admission, permit, ready))
                .ok_or_else(|| GatewayError::overloaded("executor queue full"))
        })();
        match admission {
            Ok((admission, permit, ready)) => {
                let (reply, admission_reply) = if admit_only {
                    let response =
                        Reply::Ok(ApiResponse::HostSubmit(admission.outcome.clone().into()));
                    (
                        None,
                        Some((
                            reply,
                            encode(&response, MAX_RESPONSE_BYTES).map(EncodedReply::plain),
                        )),
                    )
                } else {
                    (Some(reply), None)
                };
                if let Some(mut context) = admission.dispatch {
                    context.attachments = ready;
                    permit.expect("dispatch capacity reserved").send(Execution {
                        requester,
                        context,
                        outcome: admission.outcome,
                        attached: attachments.is_some(),
                        reply,
                    });
                } else if let Some(reply) = reply {
                    let _ = reply.send(submit_reply(admission.outcome, attachments.is_some()));
                }
                if let Some((reply, receipt)) = admission_reply {
                    let _ = reply.send(receipt);
                }
            }
            Err(error) => {
                let _ = reply.send(Err(error));
            }
        }
    }

    fn attachment_root(
        &self,
        requester: &str,
        session_id: &str,
    ) -> Result<&std::path::Path, GatewayError> {
        let host = self.host()?;
        let binding = self
            .core
            .host_binding_checked(requester, session_id, &self.authority)?;
        if binding.mode != HostBindMode::Continue
            || !host
                .settings()
                .can_continue(&binding.workspace_id, Self::host_peer(requester)?)
        {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "session does not grant attachment uploads",
            ));
        }
        Ok(host.settings().data_dir())
    }

    fn host(&self) -> Result<&HostRuntime, GatewayError> {
        self.host
            .as_ref()
            .ok_or_else(|| GatewayError::new(ErrorCode::UnsupportedCapability, HOST_SESSION_V1))
    }

    fn host_peer(requester: &str) -> Result<EndpointId, GatewayError> {
        requester
            .parse::<EndpointId>()
            .map_err(|_| GatewayError::new(ErrorCode::Authentication, "invalid requester identity"))
    }

    fn host_describe(&self, requester: &str) -> Result<ApiResponse, GatewayError> {
        let host = self.host()?;
        let describe = host
            .bridge()
            .describe(requester)
            .map_err(|error| error.gateway())?;
        let mut operations = describe.operations;
        operations.push("submit_admission".into());
        let mut constraints = describe.constraints;
        if describe.instance_id != host.settings().instance_id() {
            return Err(GatewayError::new(
                ErrorCode::GatewayUnavailable,
                "adapter instance identity does not match the configured instance",
            ));
        }
        if !constraints.is_object() {
            constraints = json!({});
        }
        // The Pi host never lets the frozen `create_session` route to it.
        let slot = constraints
            .as_object_mut()
            .expect("constraints object")
            .entry("create_session")
            .or_insert_with(|| json!({}));
        if !slot.is_object() {
            *slot = json!({});
        }
        if let Some(slot) = slot.as_object_mut() {
            slot.insert("routing".into(), Value::String("explicit_required".into()));
        }
        Ok(ApiResponse::HostDescribe(HostDescriptionList {
            hosts: vec![HostDescription {
                host_ref: describe.host_ref,
                display_name: describe.display_name,
                operations,
                constraints,
            }],
        }))
    }

    fn host_catalog(
        &self,
        requester: &str,
        host_refs: &[String],
        workspace_ids: &[String],
    ) -> Result<ApiResponse, GatewayError> {
        let host = self.host()?;
        let peer = Self::host_peer(requester)?;
        let host_ref = host.host_ref(requester).map_err(|error| error.gateway())?;
        if !host_refs.is_empty() && !host_refs.iter().any(|requested| requested == &host_ref) {
            return Err(GatewayError::new(
                ErrorCode::NotFound,
                "requested host is not configured",
            ));
        }
        let settings = host.settings();
        for workspace_id in workspace_ids {
            if settings.workspace_root(workspace_id).is_none() {
                return Err(GatewayError::new(
                    ErrorCode::NotFound,
                    "workspace is not registered",
                ));
            }
            if !settings.can_read(workspace_id, peer) {
                return Err(GatewayError::new(
                    ErrorCode::GrantDenied,
                    "workspace does not allow reads",
                ));
            }
        }
        let catalog = host
            .bridge()
            .catalog(requester)
            .map_err(|error| error.gateway())?;
        let mut workspaces = Vec::new();
        let mut readable = HashSet::new();
        for workspace in catalog.workspaces {
            if !workspace_ids.is_empty() && !workspace_ids.contains(&workspace.workspace_id) {
                continue;
            }
            if !settings.can_read(&workspace.workspace_id, peer) {
                continue;
            }
            readable.insert(workspace.workspace_id.clone());
            workspaces.push(HostWorkspaceAccess {
                can_read: true,
                can_continue: settings.can_continue(&workspace.workspace_id, peer),
                can_create: settings.can_create(&workspace.workspace_id, peer),
                workspace_id: workspace.workspace_id,
                title: workspace.title,
            });
        }
        let mut sessions = Vec::new();
        for session in catalog.sessions {
            if !readable.contains(&session.workspace_id)
                || session.host_ref.as_deref().is_some_and(|h| h != host_ref)
            {
                continue;
            }
            let binding = self
                .core
                .host_binding_by_native(&host_ref, &session.native_session_id)?
                .and_then(|binding| {
                    self.core
                        .host_binding_checked(requester, &binding.session_id, &self.authority)
                        .ok()
                        .map(|binding| HostCatalogBinding {
                            session_id: binding.session_id,
                            mode: match binding.mode {
                                HostBindMode::Read => HostAccessMode::Read,
                                HostBindMode::Continue => HostAccessMode::Continue,
                            },
                        })
                });
            sessions.push(HostCatalogSession {
                host_ref: host_ref.clone(),
                native_session_id: session.native_session_id,
                workspace_id: session.workspace_id,
                title: session.title,
                busy: session.busy,
                created_at: session.created_at,
                modified_at: session.modified_at,
                message_count: session.message_count,
                binding,
            });
        }
        Ok(ApiResponse::HostCatalog(HostCatalog {
            workspaces,
            sessions,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn host_bind(
        &self,
        requester: &str,
        request_id: &str,
        host_ref: &str,
        target: BindTarget<'_>,
        mode: HostAccessMode,
        import_after: Option<&str>,
        max_entries: Option<u32>,
    ) -> Result<ApiResponse, GatewayError> {
        let host = self.host()?;
        let peer = Self::host_peer(requester)?;
        let expected = host.host_ref(requester).map_err(|error| error.gateway())?;
        if host_ref != expected {
            return Err(GatewayError::new(
                ErrorCode::NotFound,
                "requested host is not configured",
            ));
        }
        let settings = host.settings();
        let (native_session_id, workspace_id) = match target {
            BindTarget::NativeId(id) => {
                let catalog = host
                    .bridge()
                    .catalog(requester)
                    .map_err(|error| error.gateway())?;
                let native = catalog
                    .sessions
                    .into_iter()
                    .find(|session| {
                        session.native_session_id == id
                            && session.host_ref.as_deref().is_none_or(|h| h == host_ref)
                    })
                    .ok_or_else(|| {
                        GatewayError::new(ErrorCode::NotFound, "native session is not registered")
                    })?;
                (id, native.workspace_id)
            }
            BindTarget::Catalog(session) => {
                if !settings.can_read(&session.workspace_id, peer) {
                    return Err(GatewayError::new(
                        ErrorCode::GrantDenied,
                        "workspace no longer allows catalog access",
                    ));
                }
                (
                    session.native_session_id.as_str(),
                    session.workspace_id.clone(),
                )
            }
        };
        if settings.workspace_root(&workspace_id).is_none() {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "native session workspace is not registered",
            ));
        }
        let can_read = settings.can_read(&workspace_id, peer);
        let can_continue = settings.can_continue(&workspace_id, peer);
        match mode {
            HostAccessMode::Read if !can_read => {
                return Err(GatewayError::new(
                    ErrorCode::GrantDenied,
                    "workspace does not allow reads",
                ));
            }
            HostAccessMode::Continue if !can_continue => {
                return Err(GatewayError::new(
                    ErrorCode::GrantDenied,
                    "workspace does not allow continuation",
                ));
            }
            _ => {}
        }
        let import_allowed = can_read;
        if import_after.is_some() && !import_allowed {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace does not allow import",
            ));
        }
        let bind_mode = match mode {
            HostAccessMode::Read => HostBindMode::Read,
            HostAccessMode::Continue => HostBindMode::Continue,
        };
        // Bind and create run on the same Core worker, including adapter calls.
        self.core.check_host_bind(
            requester,
            request_id,
            host_ref,
            &workspace_id,
            native_session_id,
            bind_mode,
            &self.authority,
        )?;
        let page = max_entries.unwrap_or(64).clamp(1, 64);
        let open = host
            .bridge()
            .open(
                requester,
                Some(&workspace_id),
                native_session_id,
                mode.as_str(),
                import_after,
                Some(if import_allowed { page } else { 0 }),
            )
            .map_err(|error| error.gateway())?;
        if open.workspace_id != workspace_id || open.native_session_id != native_session_id {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "native session or workspace changed during bind",
            ));
        }
        // Recheck after the adapter resolved the workspace.
        match mode {
            HostAccessMode::Read if !settings.can_read(&open.workspace_id, peer) => {
                return Err(GatewayError::new(
                    ErrorCode::GrantDenied,
                    "workspace does not allow reads",
                ));
            }
            HostAccessMode::Continue if !settings.can_continue(&open.workspace_id, peer) => {
                return Err(GatewayError::new(
                    ErrorCode::GrantDenied,
                    "workspace does not allow continuation",
                ));
            }
            _ => {}
        }
        let digest = sha256_hex(format!("host:{host_ref}").as_bytes());
        let binding = self.core.host_bind(
            requester,
            request_id,
            &open.binding_id,
            host_ref,
            &open.workspace_id,
            native_session_id,
            bind_mode,
            &digest,
            &self.authority,
        )?;
        host.remember_binding(&binding.session_id, requester, &binding.binding_id);
        let (cursor, import, adaptation_complete, gaps) = self.host_import_page(
            requester,
            &binding.session_id,
            host_ref,
            native_session_id,
            &open,
            import_allowed,
        )?;
        Ok(ApiResponse::HostBind(HostBindResponse {
            session_id: binding.session_id,
            binding_id: binding.binding_id,
            mode,
            cursor,
            imported: import,
            adaptation_complete,
            gaps,
        }))
    }

    fn host_create_session(
        &self,
        requester: &str,
        request_id: &str,
        host_ref: &str,
        workspace_id: &str,
        profile_json: &str,
    ) -> Result<ApiResponse, GatewayError> {
        let host = self.host()?;
        let peer = Self::host_peer(requester)?;
        let expected = host.host_ref(requester).map_err(|error| error.gateway())?;
        if host_ref != expected {
            return Err(GatewayError::new(
                ErrorCode::NotFound,
                "requested host is not configured",
            ));
        }
        let settings = host.settings();
        if settings.workspace_root(workspace_id).is_none() {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace is not registered",
            ));
        }
        if !settings.can_create(workspace_id, peer) || !settings.can_continue(workspace_id, peer) {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace does not allow session creation",
            ));
        }
        let profile: Value = serde_json::from_str(profile_json).map_err(|_| {
            GatewayError::new(ErrorCode::InvalidRequest, "profile_json is not valid JSON")
        })?;
        if profile
            .get("schema")
            .and_then(Value::as_str)
            .is_none_or(|schema| schema != "rovewire.agent-profile.v1")
        {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "profile schema is not supported",
            ));
        }
        let digest = sha256_hex(canonical_json(&profile).as_bytes());
        let open = host
            .bridge()
            .create(requester, workspace_id, request_id, Some(profile_json))
            .map_err(|error| error.gateway())?;
        if open.workspace_id != workspace_id {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "adapter created the session in another workspace",
            ));
        }
        let binding = self.core.host_bind(
            requester,
            request_id,
            &open.binding_id,
            host_ref,
            workspace_id,
            &open.native_session_id,
            HostBindMode::Continue,
            &digest,
            &self.authority,
        )?;
        host.remember_binding(&binding.session_id, requester, &binding.binding_id);
        let import_allowed = settings.can_read(workspace_id, peer);
        let (cursor, _, _, _) = self.host_import_page(
            requester,
            &binding.session_id,
            host_ref,
            &open.native_session_id,
            &open,
            import_allowed,
        )?;
        Ok(ApiResponse::HostCreateSession(HostCreated {
            session_id: binding.session_id,
            native_session_id: open.native_session_id,
            binding_id: binding.binding_id,
            cursor,
            state: open.state.clone().unwrap_or_else(|| "accepted".to_string()),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn host_import_page(
        &self,
        requester: &str,
        session_id: &str,
        host_ref: &str,
        native_session_id: &str,
        open: &OpenData,
        enabled: bool,
    ) -> Result<(u64, Option<HostImportWindow>, bool, Vec<String>), GatewayError> {
        let mut gaps = open.gaps.clone();
        let mut adaptation_complete = open.adaptation_complete;
        if !enabled {
            return Ok((0, None, adaptation_complete, gaps));
        }
        let taken = import_page_within_bounds(&open.entries)?;
        let page = &open.entries[..taken];
        let entries: Vec<HostImportEntry> = page.iter().map(import_projection).collect();
        self.core
            .host_import_entries(session_id, host_ref, native_session_id, &entries)?;
        // Tool payloads travel through the same authorized SHA-256 detail path
        // as executed attempts; get_detail re-verifies the digest on read.
        for entry in page {
            if let Some((reference, content)) = import_detail(entry) {
                self.core.insert_detail(session_id, &reference, &content)?;
            }
        }
        if taken < open.entries.len() {
            gaps.push("import page exceeded the configured bounds".into());
            adaptation_complete = false;
        }
        let imported_through = open
            .imported_through
            .clone()
            .or_else(|| page.last().map(|entry| entry.native_entry_id.clone()));
        let has_more = taken < open.entries.len() || open.has_more;
        let cut = open.native_head.as_deref().filter(|head| !head.is_empty());
        self.core
            .host_set_import(session_id, cut, imported_through.as_deref(), !has_more)
            .map_err(|error| match error {
                CoreError::Conflict => {
                    GatewayError::new(ErrorCode::Conflict, "host import cut changed")
                }
                other => other.into(),
            })?;
        let cursor = self
            .core
            .host_watermark(requester, session_id, &self.authority)?;
        Ok((
            cursor,
            Some(HostImportWindow {
                cut_native_entry_id: cut.map(str::to_owned),
                imported_through,
                has_more,
                next_import_after: if has_more {
                    open.next_import_after.clone()
                } else {
                    None
                },
            }),
            adaptation_complete,
            gaps,
        ))
    }

    fn host_input_candidates(
        &self,
        requester: &str,
        session_id: &str,
        kind: crate::HostInputKind,
        query: &str,
    ) -> Result<ApiResponse, GatewayError> {
        if query.len() > 512 || query.chars().any(char::is_control) {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "invalid input query",
            ));
        }
        let host = self.host()?;
        let peer = Self::host_peer(requester)?;
        let binding = self
            .core
            .host_binding_checked(requester, session_id, &self.authority)?;
        if !host.settings().can_read(&binding.workspace_id, peer)
            || !host.settings().can_continue(&binding.workspace_id, peer)
        {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace does not allow input discovery",
            ));
        }
        let adapter_session = host
            .adapter_binding(session_id)
            .map(|binding| binding.adapter_session)
            .unwrap_or(binding.binding_id);
        let candidates = host
            .bridge()
            .input_candidates(requester, &adapter_session, kind, query)
            .map_err(|error| error.gateway())?;
        Ok(ApiResponse::HostInputCandidates(candidates))
    }

    fn host_live(
        &self,
        requester: &str,
        session_id: &str,
        after_live_checkpoint: Option<&str>,
        max_frames: Option<u32>,
    ) -> Result<ApiResponse, GatewayError> {
        let host = self.host()?;
        let peer = Self::host_peer(requester)?;
        let binding = self
            .core
            .host_binding_checked(requester, session_id, &self.authority)?;
        if !host.settings().can_read(&binding.workspace_id, peer) {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace does not allow reads",
            ));
        }
        let adapter_session = host
            .adapter_binding(session_id)
            .map(|binding| binding.adapter_session)
            .unwrap_or_else(|| binding.binding_id.clone());
        let frames = max_frames.unwrap_or(64).clamp(1, 64);
        let data = host
            .bridge()
            .live(
                requester,
                &adapter_session,
                after_live_checkpoint,
                Some(frames),
            )
            .map_err(|error| error.gateway())?;
        let mut parsed = Vec::with_capacity(data.frames.len());
        for frame in data.frames {
            let mut frame: HostLiveFrame = serde_json::from_value(frame).map_err(|_| {
                GatewayError::new(
                    ErrorCode::ExecutionFailed,
                    "adapter returned an unusable live frame",
                )
            })?;
            // Ephemeral by contract: never a durable or replayable record.
            frame.transient = true;
            parsed.push(frame);
        }
        Ok(ApiResponse::HostLive(HostLiveResponse {
            frames: parsed,
            next_live_checkpoint: data.next_live_checkpoint,
            has_more: data.has_more,
        }))
    }

    fn host_cancel(
        &self,
        requester: &str,
        session_id: &str,
        attempt_id: &str,
        request_id: &str,
    ) -> Result<ApiResponse, GatewayError> {
        let host = self.host()?;
        let peer = Self::host_peer(requester)?;
        let binding = self
            .core
            .host_binding_checked(requester, session_id, &self.authority)?;
        if binding.mode != HostBindMode::Continue {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "host binding is read-only",
            ));
        }
        if !host.settings().can_continue(&binding.workspace_id, peer) {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace does not allow continuation",
            ));
        }
        self.core
            .check_active_attempt(requester, session_id, attempt_id, &self.authority)?;
        let adapter_session = host
            .adapter_binding(session_id)
            .map(|binding| binding.adapter_session)
            .unwrap_or_else(|| binding.binding_id.clone());
        let data = host
            .bridge()
            .cancel(requester, &adapter_session, attempt_id, request_id)
            .map_err(|error| error.gateway())?;
        let aborted = data
            .evidence
            .get("agent_settled_aborted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !data.cancelled
            || !aborted
            || data
                .evidence
                .get("attempt_id")
                .is_some_and(|v| v != attempt_id)
        {
            return Err(GatewayError::new(
                ErrorCode::Conflict,
                "adapter did not prove the run aborted",
            ));
        }
        Ok(ApiResponse::HostCancel(HostCancelResponse {
            cancelled: true,
            evidence: data.evidence,
        }))
    }

    fn dispatch(
        &self,
        requester: &str,
        selected: &[String],
        request: ApiRequest,
        windows: Arc<Windows>,
    ) -> Result<EncodedReply, GatewayError> {
        self.authority.check_member(requester)?;
        let response = match request {
            ApiRequest::HostDescribe => self.host_describe(requester)?,
            ApiRequest::HostCatalog {
                host_refs,
                workspace_ids,
            } => self.host_catalog(requester, &host_refs, &workspace_ids)?,
            ApiRequest::HostBind {
                request_id,
                host_ref,
                native_session_id,
                mode,
                import_after,
                max_entries,
            } => self.host_bind(
                requester,
                &request_id,
                &host_ref,
                BindTarget::NativeId(&native_session_id),
                mode,
                import_after.as_deref(),
                max_entries,
            )?,
            ApiRequest::HostCreateSession {
                request_id,
                host_ref,
                workspace_id,
                profile_json,
            } => self.host_create_session(
                requester,
                &request_id,
                &host_ref,
                &workspace_id,
                &profile_json,
            )?,
            ApiRequest::HostInputCandidates {
                session_id,
                kind,
                query,
            } => self.host_input_candidates(requester, &session_id, kind, &query)?,
            ApiRequest::HostLive {
                session_id,
                after_live_checkpoint,
                max_frames,
            } => self.host_live(
                requester,
                &session_id,
                after_live_checkpoint.as_deref(),
                max_frames,
            )?,
            ApiRequest::HostCancel {
                session_id,
                attempt_id,
                request_id,
            } => self.host_cancel(requester, &session_id, &attempt_id, &request_id)?,
            ApiRequest::HostExchange(_)
            | ApiRequest::DshSession { .. }
            | ApiRequest::HostRead { .. }
            | ApiRequest::HostAdmit { .. } => {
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
            ApiRequest::SubmitTurn { .. }
            | ApiRequest::HostSubmit { .. }
            | ApiRequest::HostSubmitAttached { .. } => {
                unreachable!("submission is dispatched separately")
            }
            ApiRequest::HostAttachmentChunk {
                session_id,
                attachment,
                offset,
                data,
            } => {
                let root = self.attachment_root(requester, &session_id)?;
                ApiResponse::HostAttachmentChunk(crate::attachments::put(
                    root,
                    requester,
                    &session_id,
                    &attachment,
                    offset,
                    &data,
                )?)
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
            } => {
                if self.core.host_binding(&session_id)?.is_some()
                    && !selected
                        .iter()
                        .any(|capability| capability == HOST_SESSION_V1)
                {
                    return Err(GatewayError::new(
                        ErrorCode::UnsupportedCapability,
                        HOST_SESSION_V1,
                    ));
                }
                ApiResponse::GetDetail(self.core.get_detail(
                    requester,
                    &session_id,
                    &detail_ref,
                    &self.authority,
                )?)
            }
            ApiRequest::Lookup { request_id } => ApiResponse::Lookup(
                self.core
                    .lookup(requester, &request_id, &self.authority)?
                    .into(),
            ),
        };
        encode(&Reply::Ok(response), MAX_RESPONSE_BYTES).map(EncodedReply::plain)
    }
}

/// Project one native entry into a canonical store payload for import. The
/// Gateway is the only place that interprets imported native events; Core only
/// stores the resulting generic kind and payload.
fn import_projection(entry: &AdapterEntry) -> HostImportEntry {
    let fallback = || HostImportEntry {
        native_entry_id: entry.native_entry_id.clone(),
        kind: "host.event".into(),
        payload: json!({
            "host": "pi",
            "event": "pi.imported_native_entry.v1",
            "summary": entry.native_entry_id,
            "optional": true,
        }),
    };
    let Some(native) = NativeEvent::from_adapter(&entry.event) else {
        return fallback();
    };
    let (kind, payload) = match native {
        NativeEvent::Input(text) => ("user_input", json!({"text": text})),
        NativeEvent::Reasoning(text) => ("reasoning_text", json!({"text": text})),
        NativeEvent::Output(text) => ("agent_output", json!({"text": text})),
        NativeEvent::StepStarted(step_id) => (
            "step_state",
            json!({"step_id": step_id, "state": "running"}),
        ),
        NativeEvent::StepCompleted(step_id) => (
            "step_state",
            json!({"step_id": step_id, "state": "completed"}),
        ),
        NativeEvent::ToolCall(call) => {
            let status = tool_status(call.status);
            let detail_ref = tool_detail(&call).map(|(reference, _)| reference);
            (
                "tool_call",
                json!({
                    "tool_call_id": call.tool_call_id,
                    "name": call.name,
                    "operation": call.operation,
                    "status": status,
                    "summary": format!("Tool call {}: {status}", call.name),
                    "step_id": call.step_id,
                    "arguments": call.arguments,
                    "result": call.result,
                    "detail_ref": detail_ref,
                }),
            )
        }
        NativeEvent::Optional { name } => (
            "host.event",
            json!({
                "host": "pi",
                "event": name,
                "summary": entry.event.get("summary").cloned().unwrap_or(Value::Null),
                "detail_ref": entry.event.get("detail_ref").cloned().unwrap_or(Value::Null),
                "optional": true,
                "render_hint": entry.event.get("render_hint").cloned().unwrap_or(Value::Null),
            }),
        ),
        NativeEvent::AdaptationGap(reason) => (
            "host.event",
            json!({
                "host": "pi",
                "event": "adaptation_gap.v1",
                "summary": reason,
                "optional": true,
            }),
        ),
        NativeEvent::Terminal(outcome) => (
            "host.event",
            json!({
                "host": "pi",
                "event": "pi.imported_terminal.v1",
                "summary": {"outcome": format!("{outcome:?}")},
                "optional": true,
            }),
        ),
        NativeEvent::Internal { .. } | NativeEvent::Unknown { .. } => return fallback(),
    };
    HostImportEntry {
        native_entry_id: entry.native_entry_id.clone(),
        kind: kind.into(),
        payload,
    }
}

fn import_detail(entry: &AdapterEntry) -> Option<(String, String)> {
    match NativeEvent::from_adapter(&entry.event)? {
        NativeEvent::ToolCall(call) => tool_detail(&call),
        _ => None,
    }
}

fn tool_detail(call: &NativeToolCall) -> Option<(String, String)> {
    if call.arguments.is_none() && call.result.is_none() {
        return None;
    }
    let content = json!({
        "arguments": call.arguments,
        "result": call.result,
    })
    .to_string();
    if content.len() > MAX_DETAIL_BYTES {
        return None;
    }
    let reference = format!("sha256/{}", sha256_hex(content.as_bytes()));
    Some((reference, content))
}

fn tool_status(status: ToolStatus) -> &'static str {
    match status {
        ToolStatus::Running => "running",
        ToolStatus::Completed => "completed",
        ToolStatus::Failed => "failed",
        ToolStatus::Cancelled => "cancelled",
    }
}
