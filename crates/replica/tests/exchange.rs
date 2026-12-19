use rovewire_replica::exchange::ViewStore;
use serde_json::json;
#[test]
fn stage_reopen_install_and_reject_holes() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("view");
    let mut j = ViewStore::open(&path).unwrap();
    let row = |n: u32| json!({"kind":"turn.changed","time_source":"host","version":1,"entity_id":"state","entity_revision":n.to_string(),"occurred_at":"0","payload":{"turn_id":"t","status":"running"},"session_id":"s","view_id":"v","event_id":n.to_string(),"cursor":n.to_string()});
    let page = |n| json!({"snapshot_id":"snap","view_id":"v","snapshot_cursor":"2","records":[row(n)],"has_more":n==1});
    assert_eq!(j.apply("peer", "s", "v", &page(1), true), Ok(None));
    assert!(j.head("peer").unwrap().is_none());
    drop(j);
    let mut j = ViewStore::open(&path).unwrap();
    assert_eq!(j.apply("peer", "s", "v", &page(2), false), Ok(Some(2)));
    let mut tampered = page(1);
    tampered["records"][0]["event_id"] = json!("another");
    assert_eq!(j.apply("peer", "s", "v", &tampered, true), Ok(None));
    assert_eq!(
        j.apply("peer", "s", "v", &page(2), false),
        Err("integrity_failure")
    );
    assert_eq!(j.records("peer", 0, 1).unwrap()[0], row(1));
    let pull = |n: u32| json!({"view_id":"v","latest_cursor":n.to_string(),"events":[row(n)],"has_more":false});
    assert_eq!(
        j.apply("peer", "s", "v", &pull(4), false),
        Err("stale_cursor")
    );
    for _ in 0..2 {
        assert_eq!(j.apply("peer", "s", "v", &pull(3), false), Ok(Some(3)))
    }
    let mut bad = pull(3);
    bad["events"][0]["event_id"] = json!("changed");
    assert_eq!(
        j.apply("peer", "s", "v", &bad, false),
        Err("integrity_failure")
    );
    assert_eq!(j.records("peer", 0, 256).unwrap().len(), 3);
    let mut unknown = pull(4);
    unknown["events"][0]["kind"] = json!("future.event");
    assert_eq!(
        j.apply("peer", "s", "v", &unknown, false),
        Err("adaptation_incomplete")
    );
    assert_eq!(j.head("peer").unwrap().unwrap().1, 3);
    assert_eq!(j.blocked("peer").unwrap().unwrap()["cursor"], "4");
    unknown["events"][0]["required"] = json!(false);
    let mut critical = unknown.clone();
    critical["events"][0]["extensions"] = json!([{"namespace":"org.example","version":1,"kind":"new","critical":true,"encoding":"json","value":{}}]);
    assert_eq!(
        j.apply("peer", "s", "v", &critical, false),
        Err("unsupported_capability")
    );
    assert_eq!(j.head("peer").unwrap().unwrap().1, 3);
    assert_eq!(
        j.apply("peer", "s", "v", &unknown, false),
        Err("adaptation_incomplete")
    );
    let reset = json!({"resync_required":true,"reason":"history_reverted","view_id":"new","head":"0","restart":"history.page"});
    assert_eq!(j.apply("peer", "s", "v", &reset, false), Ok(None));
    assert!(j.records("peer", 0, 256).unwrap().is_empty());
    assert_eq!(
        j.apply("peer", "s", "v", &page(1), true),
        Err("stale_cursor")
    );
    let short = json!({"view_id":"new","snapshot_id":"empty","snapshot_cursor":"0","records":[],"has_more":false});
    assert_eq!(j.apply("peer", "s", "new", &short, true), Ok(Some(0)));
    assert_eq!(j.head("peer").unwrap(), Some(("new".into(), 0)));
}
