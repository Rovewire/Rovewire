//! P2H hardening regressions: cross-connection concurrency, durable ingress
//! idempotency, bounded resumable snapshots, current-authorization reads,
//! canonical fingerprints, store migration and crash recovery. Every side
//! effect is counted by the independent executions.log journal.

use rovewire_core::CoreError;
use rovewire_core::authority::{Access, Authority};
use rovewire_core::canonical::sha256_hex;
use rovewire_core::host::{
    AttemptContext, CanonicalEvent, EventSink, HostAdapter, IngressEvent, Projection,
};
use rovewire_core::sqlite::{Connection, SqlValue};
use rovewire_core::store::{LookupResult, NodeCore, SNAPSHOT_PAGE_ENTRIES};
use rovewire_protocol::session::{AgentAttemptOutcome, AgentTaskState, validate_snapshot};
use serde_json::json;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::Duration;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "rovewire-hardening-{}-{}-{}",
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

fn authority(dir: &Path) -> Authority {
    let mut authority = Authority::new(false, true);
    authority.add_member("alice");
    let workspace = dir.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    authority.add_workspace("ws.demo", workspace);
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

fn output(ingress_id: &str, text: &str) -> Result<IngressEvent, CoreError> {
    Ok(IngressEvent::new(
        ingress_id,
        Projection::Canonical(CanonicalEvent::Output { text: text.into() }),
    ))
}

fn execution_count(dir: &Path) -> usize {
    std::fs::read_to_string(dir.join("executions.log"))
        .map(|text| text.lines().filter(|line| !line.is_empty()).count())
        .unwrap_or(0)
}

/// Host that journals its execution, optionally waits before emitting, and
/// records the cursor returned by Core for each ingress event.
struct JournalHost {
    journal: PathBuf,
    script: Vec<Result<IngressEvent, CoreError>>,
    delay: Duration,
    cursors: Arc<Mutex<Vec<u64>>>,
}

impl JournalHost {
    fn new(dir: &Path, script: Vec<Result<IngressEvent, CoreError>>) -> Self {
        Self {
            journal: dir.join("executions.log"),
            script,
            delay: Duration::ZERO,
            cursors: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn slow(dir: &Path, delay: Duration) -> Self {
        let mut host = Self::new(dir, vec![output("slow-1", "done")]);
        host.delay = delay;
        host
    }

    fn cursors(&self) -> Arc<Mutex<Vec<u64>>> {
        Arc::clone(&self.cursors)
    }
}

impl HostAdapter for JournalHost {
    fn run(&mut self, context: &AttemptContext, sink: EventSink<'_>) -> Result<(), CoreError> {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.journal)
            .unwrap()
            .write_all(format!("{}\n", context.attempt_id).as_bytes())
            .unwrap();
        if !self.delay.is_zero() {
            std::thread::sleep(self.delay);
        }
        for event in self.script.drain(..) {
            let cursor = sink(event)?;
            self.cursors.lock().unwrap().push(cursor);
        }
        Ok(())
    }
}

fn open_session(dir: &Path, authority: &Authority) -> (NodeCore, String) {
    let db = dir.join("core.sqlite");
    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
    let session = core
        .create_session("alice", "req-session", "ws.demo", &profile(), authority)
        .unwrap()
        .session_id;
    (core, session)
}

#[test]
fn concurrent_submit_admits_exactly_one_attempt() {
    let dir = temp_dir("race");
    let authority = authority(&dir);
    let db = dir.join("core.sqlite");
    let session = {
        let core = NodeCore::open(db.to_str().unwrap()).unwrap();
        core.create_session("alice", "req-session", "ws.demo", &profile(), &authority)
            .unwrap()
            .session_id
    };
    let barrier = Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..2)
            .map(|index| {
                let db = db.clone();
                let dir = dir.clone();
                let session = session.clone();
                let authority = &authority;
                let barrier = &barrier;
                scope.spawn(move || {
                    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
                    barrier.wait();
                    // The admitted attempt stays busy long enough for the other
                    // submission to take its admission decision.
                    let mut host = JournalHost::slow(&dir, Duration::from_millis(300));
                    core.submit_turn(
                        "alice",
                        &format!("req-{index}"),
                        &session,
                        "work",
                        authority,
                        &mut host,
                    )
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect::<Vec<_>>()
    });
    let (admitted, queued): (Vec<_>, Vec<_>) = results
        .into_iter()
        .partition(|result| result.as_ref().unwrap().attempt_id.is_some());
    assert_eq!(admitted.len(), 1, "exactly one submission owns the Attempt");
    assert_eq!(queued.len(), 1, "the loser is queued, not executed");
    let admitted = admitted[0].as_ref().unwrap();
    let queued = queued[0].as_ref().unwrap();
    assert_eq!(admitted.state, AgentTaskState::Completed);
    assert_eq!(queued.state, AgentTaskState::Queued);
    assert_eq!(queued.attempt_id, None);
    assert_eq!(execution_count(&dir), 1);

    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
    let snapshot = core
        .get_session_snapshot("alice", &session, &authority)
        .unwrap();
    assert_eq!(snapshot.tasks.len(), 2);
    assert_eq!(
        snapshot
            .tasks
            .iter()
            .filter(|task| task.attempts.is_empty())
            .count(),
        1
    );
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.event_kind == "attempt_state"
                && entry.payload["outcome"] == json!("running"))
            .count(),
        1
    );
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.event_kind == "user_input")
            .count(),
        2
    );
    assert_eq!(execution_count(&dir), 1);
}

#[test]
fn duplicate_ingress_identity_returns_the_original_cursor() {
    let dir = temp_dir("ingress-dup");
    let authority = authority(&dir);
    let (core, session) = open_session(&dir, &authority);
    let mut first = JournalHost::new(
        &dir,
        vec![
            output("ev-a", "one"),
            output("ev-b", "two"),
            output("ev-c", "three"),
        ],
    );
    let first_cursors = first.cursors();
    core.submit_turn("alice", "req-1", &session, "first", &authority, &mut first)
        .unwrap();
    let first_cursors = first_cursors.lock().unwrap().clone();
    assert_eq!(first_cursors.len(), 3);

    // The adapter re-delivers the same logical events and adds one new one.
    let mut second = JournalHost::new(
        &dir,
        vec![
            output("ev-a", "one"),
            output("ev-b", "two"),
            output("ev-c", "three"),
            output("ev-d", "four"),
        ],
    );
    let second_cursors = second.cursors();
    let outcome = core
        .submit_turn(
            "alice",
            "req-2",
            &session,
            "second",
            &authority,
            &mut second,
        )
        .unwrap();
    assert_eq!(outcome.state, AgentTaskState::Completed);
    let second_cursors = second_cursors.lock().unwrap().clone();
    assert_eq!(&second_cursors[..3], &first_cursors[..]);
    assert!(second_cursors[3] > first_cursors[2]);

    let snapshot = core
        .get_session_snapshot("alice", &session, &authority)
        .unwrap();
    for text in ["one", "two", "three"] {
        assert_eq!(
            snapshot
                .log
                .iter()
                .filter(|entry| entry.event_kind == "agent_output"
                    && entry.payload["text"] == json!(text))
                .count(),
            1,
            "ingress event {text} must appear exactly once"
        );
    }
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.event_kind == "agent_output")
            .count(),
        4
    );
    assert_eq!(execution_count(&dir), 2);
}

#[test]
fn lost_ingress_ack_then_adapter_restart_does_not_duplicate_cursors() {
    let dir = temp_dir("ingress-restart");
    let authority = authority(&dir);
    let db = dir.join("core.sqlite");
    let session;
    let first_cursors;
    let log_before;
    {
        let core = NodeCore::open(db.to_str().unwrap()).unwrap();
        session = core
            .create_session("alice", "req-session", "ws.demo", &profile(), &authority)
            .unwrap()
            .session_id;
        let mut host =
            JournalHost::new(&dir, vec![output("ev-a", "alpha"), output("ev-b", "beta")]);
        let cursors = host.cursors();
        core.submit_turn("alice", "req-1", &session, "first", &authority, &mut host)
            .unwrap();
        first_cursors = cursors.lock().unwrap().clone();
        log_before = core
            .get_session_snapshot("alice", &session, &authority)
            .unwrap()
            .log
            .len();
        // Process stops here: the adapter never received the ack cursors.
    }
    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
    let mut host = JournalHost::new(&dir, vec![output("ev-a", "alpha"), output("ev-b", "beta")]);
    let cursors = host.cursors();
    core.submit_turn("alice", "req-2", &session, "second", &authority, &mut host)
        .unwrap();
    let replay_cursors = cursors.lock().unwrap().clone();
    assert_eq!(replay_cursors, first_cursors);
    let snapshot = core
        .get_session_snapshot("alice", &session, &authority)
        .unwrap();
    // Only the second turn's own bookkeeping (user_input, attempt running,
    // attempt completed, task completed) may have been appended.
    assert_eq!(snapshot.log.len(), log_before + 4);
    assert_eq!(
        snapshot
            .log
            .iter()
            .filter(|entry| entry.payload["text"] == json!("alpha"))
            .count(),
        1
    );
    // The adapter really executed twice; Core did not append the replay twice.
    assert_eq!(execution_count(&dir), 2);
}

#[test]
fn snapshot_pages_are_bounded_resumable_and_gap_free() {
    let dir = temp_dir("snapshot-pages");
    let authority = authority(&dir);
    let (core, session) = open_session(&dir, &authority);
    let script: Vec<_> = (0..300)
        .map(|index| output(&format!("ev-{index}"), &format!("chunk-{index}")))
        .collect();
    let mut host = JournalHost::new(&dir, script);
    core.submit_turn("alice", "req-1", &session, "bulk", &authority, &mut host)
        .unwrap();

    let mut cursor = 0u64;
    let mut assembled = Vec::new();
    let mut pages = 0;
    loop {
        let page = core
            .get_snapshot_page("alice", &session, cursor, 100, &authority)
            .unwrap();
        pages += 1;
        assert!(page.log.len() <= 100);
        if let Some(first) = page.log.first() {
            assert_eq!(first.session_cursor, cursor + 1);
        }
        assert_eq!(
            page.next_cursor,
            page.log
                .last()
                .map(|entry| entry.session_cursor)
                .unwrap_or(cursor)
        );
        assert!(page.snapshot_cursor >= page.next_cursor);
        assert_eq!(page.has_more, page.next_cursor < page.snapshot_cursor);
        assembled.extend(page.log);
        cursor = page.next_cursor;
        if !page.has_more {
            break;
        }
    }
    assert!(pages > 1, "a large log must page instead of failing");
    assert!(assembled.len() > SNAPSHOT_PAGE_ENTRIES);
    // The assembled prefix is the complete retained log: no gap, watermark
    // equal to the newest entry.
    assert_eq!(cursor, assembled.last().unwrap().session_cursor);
    validate_snapshot(&assembled, cursor).unwrap();

    // Increments chain from the final watermark without a gap.
    let tail = core
        .events_after("alice", &session, cursor, 256, &authority)
        .unwrap();
    assert!(tail.entries.is_empty());
    assert_eq!(tail.latest_cursor, cursor);
    let mut host = JournalHost::new(&dir, vec![output("ev-next", "next")]);
    core.submit_turn("alice", "req-2", &session, "more", &authority, &mut host)
        .unwrap();
    let increment = core
        .events_after("alice", &session, cursor, 256, &authority)
        .unwrap();
    assert_eq!(
        increment.entries.first().unwrap().session_cursor,
        cursor + 1
    );
    // A resume cursor past the log is refused instead of silently clamped.
    assert_eq!(
        core.get_snapshot_page("alice", &session, cursor + 10_000, 100, &authority),
        Err(CoreError::InvalidCursor)
    );
}

#[test]
fn events_after_reads_entries_and_watermark_from_one_snapshot() {
    let dir = temp_dir("read-consistency");
    let authority = authority(&dir);
    let (core, session) = open_session(&dir, &authority);
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let writer = scope.spawn(|| {
            let db = dir.join("core.sqlite");
            let writer = NodeCore::open(db.to_str().unwrap()).unwrap();
            for index in 0..25 {
                let mut host = JournalHost::new(&dir, vec![output(&format!("w-{index}"), "w")]);
                writer
                    .submit_turn(
                        "alice",
                        &format!("w-req-{index}"),
                        &session,
                        "w",
                        &authority,
                        &mut host,
                    )
                    .unwrap();
            }
            done.store(true, Ordering::SeqCst);
        });
        let mut reads = 0;
        while !done.load(Ordering::SeqCst) && reads < 20_000 {
            let batch = core
                .events_after("alice", &session, 0, 64, &authority)
                .unwrap();
            for (index, entry) in batch.entries.iter().enumerate() {
                assert_eq!(entry.session_cursor, index as u64 + 1);
            }
            let newest = batch
                .entries
                .last()
                .map(|entry| entry.session_cursor)
                .unwrap_or(0);
            // A short batch means the read observed nothing beyond its last
            // entry: entries and watermark come from the same snapshot.
            if batch.entries.len() < 64 {
                assert_eq!(batch.latest_cursor, newest);
            } else {
                assert!(batch.latest_cursor >= newest);
            }
            reads += 1;
        }
        writer.join().unwrap();
    });
    assert!(execution_count(&dir) > 0);
}

#[test]
fn revocation_is_observed_by_every_read_and_does_not_erase_delivered_data() {
    let dir = temp_dir("revocation");
    let mut authority = authority(&dir);
    let (core, session) = open_session(&dir, &authority);
    let mut host = JournalHost::new(&dir, vec![output("ev-1", "final answer")]);
    core.submit_turn("alice", "req-1", &session, "work", &authority, &mut host)
        .unwrap();
    core.insert_detail(&session, "detail-1", "payload").unwrap();
    let delivered = core
        .get_session_snapshot("alice", &session, &authority)
        .unwrap();
    assert_eq!(authority.revocation_revision(), 0);
    assert_eq!(authority.access("alice"), Access::Active);

    assert_eq!(authority.revoke_member("alice"), 1);
    assert_eq!(authority.revocation_revision(), 1);
    assert_eq!(authority.access("alice"), Access::Revoked);
    assert_eq!(authority.revocations()[0].requester, "alice");

    assert_eq!(
        core.events_after("alice", &session, 0, 256, &authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        core.get_session_snapshot("alice", &session, &authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        core.get_snapshot_page("alice", &session, 0, 10, &authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        core.get_detail("alice", &session, "detail-1", &authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        core.lookup("alice", "req-1", &authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(
        core.last_ack("alice", &session, &authority),
        Err(CoreError::Revoked)
    );
    let mut host = JournalHost::new(&dir, vec![output("ev-2", "must not run")]);
    assert_eq!(
        core.submit_turn("alice", "req-2", &session, "work", &authority, &mut host),
        Err(CoreError::Revoked)
    );
    assert_eq!(execution_count(&dir), 1);

    // Data already delivered to a Replica stays readable there: Core revokes
    // future reads and claims no remote erasure.
    assert!(
        delivered
            .log
            .iter()
            .any(|entry| entry.payload["text"] == json!("final answer"))
    );

    // Restoring access returns the identical authoritative data.
    authority.restore_member("alice");
    assert_eq!(authority.access("alice"), Access::Active);
    let restored = core
        .get_session_snapshot("alice", &session, &authority)
        .unwrap();
    assert_eq!(restored.log, delivered.log);
    assert_eq!(restored.snapshot_cursor, delivered.snapshot_cursor);
    assert_eq!(authority.revocation_revision(), 1);

    // Workspace-grant revocation is observed the same way.
    authority.revoke_workspace("alice", "ws.demo");
    assert_eq!(authority.access("alice"), Access::Active);
    assert_eq!(
        authority.workspace_access("alice", "ws.demo"),
        Access::Revoked
    );
    assert_eq!(
        core.events_after("alice", &session, 0, 256, &authority),
        Err(CoreError::Revoked)
    );
    assert_eq!(execution_count(&dir), 1);
}

#[test]
fn canonical_fingerprint_ignores_serialization_order() {
    let dir = temp_dir("fingerprint");
    let authority = authority(&dir);
    let (core, _) = open_session(&dir, &authority);
    let compact = profile();
    // Same profile, different key order and whitespace.
    let reordered = r#"{
        "software": "fake-host",
        "schema": "roverire.agent-profile.v1",
        "permissions": {"approval_policy": "never", "workspace_write": true, "network": false}
    }"#;
    let first = core
        .create_session("alice", "req-a", "ws.demo", &compact, &authority)
        .unwrap();
    let second = core
        .create_session("alice", "req-b", "ws.demo", reordered, &authority)
        .unwrap();
    assert_ne!(first.session_id, second.session_id);
    // The effective profile digest is canonical too.
    assert_eq!(first.profile_digest, second.profile_digest);
    // Replaying the same request with a different serialization is idempotent,
    // not a payload conflict.
    let replay = core
        .create_session("alice", "req-a", "ws.demo", reordered, &authority)
        .unwrap();
    assert_eq!(replay.session_id, first.session_id);
    // The pre-hardening concatenation digest would have differed.
    assert_ne!(
        first.profile_digest,
        sha256_hex(format!("create_session|ws.demo|{compact}").as_bytes())
    );
    // A genuinely different payload still conflicts.
    assert_eq!(
        core.create_session(
            "alice",
            "req-a",
            "ws.demo",
            &compact.replace("never", "on_request"),
            &authority
        ),
        Err(CoreError::Conflict)
    );
    // submit_turn keeps the same property for its structured payload.
    let mut host = JournalHost::new(&dir, vec![output("ev-1", "out")]);
    core.submit_turn(
        "alice",
        "turn-a",
        &first.session_id,
        "hi",
        &authority,
        &mut host,
    )
    .unwrap();
    let mut replay_host = JournalHost::new(&dir, vec![output("ev-1", "out")]);
    let replay = core
        .submit_turn(
            "alice",
            "turn-a",
            &first.session_id,
            "hi",
            &authority,
            &mut replay_host,
        )
        .unwrap();
    assert_eq!(replay.state, AgentTaskState::Completed);
    assert_eq!(execution_count(&dir), 1);
    let mut conflict_host = JournalHost::new(&dir, vec![]);
    assert_eq!(
        core.submit_turn(
            "alice",
            "turn-a",
            &first.session_id,
            "hi!",
            &authority,
            &mut conflict_host
        ),
        Err(CoreError::Conflict)
    );
    assert_eq!(execution_count(&dir), 1);
}

#[test]
fn crash_recovery_journals_outcome_unknown_exactly_once() {
    let dir = temp_dir("crash-once");
    let authority = authority(&dir);
    let db = dir.join("core.sqlite");
    let session;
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
                panic!("simulated host crash");
            }
        }
        let mut host = CrashHost(dir.clone());
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            core.submit_turn("alice", "req-1", &session, "work", &authority, &mut host)
        }));
        assert!(result.is_err());
    }
    let mut previous = None;
    for _ in 0..2 {
        let core = NodeCore::open(db.to_str().unwrap()).unwrap();
        let snapshot = core
            .get_session_snapshot("alice", &session, &authority)
            .unwrap();
        let attempt_unknown = snapshot
            .log
            .iter()
            .filter(|entry| {
                entry.event_kind == "attempt_state"
                    && entry.payload["outcome"] == json!("outcome_unknown")
            })
            .count();
        let task_unknown = snapshot
            .log
            .iter()
            .filter(|entry| {
                entry.event_kind == "task_state"
                    && entry.payload["state"] == json!("outcome_unknown")
            })
            .count();
        assert_eq!(attempt_unknown, 1);
        assert_eq!(task_unknown, 1);
        assert_eq!(
            snapshot.tasks[0].attempts[0].outcome,
            AgentAttemptOutcome::OutcomeUnknown
        );
        if let Some(length) = previous {
            assert_eq!(snapshot.log.len(), length, "recovery journals nothing new");
        }
        previous = Some(snapshot.log.len());
        drop(core);
    }
    // No revival and no automatic retry.
    let core = NodeCore::open(db.to_str().unwrap()).unwrap();
    let mut host = JournalHost::new(&dir, vec![output("ev-1", "never")]);
    let retry = core
        .submit_turn("alice", "req-1", &session, "work", &authority, &mut host)
        .unwrap();
    assert_eq!(retry.state, AgentTaskState::OutcomeUnknown);
    assert_eq!(execution_count(&dir), 1);
}

/// Pre-hardening (store version 1) schema: identical tables, no
/// requests.scheme marker and no ingress table.
const LEGACY_V1_SCHEMA: &str = "
CREATE TABLE requests(
    peer TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL,
    response_json TEXT NOT NULL,
    PRIMARY KEY(peer, request_id)
);
CREATE TABLE sessions(
    session_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    profile_json TEXT NOT NULL,
    profile_digest TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    busy INTEGER NOT NULL
);
CREATE TABLE tasks(
    task_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    requester TEXT NOT NULL,
    request_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE attempts(
    attempt_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch TEXT NOT NULL,
    outcome TEXT NOT NULL,
    resumes_attempt_id TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
);
CREATE TABLE steps(
    attempt_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY(attempt_id, step_id)
);
CREATE TABLE tool_calls(
    attempt_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    step_id TEXT,
    name TEXT NOT NULL,
    operation TEXT,
    status TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    detail_ref TEXT,
    PRIMARY KEY(attempt_id, tool_call_id)
);
CREATE TABLE session_log(
    session_id TEXT NOT NULL,
    session_cursor INTEGER NOT NULL,
    event_kind TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    task_id TEXT,
    attempt_id TEXT,
    step_id TEXT,
    payload_json TEXT NOT NULL,
    PRIMARY KEY(session_id, session_cursor)
);
CREATE TABLE acks(
    session_id TEXT NOT NULL,
    peer TEXT NOT NULL,
    cursor INTEGER NOT NULL,
    PRIMARY KEY(session_id, peer)
);
CREATE TABLE details(
    session_id TEXT NOT NULL,
    detail_ref TEXT NOT NULL,
    digest TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY(session_id, detail_ref)
);
";

#[test]
fn legacy_store_upgrades_in_place_without_losing_data_or_idempotency() {
    let dir = temp_dir("migration");
    let authority = authority(&dir);
    let db = dir.join("core.sqlite");
    let path = db.to_str().unwrap();
    let profile_json = profile();
    let legacy_session = "11111111-1111-4111-8111-111111111111";
    let legacy_digest = sha256_hex(b"legacy-profile");
    {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(LEGACY_V1_SCHEMA).unwrap();
        conn.run(
            "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0)",
            &[
                SqlValue::text(legacy_session),
                SqlValue::text("alice"),
                SqlValue::text("ws.demo"),
                SqlValue::text(&profile_json),
                SqlValue::text(&legacy_digest),
                SqlValue::Int(1),
            ],
        )
        .unwrap();
        conn.run(
            "INSERT INTO session_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlValue::text(legacy_session),
                SqlValue::Int(1),
                SqlValue::text("user_input"),
                SqlValue::Int(1),
                SqlValue::Null,
                SqlValue::Null,
                SqlValue::Null,
                SqlValue::text(json!({"text": "legacy prompt"}).to_string()),
            ],
        )
        .unwrap();
        // Pre-hardening idempotency row: string concatenation fingerprint.
        let legacy_fingerprint =
            sha256_hex(format!("create_session|ws.demo|{profile_json}").as_bytes());
        let response = json!({
            "schema": "roverire.session.v1",
            "session_id": legacy_session,
            "owner": "alice",
            "workspace_id": "ws.demo",
            "profile_digest": legacy_digest,
            "created_at": 1,
            "busy": false
        })
        .to_string();
        conn.run(
            "INSERT INTO requests VALUES (?, ?, ?, ?, ?)",
            &[
                SqlValue::text("alice"),
                SqlValue::text("req-legacy"),
                SqlValue::text(legacy_fingerprint),
                SqlValue::text("session"),
                SqlValue::text(response),
            ],
        )
        .unwrap();
        assert_eq!(conn.user_version().unwrap(), 0);
    }

    let core = NodeCore::open(path).unwrap();
    assert!(core.adopted_legacy_store());
    assert_eq!(core.store_schema_version(), 2);
    // No data loss: the pre-existing Session and its log survive.
    let snapshot = core
        .get_session_snapshot("alice", legacy_session, &authority)
        .unwrap();
    assert_eq!(snapshot.session.session_id, legacy_session);
    assert_eq!(snapshot.session.profile_digest, legacy_digest);
    assert_eq!(snapshot.log.len(), 1);
    assert_eq!(snapshot.log[0].payload["text"], json!("legacy prompt"));
    // The legacy idempotency row still answers its original request.
    match core.lookup("alice", "req-legacy", &authority).unwrap() {
        LookupResult::SessionCreated(record) => assert_eq!(record.session_id, legacy_session),
        other => panic!("unexpected {other:?}"),
    }
    let replay = core
        .create_session("alice", "req-legacy", "ws.demo", &profile_json, &authority)
        .unwrap();
    assert_eq!(replay.session_id, legacy_session);
    // After the first replay the row is canonical, so a different payload is a
    // conflict rather than a silent second Session.
    assert_eq!(
        core.create_session(
            "alice",
            "req-legacy",
            "ws.demo",
            &profile_json.replace("never", "on_request"),
            &authority
        ),
        Err(CoreError::Conflict)
    );
    let conn = Connection::open(path).unwrap();
    assert_eq!(conn.user_version().unwrap(), 2);
    let rows = conn
        .run(
            "SELECT scheme FROM requests WHERE peer = ? AND request_id = ?",
            &[SqlValue::text("alice"), SqlValue::text("req-legacy")],
        )
        .unwrap();
    assert_eq!(rows[0][0].as_int(), Some(2));
    assert_eq!(
        conn.run("SELECT COUNT(*) FROM sessions", &[]).unwrap()[0][0].as_int(),
        Some(1)
    );
}
