use rovewire_core::{
    canonical::sha256_hex,
    exchange::{Binding, Journal},
};
use serde_json::{Value, json};
use std::path::Path;

fn binding() -> Binding {
    Binding::new(
        "host",
        "workspace",
        "native",
        "local",
        "adapter",
        "continue",
    )
}
fn row(n: usize) -> Value {
    json!({"key":n.to_string(),"kind":"message.committed","entity_id":format!("m{n}"),"payload":{"message_id":format!("m{n}"),"role":"assistant","blocks":[{"kind":"text","block_id":"p","order":"0","revision":"1","availability":"available","truncated":false,"text":"hello"}]}})
}

fn edge(head: usize, first: usize) -> Value {
    json!({"window_revision":4,"head":head.to_string(),"extent":head.to_string(),"first":first.to_string(),"source":sha256_hex(head.to_string().as_bytes()),"private":"discard"})
}

#[test]
fn native_tail_can_reach_a_nonzero_origin_without_inventing_more_rows() {
    let b = binding();
    let j = Journal::open(Path::new(":memory:")).unwrap();
    let n = 1usize << 48;
    let mut token = edge(n, n - 1);
    token["floor"] = json!((n - 1).to_string());
    let rows = [row(1), row(2)];
    let result = j
        .native_page(&b, "history.page", &json!({}), &Value::Null, &token, &rows)
        .unwrap();
    assert_eq!(result["has_more"], false);
    assert!(result.get("next").is_none());
    let saved = j.checkpoint(&b).unwrap();
    token["floor"] = json!(n.to_string());
    assert_eq!(
        j.native_page(&b, "history.page", &json!({}), &saved, &token, &rows),
        Err("adaptation_incomplete")
    );
}

#[test]
fn native_tail_keeps_only_a_checkpoint_and_survives_restart() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let b = binding();
    let j = Journal::open(&path).unwrap();
    let n = 2_005_480;
    let rows = [row(n - 1), row(n)];
    let result = j
        .native_page(
            &b,
            "history.page",
            &json!({}),
            &Value::Null,
            &edge(n, n - 1),
            &rows,
        )
        .unwrap();
    assert_eq!(result["head"], "2005480");
    assert_eq!(result["next"], "2005479");
    assert_eq!(result["records"][1]["cursor"], "2005480");
    assert!(result.get("checkpoint").is_none());
    drop(j);
    let sql = rusqlite::Connection::open(&path).unwrap();
    let count: i64 = sql
        .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    drop(sql);
    let mut j = Journal::open(&path).unwrap();
    let prior = j.checkpoint(&b).unwrap();
    assert!(prior.get("private").is_none());
    assert_eq!(j.tail(&b), Ok(n as i64));
    let again = j
        .native_page(
            &b,
            "history.page",
            &json!({"through":result["cut"]}),
            &prior,
            &edge(n + 1, n - 1),
            &rows,
        )
        .unwrap();
    assert_eq!(again["records"], result["records"]);
    assert_eq!(again["head"], "2005481");
    assert_eq!(again["cut"], "2005480");
    assert_eq!(
        j.native_page(
            &b,
            "history.page",
            &json!({}),
            &prior,
            &edge(n, n - 1),
            &rows
        ),
        Err("stale_cursor")
    );
    let current = j.checkpoint(&b).unwrap();
    assert_eq!(
        j.ingest(&b, &current, &json!("old"), &rows),
        Err("stale_cursor")
    );
    assert_eq!(
        j.page(&b, "sync.ack", &json!({"cursor":"1"})),
        Err("stale_cursor")
    );
    drop(j);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn native_boundaries_budget_and_contiguous_delivery_are_enforced() {
    let j = Journal::open(Path::new(":memory:")).unwrap();
    let b = binding();
    let read = |body: Value, next: Value, rows: &[Value]| {
        j.native_page(&b, "history.page", &body, &Value::Null, &next, rows)
    };
    assert_eq!(
        read(json!({}), edge(4, 2), &[row(3), row(4)]),
        Err("adaptation_incomplete")
    );
    assert_eq!(
        read(json!({}), edge(4, 5), &[]),
        Err("adaptation_incomplete")
    );
    assert_eq!(
        read(json!({}), edge(4, 3), &[row(3), row(3)]),
        Err("integrity_failure")
    );
    assert_eq!(
        read(json!({"max_bytes":5}), edge(4, 4), &[row(4)]),
        Err("payload_too_large")
    );
    assert_eq!(
        read(json!({"view_id":"alien"}), edge(4, 4), &[row(4)]),
        Err("stale_cursor")
    );
    assert!(j.checkpoint(&b).unwrap().is_null());
    let snap = j
        .native_page(
            &b,
            "sync.snapshot",
            &json!({}),
            &Value::Null,
            &edge(4, 1),
            &[row(1), row(2)],
        )
        .unwrap();
    let prior = j.checkpoint(&b).unwrap();
    let size = snap["records"][0].to_string().len() + 2;
    let older = j
        .native_page(
            &b,
            "history.page",
            &json!({"before":"3","max_bytes":size}),
            &prior,
            &edge(4, 1),
            &[row(1), row(2)],
        )
        .unwrap();
    assert_eq!(older["records"], json!([snap["records"][1]]));
    assert_eq!(older["next"], "2");
    let next = j
        .native_page(
            &b,
            "sync.snapshot",
            &json!({"page":snap["next"]}),
            &prior,
            &edge(5, 3),
            &[row(3), row(4)],
        )
        .unwrap();
    assert_eq!(next["snapshot_cursor"], "4");
    assert_eq!(next["has_more"], false);
    let now = j.checkpoint(&b).unwrap();
    let tail = j
        .native_page(
            &b,
            "sync.pull",
            &json!({"after":"4"}),
            &now,
            &edge(5, 5),
            &[row(5)],
        )
        .unwrap();
    assert_eq!(tail["latest_cursor"], "5");
    assert_eq!(
        j.page(&b, "sync.ack", &json!({"cursor":"5"})).unwrap()["acknowledged"],
        "5"
    );
    assert_eq!(
        j.native_page(
            &b,
            "sync.pull",
            &json!({"after":"5"}),
            &now,
            &edge(5, 6),
            &[]
        )
        .unwrap()["events"],
        json!([])
    );
    let mut changed = edge(5, 5);
    changed["source"] = json!("f".repeat(64));
    assert_eq!(
        j.native_page(&b, "history.page", &json!({}), &now, &changed, &[row(5)]),
        Err("stale_cursor")
    );
}

#[test]
fn a_failed_reply_preserves_only_the_intent_after_reopen() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let candidate = binding();
    let mut journal = Journal::open(&path).unwrap();
    journal.begin("p", "key", "digest", &json!({})).unwrap();
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_reply BEFORE UPDATE OF reply ON ledger
             BEGIN SELECT RAISE(ABORT, 'reply unavailable'); END;",
        )
        .unwrap();
    assert_eq!(
        journal.finish_binding("p", "key", &candidate, |_| json!({"result":true})),
        Err("gateway_unavailable")
    );
    drop(journal);

    let reopened = Journal::open(&path).unwrap();
    assert!(matches!(
        reopened.binding("p", &candidate.session),
        Err("stale_binding")
    ));
    assert_eq!(
        reopened.lookup("p", "key").unwrap(),
        Some(("digest".into(), json!({}), None))
    );
    assert_eq!(
        reopened.begin("p", "key", "digest", &json!({})),
        Err("conflict")
    );
    drop(reopened);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_rebind_replies_with_the_original_alias_and_rejects_adapter_drift() {
    let mut journal = Journal::open(Path::new(":memory:")).unwrap();
    let original = journal.bind("p", &binding()).unwrap();
    journal.begin("p", "new", "digest", &json!({})).unwrap();
    let fresh = binding();
    let reply = journal
        .finish_binding("p", "new", &fresh, |b| {
            json!([b.session, b.binding, b.view])
        })
        .unwrap();
    assert_eq!(
        reply,
        json!([original.session, original.binding, original.view])
    );
    assert_eq!(journal.lookup("p", "new").unwrap().unwrap().2, Some(reply));
    assert!(journal.binding("p", &fresh.session).is_err());

    journal.begin("p", "stale", "digest", &json!({})).unwrap();
    let mut stale = binding();
    stale.adapter = "different".into();
    assert_eq!(
        journal.finish_binding("p", "stale", &stale, |_| panic!("stale binding")),
        Err("stale_binding")
    );
    assert!(journal.lookup("p", "stale").unwrap().unwrap().2.is_none());
    let saved = journal.binding("p", &original.session).unwrap();
    assert_eq!(saved.adapter, original.adapter);
    assert_eq!(saved.view, original.view);
}

#[test]
fn immutable_cuts_conflicts_and_recovery() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let mut store = Journal::open(&path).unwrap();
    let b = store.bind("p", &binding()).unwrap();
    assert_eq!(store.bind("p", &binding()).unwrap().session, b.session);
    assert!(store.binding("other", &b.session).is_err());
    store.begin("p", "key", "digest", &json!({})).unwrap();
    assert!(store.begin("p", "key", "digest", &json!({})).is_err());
    store
        .ingest(&b, &Value::Null, &json!("a"), &[row(1), row(2)])
        .unwrap();
    let first = store
        .page(&b, "sync.snapshot", &json!({"limit":1}))
        .unwrap();
    let mut bad = row(1);
    bad["payload"]["message_id"] = json!("wrong");
    assert_eq!(
        store.ingest(&b, &json!("a"), &json!("bad"), &[row(3), bad]),
        Err("integrity_failure")
    );
    assert_eq!(store.tail(&b).unwrap(), 2);
    drop(store);
    let mut store = Journal::open(&path).unwrap();
    assert!(store.lookup("p", "key").unwrap().unwrap().2.is_none());
    assert!(store.lookup("other", "key").unwrap().is_none());
    store.finish("p", "key", &json!({"ok":true})).unwrap();
    assert!(store.finish("p", "key", &json!({})).is_err());
    store
        .ingest(&b, &json!("a"), &json!("b"), &[row(2), row(3)])
        .unwrap();
    let last = store
        .page(&b, "sync.snapshot", &json!({"page":first["next"]}))
        .unwrap();
    assert_eq!(last["snapshot_id"], first["snapshot_id"]);
    assert_eq!(last["records"][0]["cursor"], "2");
    assert_eq!(last["has_more"], false);
    let pull = store
        .page(&b, "sync.pull", &json!({"view_id":b.view,"after":"2"}))
        .unwrap();
    assert_eq!(pull["events"][0]["cursor"], "3");
    assert!(
        store
            .page(&b, "sync.ack", &json!({"view_id":b.view,"cursor":"4"}))
            .is_err()
    );
    assert!(
        store
            .page(&b, "sync.pull", &json!({"view_id":"wrong","after":"0"}))
            .is_err()
    );
    drop(store);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn immutable_resources_check_integrity_and_peer() {
    let mut j = Journal::open(Path::new(":memory:")).unwrap();
    let b = binding();
    let data = b"abcdef";
    let hash = sha256_hex(data);
    let (upload, _) = j
        .resource(
            "p",
            &b,
            "resource.begin",
            &json!({"kind":"file","media_type":"text/plain","bytes":"6","sha256":hash}),
            &[],
        )
        .unwrap();
    let id = &upload["upload_id"];
    let write = |at: &str, bytes: &[u8]| json!({"upload_id":id,"offset":at,"chunk_sha256":sha256_hex(bytes)});
    assert!(
        j.resource("p", &b, "resource.write", &write("1", b"a"), b"a")
            .is_err()
    );
    for _ in 0..2 {
        j.resource("p", &b, "resource.write", &write("0", b"abc"), b"abc")
            .unwrap();
    }
    assert!(
        j.resource("p", &b, "resource.write", &write("0", b"xyz"), b"xyz")
            .is_err()
    );
    assert_eq!(
        j.resource("p", &b, "resource.write", &write("2", b"c\0"), b"c\0"),
        Err("conflict")
    );
    let finish = json!({"upload_id":id});
    assert!(
        j.resource("p", &b, "resource.finish", &finish, &[])
            .is_err()
    );
    j.resource("p", &b, "resource.write", &write("3", b"def"), b"def")
        .unwrap();
    j.resource("p", &b, "resource.finish", &finish, &[])
        .unwrap();
    let read = json!({"resource_id":id,"offset":"1","max_bytes":3,"expected_sha256":hash});
    assert!(j.resource("q", &b, "resource.read", &read, &[]).is_err());
    assert_eq!(
        j.resource("p", &b, "resource.read", &read, &[]).unwrap().1,
        b"bcd"
    );
}

#[test]
fn page_byte_limits_preserve_order_and_continuation() {
    let mut store = Journal::open(Path::new(":memory:")).unwrap();
    let binding = binding();
    let mut rows = [row(1), row(2), row(3)];
    for record in &mut rows {
        record["payload"]["blocks"][0]["text"] = json!("Δ\n\"quoted\"");
    }
    store
        .ingest(&binding, &Value::Null, &json!("end"), &rows)
        .unwrap();
    let read = |op: &str, mut body: Value| {
        if op == "sync.pull" {
            body["view_id"] = json!(binding.view);
        }
        store.page(&binding, op, &body)
    };
    let snapshot = read("sync.snapshot", json!({})).unwrap();
    let records = snapshot["records"].as_array().unwrap();
    assert_eq!(records.len(), 3);
    for (index, record) in records.iter().enumerate() {
        assert_eq!(record["payload"], rows[index]["payload"]);
    }

    for (op, field, first, range) in [
        ("history.page", "records", 2, 1..3),
        ("sync.snapshot", "records", 0, 0..2),
        ("sync.pull", "events", 0, 0..2),
    ] {
        // The byte budget covers the encoded array, including its brackets and commas.
        let pair = &records[range];
        let bytes = serde_json::to_vec(pair).unwrap().len();
        let page = read(op, json!({"max_bytes": bytes})).unwrap();
        assert_eq!(page[field], json!(pair));
        assert_eq!(page["has_more"], true);

        let smaller = read(op, json!({"max_bytes": bytes - 1})).unwrap();
        assert_eq!(smaller[field], json!([records[first]]));
        let one = serde_json::to_vec(&smaller[field]).unwrap().len();
        assert_eq!(
            read(op, json!({"max_bytes": one - 1})),
            Err("payload_too_large")
        );

        let next = match op {
            "history.page" => json!({"before": page["next"], "through": page["cut"]}),
            "sync.snapshot" => json!({"page": page["next"]}),
            "sync.pull" => {
                assert!(page.get("next").is_none());
                json!({"after": page[field][1]["cursor"]})
            }
            _ => unreachable!(),
        };
        let last = read(op, next).unwrap();
        let remaining = if op == "history.page" { 0 } else { 2 };
        assert_eq!(last[field], json!([records[remaining]]));
        assert_eq!(last["has_more"], false);
        assert!(last.get("next").is_none());
    }
}

#[test]
fn oversized_event_stays_at_the_continuation_until_the_budget_allows_it() {
    let mut store = Journal::open(Path::new(":memory:")).unwrap();
    let binding = binding();
    let mut rows = [row(1), row(2), row(3)];
    rows[1]["payload"]["blocks"][0]["text"] = json!("x".repeat(128 * 1024));
    store
        .ingest(&binding, &Value::Null, &json!("end"), &rows)
        .unwrap();

    for (op, field, first) in [
        ("history.page", "records", "3"),
        ("sync.snapshot", "records", "1"),
        ("sync.pull", "events", "1"),
    ] {
        let mut request = json!({"max_bytes":1024});
        if op == "sync.pull" {
            request["view_id"] = json!(binding.view);
        }
        let prefix = store.page(&binding, op, &request).unwrap();
        assert_eq!(prefix[field].as_array().unwrap().len(), 1);
        assert_eq!(prefix[field][0]["cursor"], first);
        assert_eq!(prefix["has_more"], true);
        match op {
            "history.page" => request["before"] = prefix["next"].clone(),
            "sync.snapshot" => request["page"] = prefix["next"].clone(),
            "sync.pull" => request["after"] = prefix[field][0]["cursor"].clone(),
            _ => unreachable!(),
        }
        request["limit"] = json!(1);
        assert_eq!(store.page(&binding, op, &request), Err("payload_too_large"));
        request["max_bytes"] = json!(256 * 1024);
        let resumed = store.page(&binding, op, &request).unwrap();
        assert_eq!(resumed[field].as_array().unwrap().len(), 1);
        assert_eq!(resumed[field][0]["cursor"], "2");
        assert_eq!(resumed[field][0]["payload"], rows[1]["payload"]);
        assert_eq!(resumed["has_more"], true);
    }
}

#[test]
fn indexed_history_samples() {
    for size in [100, 1000, 10000] {
        let mut j = Journal::open(Path::new(":memory:")).unwrap();
        let b = binding();
        let mut prev = Value::Null;
        for i in (0..size).step_by(100) {
            let next = json!(i.to_string());
            j.ingest(&b, &prev, &next, &(i..i + 100).map(row).collect::<Vec<_>>())
                .unwrap();
            prev = next;
        }
        let read = || j.page(&b, "history.page", &json!({})).unwrap();
        assert_eq!(read()["records"].as_array().unwrap().len(), 50);
        let samples: Vec<_> = (0..30)
            .map(|_| {
                let now = std::time::Instant::now();
                let page = read();
                let elapsed = now.elapsed().as_micros();
                assert_eq!(page["records"][49]["cursor"], size.to_string());
                elapsed
            })
            .collect();
        println!("tail_us {size} {samples:?}");
    }
}

#[test]
fn resume_large_resource_after_reopen() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let mut store = Journal::open(&path).unwrap();
    let b = store.bind("peer", &binding()).unwrap();
    let bytes: Vec<u8> = (0..8388608)
        .map(|i| ((i / 32768 + i) % 251) as u8)
        .collect();
    let sha = sha256_hex(&bytes);
    let now = std::time::Instant::now();
    let meta = json!({"kind":"file","bytes":"8388608","sha256":sha});
    let id = store
        .resource("peer", &b, "resource.begin", &meta, &[])
        .unwrap()
        .0["upload_id"]
        .clone();
    for (i, data) in bytes.chunks(32768).enumerate() {
        let body =
            json!({"offset":(i*32768).to_string(),"upload_id":id,"chunk_sha256":sha256_hex(data)});
        let next = store
            .resource("peer", &b, "resource.write", &body, data)
            .unwrap();
        if i == 127 {
            drop(store);
            store = Journal::open(&path).unwrap();
            assert_eq!(
                store
                    .resource("peer", &b, "resource.write", &body, data)
                    .unwrap(),
                next
            );
        }
    }
    store
        .resource("peer", &b, "resource.finish", &json!({"upload_id":id}), &[])
        .unwrap();
    let elapsed = now.elapsed();
    for (i, data) in bytes.chunks(262144).enumerate() {
        let body = json!({"offset":(i*262144).to_string(),"resource_id":id,"max_bytes":262144,"expected_sha256":sha});
        let answer = store
            .resource("peer", &b, "resource.read", &body, &[])
            .unwrap();
        assert_eq!(answer.1, data);
        assert_eq!(answer.0["eof"], i == 31);
    }
    println!(
        "resource_8mib_us write_finish={} read={}",
        elapsed.as_micros(),
        (now.elapsed() - elapsed).as_micros()
    );
}

#[test]
fn delivery_survives_reopen_and_requires_a_per_session_grant() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let data = b"original";
    let meta = json!({"transfer_id":"id1", "name":"../a\\b:报告<>.txt", "kind":"file",
        "media_type":"application/octet-stream","bytes":"8","sha256":sha256_hex(data)});
    let mut j = Journal::open(&path).unwrap();
    let (start, _) = j.transfer("p", "", "resource.begin", &meta, &[]).unwrap();
    let id = start["upload_id"].as_str().unwrap();
    let write = json!({"upload_id":id,"offset":"0","chunk_sha256":sha256_hex(data)});
    let b = binding();
    assert!(j.grant_file("p", &b, id).is_err());
    assert!(
        j.transfer("p", "", "resource.write", &write, b"tampered")
            .is_err()
    );
    j.transfer("p", "", "resource.write", &write, data).unwrap();
    let finish = json!({"upload_id":id});
    let (saved, _) = j
        .transfer("p", "", "resource.finish", &finish, &[])
        .unwrap();
    assert_eq!(saved["name"], meta["name"]);
    drop(j);
    let mut j = Journal::open(&path).unwrap();
    let (retry, _) = j.transfer("p", "", "resource.begin", &meta, &[]).unwrap();
    assert_eq!(retry, json!({"upload_id":id,"offset":"8"}));
    let mut changed = meta.clone();
    changed["name"] = json!("different");
    assert_eq!(
        j.transfer("p", "", "resource.begin", &changed, &[])
            .unwrap_err(),
        "conflict"
    );
    assert!(j.blob("p", &b, id).is_err());
    assert!(j.grant_file("other", &b, id).is_err());
    j.grant_file("p", &b, id).unwrap();
    j.grant_file("p", &b, id).unwrap();
    assert_eq!(j.blob("p", &b, id).unwrap().1, data);
    assert!(j.blob("p", &binding(), id).is_err());
    assert!(j.blob("other", &b, id).is_err());
    let read = json!({"resource_id":id,"max_bytes":100});
    assert_eq!(
        j.resource("p", &b, "resource.read", &read, &[]).unwrap().1,
        data
    );
    assert!(
        j.resource("p", &binding(), "resource.read", &read, &[])
            .is_err()
    );
    drop(j);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn reserve_is_atomic_and_scoped_by_peer_intent_and_target() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let mut journal = Journal::open(&path).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    let intent = json!({"op":"message.submit","target":"a","body":"hello"});
    db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON pending_exchange BEGIN SELECT RAISE(ABORT,'fault'); END;").unwrap();
    assert!(journal.reserve("peer", "id", &intent, &json!({})).is_err());
    assert!(journal.lookup("peer", "id").unwrap().is_none());
    db.execute_batch("DROP TRIGGER fail").unwrap();
    for peer in ["peer", "other"] {
        journal.reserve(peer, "id", &intent, &json!({})).unwrap();
    }
    for field in ["op", "body", "target"] {
        let mut changed = intent.clone();
        changed[field] = json!("changed");
        assert_eq!(
            journal.reserve("peer", "id", &changed, &json!({})),
            Err("conflict")
        );
    }
    assert_eq!(
        journal.reserve("peer", "id", &intent, &json!({})),
        Err("outcome_unknown")
    );
    journal
        .finish("peer", "id", &json!({"state":"queued"}))
        .unwrap();
    assert_eq!(
        db.query_row("SELECT peer FROM pending_exchange", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "other"
    );
}

#[test]
fn acknowledgements_track_delivered_prefix_and_reset_invalidates_old_ingress() {
    let mut store = Journal::open(Path::new(":memory:")).unwrap();
    let b = store.bind("owner", &binding()).unwrap();
    store
        .ingest(&b, &Value::Null, &json!("a"), &[row(1), row(2)])
        .unwrap();
    let ack = |n: &str| json!({"view_id":b.view,"cursor":n});
    assert_eq!(store.page(&b, "sync.ack", &ack("1")), Err("stale_cursor"));
    let first = store
        .page(
            &b,
            "sync.pull",
            &json!({"view_id":b.view,"after":"0","limit":1}),
        )
        .unwrap();
    assert_eq!(first["latest_cursor"], "1");
    assert_eq!(store.page(&b, "sync.ack", &ack("2")), Err("stale_cursor"));
    assert_eq!(
        store.page(&b, "sync.ack", &ack("1")).unwrap()["acknowledged"],
        "1"
    );
    assert_eq!(
        store.page(&b, "sync.ack", &ack("0")).unwrap()["acknowledged"],
        "1"
    );
    let next = store.reset("owner", &b, "history_reverted").unwrap();
    assert_eq!(
        store.ingest(&b, &json!("a"), &json!("late"), &[row(3)]),
        Err("stale_cursor")
    );
    assert_eq!(
        store.page(&next, "sync.ack", &ack("1")),
        Err("stale_cursor")
    );
    let reset = store
        .page(&next, "sync.pull", &json!({"view_id":b.view,"after":"1"}))
        .unwrap();
    assert_eq!(reset["reason"], "history_reverted");
    assert_eq!(reset["view_id"], next.view);
    assert_eq!(
        store.ingest(&next, &Value::Null, &json!("b"), &[row(1)]),
        Ok(1)
    );
}

#[test]
fn duplicate_client_message_and_secret_response_never_reenter_dispatch() {
    let path = std::env::temp_dir().join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let mut store = Journal::open(&path).unwrap();
    let mut msg = json!({"op":"message.submit","request_id":"first","target":{"session_id":"a"},"body":{"client_message_id":"m"}});
    store.reserve("p", "first", &msg, &json!({})).unwrap();
    msg["request_id"] = json!("second");
    assert_eq!(
        store.reserve("p", "second", &msg, &json!({})),
        Err("outcome_unknown")
    );
    assert!(store.lookup("p", "second").unwrap().is_none());
    let answer = json!({"op":"interaction.respond","body":{"answer":{"value":"canary"}}});
    store.reserve("p", "question", &answer, &json!({})).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    let pending: String = db
        .query_row(
            "SELECT intent FROM pending_exchange WHERE id='question'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(pending, Journal::fingerprint(&answer));
    drop((db, store));
    std::fs::remove_file(path).unwrap();
}
