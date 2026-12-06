use std::path::Path;

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::canonical::sha256_hex;
use rovewire_core::host::{AttemptContext, CanonicalEvent, IngressEvent, Projection};
use rovewire_core::store::{LookupResult, MAX_DETAIL_BYTES, NodeCore, SnapshotPage, TurnAdmission};
use rovewire_host_adapter::{
    Delivery, FakeHost, HostAdapter, NativeEntry, NativeEvent, NativeHost, NativeOutcome,
    NativeToolCall, RequiredContent, ToolStatus,
};
use rovewire_protocol::session::{
    AgentAttemptOutcome, AgentTaskState, INLINE_SUMMARY_MAX_BYTES, validate_snapshot,
};
use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

const OWNER: &str = "requester";
const PROFILE: &str = r#"{"schema":"roverire.agent-profile.v1","software":"fixture","permissions":{"workspace_write":false,"network":false,"approval_policy":"never"}}"#;

struct Rig {
    core: NodeCore,
    authority: Authority,
    dir: TempDir,
    session: String,
}

impl Rig {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let mut authority = Authority::default();
        authority.add_member(OWNER);
        authority.add_workspace("fixture", dir.path().to_path_buf());
        authority.grant_workspace(OWNER, "fixture");
        let core = NodeCore::open(dir.path().join("core.db").to_str().unwrap()).unwrap();
        let session = core
            .create_session(OWNER, "session", "fixture", PROFILE, &authority)
            .unwrap()
            .session_id;
        Self {
            core,
            authority,
            dir,
            session,
        }
    }

    fn admit(&self, request: &str) -> TurnAdmission {
        self.core
            .admit_turn(OWNER, request, &self.session, "work", &self.authority)
            .unwrap()
    }

    fn snapshot(&self) -> SnapshotPage {
        let snapshot = self
            .core
            .get_session_snapshot(OWNER, &self.session, &self.authority)
            .unwrap();
        validate_snapshot(&snapshot.log, snapshot.snapshot_cursor).unwrap();
        snapshot
    }

    fn fixture(&self, plan: Vec<NativeEvent>) -> FakeHost {
        fixture(&self.dir, plan)
    }

    fn adapter(&self, plan: Vec<NativeEvent>) -> HostAdapter<FakeHost> {
        HostAdapter::open(
            self.dir.path().join("outbox.db"),
            "fixture",
            self.fixture(plan),
        )
        .unwrap()
    }

    fn delivery<'a>(&'a self, context: &'a AttemptContext) -> LocalDelivery<'a> {
        LocalDelivery {
            rig: self,
            context,
            lose_position: None,
            acks: Vec::new(),
        }
    }
}

fn fixture(dir: &TempDir, plan: Vec<NativeEvent>) -> FakeHost {
    FakeHost::open(dir.path().join("host.db"), plan).unwrap()
}

struct LocalDelivery<'a> {
    rig: &'a Rig,
    context: &'a AttemptContext,
    lose_position: Option<u64>,
    acks: Vec<(String, u64)>,
}

impl Delivery for LocalDelivery<'_> {
    fn detail(&mut self, reference: &str, content: &str) -> Result<(), CoreError> {
        self.rig.core.insert_attempt_detail(
            OWNER,
            self.context,
            reference,
            content,
            &self.rig.authority,
        )
    }

    fn append(&mut self, event: IngressEvent) -> Result<u64, CoreError> {
        let id = event.ingress_id.clone();
        let db = rusqlite::Connection::open(self.rig.dir.path().join("outbox.db")).unwrap();
        let (checkpoint, pending): (i64, String) = db.query_row(
            "SELECT position, pending FROM adapter_attempts WHERE attempt_id = ?1 AND session_id = ?2",
            [&self.context.attempt_id, &self.context.session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        let checkpoint = u64::try_from(checkpoint).unwrap();
        let expected: Value = serde_json::from_str(&pending).unwrap();
        assert_eq!(expected["event"]["ingress_id"], id);
        assert_eq!(expected["position"], checkpoint + 1);
        let cursor =
            self.rig
                .core
                .append_attempt(OWNER, self.context, event, &self.rig.authority)?;
        let position = id.rsplit_once('/').unwrap().1.parse().unwrap();
        self.acks.push((id, cursor));
        if self.lose_position == Some(position) {
            return Err(CoreError::Storage(
                "fixture lost the committed acknowledgement".into(),
            ));
        }
        Ok(cursor)
    }
}

fn call(id: &str, step: &str, status: ToolStatus) -> NativeEvent {
    NativeEvent::ToolCall(NativeToolCall {
        tool_call_id: id.into(),
        step_id: step.into(),
        name: "fixture.tool".into(),
        operation: Some("fixture.inspect".into()),
        status,
        arguments: Some(json!({"id": id})),
        result: None,
    })
}

#[test]
fn projection_places_parallel_tools_in_one_step_and_keeps_cursors_contiguous() {
    let rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let mut adapter = rig.adapter(vec![
        NativeEvent::Internal {
            name: "context.injected".into(),
        },
        NativeEvent::Internal {
            name: "tools.loaded".into(),
        },
        NativeEvent::Optional {
            name: "meter".into(),
        },
        NativeEvent::StepStarted("first".into()),
        call("a", "first", ToolStatus::Running),
        call("b", "first", ToolStatus::Running),
        call("a", "first", ToolStatus::Completed),
        call("b", "first", ToolStatus::Failed),
        NativeEvent::StepCompleted("first".into()),
        NativeEvent::StepStarted("second".into()),
        call("c", "second", ToolStatus::Completed),
        NativeEvent::StepCompleted("second".into()),
        NativeEvent::Output("Final answer".into()),
        NativeEvent::Terminal(NativeOutcome::Completed),
    ]);
    let report = adapter
        .drive(&context, &mut rig.delivery(&context))
        .unwrap();
    assert_eq!(report.outcome, AgentAttemptOutcome::Completed);
    assert_eq!(report.adaptation_gap, None);

    let snapshot = rig.snapshot();
    assert_eq!(snapshot.snapshot_cursor, 15);
    assert_eq!(snapshot.log[2].event_kind, "host.event");
    assert_eq!(snapshot.log[2].payload["event"], "meter.v1");
    assert_eq!(snapshot.log[2].payload["optional"], true);
    for entry in &snapshot.log {
        assert_eq!(
            entry.attempt_id.as_deref(),
            Some(context.attempt_id.as_str())
        );
    }
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.event_kind == "step_state")
            .map(|entry| entry.step_id.as_deref().unwrap())
            .collect::<Vec<_>>(),
        ["first", "first", "second", "second"],
    );
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.event_kind == "tool_call")
            .map(|entry| (
                entry.step_id.as_deref().unwrap(),
                entry.payload["tool_call_id"].as_str().unwrap(),
                entry.payload["status"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        [
            ("first", "a", "running"),
            ("first", "b", "running"),
            ("first", "a", "completed"),
            ("first", "b", "failed"),
            ("second", "c", "completed")
        ],
    );
    assert_eq!(rig.fixture(vec![]).start_count().unwrap(), 1);
}

#[test]
fn attempts_can_end_before_any_step() {
    let rig = Rig::new();
    for (request, outcome, state) in [
        ("failed", NativeOutcome::Failed, AgentTaskState::Failed),
        (
            "cancelled",
            NativeOutcome::Cancelled,
            AgentTaskState::Cancelled,
        ),
        (
            "unknown",
            NativeOutcome::OutcomeUnknown,
            AgentTaskState::OutcomeUnknown,
        ),
    ] {
        let previous = rig.snapshot().snapshot_cursor as usize;
        let context = rig.admit(request).dispatch.unwrap();
        let report = rig
            .adapter(vec![NativeEvent::Terminal(outcome)])
            .drive(&context, &mut rig.delivery(&context))
            .unwrap();
        assert_eq!(report.outcome, outcome.into());
        let snapshot = rig.snapshot();
        assert!(!snapshot.session.busy);
        assert_eq!(
            snapshot.log[previous..]
                .iter()
                .map(|entry| entry.event_kind.as_str())
                .collect::<Vec<_>>(),
            ["user_input", "attempt_state", "attempt_state", "task_state"],
        );
        assert!(
            snapshot
                .tasks
                .iter()
                .any(|task| task.task_id == context.task_id && task.state == state)
        );
    }
    assert_eq!(rig.fixture(vec![]).start_count().unwrap(), 3);
}

struct ResumedHost<'a> {
    fake: FakeHost,
    reads: &'a mut Vec<u64>,
}

impl NativeHost for ResumedHost<'_> {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        self.fake.start(context)
    }

    fn next(&mut self, attempt: &str, after: u64) -> Result<Option<NativeEntry>, CoreError> {
        self.reads.push(after);
        self.fake.next(attempt, after)
    }
}

#[test]
fn lost_ack_replays_identical_cursor_then_resumes_at_acknowledged_position() {
    for lost in [2, 5] {
        let rig = Rig::new();
        let context = rig.admit("turn").dispatch.unwrap();
        let mut delivery = rig.delivery(&context);
        delivery.lose_position = Some(lost);
        {
            let mut adapter = rig.adapter(vec![
                NativeEvent::StepStarted("step".into()),
                call("a", "step", ToolStatus::Completed),
                NativeEvent::StepCompleted("step".into()),
                NativeEvent::Output("saved".into()),
                NativeEvent::Terminal(NativeOutcome::Completed),
            ]);
            assert!(matches!(
                adapter.drive(&context, &mut delivery),
                Err(CoreError::Storage(_))
            ));
        }
        let previous = *delivery.acks.last().map(|(_, cursor)| cursor).unwrap();
        let unacknowledged = delivery.acks.last().unwrap().clone();
        assert_eq!(rig.snapshot().snapshot_cursor, previous);

        let mut reads = vec![];
        let fake = rig.fixture(vec![]);
        let mut restarted = HostAdapter::open(
            rig.dir.path().join("outbox.db"),
            "fixture",
            ResumedHost {
                fake,
                reads: &mut reads,
            },
        )
        .unwrap();
        let mut delivery = rig.delivery(&context);
        assert_eq!(
            restarted.drive(&context, &mut delivery).unwrap().outcome,
            AgentAttemptOutcome::Completed
        );
        assert_eq!(delivery.acks[0], unacknowledged);
        let mut settled = rig.delivery(&context);
        assert_eq!(
            restarted.drive(&context, &mut settled).unwrap().outcome,
            AgentAttemptOutcome::Completed
        );
        assert!(settled.acks.is_empty());
        drop(restarted);
        assert_eq!(reads, (lost..5).collect::<Vec<_>>());
        let snapshot = rig.snapshot();
        assert_eq!(snapshot.snapshot_cursor, 8);
        assert_eq!(
            snapshot
                .log
                .iter()
                .filter(|entry| entry.event_kind == "tool_call")
                .count(),
            1
        );
        assert_eq!(rig.fixture(vec![]).start_count().unwrap(), 1);
    }
}

#[test]
fn full_tool_detail_is_lazy_bounded_and_digest_verified() {
    let mut rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let arguments = json!({"private": "large argument".repeat(12_000)});
    let result = json!({"output": [1, 2, 3]});
    let detail = json!({"arguments": arguments, "result": result});
    let mut adapter = rig.adapter(vec![
        NativeEvent::StepStarted("step".into()),
        NativeEvent::ToolCall(NativeToolCall {
            tool_call_id: "call".into(),
            step_id: "step".into(),
            name: "<script>\n\u{202e}".repeat(90),
            operation: Some("fixture.inspect".into()),
            status: ToolStatus::Completed,
            arguments: Some(arguments),
            result: Some(result),
        }),
        NativeEvent::StepCompleted("step".into()),
        NativeEvent::Terminal(NativeOutcome::Completed),
    ]);
    adapter
        .drive(&context, &mut rig.delivery(&context))
        .unwrap();
    let before = rig.snapshot();
    let tool = before
        .log
        .iter()
        .find(|entry| entry.event_kind == "tool_call")
        .unwrap();
    let summary = tool.payload["summary"].as_str().unwrap();
    assert!(summary.is_ascii() && !summary.chars().any(char::is_control));
    assert!(!summary.contains(['<', '>']));
    assert!(tool.payload["summary"].to_string().len() <= INLINE_SUMMARY_MAX_BYTES);
    assert!(!tool.payload.to_string().contains("large argument"));
    let reference = tool.payload["detail_ref"].as_str().unwrap();
    let content = rig
        .core
        .get_detail(OWNER, &rig.session, reference, &rig.authority)
        .unwrap();
    assert_eq!(content.parse::<Value>().unwrap(), detail);
    assert_eq!(
        reference,
        format!("sha256/{}", sha256_hex(content.as_bytes()))
    );
    assert_eq!(rig.snapshot(), before);

    let db = rusqlite::Connection::open(rig.dir.path().join("core.db")).unwrap();
    db.execute("UPDATE details SET content = 'tampered'", [])
        .unwrap();
    assert_eq!(
        rig.core
            .get_detail(OWNER, &rig.session, reference, &rig.authority),
        Err(CoreError::Integrity),
    );
    rig.authority.revoke_workspace(OWNER, "fixture");
    assert_eq!(
        rig.core
            .get_detail(OWNER, &rig.session, reference, &rig.authority),
        Err(CoreError::Revoked),
    );
}

#[test]
fn detail_limit_accepts_one_mib_and_reports_a_gap_above_it() {
    let rig = Rig::new();
    let overhead = json!({"arguments": "", "result": null}).to_string().len();
    for (request, size, outcome) in [
        ("exact", MAX_DETAIL_BYTES, AgentAttemptOutcome::Completed),
        (
            "over",
            MAX_DETAIL_BYTES + 1,
            AgentAttemptOutcome::OutcomeUnknown,
        ),
    ] {
        let context = rig.admit(request).dispatch.unwrap();
        let mut adapter = rig.adapter(vec![
            NativeEvent::StepStarted("step".into()),
            NativeEvent::ToolCall(NativeToolCall {
                tool_call_id: "call".into(),
                step_id: "step".into(),
                name: "fixture.tool".into(),
                operation: None,
                status: ToolStatus::Completed,
                arguments: Some(Value::String("x".repeat(size - overhead))),
                result: None,
            }),
            NativeEvent::StepCompleted("step".into()),
            NativeEvent::Terminal(NativeOutcome::Completed),
        ]);
        let report = adapter
            .drive(&context, &mut rig.delivery(&context))
            .unwrap();
        assert_eq!(report.outcome, outcome);
        if size == MAX_DETAIL_BYTES {
            let snapshot = rig.snapshot();
            let reference = snapshot.log[3].payload["detail_ref"].as_str().unwrap();
            assert_eq!(
                rig.core
                    .get_detail(OWNER, &rig.session, reference, &rig.authority)
                    .unwrap()
                    .len(),
                size
            );
        } else {
            assert!(
                report
                    .adaptation_gap
                    .unwrap()
                    .contains("exceeds the byte limit")
            );
        }
    }
}

#[test]
fn unknown_required_payloads_and_missing_native_data_record_the_gap() {
    let rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let mut plan = vec![NativeEvent::Unknown {
        name: "unmapped-internal".into(),
        payload: json!({}),
        required: None,
    }];
    for kind in [
        "outcome",
        "tool_status",
        "final_text",
        "authorization",
        "cancellation",
        "receipt",
    ] {
        plan.push(NativeEvent::Unknown {
            name: "unknown-event".into(),
            payload: json!({(kind): "required"}),
            required: None,
        });
    }
    plan.extend([
        NativeEvent::Unknown {
            name: "unknown-nested-event".into(),
            payload: json!({"nested": {"text": "required"}}),
            required: Some(RequiredContent::FinalText),
        },
        NativeEvent::Output("execution continued".into()),
        NativeEvent::Terminal(NativeOutcome::Completed),
    ]);
    let report = rig
        .adapter(plan)
        .drive(&context, &mut rig.delivery(&context))
        .unwrap();
    assert_eq!(report.outcome, AgentAttemptOutcome::OutcomeUnknown);
    assert!(report.adaptation_gap.unwrap().contains("terminal outcome"));
    let snapshot = rig.snapshot();
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.payload["event"] == "adaptation_gap.v1")
            .count(),
        7
    );
    assert!(
        snapshot
            .log
            .iter()
            .any(|entry| entry.payload["text"] == "execution continued")
    );
    assert_eq!(
        snapshot.tasks[0].attempts[0].outcome,
        AgentAttemptOutcome::OutcomeUnknown
    );

    let context = rig.admit("lost-source").dispatch.unwrap();
    let report = rig
        .adapter(vec![])
        .drive(&context, &mut rig.delivery(&context))
        .unwrap();
    assert_eq!(report.outcome, AgentAttemptOutcome::OutcomeUnknown);
    assert!(
        report
            .adaptation_gap
            .unwrap()
            .contains("missing a required position")
    );
    assert_eq!(rig.fixture(vec![]).start_count().unwrap(), 2);
}

#[test]
fn exhausted_runner_capacity_only_blocks_new_idle_dispatch() {
    let rig = Rig::new();
    let admit_when_full = |request| {
        rig.core
            .admit_turn_with_capacity(OWNER, request, &rig.session, "work", &rig.authority, false)
            .unwrap()
    };
    assert!(admit_when_full("idle").is_none());
    assert_eq!(rig.snapshot().snapshot_cursor, 0);
    assert_eq!(
        rig.core.lookup(OWNER, "idle", &rig.authority).unwrap(),
        LookupResult::NotFound
    );

    let admitted = rig.admit("idle");
    let replay = admit_when_full("idle").unwrap();
    assert_eq!(replay.outcome, admitted.outcome);
    assert!(replay.dispatch.is_none());
    let queued = admit_when_full("busy").unwrap();
    assert_eq!(queued.outcome.state, AgentTaskState::Queued);
    assert!(queued.outcome.attempt_id.is_none() && queued.dispatch.is_none());
    assert_eq!(rig.snapshot().snapshot_cursor, 4);
}

#[test]
fn ingress_rechecks_current_grants_before_replay_and_rejects_unbound_events() {
    let mut rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let event = |sequence: &str| {
        IngressEvent::new(
            format!("{}/{sequence}", context.attempt_id),
            Projection::Canonical(CanonicalEvent::Output {
                text: "emitted".into(),
            }),
        )
    };
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &context, event("1"), &rig.authority)
            .unwrap(),
        3
    );
    assert_eq!(
        rig.core.append_attempt(
            OWNER,
            &context,
            IngressEvent::new("other/2", Projection::HostOnly),
            &rig.authority
        ),
        Err(CoreError::IngressRejected),
    );
    let forged = AttemptContext {
        task_id: "unrelated".into(),
        ..context.clone()
    };
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &forged, event("2"), &rig.authority),
        Err(CoreError::NotFound),
    );

    rig.authority.revoke_workspace(OWNER, "fixture");
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &context, event("1"), &rig.authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &context, event("2"), &rig.authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        rig.core.finish_attempt(
            OWNER,
            &context,
            AgentAttemptOutcome::Cancelled,
            &rig.authority
        ),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        rig.core
            .insert_attempt_detail(OWNER, &context, "detail", "content", &rig.authority),
        Err(CoreError::Revoked)
    );
    rig.authority.restore_workspace(OWNER, "fixture");

    assert_eq!(
        rig.core
            .finish_attempt(
                OWNER,
                &context,
                AgentAttemptOutcome::Cancelled,
                &rig.authority
            )
            .unwrap(),
        AgentTaskState::Cancelled
    );
    assert_eq!(
        rig.core
            .finish_attempt(
                OWNER,
                &context,
                AgentAttemptOutcome::Cancelled,
                &rig.authority
            )
            .unwrap(),
        AgentTaskState::Cancelled
    );
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &context, event("2"), &rig.authority),
        Err(CoreError::IngressRejected)
    );
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &context, event("1"), &rig.authority)
            .unwrap(),
        3
    );
    assert_eq!(
        rig.core.finish_attempt(
            OWNER,
            &context,
            AgentAttemptOutcome::Completed,
            &rig.authority
        ),
        Err(CoreError::Conflict)
    );
    assert_eq!(rig.snapshot().snapshot_cursor, 5);
}

#[test]
fn reopened_core_adopts_an_orphan_once_and_never_dispatches_it_again() {
    let rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let mut delivery = rig.delivery(&context);
    delivery.lose_position = Some(1);
    {
        let mut adapter = rig.adapter(vec![
            NativeEvent::Output("committed before the crash".into()),
            NativeEvent::Terminal(NativeOutcome::Completed),
        ]);
        assert!(matches!(
            adapter.drive(&context, &mut delivery),
            Err(CoreError::Storage(_))
        ));
    }
    let Rig {
        core,
        authority,
        dir,
        session,
    } = rig;
    let db = dir.path().join("core.db");
    drop(core);
    for _ in 0..2 {
        let core = NodeCore::open(path_str(&db)).unwrap();
        let admission = core
            .admit_turn(OWNER, "turn", &session, "work", &authority)
            .unwrap();
        assert_eq!(admission.outcome.state, AgentTaskState::OutcomeUnknown);
        assert_eq!(
            admission.outcome.attempt_id.as_deref(),
            Some(context.attempt_id.as_str())
        );
        assert!(admission.dispatch.is_none());
        assert!(matches!(core.lookup(OWNER, "turn", &authority).unwrap(),
            LookupResult::Task(receipt) if receipt.state == AgentTaskState::OutcomeUnknown));
        let snapshot = core
            .get_session_snapshot(OWNER, &session, &authority)
            .unwrap();
        assert_eq!(snapshot.snapshot_cursor, 5);
        assert!(!snapshot.session.busy);
        assert_eq!(fixture(&dir, vec![]).start_count().unwrap(), 1);
    }
}

fn path_str(path: &Path) -> &str {
    path.to_str().unwrap()
}

#[test]
fn conflicting_ingress_replay_is_rejected_across_core_restart() {
    let rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let event = |text: &str| {
        IngressEvent::new(
            format!("{}/1", context.attempt_id),
            Projection::Canonical(CanonicalEvent::Output { text: text.into() }),
        )
    };
    let first_cursor = rig
        .core
        .append_attempt(OWNER, &context, event("first"), &rig.authority)
        .unwrap();
    assert_eq!(
        rig.core
            .append_attempt(OWNER, &context, event("changed"), &rig.authority),
        Err(CoreError::Conflict)
    );
    let Rig {
        core,
        authority,
        dir,
        session,
    } = rig;
    drop(core);

    let path = dir.path().join("core.db");
    let core = NodeCore::open(path.to_str().unwrap()).unwrap();
    let before = core
        .get_session_snapshot(OWNER, &session, &authority)
        .unwrap();
    assert_eq!(before.tasks[0].state, AgentTaskState::OutcomeUnknown);
    assert_eq!(
        core.append_attempt(OWNER, &context, event("first"), &authority)
            .unwrap(),
        first_cursor
    );
    assert_eq!(
        core.append_attempt(OWNER, &context, event("changed"), &authority),
        Err(CoreError::Conflict)
    );
    assert_eq!(
        core.get_session_snapshot(OWNER, &session, &authority)
            .unwrap(),
        before
    );

    // A v2 store has only the receipt cursor. Migration preserves its replay.
    drop(core);
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("ALTER TABLE ingress DROP COLUMN projection_digest; PRAGMA user_version = 2;")
        .unwrap();
    drop(db);
    let core = NodeCore::open(path.to_str().unwrap()).unwrap();
    assert!(core.adopted_legacy_store());
    assert_eq!(
        core.append_attempt(OWNER, &context, event("first"), &authority)
            .unwrap(),
        first_cursor
    );
    assert_eq!(
        core.get_session_snapshot(OWNER, &session, &authority)
            .unwrap(),
        before
    );
}

#[test]
fn digest_valid_oversized_detail_is_withheld_without_advancing_the_log() {
    let rig = Rig::new();
    let before = rig.snapshot();
    let content = "é".repeat(MAX_DETAIL_BYTES / 2 + 1);
    let digest = sha256_hex(content.as_bytes());
    let reference = format!("sha256/{digest}");
    let db = rusqlite::Connection::open(rig.dir.path().join("core.db")).unwrap();
    db.execute(
        "INSERT INTO details VALUES (?1, ?2, ?3, ?4)",
        [&rig.session, &reference, &digest, &content],
    )
    .unwrap();
    assert_eq!(
        rig.core
            .get_detail(OWNER, &rig.session, &reference, &rig.authority),
        Err(CoreError::Integrity)
    );
    assert_eq!(rig.snapshot(), before);
}

#[test]
fn corrupted_pending_position_fails_before_redelivery_and_never_restarts_host() {
    let rig = Rig::new();
    let context = rig.admit("turn").dispatch.unwrap();
    let mut lost = rig.delivery(&context);
    lost.lose_position = Some(1);
    let mut adapter = rig.adapter(vec![NativeEvent::Output("accepted".into())]);
    assert!(matches!(
        adapter.drive(&context, &mut lost),
        Err(CoreError::Storage(_))
    ));
    drop(adapter);

    let db = rusqlite::Connection::open(rig.dir.path().join("outbox.db")).unwrap();
    let pending: String = db
        .query_row("SELECT pending FROM adapter_attempts", [], |row| row.get(0))
        .unwrap();
    let mut pending: Value = serde_json::from_str(&pending).unwrap();
    pending["position"] = json!(0);
    db.execute(
        "UPDATE adapter_attempts SET pending = ?1",
        [pending.to_string()],
    )
    .unwrap();
    let before = rig.snapshot();
    let mut delivery = rig.delivery(&context);
    assert_eq!(
        rig.adapter(vec![]).drive(&context, &mut delivery),
        Err(CoreError::Integrity)
    );
    assert!(delivery.acks.is_empty());
    assert_eq!(rig.fixture(vec![]).start_count().unwrap(), 1);
    assert_eq!(rig.snapshot(), before);
}
