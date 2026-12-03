use rovewire_protocol::session::{MAX_BATCH_ENTRIES, SessionLogEntry};
use rovewire_replica::{
    CONTRACT_VERSION, DetailPayload, DetailRef, DetailView, EventBatch, RecoveryBinding, Replica,
    ReplicaError, SNAPSHOT_PAGE_ENTRIES, SessionMetadata, SnapshotPage, SourceError, SyncSource,
    TaskView, ToolCall,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{collections::VecDeque, path::PathBuf};

struct Fixture {
    json: Value,
    snapshot: SnapshotPage,
    metadata: SessionMetadata,
    log: Vec<SessionLogEntry>,
}

fn read<T: DeserializeOwned>(value: &Value) -> T {
    T::deserialize(value).unwrap()
}

impl Fixture {
    fn load() -> Self {
        let json: Value =
            serde_json::from_str(include_str!("../fixtures/replica-sync-v1.json")).unwrap();
        assert_eq!(json["contract_version"], CONTRACT_VERSION);
        let snapshot: SnapshotPage = read(&json["snapshot"]);
        let mut log = snapshot.log.clone();
        log.extend(read::<Vec<SessionLogEntry>>(&json["suffix"]));
        Self {
            metadata: read(&json["session"]),
            json,
            snapshot,
            log,
        }
    }

    fn batch(&self, delivered: &Value, latest_cursor: u64) -> EventBatch {
        EventBatch {
            entries: read::<Vec<usize>>(delivered)
                .into_iter()
                .map(|cursor| self.log[cursor - 1].clone())
                .collect(),
            latest_cursor,
        }
    }

    fn session_id(&self) -> &str {
        &self.metadata.session_id
    }
}

#[derive(Default)]
struct Source {
    batches: VecDeque<EventBatch>,
    snapshot_pages: VecDeque<SnapshotPage>,
    detail: Option<DetailPayload>,
    trace: Vec<String>,
    observer_path: Option<PathBuf>,
    drop_next_ack: bool,
    reenter: Option<std::sync::Arc<Replica>>,
}

impl SyncSource for Source {
    fn events_after(
        &mut self,
        session: &str,
        saved: u64,
        max: usize,
    ) -> Result<EventBatch, SourceError> {
        self.trace.push(format!("events:{saved}:{max}"));
        if let Some(replica) = &self.reenter {
            let mut another = Source::default();
            assert!(matches!(
                replica.pull(&mut another, session, max),
                Err(ReplicaError::Busy)
            ));
            assert!(another.trace.is_empty());
        }
        self.batches.pop_front().ok_or(SourceError::Offline)
    }

    fn ack_cursor(&mut self, session: &str, cursor: u64) -> Result<(), SourceError> {
        self.trace.push(format!("ack:{cursor}"));
        if let Some(path) = &self.observer_path {
            let reader = Replica::open(path).unwrap();
            assert_eq!(reader.confirmed_cursor(session).unwrap(), cursor);
            assert_eq!(
                reader.log_after(session, cursor - 1, 1).unwrap()[0].session_cursor,
                cursor
            );
        }
        if std::mem::take(&mut self.drop_next_ack) {
            return Err(SourceError::Offline);
        }
        Ok(())
    }

    fn snapshot_page(
        &mut self,
        _: &str,
        after_cursor: u64,
        max: usize,
    ) -> Result<SnapshotPage, SourceError> {
        self.trace.push(format!("snapshot:{after_cursor}:{max}"));
        self.snapshot_pages
            .pop_front()
            .ok_or(SourceError::SnapshotRequired)
    }

    fn get_detail(&mut self, _: &str, reference: &str) -> Result<DetailPayload, SourceError> {
        self.trace.push(format!("detail:{reference}"));
        self.detail.take().ok_or(SourceError::Offline)
    }
}

fn cursors(entries: &[SessionLogEntry]) -> Vec<u64> {
    entries.iter().map(|entry| entry.session_cursor).collect()
}

#[test]
fn reconnect_pulls_only_the_suffix_and_offline_view_survives_reopen() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let mut replica = Replica::open(&path).unwrap();
    replica.remember_session(&fixture.metadata).unwrap();
    let mut source = Source {
        observer_path: Some(path.clone()),
        ..Source::default()
    };

    for (index, vector) in fixture.json["incremental"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        let after = read::<u64>(&vector["after"]);
        let max = read::<usize>(&vector["max"]);
        let latest = read(&vector["latest"]);
        assert_eq!(replica.confirmed_cursor(id).unwrap(), after);
        source
            .batches
            .push_back(fixture.batch(&vector["delivered"], latest));
        source.trace.clear();
        let report = replica.pull(&mut source, id, max).unwrap();
        assert_eq!(report.confirmed_cursor, read::<u64>(&vector["confirmed"]));
        assert_eq!(report.latest_cursor, latest);
        assert_eq!(report.inserted, read::<usize>(&vector["inserted"]));
        assert_eq!(report.duplicates, read::<usize>(&vector["duplicates"]));
        assert_eq!(report.has_more(), report.confirmed_cursor < latest);
        let mut expected = vec![format!("events:{after}:{max}")];
        if let Some(ack) = vector["ack"].as_u64() {
            expected.push(format!("ack:{ack}"));
        }
        assert_eq!(source.trace, expected);
        if index == 0 {
            drop(replica);
            replica = Replica::open(&path).unwrap();
            assert!(replica.session(id).unwrap().unwrap().metadata.unwrap().busy);
        }
    }

    drop(replica);
    let offline = Replica::open(&path).unwrap();
    let offline_vector = &fixture.json["offline"];
    let saved = offline.session(id).unwrap().unwrap();
    assert_eq!(offline.sessions().unwrap(), [id]);
    assert_eq!(
        saved.confirmed_cursor,
        read::<u64>(&offline_vector["confirmed"])
    );
    assert_eq!(saved.tasks, read::<Vec<TaskView>>(&offline_vector["tasks"]));
    assert_eq!(saved.metadata.unwrap(), fixture.metadata);
    let entries = offline.log_after(id, 0, usize::MAX).unwrap();
    assert_eq!(
        cursors(&entries),
        read::<Vec<u64>>(&offline_vector["cursors"])
    );
    assert_eq!(entries, fixture.log);
    assert_eq!(offline.log_after(id, 4, 0).unwrap(), fixture.log[4..5]);
    let reference = read(&fixture.json["detail"]["reference"]);
    assert_eq!(
        offline.detail(id, &reference, None).unwrap().message(),
        offline_vector["uncached_message"].as_str()
    );
}

#[test]
fn snapshot_installs_one_complete_prefix_then_requests_its_suffix() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let vector = &fixture.json["snapshot_then_suffix"];
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let replica = Replica::open(&path).unwrap();
    let mut source = Source {
        snapshot_pages: [fixture.snapshot.clone()].into(),
        observer_path: Some(path.clone()),
        batches: [fixture.batch(&vector["delivered"], 9)].into(),
        ..Source::default()
    };
    let report = replica
        .recover_snapshot(&mut source, id, read(&vector["max"]))
        .unwrap();
    assert_eq!(source.trace, read::<Vec<String>>(&vector["trace"]));
    assert_eq!(report.confirmed_cursor, read::<u64>(&vector["confirmed"]));
    assert_eq!(replica.log_after(id, 0, 256).unwrap(), fixture.log[..6]);
    let view = replica.session(id).unwrap().unwrap();
    assert_eq!(view.tasks[0].state, fixture.snapshot.tasks[0].state);
    assert_ne!(
        view.tasks[0].attempts[0].outcome,
        fixture.snapshot.tasks[0].attempts[0].outcome
    );
    assert!(!view.metadata.unwrap().busy);

    let mut source = Source {
        snapshot_pages: [fixture.snapshot.clone()].into(),
        ..Source::default()
    };
    assert!(matches!(
        replica.recover_snapshot(&mut source, id, 2),
        Err(ReplicaError::Invalid(_))
    ));
    assert_eq!(replica.confirmed_cursor(id).unwrap(), 6);
    assert_eq!(source.trace, ["snapshot:0:256"]);
}

#[test]
fn multi_page_snapshot_bootstraps_a_prefix_larger_than_one_page() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let replica = Replica::open(&path).unwrap();
    let mut first = fixture.snapshot.clone();
    first.log.truncate(2);
    first.next_cursor = 2;
    first.has_more = true;
    let mut second = fixture.snapshot.clone();
    second.log = fixture.snapshot.log[2..].to_vec();
    second.next_cursor = fixture.snapshot.snapshot_cursor;
    let mut source = Source {
        snapshot_pages: [first, second].into(),
        batches: [fixture.batch(&serde_json::json!([5, 6]), 9)].into(),
        ..Source::default()
    };
    let report = replica.recover_snapshot(&mut source, id, 2).unwrap();
    assert_eq!(
        source.trace,
        [
            "snapshot:0:256",
            "snapshot:2:256",
            "ack:4",
            "events:4:2",
            "ack:6"
        ]
    );
    assert_eq!(report.confirmed_cursor, 6);
    assert_eq!(replica.log_after(id, 0, 256).unwrap(), fixture.log[..6]);
    assert_eq!(replica.session(id).unwrap().unwrap().tasks.len(), 1);
    assert_eq!(
        SNAPSHOT_PAGE_ENTRIES, MAX_BATCH_ENTRIES,
        "one page must fit one bounded pull"
    );
}

#[test]
fn multi_page_snapshot_rejects_a_page_that_does_not_resume() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let replica = Replica::open(":memory:").unwrap();
    let mut first = fixture.snapshot.clone();
    first.log.truncate(2);
    first.next_cursor = 2;
    first.has_more = true;
    // The continuation restarts at cursor 1 instead of resuming at 2.
    let mut source = Source {
        snapshot_pages: [first, fixture.snapshot.clone()].into(),
        ..Source::default()
    };
    assert!(matches!(
        replica.recover_snapshot(&mut source, id, 2),
        Err(ReplicaError::Invalid(_))
    ));
    assert_eq!(source.trace, ["snapshot:0:256", "snapshot:2:256"]);
    // The installed prefix stays contiguous and resumable.
    assert_eq!(replica.confirmed_cursor(id).unwrap(), 2);
    assert_eq!(
        replica.log_after(id, 0, 256).unwrap(),
        fixture.snapshot.log[..2]
    );
}

#[test]
fn malformed_batches_fail_without_progress_or_ack() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let replica = Replica::open(":memory:").unwrap();
    let mut source = Source {
        snapshot_pages: [fixture.snapshot.clone()].into(),
        batches: [EventBatch {
            entries: vec![],
            latest_cursor: 4,
        }]
        .into(),
        ..Source::default()
    };
    replica.recover_snapshot(&mut source, id, 2).unwrap();

    for vector in fixture.json["rejected_after_four"].as_array().unwrap() {
        let max: usize = read(&vector["max"]);
        let mut batch = fixture.batch(&vector["delivered"], read(&vector["latest"]));
        if let Some(replacement) = vector["replace_session_id"].as_str() {
            batch.entries[0].session_id = replacement.into();
        }
        if let Some(kind) = vector["replace_first_kind"].as_str() {
            batch.entries[0].event_kind = kind.into();
        }
        if let Some(payload) = vector.get("replace_first_payload") {
            batch.entries[0].payload = payload.clone();
        }
        source.trace.clear();
        source.batches.push_back(batch);
        assert!(
            matches!(
                replica.pull(&mut source, id, max),
                Err(ReplicaError::Invalid(_))
            ),
            "{}",
            vector["reason"]
        );
        assert_eq!(source.trace, [format!("events:4:{max}")]);
        assert_eq!(replica.confirmed_cursor(id).unwrap(), 4);
        assert_eq!(replica.log_after(id, 0, 256).unwrap(), fixture.snapshot.log);
        assert_eq!(
            replica.session(id).unwrap().unwrap().tasks,
            fixture.snapshot.tasks
        );
    }
}

#[test]
fn projection_failure_rolls_back_the_whole_batch() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let replica = Replica::open(":memory:").unwrap();
    let mut source = Source {
        snapshot_pages: [fixture.snapshot.clone()].into(),
        batches: [EventBatch {
            entries: vec![],
            latest_cursor: 4,
        }]
        .into(),
        ..Source::default()
    };
    replica.recover_snapshot(&mut source, id, 2).unwrap();
    source.trace.clear();

    let mut entries = fixture.log[4..6].to_vec();
    entries[1].task_id = fixture.log[7].task_id.clone();
    source.batches.push_back(EventBatch {
        entries,
        latest_cursor: 9,
    });
    assert!(matches!(
        replica.pull(&mut source, id, 2),
        Err(ReplicaError::Invalid(_))
    ));
    assert_eq!(source.trace, ["events:4:2"]);
    let view = replica.session(id).unwrap().unwrap();
    assert_eq!(view.confirmed_cursor, 4);
    assert_eq!(view.tasks, fixture.snapshot.tasks);
    assert_eq!(replica.log_after(id, 4, 256).unwrap(), vec![]);
}

#[test]
fn same_watermark_snapshot_repairs_history_and_skips_a_repeated_boundary() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let replica = Replica::open(&path).unwrap();
    let mut source = Source {
        batches: [EventBatch {
            entries: fixture.snapshot.log.clone(),
            latest_cursor: 9,
        }]
        .into(),
        ..Source::default()
    };
    replica.pull(&mut source, id, 4).unwrap();
    {
        let conn = rusqlite::Connection::open(path).unwrap();
        conn.execute("DELETE FROM log_entries WHERE cursor = 2", [])
            .unwrap();
    }
    source.trace.clear();
    source.snapshot_pages = [fixture.snapshot.clone()].into();
    source.batches.push_back(EventBatch {
        entries: fixture.log[3..5].to_vec(),
        latest_cursor: 9,
    });
    let report = replica.recover_snapshot(&mut source, id, 2).unwrap();
    assert_eq!(
        source.trace,
        ["snapshot:0:256", "ack:4", "events:4:2", "ack:5"]
    );
    assert_eq!(report.duplicates, 1);
    assert_eq!(report.confirmed_cursor, 5);
    assert_eq!(replica.log_after(id, 0, 256).unwrap(), fixture.log[..5]);
}

#[test]
fn rejects_invalid_snapshot_without_replacing_existing_history() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let replica = Replica::open(":memory:").unwrap();
    let mut source = Source {
        snapshot_pages: [fixture.snapshot.clone()].into(),
        batches: [EventBatch {
            entries: vec![],
            latest_cursor: 4,
        }]
        .into(),
        ..Source::default()
    };
    replica.recover_snapshot(&mut source, id, 2).unwrap();

    let mut snapshot = fixture.snapshot.clone();
    snapshot.snapshot_cursor += 1;
    let mut foreign = fixture.snapshot.clone();
    foreign.log[0].session_id.push_str("-foreign");
    let mut oversized = fixture.snapshot.clone();
    oversized
        .log
        .resize(MAX_BATCH_ENTRIES + 1, oversized.log[0].clone());
    let mut duplicate_attempt = fixture.snapshot.clone();
    let task = &mut duplicate_attempt.tasks[0];
    task.attempts.push(task.attempts[0].clone());
    for bad in [snapshot, foreign, oversized, duplicate_attempt] {
        source.trace.clear();
        source.snapshot_pages = [bad].into();
        assert!(matches!(
            replica.recover_snapshot(&mut source, id, 2),
            Err(ReplicaError::Invalid(_))
        ));
        assert_eq!(source.trace, ["snapshot:0:256"]);
        assert_eq!(replica.confirmed_cursor(id).unwrap(), 4);
        assert_eq!(replica.log_after(id, 0, 256).unwrap(), fixture.snapshot.log);
    }
}

#[test]
fn lost_ack_is_retried_from_durable_cursor_before_next_pull() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let vector = &fixture.json["lost_ack"];
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let replica = Replica::open(&path).unwrap();
    let latest = read(&vector["latest"]);
    let mut source = Source {
        observer_path: Some(path.clone()),
        batches: [fixture.batch(&vector["delivered"], latest)].into(),
        drop_next_ack: true,
        ..Source::default()
    };
    assert!(matches!(
        replica.pull(&mut source, id, 2),
        Err(ReplicaError::Source(SourceError::Offline))
    ));
    assert_eq!(
        replica.confirmed_cursor(id).unwrap(),
        read::<u64>(&vector["cursor_after_failure"])
    );
    drop(replica);
    let replica = Replica::open(&path).unwrap();
    source.trace.clear();
    source
        .batches
        .push_back(fixture.batch(&vector["resume_batch"], latest));
    replica.pull(&mut source, id, 2).unwrap();
    assert_eq!(source.trace, read::<Vec<String>>(&vector["resume_trace"]));
}

#[test]
fn tool_summary_and_lazy_detail_are_plain_text_and_digest_verified() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let vector = &fixture.json["detail"];
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let replica = Replica::open(&path).unwrap();
    let mut source = Source {
        snapshot_pages: [fixture.snapshot.clone()].into(),
        batches: [EventBatch {
            entries: vec![],
            latest_cursor: 4,
        }]
        .into(),
        ..Source::default()
    };
    replica.recover_snapshot(&mut source, id, 2).unwrap();
    source.trace.clear();
    let cursor = read::<u64>(&vector["session_cursor"]);
    let entry = replica.log_after(id, cursor - 1, 1).unwrap().remove(0);
    let tool = ToolCall::from_entry(&entry).unwrap().unwrap();
    let reference: DetailRef = read(&vector["reference"]);
    assert_eq!(tool.detail_ref.as_deref(), Some(reference.id.as_str()));
    assert_eq!(
        tool.summary_text(),
        read::<String>(&vector["plain_summary"])
    );
    assert_eq!(
        replica.detail(id, &reference, Some(&mut source)).unwrap(),
        DetailView::ReconnectRequired
    );
    assert_eq!(source.trace, ["detail:detail-1"]);

    let verified = vector["verified_utf8"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    let tampered = vector["tampered_utf8"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    source.detail = Some(DetailPayload {
        bytes: tampered,
        sha256: reference.sha256.clone(),
    });
    assert_eq!(vector["expected_on_bad_digest"], "integrity_error");
    assert!(matches!(
        replica.detail(id, &reference, Some(&mut source)),
        Err(ReplicaError::DetailIntegrity)
    ));
    assert_eq!(
        replica.detail(id, &reference, None).unwrap(),
        DetailView::ReconnectRequired
    );

    let opaque = DetailRef {
        id: reference.id.clone(),
        sha256: None,
    };
    source.detail = Some(DetailPayload {
        bytes: verified.clone(),
        sha256: None,
    });
    assert!(matches!(
        replica.detail(id, &opaque, Some(&mut source)),
        Err(ReplicaError::DetailIntegrity)
    ));
    source.detail = Some(DetailPayload {
        bytes: verified.clone(),
        sha256: None,
    });
    assert_eq!(
        replica.detail(id, &reference, Some(&mut source)).unwrap(),
        DetailView::Verified(verified.clone())
    );
    assert_eq!(replica.confirmed_cursor(id).unwrap(), 4);
    drop(replica);

    let replica = Replica::open(&path).unwrap();
    source.trace.clear();
    assert_eq!(
        replica.detail(id, &opaque, Some(&mut source)).unwrap(),
        DetailView::Verified(verified)
    );
    assert!(source.trace.is_empty());
    assert_eq!(
        replica.detail("other-session", &opaque, None).unwrap(),
        DetailView::ReconnectRequired
    );
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.execute("UPDATE details SET content = X'11'", [])
        .unwrap();
    assert!(matches!(
        replica.detail(id, &reference, None),
        Err(ReplicaError::DetailIntegrity)
    ));
    assert_eq!(replica.log_after(id, 0, 256).unwrap(), fixture.snapshot.log);
    let repaired = vector["verified_utf8"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    source.detail = Some(DetailPayload {
        bytes: repaired.clone(),
        sha256: reference.sha256.clone(),
    });
    assert_eq!(
        replica.detail(id, &reference, Some(&mut source)).unwrap(),
        DetailView::Verified(repaired.clone())
    );
    assert_eq!(
        replica.detail(id, &reference, None).unwrap(),
        DetailView::Verified(repaired)
    );
}

#[test]
fn recovery_reopens_all_three_binding_states_without_losing_cancellation() {
    let fixture = Fixture::load();
    let vector = &fixture.json["recovery"];
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("replica.sqlite");
    let replica = Replica::open(&path).unwrap();
    let pending: RecoveryBinding = read(&vector["pending"]);
    let running: RecoveryBinding = read(&vector["running"]);
    let cancellation: RecoveryBinding = read(&vector["cancellation_pending"]);
    let digest = vector["approved_input_digest"].as_str().unwrap();
    for binding in [&pending, &running, &cancellation] {
        replica
            .record_pending(&binding.key, binding.session_id.as_deref(), digest)
            .unwrap();
    }
    replica
        .mark_cancellation_pending(&cancellation.key)
        .unwrap();
    for binding in [&running, &cancellation] {
        replica
            .mark_running(
                &binding.key,
                binding.session_id.as_deref().unwrap(),
                binding.task_id.as_deref().unwrap(),
                binding.attempt_id.as_deref().unwrap(),
            )
            .unwrap();
    }
    drop(replica);
    let replica = Replica::open(&path).unwrap();
    assert_eq!(
        replica.recovery_bindings().unwrap(),
        [pending, running.clone(), cancellation]
    );
    assert!(matches!(
        replica.record_pending(&running.key, None, &"a".repeat(64)),
        Err(ReplicaError::BindingConflict)
    ));
    assert!(matches!(
        replica.mark_running(
            &running.key,
            fixture.session_id(),
            "other-task",
            "other-attempt"
        ),
        Err(ReplicaError::BindingConflict)
    ));
    replica.resolve_binding(&running.key).unwrap();
    assert!(matches!(
        replica.record_pending(&running.key, None, digest),
        Err(ReplicaError::BindingConflict)
    ));
    assert_eq!(replica.recovery_bindings().unwrap().len(), 2);
}

#[test]
fn one_batch_per_session_stays_in_flight_through_transport() {
    let fixture = Fixture::load();
    let id = fixture.session_id();
    let replica = std::sync::Arc::new(Replica::open(":memory:").unwrap());
    let mut source = Source {
        batches: [
            fixture.batch(&serde_json::json!([1]), 9),
            fixture.batch(&serde_json::json!([2]), 9),
        ]
        .into(),
        reenter: Some(replica.clone()),
        ..Source::default()
    };
    assert_eq!(
        replica.pull(&mut source, id, 0).unwrap().confirmed_cursor,
        1
    );
    assert_eq!(
        replica
            .pull(&mut source, id, usize::MAX)
            .unwrap()
            .confirmed_cursor,
        2
    );
    assert_eq!(
        source.trace,
        ["events:0:1", "ack:1", "events:1:256", "ack:2"]
    );
}
