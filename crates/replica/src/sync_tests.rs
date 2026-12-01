use super::*;
use serde_json::Value;
use std::process::Command;

const CRASH_DB: &str = "ROVEWIRE_REPLICA_PRECOMMIT_CRASH_DB";
const CRASH_EXIT: i32 = 73;

#[test]
fn crash_before_commit() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/replica-sync-v1.json")).unwrap();
    let vector = &fixture["crash_before_commit"];
    let session: SessionMetadata = serde_json::from_value(fixture["session"].clone()).unwrap();
    let session_id = &session.session_id;

    if let Some(path) = std::env::var_os(CRASH_DB) {
        let replica = Replica::open(path).unwrap();
        let cursors: Vec<usize> = serde_json::from_value(vector["delivered"].clone()).unwrap();
        let prefix: Vec<SessionLogEntry> =
            serde_json::from_value(fixture["snapshot"]["log"].clone()).unwrap();
        let batch = EventBatch {
            entries: cursors
                .into_iter()
                .map(|cursor| prefix[cursor - 1].clone())
                .collect(),
            latest_cursor: vector["latest"].as_u64().unwrap(),
        };
        validate_batch(session_id, 0, 2, &batch).unwrap();
        let mut conn = replica.db().unwrap();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let report = write_batch(&tx, session_id, 0, &batch).unwrap();
        assert_eq!(
            progress(&tx, session_id).unwrap(),
            (report.confirmed_cursor, true)
        );
        assert_eq!(report.inserted, batch.entries.len());
        // Exit without SQLite destructors or COMMIT.
        std::process::exit(CRASH_EXIT);
    }

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("crash.sqlite");
    let replica = Replica::open(&db).unwrap();
    replica.remember_session(&session).unwrap();
    drop(replica);
    let run = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "sync::tests::crash_before_commit"])
        .env(CRASH_DB, &db)
        .output()
        .unwrap();
    assert_eq!(run.status.code(), Some(CRASH_EXIT), "{run:?}");
    let replica = Replica::open(db).unwrap();
    assert_eq!(
        replica.confirmed_cursor(session_id).unwrap(),
        vector["confirmed_after_reopen"].as_u64().unwrap()
    );
    let cursors: Vec<_> = replica
        .log_after(session_id, 0, 256)
        .unwrap()
        .iter()
        .map(|entry| entry.session_cursor)
        .collect();
    assert_eq!(
        serde_json::to_value(cursors).unwrap(),
        vector["cursors_after_reopen"]
    );
    assert!(
        replica
            .session(session_id)
            .unwrap()
            .unwrap()
            .tasks
            .is_empty()
    );

    struct NoAck;
    impl SyncSource for NoAck {
        fn events_after(
            &mut self,
            _: &str,
            saved: u64,
            _: usize,
        ) -> std::result::Result<EventBatch, SourceError> {
            assert_eq!(saved, 0);
            Ok(EventBatch {
                entries: vec![],
                latest_cursor: 0,
            })
        }
        fn ack_cursor(&mut self, _: &str, _: u64) -> std::result::Result<(), SourceError> {
            panic!("pre-commit crash must leave no pending ack");
        }
        fn snapshot_page(
            &mut self,
            _: &str,
            _: u64,
            _: usize,
        ) -> std::result::Result<SnapshotPage, SourceError> {
            unreachable!()
        }
        fn get_detail(
            &mut self,
            _: &str,
            _: &str,
        ) -> std::result::Result<DetailPayload, SourceError> {
            unreachable!()
        }
    }
    assert_eq!(vector["acks"], serde_json::json!([]));
    replica.pull(&mut NoAck, session_id, 2).unwrap();
}

#[test]
fn in_flight_sessions_and_local_store_are_bounded() {
    let replica = Replica::open(":memory:").unwrap();
    let ids: Vec<_> = (0..MAX_IN_FLIGHT_SESSIONS)
        .map(|id| id.to_string())
        .collect();
    let flights: Vec<_> = ids
        .iter()
        .map(|id| replica.start_flight(id).unwrap())
        .collect();
    assert!(matches!(
        replica.start_flight("another"),
        Err(ReplicaError::Busy)
    ));
    drop(flights);
    assert!(replica.start_flight("another").is_ok());

    let db = replica.db().unwrap();
    assert!(matches!(replica.db(), Err(ReplicaError::Busy)));
    drop(db);
    assert!(replica.db().is_ok());
}
