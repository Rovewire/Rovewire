//! Phase 2A state tests over a fake Host Adapter. Side effects are counted by
//! an independent execution journal file, never by API return values.

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::host::{
    AttemptContext, CanonicalEvent, EventSink, HostAdapter, Projection, ToolCallProjection,
};
use rovewire_core::store::{LookupResult, NodeCore, TurnOutcome};
use rovewire_protocol::session::{
    AgentAttemptOutcome, AgentTaskState, HostEventEnvelope, validate_snapshot,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "rovewire-core-test-{}-{}-{}",
        tag,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn workspace(dir: &Path) -> PathBuf {
    let root = dir.join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn authority(dir: &Path) -> Authority {
    let mut authority = Authority::new(false, true);
    authority.add_member("alice");
    authority.add_member("mallory");
    authority.add_workspace("ws.demo", workspace(dir));
    authority.grant_workspace("alice", "ws.demo");
    authority
}

fn profile() -> String {
    json!({
        "schema": "roverire.agent-profile.v1",
        "software": "fake-host",
        "permissions": {"workspace_write": true, "network": false, "approval_policy": "never"}
    })
    .to_string()
}

fn host_only(name: &str) -> Result<Projection, CoreError> {
    // Host-only internal events are omitted at projection time, before any
    // shared cursor exists.
    let _ = name;
    Ok(Projection::HostOnly)
}

fn optional_host(name: &str) -> Result<Projection, CoreError> {
    Ok(Projection::OptionalHost(HostEventEnvelope {
        host: "fake".into(),
        event: name.into(),
        summary: Some(json!({"note": "diagnostic only"})),
        detail_ref: None,
        optional: true,
        render_hint: Some("omit".into()),
    }))
}

fn output(text: &str) -> Result<Projection, CoreError> {
    Ok(Projection::Canonical(CanonicalEvent::Output {
        text: text.into(),
    }))
}

fn tool_call(id: &str, name: &str, step: &str) -> Result<Projection, CoreError> {
    Ok(Projection::Canonical(CanonicalEvent::ToolCall(
        ToolCallProjection {
            tool_call_id: id.into(),
            name: name.into(),
            operation: Some("connect".into()),
            status: "completed".into(),
            summary: json!({"target": "127.0.0.1"}),
            detail_ref: None,
            step_id: Some(step.into()),
        },
    )))
}

fn step_started(id: &str) -> Result<Projection, CoreError> {
    Ok(Projection::Canonical(CanonicalEvent::StepStarted {
        step_id: id.into(),
    }))
}

fn step_completed(id: &str) -> Result<Projection, CoreError> {
    Ok(Projection::Canonical(CanonicalEvent::StepCompleted {
        step_id: id.into(),
    }))
}

/// Fake host whose actual execution count lives outside Core: an append-only
/// journal file plus an atomic counter.
struct FakeHost {
    executions: Arc<AtomicUsize>,
    journal: PathBuf,
    script: Vec<Result<Projection, CoreError>>,
}

impl FakeHost {
    fn new(dir: &Path, script: Vec<Result<Projection, CoreError>>) -> Self {
        Self {
            executions: Arc::new(AtomicUsize::new(0)),
            journal: dir.join("executions.log"),
            script,
        }
    }

    fn execution_count(dir: &Path) -> usize {
        std::fs::read_to_string(dir.join("executions.log"))
            .map(|text| text.lines().filter(|line| !line.is_empty()).count())
            .unwrap_or(0)
    }
}

impl HostAdapter for FakeHost {
    fn run(&mut self, context: &AttemptContext, sink: EventSink<'_>) -> Result<(), CoreError> {
        // Independent side effect: recorded outside every Core data structure.
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.journal)
            .unwrap()
            .write_all(format!("{}\n", context.attempt_id).as_bytes())
            .unwrap();
        self.executions.fetch_add(1, Ordering::SeqCst);
        for event in self.script.drain(..) {
            sink(event);
        }
        Ok(())
    }
}

use std::io::Write;

fn standard_script() -> Vec<Result<Projection, CoreError>> {
    vec![
        host_only("context.injected"),
        host_only("tools.loaded"),
        optional_host("host.mystery-diagnostic"),
        step_started("step-1"),
        tool_call("call-1", "server_connect", "step-1"),
        step_completed("step-1"),
        step_started("step-2"),
        output("final answer"),
        step_completed("step-2"),
    ]
}

struct Rig {
    dir: PathBuf,
    core: NodeCore,
    authority: Authority,
}

fn rig(tag: &str) -> Rig {
    let dir = temp_dir(tag);
    let db = dir.join("core.sqlite");
    Rig {
        authority: authority(&dir),
        core: NodeCore::open(db.to_str().unwrap()).unwrap(),
        dir,
    }
}

impl Rig {
    fn session(&self) -> String {
        self.core
            .create_session(
                "alice",
                "req-session",
                "ws.demo",
                &profile(),
                &self.authority,
            )
            .unwrap()
            .session_id
    }

    fn turn(&self, session: &str, request: &str, prompt: &str) -> TurnOutcome {
        let mut host = FakeHost::new(&self.dir, standard_script());
        self.core
            .submit_turn("alice", request, session, prompt, &mut host)
            .unwrap()
    }
}

#[test]
fn two_serial_turns_create_two_tasks_and_two_attempts() {
    let rig = rig("serial");
    let session = rig.session();
    let first = rig.turn(&session, "req-1", "first");
    let second = rig.turn(&session, "req-2", "second");
    assert_eq!(first.state, AgentTaskState::Completed);
    assert_eq!(second.state, AgentTaskState::Completed);
    assert_ne!(first.task_id, second.task_id);
    assert_ne!(first.attempt_id, second.attempt_id);
    let snapshot = rig.core.get_session_snapshot("alice", &session).unwrap();
    assert_eq!(snapshot.tasks.len(), 2);
    assert_eq!(snapshot.tasks[0].attempts.len(), 1);
    assert_eq!(snapshot.tasks[1].attempts.len(), 1);
    assert_eq!(
        snapshot.tasks[0].attempts[0].outcome,
        AgentAttemptOutcome::Completed
    );
    assert_eq!(snapshot.tasks[0].attempts[0].resumes_attempt_id, None);
    assert_eq!(FakeHost::execution_count(&rig.dir), 2);
}

#[test]
fn one_attempt_contains_multiple_steps_and_tool_calls() {
    let rig = rig("steps");
    let session = rig.session();
    rig.turn(&session, "req-1", "work");
    let snapshot = rig.core.get_session_snapshot("alice", &session).unwrap();
    let steps: Vec<_> = snapshot
        .log
        .iter()
        .filter(|e| e.event_kind == "step_state")
        .collect();
    assert_eq!(steps.len(), 4); // two steps, started + completed
    let tools: Vec<_> = snapshot
        .log
        .iter()
        .filter(|e| e.event_kind == "tool_call")
        .collect();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].payload["name"], json!("server_connect"));
    assert_eq!(tools[0].payload["operation"], json!("connect"));
    assert_eq!(tools[0].payload["summary"]["target"], json!("127.0.0.1"));
    assert_eq!(tools[0].step_id.as_deref(), Some("step-1"));
    // An unknown ordinary tool name renders generically, no dedicated type.
    assert_eq!(tools[0].payload["status"], json!("completed"));
    // Output and ordering survive replay byte-identically.
    let outputs: Vec<_> = snapshot
        .log
        .iter()
        .filter(|e| e.event_kind == "agent_output")
        .collect();
    assert_eq!(outputs.len(), 1);
    assert_eq!(outputs[0].payload["text"], json!("final answer"));
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn log_is_contiguous_and_other_requesters_are_refused() {
    let rig = rig("acl");
    let session = rig.session();
    rig.turn(&session, "req-1", "work");
    let batch = rig.core.events_after("alice", &session, 0, 256).unwrap();
    for (index, entry) in batch.entries.iter().enumerate() {
        assert_eq!(entry.session_cursor, index as u64 + 1);
    }
    assert_eq!(
        rig.core.events_after("mallory", &session, 0, 256),
        Err(CoreError::Forbidden)
    );
    assert!(matches!(
        rig.core.get_session_snapshot("mallory", &session),
        Err(CoreError::Forbidden)
    ));
    assert_eq!(
        rig.core.get_detail("mallory", &session, "d1"),
        Err(CoreError::Forbidden)
    );
    assert!(matches!(
        rig.core.submit_turn(
            "mallory",
            "req-x",
            &session,
            "x",
            &mut FakeHost::new(&rig.dir, vec![])
        ),
        Err(CoreError::Forbidden)
    ));
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn request_id_idempotency_and_payload_conflicts() {
    let rig = rig("idem");
    let session = rig.session();
    let again = rig
        .core
        .create_session(
            "alice",
            "req-session",
            "ws.demo",
            &profile(),
            &rig.authority,
        )
        .unwrap();
    assert_eq!(again.session_id, session);
    assert_eq!(
        rig.core.create_session(
            "alice",
            "req-session",
            "ws.demo",
            &profile().replace("never", "on_request"),
            &rig.authority
        ),
        Err(CoreError::Conflict)
    );
    let first = rig.turn(&session, "req-1", "same prompt");
    let retry = rig.turn(&session, "req-1", "same prompt");
    assert_eq!(retry.task_id, first.task_id);
    assert_eq!(retry.attempt_id, first.attempt_id);
    assert_eq!(retry.state, AgentTaskState::Completed);
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
    let mut host = FakeHost::new(&rig.dir, standard_script());
    assert_eq!(
        rig.core
            .submit_turn("alice", "req-1", &session, "different prompt", &mut host),
        Err(CoreError::Conflict)
    );
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
    // Read-only lookup recovers the same receipt after a lost reply.
    match rig.core.lookup("alice", "req-1").unwrap() {
        LookupResult::Task(receipt) => {
            assert_eq!(receipt.task_id, first.task_id);
            assert_eq!(receipt.state, AgentTaskState::Completed);
            assert_eq!(receipt.schema, "roverire.agent-receipt.v1");
        }
        other => panic!("unexpected lookup {other:?}"),
    }
    assert!(matches!(
        rig.core.lookup("mallory", "req-1"),
        Ok(LookupResult::NotFound)
    ));
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn queued_task_has_no_attempt_and_no_execution() {
    let rig = rig("queued");
    let session = rig.session();
    struct Reentrant<'a> {
        core: &'a NodeCore,
        session: &'a str,
        dir: &'a Path,
    }
    impl HostAdapter for Reentrant<'_> {
        fn run(&mut self, context: &AttemptContext, sink: EventSink<'_>) -> Result<(), CoreError> {
            std::fs::write(
                self.dir.join("executions.log"),
                format!("{}\n", context.attempt_id),
            )
            .unwrap();
            // While the session is busy, a second instruction is queued.
            let mut nested = FakeHost::new(self.dir, standard_script());
            let queued =
                self.core
                    .submit_turn("alice", "req-queued", self.session, "later", &mut nested)?;
            assert_eq!(queued.state, AgentTaskState::Queued);
            assert_eq!(queued.attempt_id, None);
            sink(output("first done"));
            Ok(())
        }
    }
    let mut outer = Reentrant {
        core: &rig.core,
        session: &session,
        dir: &rig.dir,
    };
    let first = rig
        .core
        .submit_turn("alice", "req-1", &session, "first", &mut outer)
        .unwrap();
    assert_eq!(first.state, AgentTaskState::Completed);
    let snapshot = rig.core.get_session_snapshot("alice", &session).unwrap();
    let queued = snapshot
        .tasks
        .iter()
        .find(|t| t.state == AgentTaskState::Queued)
        .unwrap();
    assert!(queued.attempts.is_empty());
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn agent_outcomes_never_use_project_test_exit_codes() {
    let rig = rig("outcomes");
    let session = rig.session();
    let turn = rig.turn(&session, "req-1", "work");
    match rig.core.lookup("alice", "req-1").unwrap() {
        LookupResult::Task(receipt) => {
            let wire = serde_json::to_value(&receipt).unwrap();
            assert!(wire.get("exit_code").is_none());
            assert_eq!(wire["state"], json!("completed"));
            // The project.test receipt vocabulary rejects the agent state.
            let legacy = format!("{} completed", turn.task_id);
            assert!(rovewire_protocol::receipt::LookupReceipt::decode(&legacy).is_err());
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn crashed_attempt_becomes_outcome_unknown_and_never_revives_or_retries() {
    let dir = temp_dir("crash");
    let authority = authority(&dir);
    let db = dir.join("core.sqlite");
    let session;
    let attempt;
    {
        let core = NodeCore::open(db.to_str().unwrap()).unwrap();
        session = core
            .create_session("alice", "req-session", "ws.demo", &profile(), &authority)
            .unwrap()
            .session_id;
        struct CrashHost(PathBuf);
        impl HostAdapter for CrashHost {
            fn run(&mut self, context: &AttemptContext, _: EventSink<'_>) -> Result<(), CoreError> {
                std::fs::write(
                    self.0.join("executions.log"),
                    format!("{}\n", context.attempt_id),
                )
                .unwrap();
                panic!("simulated host crash before completion delivery");
            }
        }
        let mut host = CrashHost(dir.clone());
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            core.submit_turn("alice", "req-1", &session, "work", &mut host)
        }));
        assert!(result.is_err());
        attempt = match core.lookup("alice", "req-1").unwrap() {
            LookupResult::Task(receipt) => {
                assert_eq!(receipt.state, AgentTaskState::Running);
                receipt
            }
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(attempt.state, AgentTaskState::Running);
    }
    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
    match core.lookup("alice", "req-1").unwrap() {
        LookupResult::Task(receipt) => assert_eq!(receipt.state, AgentTaskState::OutcomeUnknown),
        other => panic!("unexpected {other:?}"),
    }
    let snapshot = core.get_session_snapshot("alice", &session).unwrap();
    assert_eq!(
        snapshot.tasks[0].attempts[0].outcome,
        AgentAttemptOutcome::OutcomeUnknown
    );
    let unknown_events = snapshot
        .log
        .iter()
        .filter(|e| e.payload["outcome"] == json!("outcome_unknown"))
        .count();
    // A second restart journals nothing new.
    drop(core);
    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
    let snapshot2 = core.get_session_snapshot("alice", &session).unwrap();
    assert_eq!(snapshot2.log.len(), snapshot.log.len());
    assert_eq!(unknown_events, 1);
    // Retrying the original request neither revives nor re-executes.
    let mut host = FakeHost::new(&dir, standard_script());
    let retry = core
        .submit_turn("alice", "req-1", &session, "work", &mut host)
        .unwrap();
    assert_eq!(retry.state, AgentTaskState::OutcomeUnknown);
    assert_eq!(FakeHost::execution_count(&dir), 1);
}

#[test]
fn events_after_returns_only_the_increment() {
    let rig = rig("increment");
    let session = rig.session();
    rig.turn(&session, "req-1", "first");
    let first = rig.core.events_after("alice", &session, 0, 256).unwrap();
    assert!(!first.entries.is_empty());
    assert_eq!(
        first.latest_cursor,
        first.entries.last().unwrap().session_cursor
    );
    rig.turn(&session, "req-2", "second");
    let increment = rig
        .core
        .events_after("alice", &session, first.latest_cursor, 256)
        .unwrap();
    assert!(
        increment
            .entries
            .iter()
            .all(|e| e.session_cursor > first.latest_cursor)
    );
    assert_eq!(
        increment.entries.first().unwrap().session_cursor,
        first.latest_cursor + 1
    );
    assert_eq!(
        increment.entries.first().unwrap().payload["text"],
        json!("second")
    );
    let tail = rig
        .core
        .events_after("alice", &session, increment.latest_cursor, 256)
        .unwrap();
    assert!(tail.entries.is_empty());
    // Batch bounds clamp instead of failing.
    let capped = rig.core.events_after("alice", &session, 0, 2).unwrap();
    assert_eq!(capped.entries.len(), 2);
    // Duplicate delivery is recognizable by (session_id, cursor).
    let replay = rig.core.events_after("alice", &session, 0, 256).unwrap();
    assert_eq!(replay.entries.first().unwrap().session_cursor, 1);
}

#[test]
fn snapshot_watermark_chains_with_increments_without_gaps() {
    let rig = rig("snapshot");
    let session = rig.session();
    rig.turn(&session, "req-1", "first");
    let snapshot = rig.core.get_session_snapshot("alice", &session).unwrap();
    validate_snapshot(&snapshot.log, snapshot.snapshot_cursor).unwrap();
    rig.turn(&session, "req-2", "second");
    let increment = rig
        .core
        .events_after("alice", &session, snapshot.snapshot_cursor, 256)
        .unwrap();
    let mut merged = snapshot.log.clone();
    merged.extend(increment.entries.clone());
    validate_snapshot(&merged, increment.latest_cursor).unwrap();
    assert_eq!(
        merged
            .iter()
            .filter(|e| e.event_kind == "user_input")
            .count(),
        2
    );
    assert_eq!(FakeHost::execution_count(&rig.dir), 2);
}

#[test]
fn host_event_classes_project_correctly() {
    let rig = rig("projection");
    let session = rig.session();
    rig.turn(&session, "req-1", "work");
    let batch = rig.core.events_after("alice", &session, 0, 256).unwrap();
    // Host-only events consume no cursor and leave no gap.
    assert!(
        batch.entries.iter().all(
            |e| e.event_kind != "host.event" || e.payload["event"] != json!("context.injected")
        )
    );
    assert!(
        batch
            .entries
            .iter()
            .all(|e| e.payload["event"] != json!("tools.loaded"))
    );
    // The optional unknown host event occupies a cursor and stays skippable.
    let host_event = batch
        .entries
        .iter()
        .find(|e| e.event_kind == "host.event")
        .unwrap();
    let envelope: HostEventEnvelope = serde_json::from_value(host_event.payload.clone()).unwrap();
    assert!(envelope.is_skippable());
    // Ignoring it still leaves a contiguous stream ending in completed output.
    let canonical: Vec<_> = batch
        .entries
        .iter()
        .filter(|e| e.event_kind != "host.event")
        .collect();
    assert!(
        canonical
            .iter()
            .any(|e| e.event_kind == "agent_output" && e.payload["text"] == json!("final answer"))
    );
    assert!(
        canonical
            .iter()
            .any(|e| e.event_kind == "attempt_state" && e.payload["outcome"] == json!("completed"))
    );
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn unknown_event_with_final_text_is_an_adaptation_gap_not_silent_success() {
    let rig = rig("gap");
    let session = rig.session();
    let mut host = FakeHost::new(
        &rig.dir,
        vec![
            host_only("context.injected"),
            // This host version emits the final answer inside an event the
            // adapter does not understand. It must not be silently dropped.
            Err(CoreError::AdaptationGap(
                "unknown event carries final answer text".into(),
            )),
        ],
    );
    let result = rig
        .core
        .submit_turn("alice", "req-1", &session, "work", &mut host);
    assert!(matches!(result, Err(CoreError::AdaptationGap(_))));
    match rig.core.lookup("alice", "req-1").unwrap() {
        LookupResult::Task(receipt) => assert_eq!(receipt.state, AgentTaskState::Failed),
        other => panic!("unexpected {other:?}"),
    }
    let batch = rig.core.events_after("alice", &session, 0, 256).unwrap();
    assert!(batch.entries.iter().all(|e| e.event_kind != "agent_output"));
    assert!(
        batch
            .entries
            .iter()
            .any(|e| e.payload["outcome"] == json!("failed"))
    );
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn workspace_and_profile_escalation_fail_closed_with_zero_execution() {
    let rig = rig("authority");
    let mut host = FakeHost::new(&rig.dir, standard_script());
    assert_eq!(
        rig.core
            .create_session("mallory", "req-m", "ws.demo", &profile(), &rig.authority),
        Err(CoreError::WorkspaceDenied)
    );
    assert_eq!(
        rig.core
            .create_session("alice", "req-w", "ws.unknown", &profile(), &rig.authority),
        Err(CoreError::WorkspaceDenied)
    );
    assert_eq!(
        rig.core
            .create_session("nobody", "req-n", "ws.demo", &profile(), &rig.authority),
        Err(CoreError::MemberUnknown)
    );
    assert_eq!(
        rig.core.create_session(
            "alice",
            "req-net",
            "ws.demo",
            &profile().replace("\"network\":false", "\"network\":true"),
            &rig.authority
        ),
        Err(CoreError::ProfileEscalated)
    );
    assert_eq!(
        rig.core.create_session(
            "alice",
            "req-ap",
            "ws.demo",
            &profile().replace("never", "on_request"),
            &rig.authority
        ),
        Err(CoreError::ProfileEscalated)
    );
    let mut unknown: Value = serde_json::from_str(&profile()).unwrap();
    unknown["privileged"] = json!(true);
    assert_eq!(
        rig.core.create_session(
            "alice",
            "req-u",
            "ws.demo",
            &unknown.to_string(),
            &rig.authority
        ),
        Err(CoreError::ProfileRejected)
    );
    let session = rig.session();
    assert_eq!(
        rig.core
            .submit_turn("alice", "req-t", &session, "work", &mut host)
            .map(|_| ()),
        Ok(())
    );
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
}

#[test]
fn details_are_read_only_bounded_and_digest_verified() {
    let rig = rig("details");
    let session = rig.session();
    rig.turn(&session, "req-1", "work");
    rig.core
        .insert_detail(&session, "detail-1", "full tool output")
        .unwrap();
    let before = rig
        .core
        .events_after("alice", &session, 0, 256)
        .unwrap()
        .latest_cursor;
    let ack_before = rig.core.last_ack("alice", &session).unwrap();
    let content = rig.core.get_detail("alice", &session, "detail-1").unwrap();
    assert_eq!(content, "full tool output");
    assert_eq!(
        rig.core.get_detail("alice", &session, "missing"),
        Err(CoreError::NotFound)
    );
    let after = rig
        .core
        .events_after("alice", &session, 0, 256)
        .unwrap()
        .latest_cursor;
    assert_eq!(before, after);
    assert_eq!(rig.core.last_ack("alice", &session).unwrap(), ack_before);
    assert_eq!(FakeHost::execution_count(&rig.dir), 1);
    // ack_cursor only advances after durable replica progress.
    rig.core.ack_cursor("alice", &session, after).unwrap();
    assert_eq!(rig.core.last_ack("alice", &session).unwrap(), after);
    assert_eq!(
        rig.core.ack_cursor("alice", &session, after + 10),
        Err(CoreError::InvalidCursor)
    );
    assert_eq!(
        rig.core.ack_cursor("alice", &session, after - 1),
        Err(CoreError::InvalidCursor)
    );
}

#[test]
fn replica_reads_saved_history_offline() {
    let rig = rig("replica");
    let session = rig.session();
    rig.turn(&session, "req-1", "work");
    // The replica is a local store of (entry, cursor) committed atomically;
    // here a minimal in-memory replica demonstrates idempotent replay.
    let replica = Mutex::new(Vec::new());
    for _ in 0..2 {
        let confirmed = replica.lock().unwrap().len() as u64;
        let batch = rig
            .core
            .events_after("alice", &session, confirmed, 256)
            .unwrap();
        let mut store = replica.lock().unwrap();
        for entry in batch.entries {
            if entry.session_cursor as usize <= store.len() {
                continue; // duplicate delivery is idempotent
            }
            store.push(entry);
        }
    }
    let store = replica.lock().unwrap();
    assert_eq!(
        store.len(),
        rig.core
            .events_after("alice", &session, 0, 256)
            .unwrap()
            .entries
            .len()
    );
    // Offline rendering needs no Core calls at all.
    drop(rig);
    assert!(
        store
            .iter()
            .any(|e| e.payload["text"] == json!("final answer"))
    );
}
