#[path = "fault_matrix/fixture.rs"]
mod fixture;
#[path = "support/restarting.rs"]
mod restarting;

use std::future::{Future, poll_fn};
use std::path::PathBuf;
use std::process::Stdio;
use std::task::Poll;
use std::time::Duration;

use rovewire_core::CoreError;
use rovewire_core::host::AttemptContext;
use rovewire_gateway::{ApiRequest, ApiResponse, EndpointAddr, ErrorCode, Lookup, SecretKey};
use rovewire_host_adapter::{NativeEntry, NativeEvent, NativeHost, NativeOutcome};
use rovewire_protocol::session::{AgentAttemptOutcome, AgentTaskState};
use rovewire_replica::{DetailView, Replica, ReplicaError, SourceError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::time::{sleep, timeout};

use fixture::*;
use restarting::RestartingExecutor;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn private_relay_runs_two_serial_turns_and_replica_verifies_detail() {
    let lab = Lab::new().await;
    let server = lab.serve(lab.adapter(lab.fake(tool_plan()))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let session = create(&peer, "create").await;
    lab.assert_starts(&[]);
    let id = &session.session_id;
    let path = lab.path("replica.db");
    let replica = Replica::open(&path).unwrap();

    let first = submit(&peer, id, "first").await;
    let first_sync = sync(&path, &peer, id).await;
    let prefix = log(&replica, id);
    assert_eq!(first_sync.confirmed_cursor, prefix.len() as u64);
    assert_eq!(first_sync.confirmed_cursor, first_sync.latest_cursor);
    lab.assert_starts(&[first.attempt_id.as_deref().unwrap()]);

    let second = submit(&peer, id, "second").await;
    let second_sync = sync(&path, &peer, id).await;
    let entries = log(&replica, id);
    assert_eq!(second_sync.confirmed_cursor, second_sync.latest_cursor);
    assert_eq!(entries.len(), prefix.len() + second_sync.inserted);
    assert_eq!(&entries[..prefix.len()], &prefix);
    assert_contiguous(&entries);
    let view = replica.session(id).unwrap().unwrap();
    assert_eq!(view.tasks.len(), 2);
    for turn in [&first, &second] {
        assert_eq!(turn.state, AgentTaskState::Completed);
        let task = view
            .tasks
            .iter()
            .find(|task| task.task_id == turn.task_id)
            .unwrap();
        assert_eq!(task.state, turn.state);
        assert_eq!(task.attempts.len(), 1);
        assert_eq!(Some(&task.attempts[0].attempt_id), turn.attempt_id.as_ref());
        assert_eq!(task.attempts[0].outcome, AgentAttemptOutcome::Completed);
    }

    let acks: (String, i64) = lab
        .core_db()
        .query_row(
            "SELECT peer, cursor FROM acks WHERE session_id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        acks,
        (
            lab.owner.public().to_string(),
            i64::try_from(second_sync.confirmed_cursor).unwrap()
        )
    );
    let reference = tool_detail(&entries);
    let mut source = WireSource::new(&peer);
    let id = id.clone();
    let content = tokio::task::spawn_blocking(move || {
        let DetailView::Verified(bytes) =
            replica.detail(&id, &reference, Some(&mut source)).unwrap()
        else {
            panic!("expected verified detail");
        };
        assert_eq!(
            replica.confirmed_cursor(&id).unwrap(),
            second_sync.confirmed_cursor
        );
        bytes
    })
    .await
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&content).unwrap(),
        json!({"arguments":{"name":"sample"},"result":{"text":"verified detail"}})
    );
    lab.assert_starts(&[
        first.attempt_id.as_deref().unwrap(),
        second.attempt_id.as_deref().unwrap(),
    ]);
    lab.shutdown(server, requester).await;
}

// One runtime thread keeps the server from answering during the initial poll.
#[tokio::test]
async fn lost_create_and_submit_responses_recover_by_original_request_id() {
    let lab = Lab::new().await;
    let (host, started, release) = GatedHost::new(lab.fake(tool_plan()));
    let server = lab.serve(lab.adapter(host)).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let mut unobserved = Box::pin(peer.call(create_request("lost-create")));
    poll_fn(|cx| {
        assert!(unobserved.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    let db = lab.core_db();
    timeout(DEADLINE, async {
        loop {
            if db.query_row(
                "SELECT EXISTS(SELECT 1 FROM requests WHERE peer = ?1 AND request_id = 'lost-create')",
                [lab.owner.public().to_string()], |row| row.get::<_, bool>(0),
            ).unwrap() {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    drop(unobserved);
    peer.detach();

    let peer = link(&requester, &server).await;
    let Lookup::SessionCreated(session) = lookup(&peer, "lost-create").await else {
        panic!("expected durable Session after losing its reply");
    };
    assert_eq!(create(&peer, "lost-create").await, session);
    lab.assert_starts(&[]);
    let id = &session.session_id;
    let request = turn_request(id, "lost-turn");
    let pending = tokio::spawn({
        let peer = peer.clone();
        let request = request.clone();
        async move { peer.call(request).await }
    });
    timeout(DEADLINE, started).await.unwrap().unwrap();
    let before = wait_for_task(&peer, "lost-turn", AgentTaskState::Running).await;
    peer.detach();
    assert_eq!(
        pending.await.unwrap().unwrap_err().code,
        ErrorCode::Disconnected
    );
    release.send(()).unwrap();

    let peer = link(&requester, &server).await;
    let recovered = wait_for_task(&peer, "lost-turn", AgentTaskState::Completed).await;
    assert_eq!(recovered.task_id, before.task_id);
    assert_eq!(recovered.session_id, *id);
    let replay = submit(&peer, id, "lost-turn").await;
    assert_eq!(replay.task_id, recovered.task_id);
    assert_eq!(replay.state, recovered.state);
    let path = lab.path("replica.db");
    sync(&path, &peer, id).await;
    let replica = Replica::open(path).unwrap();
    assert_eq!(replica.session(id).unwrap().unwrap().tasks.len(), 1);
    assert_contiguous(&log(&replica, id));
    lab.assert_starts(&[replay.attempt_id.as_deref().unwrap()]);
    lab.shutdown(server, requester).await;
}

const CRASH_CHILD: &str = "ROVEWIRE_FAULT_MATRIX_REPLICA_CHILD";
const CRASH_TEST: &str = "requester_crash_before_cursor_commit_reconnects_without_duplicates";

#[derive(Deserialize, Serialize)]
struct CrashConfig {
    key: SecretKey,
    server: EndpointAddr,
    relay_url: String,
    replica: PathBuf,
    session: String,
}

async fn crash_requester() {
    let config: CrashConfig = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let client = requester(&config.relay_url, &config.key, config.server.id).await;
    let peer = client.attach().dial(config.server).await.unwrap();
    let mut source = WireSource::new(&peer);
    source.crash_before_apply = true;
    tokio::task::spawn_blocking(move || {
        Replica::open(config.replica)
            .unwrap()
            .pull(&mut source, &config.session, 256)
            .unwrap();
    })
    .await
    .unwrap();
    panic!("the requester did not crash");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requester_crash_before_cursor_commit_reconnects_without_duplicates() {
    if std::env::var_os(CRASH_CHILD).is_some() {
        crash_requester().await;
        return;
    }

    let lab = Lab::new().await;
    let server = lab.serve(lab.adapter(lab.fake(tool_plan()))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let turn = submit(&peer, &id, "turn").await;
    let expected = pull(&peer, &id, 0, 256).await;
    let path = lab.path("replica.db");
    Replica::open(&path).unwrap();
    requester.dispose().await.unwrap();

    let acceptor = server.attach();
    let config = CrashConfig {
        key: lab.owner.clone(),
        server: acceptor.addr(),
        relay_url: lab.relay_url.clone(),
        replica: path.clone(),
        session: id.clone(),
    };
    let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", CRASH_TEST, "--nocapture"])
        .env(CRASH_CHILD, "1")
        .stdin(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(&serde_json::to_vec(&config).unwrap())
        .await
        .unwrap();
    drop(stdin);
    let (incoming, status) = timeout(DEADLINE, async {
        tokio::join!(acceptor.accept(), child.wait())
    })
    .await
    .unwrap();
    incoming.unwrap();
    assert_eq!(status.unwrap().code(), Some(CRASH_EXIT));

    let replica = Replica::open(&path).unwrap();
    assert_eq!(replica.confirmed_cursor(&id).unwrap(), 0);
    assert!(log(&replica, &id).is_empty());
    let ack_count: i64 = lab
        .core_db()
        .query_row(
            "SELECT count(*) FROM acks WHERE session_id = ?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(ack_count, 0);

    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let report = sync(&path, &peer, &id).await;
    assert_eq!(report.inserted, expected.entries.len());
    assert_eq!(report.confirmed_cursor, expected.latest_cursor);
    let mut source = WireSource::new(&peer);
    source.pull_override = Some(0);
    let id = id.clone();
    tokio::task::spawn_blocking(move || {
        let duplicate = replica.pull(&mut source, &id, 256).unwrap();
        assert_eq!(
            (duplicate.inserted, duplicate.duplicates),
            (0, expected.entries.len())
        );
        assert_eq!(source.acks, [expected.latest_cursor]);
        assert_eq!(log(&replica, &id), expected.entries);
        assert_eq!(replica.session(&id).unwrap().unwrap().tasks.len(), 1);
    })
    .await
    .unwrap();
    lab.assert_starts(&[turn.attempt_id.as_deref().unwrap()]);
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stale_cursor_rebuilds_multiple_snapshot_pages_then_chains_live_suffix() {
    let lab = Lab::new().await;
    let plan = (0..260)
        .map(|index| NativeEvent::Output(format!("output {index}")))
        .chain([NativeEvent::Terminal(NativeOutcome::Completed)])
        .collect();
    let server = lab.serve(lab.adapter(lab.fake(plan))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let first = submit(&peer, &id, "prefix").await;
    let mut source = WireSource::new(&peer);
    let replica = Replica::open(lab.path("replica.db")).unwrap();
    let repaired_id = id.clone();
    source.pull_override = Some(u64::MAX);
    source.after_snapshot = Some(turn_request(&id, "suffix"));
    let second = tokio::task::spawn_blocking(move || {
        assert!(matches!(
            replica.pull(&mut source, &repaired_id, 256),
            Err(ReplicaError::Source(SourceError::SnapshotRequired))
        ));
        assert!(source.acks.is_empty());
        let mut report = replica
            .recover_snapshot(&mut source, &repaired_id, 256)
            .unwrap();
        let [(0, first_page, true), (continuation, watermark, false)] = source.pages[..] else {
            panic!("expected two contiguous SnapshotPages");
        };
        assert_eq!(first_page, 256);
        assert_eq!(continuation, first_page);
        assert_eq!(&source.pulls, &[u64::MAX, watermark]);
        assert_eq!(source.acks, [watermark, report.confirmed_cursor]);
        assert_eq!(report.inserted, 256);
        assert_eq!(report.confirmed_cursor, watermark + 256);
        assert!(report.has_more());
        while report.has_more() {
            report = replica.pull(&mut source, &repaired_id, 256).unwrap();
        }
        let entries = log(&replica, &repaired_id);
        assert_contiguous(&entries);
        assert_eq!(entries[watermark as usize].event_kind, "user_input");
        assert_eq!(entries.len() as u64, report.latest_cursor);
        let second = source.tail_turn.unwrap();
        assert_eq!(
            entries[watermark as usize].task_id.as_ref(),
            Some(&second.task_id)
        );
        assert_eq!(
            replica.session(&repaired_id).unwrap().unwrap().tasks.len(),
            2
        );
        second
    })
    .await
    .unwrap();
    lab.assert_starts(&[
        first.attempt_id.as_deref().unwrap(),
        second.attempt_id.as_deref().unwrap(),
    ]);
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unacked_window_and_full_executor_queue_reject_then_recover() {
    let lab = Lab::new().await;
    let (host, started, release) = GatedHost::new(lab.fake(tool_plan()));
    let server = lab.serve(lab.adapter(host)).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let second_link = link(&requester, &server).await;
    let id = create(&peer, "initial").await.session_id;
    let running = tokio::spawn({
        let peer = peer.clone();
        let id = id.clone();
        async move { submit(&peer, &id, "running").await }
    });
    timeout(DEADLINE, started).await.unwrap().unwrap();
    let head = pull(&peer, &id, 0, 1).await;
    assert_eq!(head.entries[0].session_cursor, 1);
    denied(&peer, pull_request(&id, 1, 1), ErrorCode::Backpressure).await;
    assert_eq!(
        peer.call(ack_request(&id, 1)).await.unwrap(),
        ApiResponse::AckCursor
    );
    let next = pull(&peer, &id, 1, 1).await;
    assert_eq!(next.entries[0].session_cursor, 2);
    assert_eq!(
        peer.call(ack_request(&id, 2)).await.unwrap(),
        ApiResponse::AckCursor
    );

    let mut admitted = Vec::new();
    for index in 0..8 {
        let create_id = format!("queued-session-{index}");
        let queued_session = create(&peer, &create_id).await.session_id;
        let request_id = format!("queued-at-runner-{index}");
        let runner_link = if index < 4 { &peer } else { &second_link };
        let pending = tokio::spawn({
            let peer = runner_link.clone();
            let request_id = request_id.clone();
            async move { submit(&peer, &queued_session, &request_id).await }
        });
        wait_for_task(&peer, &request_id, AgentTaskState::Running).await;
        admitted.push(pending);
    }
    let overflow = create(&peer, "overflow-session").await.session_id;
    let overflow_request = turn_request(&overflow, "overflow-turn");
    let refused = peer.call(overflow_request).await.unwrap_err();
    assert_eq!(refused.code, ErrorCode::Backpressure);
    assert_eq!(refused.message, "executor queue full");
    assert_eq!(lookup(&peer, "overflow-turn").await, Lookup::NotFound);
    let empty = snapshot(&peer, &overflow).await;
    assert!(empty.log.is_empty() && empty.tasks.is_empty());

    let busy = submit(&peer, &id, "busy-session").await;
    assert_eq!(
        (busy.state, busy.attempt_id),
        (AgentTaskState::Queued, None)
    );
    assert_eq!(lab.fake(vec![]).start_count().unwrap(), 1);
    release.send(()).unwrap();
    let mut executed = vec![running.await.unwrap().attempt_id.unwrap()];
    for pending in admitted {
        let turn = pending.await.unwrap();
        assert_eq!(turn.state, AgentTaskState::Completed);
        executed.push(turn.attempt_id.unwrap());
    }
    let recovered = submit(&peer, &overflow, "overflow-turn").await;
    assert_eq!(recovered.state, AgentTaskState::Completed);
    executed.push(recovered.attempt_id.unwrap());
    let expected: Vec<_> = executed.iter().map(String::as_str).collect();
    let path = lab.path("replica.db");
    sync(&path, &second_link, &id).await;
    let view = Replica::open(path).unwrap().session(&id).unwrap().unwrap();
    let queued = view
        .tasks
        .iter()
        .find(|task| task.task_id == busy.task_id)
        .unwrap();
    assert_eq!(queued.state, AgentTaskState::Queued);
    assert!(queued.attempts.is_empty());
    lab.assert_starts(&expected);
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authenticated_requesters_are_isolated_and_workspace_profile_detail_are_guarded() {
    let lab = Lab::new().await;
    let server = lab.serve(lab.adapter(lab.fake(tool_plan()))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let other = lab.requester(&lab.other).await;
    let stranger = link(&other, &server).await;
    let session = create(&peer, "shared-id").await;
    let id = &session.session_id;
    let turn = submit(&peer, id, "private-turn").await;
    let path = lab.path("replica.db");
    sync(&path, &peer, id).await;
    let reference = tool_detail(&log(&Replica::open(path).unwrap(), id));

    assert_eq!(lookup(&stranger, "shared-id").await, Lookup::NotFound);
    assert_eq!(lookup(&stranger, "private-turn").await, Lookup::NotFound);
    let own = create(&stranger, "shared-id").await;
    assert_eq!(own.owner, lab.other.public().to_string());
    assert_ne!(own.session_id, *id);
    assert_eq!(
        lookup(&peer, "shared-id").await,
        Lookup::SessionCreated(session.clone())
    );
    assert_eq!(
        lookup(&stranger, "shared-id").await,
        Lookup::SessionCreated(own.clone())
    );

    for request in [
        turn_request(id, "stolen-turn"),
        pull_request(id, 0, 1),
        snapshot_request(id, 0, 1),
        ack_request(id, 1),
        detail_request(id, &reference),
        ApiRequest::CreateSession {
            request_id: "workspace-escalation".into(),
            workspace_id: "ungranted".into(),
            profile_json: PROFILE.into(),
        },
        ApiRequest::CreateSession {
            request_id: "profile-escalation".into(),
            workspace_id: "fixture".into(),
            profile_json: PROFILE.replace("\"network\":false", "\"network\":true"),
        },
    ] {
        denied(&stranger, request, ErrorCode::GrantDenied).await;
    }
    for id in ["stolen-turn", "workspace-escalation", "profile-escalation"] {
        assert_eq!(lookup(&stranger, id).await, Lookup::NotFound);
    }
    assert!(snapshot(&stranger, &own.session_id).await.log.is_empty());
    lab.assert_starts(&[turn.attempt_id.as_deref().unwrap()]);
    other.dispose().await.unwrap();
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn observed_revocation_denies_replay_snapshot_detail_and_held_subscription() {
    let lab = Lab::new().await;
    let server = lab.serve(lab.adapter(lab.fake(tool_plan()))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let turn = submit(&peer, &id, "turn").await;
    let path = lab.path("replica.db");
    let committed = sync(&path, &peer, &id).await.confirmed_cursor;
    let replica = Replica::open(&path).unwrap();
    let retained = log(&replica, &id);
    let detail = tool_detail(&retained);
    let held = pull(&peer, &id, 0, 1).await;
    denied(&peer, pull_request(&id, 1, 1), ErrorCode::Backpressure).await;
    assert_eq!(server.revoke_member(lab.owner.public()).await.unwrap(), 1);
    denied(&peer, lookup_request("turn"), ErrorCode::Revoked).await;
    for request in [
        create_request("create"),
        turn_request(&id, "turn"),
        turn_request(&id, "new-turn"),
        pull_request(&id, 1, 1),
        ack_request(&id, committed.max(held.entries[0].session_cursor)),
        snapshot_request(&id, 0, 256),
        detail_request(&id, &detail),
    ] {
        denied(&peer, request, ErrorCode::Revoked).await;
    }
    peer.detach();
    let reconnected = link(&requester, &server).await;
    denied(
        &reconnected,
        pull_request(&id, committed, 1),
        ErrorCode::Revoked,
    )
    .await;
    let reopened = Replica::open(&path).unwrap();
    assert_eq!(reopened.confirmed_cursor(&id).unwrap(), committed);
    assert_eq!(log(&reopened, &id), retained);
    lab.assert_starts(&[turn.attempt_id.as_deref().unwrap()]);
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adapter_reopens_outbox_and_replays_unacked_ingress_before_resuming() {
    let lab = Lab::new().await;
    let server = lab
        .serve(RestartingExecutor {
            outbox: lab.path("outbox.db"),
            host: lab.path("host.db"),
        })
        .await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let turn = submit(&peer, &id, "turn").await;
    assert_eq!(turn.state, AgentTaskState::Completed);

    let path = lab.path("replica.db");
    assert_eq!(sync(&path, &peer, &id).await.confirmed_cursor, 6);
    let entries = log(&Replica::open(path).unwrap(), &id);
    assert_contiguous(&entries);
    assert_eq!(entries[2].payload["text"], "replay me");
    assert_eq!(entries[3].payload["text"], "next position");
    assert_eq!(entries.len(), 6);
    assert_eq!(submit(&peer, &id, "turn").await, turn);
    assert!(pull(&peer, &id, 6, 1).await.entries.is_empty());
    lab.assert_starts(&[turn.attempt_id.as_deref().unwrap()]);
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn corrupted_detail_digest_is_withheld_by_core_and_replica() {
    let lab = Lab::new().await;
    let server = lab.serve(lab.adapter(lab.fake(tool_plan()))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let turn = submit(&peer, &id, "turn").await;
    let path = lab.path("replica.db");
    let cursor = sync(&path, &peer, &id).await.confirmed_cursor;
    let replica = Replica::open(path).unwrap();
    let reference = tool_detail(&log(&replica, &id));
    assert!(matches!(
        peer.call(detail_request(&id, &reference)).await.unwrap(),
        ApiResponse::GetDetail(_)
    ));

    let mut wrong_pin = reference.clone();
    wrong_pin.sha256 = Some("0".repeat(64));
    let mut source = WireSource::new(&peer);
    let replica_id = id.clone();
    let (replica, reference) = tokio::task::spawn_blocking(move || {
        assert!(matches!(
            replica.detail(&replica_id, &wrong_pin, Some(&mut source)),
            Err(ReplicaError::DetailIntegrity)
        ));
        assert_eq!(
            replica.detail(&replica_id, &reference, None).unwrap(),
            DetailView::ReconnectRequired
        );
        (replica, reference)
    })
    .await
    .unwrap();

    assert_eq!(
        lab.core_db()
            .execute(
                "UPDATE details SET digest = ?1 WHERE session_id = ?2 AND detail_ref = ?3",
                [&"0".repeat(64), &id, &reference.id],
            )
            .unwrap(),
        1
    );
    denied(
        &peer,
        detail_request(&id, &reference),
        ErrorCode::GatewayUnavailable,
    )
    .await;
    let mut source = WireSource::new(&peer);
    let replica_id = id.clone();
    tokio::task::spawn_blocking(move || {
        assert!(matches!(
            replica.detail(&replica_id, &reference, Some(&mut source)),
            Err(ReplicaError::Source(SourceError::Failed(code))) if code == "gateway_unavailable"
        ));
        assert_eq!(
            replica.detail(&replica_id, &reference, None).unwrap(),
            DetailView::ReconnectRequired
        );
        assert_eq!(replica.confirmed_cursor(&replica_id).unwrap(), cursor);
    })
    .await
    .unwrap();
    let empty = pull(&peer, &id, cursor, 1).await;
    assert_eq!(empty.latest_cursor, cursor);
    assert!(empty.entries.is_empty());
    lab.assert_starts(&[turn.attempt_id.as_deref().unwrap()]);
    lab.shutdown(server, requester).await;
}

struct CrashingHost(GatedHost);

impl NativeHost for CrashingHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        self.0.start(context)?;
        panic!("fixture crashed after its durable start");
    }

    fn next(&mut self, _: &str, _: u64) -> Result<Option<NativeEntry>, CoreError> {
        unreachable!()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_attempt_crash_is_durable_and_same_request_never_restarts_host() {
    let lab = Lab::new().await;
    let (host, started, release) = GatedHost::new(lab.fake(tool_plan()));
    let server = lab.serve(lab.adapter(CrashingHost(host))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let pending = tokio::spawn({
        let peer = peer.clone();
        let request = turn_request(&id, "crash");
        async move { peer.call(request).await }
    });
    timeout(DEADLINE, started).await.unwrap().unwrap();
    let task = wait_for_task(&peer, "crash", AgentTaskState::Running).await;
    let before = snapshot(&peer, &id).await;
    let attempt_id = &before.tasks[0].attempts[0].attempt_id;
    lab.assert_starts(&[attempt_id]);
    release.send(()).unwrap();
    assert_eq!(
        pending.await.unwrap().unwrap_err().code,
        ErrorCode::GatewayUnavailable
    );
    let settled = wait_for_task(&peer, "crash", AgentTaskState::OutcomeUnknown).await;
    assert_eq!(settled.task_id, task.task_id);
    let after = snapshot(&peer, &id).await;
    assert!(!after.session.busy);
    assert_eq!(
        after.tasks[0].attempts[0].outcome,
        AgentAttemptOutcome::OutcomeUnknown
    );
    server.dispose().await.unwrap();

    let server = lab.serve(lab.adapter(lab.fake(tool_plan()))).await;
    let peer = link(&requester, &server).await;
    assert_eq!(lookup(&peer, "crash").await, Lookup::Task(settled));
    let replay = submit(&peer, &id, "crash").await;
    assert_eq!(replay.attempt_id.as_ref(), Some(attempt_id));
    assert_eq!(replay.state, AgentTaskState::OutcomeUnknown);
    assert_eq!(snapshot(&peer, &id).await, after);
    let path = lab.path("replica.db");
    sync(&path, &peer, &id).await;
    let replica = Replica::open(path).unwrap();
    let view = replica.session(&id).unwrap().unwrap();
    assert_eq!(
        view.tasks[0].attempts[0].outcome,
        AgentAttemptOutcome::OutcomeUnknown
    );
    assert_eq!(log(&replica, &id), after.log);
    lab.assert_starts(&[attempt_id]);
    lab.shutdown(server, requester).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dynamic_optional_host_event_advances_cursor_without_blocking_replay() {
    let lab = Lab::new().await;
    let plan = vec![
        NativeEvent::Optional {
            name: "future_progress".into(),
        },
        NativeEvent::Output("after extension".into()),
        NativeEvent::Terminal(NativeOutcome::Completed),
    ];
    let server = lab.serve(lab.adapter(lab.fake(plan))).await;
    let requester = lab.owner_gateway().await;
    let peer = link(&requester, &server).await;
    let id = create(&peer, "create").await.session_id;
    let turn = submit(&peer, &id, "turn").await;
    let path = lab.path("replica.db");
    let replica = Replica::open(&path).unwrap();
    let report = sync(&path, &peer, &id).await;
    let entries = log(&replica, &id);
    assert_contiguous(&entries);
    let extension = entries
        .iter()
        .position(|entry| entry.event_kind == "host.event")
        .unwrap();
    assert_eq!(entries[extension].payload["event"], "future_progress.v1");
    assert_eq!(entries[extension].payload["optional"], true);
    assert_eq!(entries[extension + 1].payload["text"], "after extension");
    assert_eq!(
        entries[extension + 1].session_cursor,
        entries[extension].session_cursor + 1
    );
    assert_eq!(
        report.confirmed_cursor,
        entries.last().unwrap().session_cursor
    );
    assert_eq!(
        replica.session(&id).unwrap().unwrap().tasks[0].state,
        AgentTaskState::Completed
    );
    assert_eq!(submit(&peer, &id, "turn").await, turn);
    assert!(
        pull(&peer, &id, report.confirmed_cursor, 1)
            .await
            .entries
            .is_empty()
    );
    lab.assert_starts(&[turn.attempt_id.as_deref().unwrap()]);
    lab.shutdown(server, requester).await;
}
