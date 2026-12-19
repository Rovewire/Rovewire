#[path = "support/restarting.rs"]
mod restarting;
use restarting::RestartingExecutor;

use std::net::{Ipv4Addr, SocketAddr};
use std::time::Duration;

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::host::AttemptContext;
use rovewire_gateway::{
    CoreAction, CoreClient, CoreConfig, CoreResult, DirectMode, ErrorCode, Executor, Gateway,
    GatewayConfig, Lookup, RelayMode, SecretKey,
};
use rovewire_host_adapter::{
    FakeHost, HostAdapter, NativeEntry, NativeEvent, NativeHost, NativeOutcome,
};
use rovewire_protocol::session::{AgentAttemptOutcome, AgentTaskState};
use serde_json::json;
use tempfile::{TempDir, tempdir};
use tokio::sync::oneshot;

const DEADLINE: Duration = Duration::from_secs(10);
const PROFILE: &str = r#"{"schema":"roverire.agent-profile.v1","software":"fixture","permissions":{"workspace_write":false,"network":false,"approval_policy":"never"}}"#;

struct GatedHost {
    fake: FakeHost,
    started: Option<oneshot::Sender<()>>,
    release: std::sync::mpsc::Receiver<()>,
}

impl NativeHost for GatedHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        self.fake.start(context)?;
        self.started.take().unwrap().send(()).unwrap();
        self.release
            .recv_timeout(DEADLINE)
            .map_err(|_| CoreError::Storage("fixture did not reach its release point".into()))
    }

    fn next(&mut self, attempt: &str, after: u64) -> Result<Option<NativeEntry>, CoreError> {
        self.fake.next(attempt, after)
    }
}

struct CrashingHost(FakeHost);

impl NativeHost for CrashingHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        self.0.start(context)?;
        panic!("fixture executor crash after its durable side effect");
    }

    fn next(&mut self, _: &str, _: u64) -> Result<Option<NativeEntry>, CoreError> {
        unreachable!()
    }
}

async fn pair(dir: &TempDir, executor: Box<dyn Executor>) -> (Gateway, Gateway, CoreClient) {
    let server_key = SecretKey::generate();
    let client_key = SecretKey::generate();
    let config = |key, allowed| GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [allowed].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
        deadline: DEADLINE,
    };
    let mut authority = Authority::default();
    let requester = client_key.public().to_string();
    authority.add_member(&requester);
    authority.add_workspace("fixture", dir.path().to_path_buf());
    authority.grant_workspace(&requester, "fixture");
    let client = Gateway::bind(config(client_key.clone(), server_key.public()))
        .await
        .unwrap();
    let server = Gateway::bind_with_core(
        config(server_key, client_key.public()),
        CoreConfig {
            database: dir.path().join("core.db").to_str().unwrap().into(),
            authority,
            executor: Some(executor),
        },
    )
    .await
    .unwrap();
    let client_handle = client.attach();
    let server_handle = server.attach();
    let (peer, incoming) = tokio::join!(
        client_handle.dial(server_handle.addr()),
        server_handle.accept(),
    );
    peer.unwrap();
    (client, server, incoming.unwrap().local_core())
}

async fn create_and_submit(peer: &CoreClient) -> (String, CoreAction) {
    let CoreResult::CreateSession(session) = peer
        .call(CoreAction::CreateSession {
            request_id: "create".into(),
            workspace_id: "fixture".into(),
            profile_json: PROFILE.into(),
        })
        .await
        .unwrap()
    else {
        panic!("expected a Session")
    };
    let id = session.session_id;
    let submit = CoreAction::SubmitTurn {
        request_id: "turn".into(),
        session_id: id.clone(),
        prompt: "fixture input".into(),
    };
    (id, submit)
}

async fn lookup_state(peer: &CoreClient) -> AgentTaskState {
    let CoreResult::Lookup(Lookup::Task(task)) = peer
        .call(CoreAction::Lookup {
            request_id: "turn".into(),
        })
        .await
        .unwrap()
    else {
        panic!("expected a Task")
    };
    task.state
}

fn fake(dir: &TempDir, plan: Vec<NativeEvent>) -> FakeHost {
    FakeHost::open(dir.path().join("host.db"), plan).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn running_turn_leaves_core_queries_and_busy_admission_available() {
    let dir = tempdir().unwrap();
    let (started, wait) = oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let adapter = HostAdapter::open(
        dir.path().join("outbox.db"),
        "fixture",
        GatedHost {
            fake: fake(
                &dir,
                vec![
                    NativeEvent::Output("finished".into()),
                    NativeEvent::Terminal(NativeOutcome::Completed),
                ],
            ),
            started: Some(started),
            release: gate,
        },
    )
    .unwrap();
    let (client, server, peer) = pair(&dir, Box::new(adapter)).await;
    let (id, submit) = create_and_submit(&peer).await;
    let pending = {
        let peer = peer.clone();
        let submit = submit.clone();
        tokio::spawn(async move { peer.call(submit).await })
    };
    tokio::time::timeout(DEADLINE, wait).await.unwrap().unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        let CoreResult::EventsAfter(batch) = peer
            .call(CoreAction::EventsAfter {
                session_id: id.clone(),
                saved_cursor: 0,
                max_entries: 256,
            })
            .await
            .unwrap()
        else {
            panic!("expected visible admission events")
        };
        assert_eq!(batch.latest_cursor, 2);
        assert_eq!(batch.entries[0].event_kind, "user_input");
        let CoreResult::GetSessionSnapshot(snapshot) = peer
            .call(CoreAction::GetSessionSnapshot {
                session_id: id.clone(),
                after_cursor: 0,
                max_entries: 256,
            })
            .await
            .unwrap()
        else {
            panic!("expected a snapshot")
        };
        assert!(snapshot.session.busy);
        assert_eq!(
            snapshot.tasks[0].attempts[0].outcome,
            AgentAttemptOutcome::Running
        );
        assert_eq!(lookup_state(&peer).await, AgentTaskState::Running);
        let CoreResult::SubmitTurn(replay) = peer.call(submit).await.unwrap() else {
            panic!("expected an idempotent admission receipt")
        };
        assert_eq!(
            replay.attempt_id.as_deref(),
            Some(snapshot.tasks[0].attempts[0].attempt_id.as_str())
        );
        assert_eq!(replay.state, AgentTaskState::Running);

        let CoreResult::SubmitTurn(queued) = peer
            .call(CoreAction::SubmitTurn {
                request_id: "busy".into(),
                session_id: id,
                prompt: "wait".into(),
            })
            .await
            .unwrap()
        else {
            panic!("expected a busy admission receipt")
        };
        assert_eq!(queued.state, AgentTaskState::Queued);
        assert!(queued.attempt_id.is_none());
        assert!(!pending.is_finished());
    })
    .await
    .expect("Core queries and admission must finish before the host is released");

    release.send(()).unwrap();
    assert!(
        matches!(pending.await.unwrap().unwrap(), CoreResult::SubmitTurn(reply)
        if reply.state == AgentTaskState::Completed)
    );
    assert_eq!(fake(&dir, vec![]).start_count().unwrap(), 1);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runner_crash_after_start_settles_unknown_and_replay_never_starts_it_again() {
    let dir = tempdir().unwrap();
    let host = CrashingHost(fake(
        &dir,
        vec![NativeEvent::Terminal(NativeOutcome::Completed)],
    ));
    let adapter = HostAdapter::open(dir.path().join("outbox.db"), "fixture", host).unwrap();
    let (client, server, peer) = pair(&dir, Box::new(adapter)).await;
    let (id, submit) = create_and_submit(&peer).await;
    assert_eq!(
        peer.call(submit.clone()).await.unwrap_err().code,
        ErrorCode::GatewayUnavailable
    );
    assert_eq!(lookup_state(&peer).await, AgentTaskState::OutcomeUnknown);
    assert!(
        matches!(peer.call(submit).await.unwrap(), CoreResult::SubmitTurn(reply)
        if reply.state == AgentTaskState::OutcomeUnknown)
    );
    let CoreResult::GetSessionSnapshot(snapshot) = peer
        .call(CoreAction::GetSessionSnapshot {
            session_id: id,
            after_cursor: 0,
            max_entries: 256,
        })
        .await
        .unwrap()
    else {
        panic!("expected a snapshot")
    };
    assert!(!snapshot.session.busy);
    assert_eq!(snapshot.log.len(), 4);
    assert_eq!(fake(&dir, vec![]).start_count().unwrap(), 1);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn required_host_gap_is_reported_via_gateway_and_remains_in_the_log() {
    let dir = tempdir().unwrap();
    let host = fake(
        &dir,
        vec![
            NativeEvent::Unknown {
                name: "unknown-terminal".into(),
                payload: json!({"terminal": "completed"}),
                required: None,
            },
            NativeEvent::Terminal(NativeOutcome::Completed),
        ],
    );
    let adapter = HostAdapter::open(dir.path().join("outbox.db"), "fixture", host).unwrap();
    let (client, server, peer) = pair(&dir, Box::new(adapter)).await;
    let (id, submit) = create_and_submit(&peer).await;
    assert_eq!(
        peer.call(submit).await.unwrap_err().code,
        ErrorCode::ExecutionFailed
    );
    assert_eq!(lookup_state(&peer).await, AgentTaskState::OutcomeUnknown);
    let CoreResult::EventsAfter(batch) = peer
        .call(CoreAction::EventsAfter {
            session_id: id,
            saved_cursor: 0,
            max_entries: 256,
        })
        .await
        .unwrap()
    else {
        panic!("expected an event batch")
    };
    assert_eq!(batch.entries[2].event_kind, "host.event");
    assert_eq!(batch.entries[2].payload["event"], "adaptation_gap.v1");
    assert_eq!(batch.entries[2].payload["optional"], true);
    assert_eq!(batch.latest_cursor, 5);
    assert_eq!(fake(&dir, vec![]).start_count().unwrap(), 1);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restarted_adapter_replays_a_lost_ack_through_gateway_ingress() {
    let dir = tempdir().unwrap();
    let executor = RestartingExecutor {
        outbox: dir.path().join("outbox.db"),
        host: dir.path().join("host.db"),
    };
    let (client, server, peer) = pair(&dir, Box::new(executor)).await;
    let (id, submit) = create_and_submit(&peer).await;
    assert!(
        matches!(peer.call(submit).await.unwrap(), CoreResult::SubmitTurn(reply)
        if reply.state == AgentTaskState::Completed)
    );
    let CoreResult::EventsAfter(batch) = peer
        .call(CoreAction::EventsAfter {
            session_id: id,
            saved_cursor: 0,
            max_entries: 256,
        })
        .await
        .unwrap()
    else {
        panic!("expected an event batch")
    };
    assert_eq!(batch.latest_cursor, 6);
    assert_eq!(
        batch
            .entries
            .iter()
            .map(|entry| entry.session_cursor)
            .collect::<Vec<_>>(),
        [1, 2, 3, 4, 5, 6]
    );
    assert_eq!(batch.entries[2].payload["text"], "replay me");
    assert_eq!(batch.entries[3].payload["text"], "next position");
    assert_eq!(fake(&dir, vec![]).start_count().unwrap(), 1);
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_dispose_drains_the_admitted_attempt_after_closing_client_admission() {
    let dir = tempdir().unwrap();
    let (started, wait) = oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let adapter = HostAdapter::open(
        dir.path().join("outbox.db"),
        "fixture",
        GatedHost {
            fake: fake(
                &dir,
                vec![
                    NativeEvent::Output("committed during shutdown".into()),
                    NativeEvent::Terminal(NativeOutcome::Completed),
                ],
            ),
            started: Some(started),
            release: gate,
        },
    )
    .unwrap();
    let (client, server, peer) = pair(&dir, Box::new(adapter)).await;
    let (_, submit) = create_and_submit(&peer).await;
    let pending = tokio::spawn(async move { peer.call(submit).await });
    tokio::time::timeout(DEADLINE, wait).await.unwrap().unwrap();

    let handle = server.attach();
    let shutdown = tokio::spawn(server.dispose());
    tokio::time::timeout(DEADLINE, async {
        while !handle.is_closed() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    release.send(()).unwrap();
    shutdown.await.unwrap().unwrap();
    let _ = pending.await.unwrap();

    let db = rusqlite::Connection::open(dir.path().join("core.db")).unwrap();
    let (state, outcome, busy): (String, String, bool) = db
        .query_row(
            "SELECT tasks.state, attempts.outcome, sessions.busy FROM attempts
         JOIN tasks USING (task_id) JOIN sessions ON sessions.session_id = tasks.session_id",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (state.as_str(), outcome.as_str(), busy),
        ("completed", "completed", false)
    );
    assert_eq!(fake(&dir, vec![]).start_count().unwrap(), 1);
    client.dispose().await.unwrap();
}
