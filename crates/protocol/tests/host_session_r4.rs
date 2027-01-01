use rovewire_protocol::exchange::Exchange;
use serde_json::{Value, json};

fn request(op: &str, body: Value) -> Exchange {
    Exchange {
        revision: 4,
        request_id: "00000000-0000-4000-8000-000000000001".into(),
        op: op.into(),
        target: json!({"session_id":"s","binding_id":"b"}),
        requires: vec![],
        if_match: Value::Null,
        body,
    }
}

fn event(pos: u64) -> Value {
    json!({"version":1,"view_id":"v","session_id":"s","cursor":pos.to_string(),
        "event_id":format!("e{pos}"),"kind":"turn.changed","entity_id":"t",
        "entity_revision":"1","occurred_at":"0","time_source":"host",
        "payload":{"turn_id":"t","status":"completed"}})
}

fn frame(index: u64, through: u64) -> Value {
    json!({"epoch":"e","turn_id":"t","attempt_id":"a","index":index.to_string(),
        "through_index":through.to_string(),"revision":"1","through_revision":"2",
        "entity_id":"t","kind":"turn.changed","truncated":false,
        "payload":{"turn_id":"t","status":"completed"}})
}

fn rejects(x: &Exchange, valid: &Value, changes: &[(&str, Value)]) {
    assert!(x.matches(valid), "expected valid {}: {valid}", x.op);
    for (ptr, value) in changes {
        let mut invalid = valid.clone();
        *invalid.pointer_mut(ptr).unwrap() = value.clone();
        assert!(!x.matches(&invalid), "{} accepted {ptr} = {value}", x.op);
    }
}

#[test]
fn all_operations_use_a_closed_correlated_envelope_in_both_directions() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(
        "../../../docs/schemas/host-session-r3/contract-fixtures.json"
    ))
    .unwrap();
    assert_eq!(fixtures.len(), 54);
    for mut case in fixtures {
        case["request"].as_object_mut().unwrap().remove("method");
        let mut x: Exchange = serde_json::from_value(case["request"].take()).unwrap();
        let old = &case["data"];
        assert!(x.matches(old));
        let mut result = old["result"].clone();
        // The generic R3 fixture has a placeholder epoch on an idle baseline.
        if x.op == "live.baseline" {
            result["epoch"] = Value::Null;
        }
        x.revision = 4;
        x.validate().unwrap();
        assert!(!x.matches(old));
        let reply = x.reply(Ok(result));
        let error = x.reply(Err("grant_denied"));
        assert!(x.matches(&reply), "{}", x.op);
        assert!(x.matches(&error));
        for mut data in [reply.clone(), error] {
            assert_eq!(data["revision"], 4);
            rejects(
                &x,
                &data,
                &[
                    ("/revision", json!(3)),
                    ("/request_id", json!("00000000-0000-4000-8000-000000000002")),
                    ("/op", json!("other")),
                ],
            );
            data["extra"] = json!(true);
            assert!(!x.matches(&data));
            data.as_object_mut().unwrap().remove("extra");
            if data.get("result").is_some()
                && matches!(
                    x.op.as_str(),
                    "live.baseline" | "live.pull" | "history.page" | "sync.pull"
                )
            {
                let source = if x.op.starts_with("live.") {
                    "connector"
                } else {
                    "gateway"
                };
                assert_eq!(
                    data["projection"],
                    json!({"version":1,"source":source,
                    "session_id":"x","binding_id":"x"})
                );
                rejects(
                    &x,
                    &data,
                    &[
                        ("/projection/version", json!(2)),
                        ("/projection/session_id", json!("other")),
                        ("/projection/binding_id", json!("other")),
                        (
                            "/projection/source",
                            json!(if source == "gateway" {
                                "connector"
                            } else {
                                "gateway"
                            }),
                        ),
                    ],
                );
                data["projection"]["other"] = json!(true);
                assert!(!x.matches(&data));
                data.as_object_mut().unwrap().remove("projection");
            } else {
                assert!(data.get("projection").is_none());
                data["projection"] =
                    json!({"version":1,"source":"gateway","session_id":"x","binding_id":"x"});
            }
            assert!(!x.matches(&data));
        }
        x.revision = 3;
        assert!(!x.matches(&reply));
    }
}

#[test]
fn reads_require_both_nonempty_target_ids() {
    for (op, body) in [
        ("history.page", json!({})),
        ("sync.pull", json!({"after":"0","view_id":"v"})),
        ("live.baseline", json!({})),
        ("live.pull", json!({"after":"0","epoch":"e"})),
    ] {
        let mut x = request(op, body);
        x.validate().unwrap();
        for bad in [
            json!({}),
            json!({"binding_id":"b"}),
            json!({"session_id":"s"}),
            json!({"session_id":"s","binding_id":" "}),
            json!({"session_id":null,"binding_id":"b"}),
        ] {
            x.target = bad;
            assert_eq!(x.validate(), Err("invalid_request"));
            assert!(x.reply(Ok(json!({}))).get("projection").is_none());
        }
    }
}

#[test]
fn lookup_cannot_report_a_different_nested_receipt() {
    let original = "00000000-0000-4000-8000-000000000002";
    let mut x = request("request.lookup", json!({"original_request_id":original}));
    x.target = json!({});
    x.validate().unwrap();
    let receipt =
        json!({"receipt_id":original,"state":"queued","effect":"admitted","client_message_id":"c"});
    let reply = x.reply(Ok(json!({"found":true,"receipt":receipt,
        "result":{"receipt":receipt,"queue_revision":"q","queue_id":"q1",
            "placement":"next_turn","persistence":"ephemeral"}})));
    rejects(
        &x,
        &reply,
        &[
            ("/result/receipt/receipt_id", json!(x.request_id)),
            ("/result/result/receipt/receipt_id", json!(x.request_id)),
            ("/result/result/receipt/state", json!("accepted")),
            ("/result/result/receipt/effect", json!("none")),
        ],
    );
}

#[test]
fn anchored_history_still_requires_contiguous_rows_and_an_exact_cut() {
    let n = 1u64 << 48;
    let mut x = request(
        "history.page",
        json!({"view_id":"v","through":n.to_string(),"before":n.to_string(),"limit":1}),
    );
    let mut row = event(1);
    row["cursor"] = json!((n - 1).to_string());
    let page=x.reply(Ok(json!({"cut":n.to_string(),"head":n.to_string(),"view_id":"v","records":[row],"has_more":false})));
    assert!(x.matches(&page));
    x.body["before"] = json!((n - 1).to_string());
    assert!(!x.matches(&page));
}

#[test]
fn history_uses_the_exclusive_before_and_original_cut() {
    let mut x = request(
        "history.page",
        json!({"view_id":"v","through":"8","before":"5","limit":2}),
    );
    x.validate().unwrap();
    let page = x.reply(Ok(
        json!({"cut":"8","head":"9","view_id":"v","records":[event(3),event(4)],
        "has_more":true,"next":"3"}),
    ));
    rejects(
        &x,
        &page,
        &[
            ("/result/view_id", json!("other")),
            ("/result/records/0/view_id", json!("other")),
            ("/result/records/1/session_id", json!("other")),
            ("/result/records/1/cursor", json!("5")),
            ("/result/records/0/cursor", json!("2")),
            ("/result/cut", json!("9")),
            ("/result/next", json!("2")),
            ("/result/has_more", json!(false)),
            ("/result/records", json!([])),
        ],
    );
    x.body["limit"] = json!(1);
    assert!(!x.matches(&page));
    x.body["before"] = json!("10");
    assert_eq!(x.validate(), Err("invalid_request"));
    let first = request("history.page", json!({}));
    assert!(first.matches(&first.reply(Ok(
        json!({"view_id":"v","cut":"0","head":"0","has_more":false,"records":[]})
    ))));
    assert!(!first.matches(&first.reply(Ok(
        json!({"view_id":"v","cut":"2","head":"2","has_more":false,"records":[event(2)]})
    ))));
}

#[test]
fn sync_is_contiguous_or_an_explicit_new_view_without_rows() {
    let x = request("sync.pull", json!({"view_id":"v","after":"2"}));
    let page = x.reply(Ok(
        json!({"view_id":"v","events":[event(3),event(4)],"latest_cursor":"4","has_more":true}),
    ));
    rejects(
        &x,
        &page,
        &[
            ("/result/view_id", json!("other")),
            ("/result/events/0/view_id", json!("other")),
            ("/result/events/1/session_id", json!("other")),
            ("/result/events/1/cursor", json!("5")),
            ("/result/events/0/cursor", json!("2")),
            ("/result/latest_cursor", json!("5")),
        ],
    );
    let mut reset = x.reply(Ok(
        json!({"resync_required":true,"reason":"history_reverted",
        "restart":"history.page","view_id":"v2","head":"unknown"}),
    ));
    rejects(
        &x,
        &reset,
        &[
            ("/result/view_id", json!("v")),
            ("/result/resync_required", json!(false)),
        ],
    );
    reset["result"]["events"] = json!([]);
    assert!(!x.matches(&reset));
    let empty = x.reply(Ok(
        json!({"view_id":"v","events":[],"latest_cursor":"2","has_more":false}),
    ));
    rejects(
        &x,
        &empty,
        &[
            ("/result/latest_cursor", json!("3")),
            ("/result/has_more", json!(true)),
        ],
    );
}

#[test]
fn live_requires_a_contiguous_epoch_and_consistent_coalesced_frame_ranges() {
    let x = request("live.pull", json!({"epoch":"e","after":"3"}));
    let result = json!({"epoch":"e","frames":[frame(4,6),frame(7,7)],"next":"7","has_more":false});
    let page = x.reply(Ok(result));
    rejects(
        &x,
        &page,
        &[
            ("/result/epoch", json!("other")),
            ("/result/frames/0/epoch", json!("other")),
            ("/result/frames/1/attempt_id", json!("other")),
            ("/result/frames/1/turn_id", json!("other")),
            ("/result/frames/0/index", json!("5")),
            ("/result/frames/1/index", json!("6")),
            ("/result/frames/0/through_index", json!("3")),
            ("/result/next", json!("8")),
        ],
    );
    let idle = x.reply(Ok(
        json!({"epoch":"e","frames":[],"next":"3","has_more":false}),
    ));
    rejects(
        &x,
        &idle,
        &[
            ("/result/next", json!("4")),
            ("/result/has_more", json!(true)),
        ],
    );
    let mut reset = x.reply(Ok(
        json!({"rebaseline_required":true,"reason":"ring_overflow"}),
    ));
    rejects(
        &x,
        &reset,
        &[
            ("/result/rebaseline_required", json!(false)),
            ("/result/reason", json!("other")),
        ],
    );
    reset["result"]["frames"] = json!([]);
    assert!(!x.matches(&reset));
}
