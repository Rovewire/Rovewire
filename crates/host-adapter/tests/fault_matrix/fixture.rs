use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use iroh_relay::server::{RelayConfig, Server, ServerConfig};
use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::host::AttemptContext;
use rovewire_gateway::{
    AgentTaskReceipt, CoreAction, CoreClient, CoreConfig, CoreResult, DirectMode, EndpointId,
    ErrorCode, Executor, Gateway, GatewayConfig, GatewayError, Lookup, PullBatch, RelayMode,
    SecretKey, SessionRecord, Snapshot, TurnOutcome,
};
use rovewire_host_adapter::{
    FakeHost, HostAdapter, NativeEntry, NativeEvent, NativeHost, NativeOutcome, NativeToolCall,
    ToolStatus,
};
use rovewire_protocol::session::{AgentTaskState, SessionLogEntry};
use rovewire_replica::{
    DetailPayload, DetailRef, EventBatch, Replica, SnapshotPage, SourceError, SyncSource, ToolCall,
};
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;
use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout};

pub const DEADLINE: Duration = Duration::from_secs(30);
pub const PROFILE: &str = r#"{"schema":"roverire.agent-profile.v1","software":"fixture","permissions":{"workspace_write":false,"network":false,"approval_policy":"never"}}"#;
pub const CRASH_EXIT: i32 = 86;

pub struct Lab {
    dir: TempDir,
    relay: Server,
    pub relay_url: String,
    pub owner: SecretKey,
    pub other: SecretKey,
    server: SecretKey,
}

impl Lab {
    pub async fn new() -> Self {
        let mut config = ServerConfig::default();
        config.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
        let relay = Server::spawn(config).await.unwrap();
        let relay_url = format!("http://{}", relay.http_addr().unwrap());
        let lab = Self {
            dir: tempfile::tempdir().unwrap(),
            relay,
            relay_url,
            owner: SecretKey::generate(),
            other: SecretKey::generate(),
            server: SecretKey::generate(),
        };
        lab.fake(vec![]);
        lab
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    pub fn fake(&self, plan: Vec<NativeEvent>) -> FakeHost {
        FakeHost::open(self.path("host.db"), plan).unwrap()
    }

    pub fn adapter<H: NativeHost>(&self, host: H) -> HostAdapter<H> {
        HostAdapter::open(self.path("outbox.db"), "fixture", host).unwrap()
    }

    pub fn core_db(&self) -> Connection {
        Connection::open(self.path("core.db")).unwrap()
    }

    pub fn assert_starts(&self, ids: &[&str]) {
        let db = Connection::open(self.path("host.db")).unwrap();
        let mut query = db
            .prepare("SELECT attempt_id FROM host_starts ORDER BY rowid")
            .unwrap();
        let actual: Vec<String> = query
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(actual, ids, "independent Fake Host start ledger");
    }

    pub async fn serve(&self, executor: impl Executor + 'static) -> Gateway {
        let mut authority = Authority::default();
        authority.add_workspace("fixture", self.dir.path().into());
        authority.add_workspace("ungranted", self.dir.path().into());
        for key in [&self.owner, &self.other] {
            let requester = key.public().to_string();
            authority.add_member(&requester);
            authority.grant_workspace(&requester, "fixture");
        }
        let server = Gateway::bind_with_core(
            config(
                &self.relay_url,
                &self.server,
                [self.owner.public(), self.other.public()],
            ),
            CoreConfig {
                database: self.path("core.db").to_str().unwrap().into(),
                authority,
                executor: Some(Box::new(executor)),
            },
        )
        .await
        .unwrap();
        server.attach().online().await.unwrap();
        server
    }

    pub async fn owner_gateway(&self) -> Gateway {
        self.requester(&self.owner).await
    }

    pub async fn requester(&self, key: &SecretKey) -> Gateway {
        requester(&self.relay_url, key, self.server.public()).await
    }

    pub async fn shutdown(self, server: Gateway, requester: Gateway) {
        requester.dispose().await.unwrap();
        server.dispose().await.unwrap();
        self.relay.shutdown().await.unwrap();
    }
}

fn config(
    relay: &str,
    key: &SecretKey,
    peers: impl IntoIterator<Item = EndpointId>,
) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key.clone()),
        allowed_peers: peers.into_iter().collect(),
        relay_mode: RelayMode::custom([relay.parse().unwrap()]),
        direct: DirectMode::Disabled,
        deadline: DEADLINE,
    }
}

pub async fn requester(relay: &str, key: &SecretKey, server: EndpointId) -> Gateway {
    let requester = Gateway::bind(config(relay, key, [server])).await.unwrap();
    requester.attach().online().await.unwrap();
    requester
}

pub async fn link(requester: &Gateway, server: &Gateway) -> CoreClient {
    let acceptor = server.attach();
    let dialer = requester.attach();
    let addr = acceptor.addr();
    assert_eq!(
        addr.ip_addrs().count(),
        0,
        "fixture must use only the private relay"
    );
    let (outgoing, incoming) = timeout(DEADLINE, async {
        tokio::join!(dialer.dial(addr), acceptor.accept())
    })
    .await
    .unwrap();
    outgoing.unwrap();
    incoming.unwrap().local_core()
}

pub fn create_request(id: &str) -> CoreAction {
    CoreAction::CreateSession {
        request_id: id.into(),
        workspace_id: "fixture".into(),
        profile_json: PROFILE.into(),
    }
}

pub async fn create(peer: &CoreClient, id: &str) -> SessionRecord {
    let CoreResult::CreateSession(session) = peer.call(create_request(id)).await.unwrap() else {
        panic!("expected a Session");
    };
    session
}

pub fn turn_request(session: &str, id: &str) -> CoreAction {
    CoreAction::SubmitTurn {
        request_id: id.into(),
        session_id: session.into(),
        prompt: format!("prompt {id}"),
    }
}

pub async fn submit(peer: &CoreClient, session: &str, id: &str) -> TurnOutcome {
    let CoreResult::SubmitTurn(turn) = peer.call(turn_request(session, id)).await.unwrap() else {
        panic!("expected a Turn");
    };
    turn
}

pub fn lookup_request(id: &str) -> CoreAction {
    CoreAction::Lookup {
        request_id: id.into(),
    }
}

pub async fn lookup(peer: &CoreClient, id: &str) -> Lookup {
    let CoreResult::Lookup(result) = peer.call(lookup_request(id)).await.unwrap() else {
        panic!("expected a Lookup");
    };
    result
}

pub async fn wait_for_task(peer: &CoreClient, id: &str, state: AgentTaskState) -> AgentTaskReceipt {
    timeout(DEADLINE, async {
        loop {
            if let Lookup::Task(task) = lookup(peer, id).await
                && task.state == state
            {
                return task;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{id} did not reach {state:?}"))
}

pub fn pull_request(session: &str, cursor: u64, max: u32) -> CoreAction {
    CoreAction::EventsAfter {
        session_id: session.into(),
        saved_cursor: cursor,
        max_entries: max,
    }
}

pub fn ack_request(session: &str, cursor: u64) -> CoreAction {
    CoreAction::AckCursor {
        session_id: session.into(),
        cursor,
    }
}

pub fn snapshot_request(session: &str, cursor: u64, max: u32) -> CoreAction {
    CoreAction::GetSessionSnapshot {
        session_id: session.into(),
        after_cursor: cursor,
        max_entries: max,
    }
}

pub fn detail_request(session: &str, reference: &DetailRef) -> CoreAction {
    CoreAction::GetDetail {
        session_id: session.into(),
        detail_ref: reference.id.clone(),
    }
}

pub async fn pull(peer: &CoreClient, session: &str, cursor: u64, max: u32) -> PullBatch {
    let CoreResult::EventsAfter(batch) =
        peer.call(pull_request(session, cursor, max)).await.unwrap()
    else {
        panic!("expected a PullBatch");
    };
    batch
}

pub async fn snapshot(peer: &CoreClient, session: &str) -> Snapshot {
    let CoreResult::GetSessionSnapshot(page) =
        peer.call(snapshot_request(session, 0, 256)).await.unwrap()
    else {
        panic!("expected a Snapshot");
    };
    page
}

pub async fn denied(peer: &CoreClient, request: CoreAction, code: ErrorCode) {
    assert_eq!(
        peer.call(request.clone())
            .await
            .expect_err("request must be refused")
            .code,
        code,
        "{request:?}"
    );
}

pub fn log(replica: &Replica, session: &str) -> Vec<SessionLogEntry> {
    let mut entries = Vec::new();
    loop {
        let after = entries
            .last()
            .map_or(0, |entry: &SessionLogEntry| entry.session_cursor);
        let page = replica.log_after(session, after, 256).unwrap();
        if page.is_empty() {
            return entries;
        }
        entries.extend(page);
    }
}

pub fn assert_contiguous(log: &[SessionLogEntry]) {
    assert_eq!(
        log.iter()
            .map(|entry| entry.session_cursor)
            .collect::<Vec<_>>(),
        (1..=log.len() as u64).collect::<Vec<_>>()
    );
}

pub fn tool_detail(entries: &[SessionLogEntry]) -> DetailRef {
    let id = entries
        .iter()
        .find_map(|entry| ToolCall::from_entry(entry).unwrap()?.detail_ref)
        .unwrap();
    DetailRef {
        sha256: Some(id.strip_prefix("sha256/").unwrap().into()),
        id,
    }
}

pub fn tool_plan() -> Vec<NativeEvent> {
    vec![
        NativeEvent::StepStarted("step".into()),
        NativeEvent::ToolCall(NativeToolCall {
            tool_call_id: "read".into(),
            step_id: "step".into(),
            name: "fixture-read".into(),
            operation: None,
            status: ToolStatus::Completed,
            arguments: Some(json!({"name": "sample"})),
            result: Some(json!({"text": "verified detail"})),
        }),
        NativeEvent::StepCompleted("step".into()),
        NativeEvent::Output("done".into()),
        NativeEvent::Terminal(NativeOutcome::Completed),
    ]
}

pub struct GatedHost {
    fake: FakeHost,
    started: Option<oneshot::Sender<()>>,
    release: std::sync::mpsc::Receiver<()>,
}

impl GatedHost {
    pub fn new(fake: FakeHost) -> (Self, oneshot::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (started, wait) = oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        (
            Self {
                fake,
                started: Some(started),
                release: gate,
            },
            wait,
            release,
        )
    }
}

impl NativeHost for GatedHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        self.fake.start(context)?;
        if let Some(started) = self.started.take() {
            started.send(()).unwrap();
            self.release
                .recv_timeout(DEADLINE)
                .map_err(|_| CoreError::Storage("fixture start gate was not released".into()))?;
        }
        Ok(())
    }

    fn next(&mut self, attempt: &str, after: u64) -> Result<Option<NativeEntry>, CoreError> {
        self.fake.next(attempt, after)
    }
}

/// Bridge Replica's synchronous source onto real Gateway calls from a blocking worker.
pub struct WireSource {
    peer: Option<CoreClient>,
    runtime: Handle,
    pub pull_override: Option<u64>,
    pub pulls: Vec<u64>,
    pub acks: Vec<u64>,
    pub pages: Vec<(u64, u64, bool)>,
    pub after_snapshot: Option<CoreAction>,
    pub tail_turn: Option<TurnOutcome>,
    crash_batch: Option<PullBatch>,
}

impl WireSource {
    pub fn new(peer: &CoreClient) -> Self {
        Self {
            peer: Some(peer.clone()),
            runtime: Handle::current(),
            pull_override: None,
            pulls: vec![],
            acks: vec![],
            pages: vec![],
            after_snapshot: None,
            tail_turn: None,
            crash_batch: None,
        }
    }

    pub fn crash_source(batch: PullBatch) -> Self {
        Self {
            peer: None,
            runtime: Handle::current(),
            pull_override: None,
            pulls: vec![],
            acks: vec![],
            pages: vec![],
            after_snapshot: None,
            tail_turn: None,
            crash_batch: Some(batch),
        }
    }
    fn call(&self, request: CoreAction) -> Result<CoreResult, SourceError> {
        self.runtime
            .block_on(self.peer.as_ref().unwrap().call(request))
            .map_err(|error| match error {
                GatewayError {
                    code: ErrorCode::StaleCursor,
                    ..
                } => SourceError::SnapshotRequired,
                GatewayError {
                    code: ErrorCode::Disconnected,
                    ..
                } => SourceError::Offline,
                error => SourceError::Failed(
                    serde_json::to_value(error.code)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .into(),
                ),
            })
    }
}

impl SyncSource for WireSource {
    fn events_after(
        &mut self,
        session: &str,
        saved: u64,
        max: usize,
    ) -> Result<EventBatch, SourceError> {
        if let Some(batch) = self.crash_batch.take() {
            assert!(!batch.entries.is_empty());
            std::process::exit(CRASH_EXIT);
        }
        let cursor = self.pull_override.take().unwrap_or(saved);
        self.pulls.push(cursor);
        let CoreResult::EventsAfter(batch) =
            self.call(pull_request(session, cursor, max.try_into().unwrap()))?
        else {
            panic!("expected an EventsAfter reply");
        };

        Ok(EventBatch {
            entries: batch.entries,
            latest_cursor: batch.latest_cursor,
        })
    }

    fn ack_cursor(&mut self, session: &str, cursor: u64) -> Result<(), SourceError> {
        assert_eq!(
            self.call(ack_request(session, cursor))?,
            CoreResult::AckCursor
        );
        self.acks.push(cursor);
        Ok(())
    }

    fn snapshot_page(
        &mut self,
        session: &str,
        cursor: u64,
        max: usize,
    ) -> Result<SnapshotPage, SourceError> {
        let CoreResult::GetSessionSnapshot(page) =
            self.call(snapshot_request(session, cursor, max.try_into().unwrap()))?
        else {
            panic!("expected a Snapshot reply");
        };
        self.pages.push((cursor, page.next_cursor, page.has_more));
        if !page.has_more
            && let Some(request) = self.after_snapshot.take()
        {
            let CoreResult::SubmitTurn(turn) = self.call(request)? else {
                panic!("expected a suffix Turn");
            };
            self.tail_turn = Some(turn);
        }
        Ok(serde_json::from_value(serde_json::to_value(page).unwrap()).unwrap())
    }

    fn get_detail(&mut self, session: &str, id: &str) -> Result<DetailPayload, SourceError> {
        let CoreResult::GetDetail(content) = self.call(CoreAction::GetDetail {
            session_id: session.into(),
            detail_ref: id.into(),
        })?
        else {
            panic!("expected a Detail reply");
        };
        Ok(DetailPayload {
            bytes: content.into_bytes(),
            sha256: None,
        })
    }
}

pub async fn sync(path: &Path, peer: &CoreClient, session: &str) -> rovewire_replica::PullReport {
    let mut source = WireSource::new(peer);
    let path = path.to_owned();
    let session = session.to_owned();
    tokio::task::spawn_blocking(move || {
        let replica = Replica::open(path).unwrap();
        let report = replica.pull(&mut source, &session, 256).unwrap();
        assert_eq!(source.acks, [report.confirmed_cursor]);
        report
    })
    .await
    .unwrap()
}
