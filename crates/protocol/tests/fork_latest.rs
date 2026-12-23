use rovewire_protocol::exchange::Exchange;
use serde_json::{Value, json};

fn corpus() -> Vec<Value> {
    serde_json::from_str(include_str!(
        "../../../docs/schemas/host-session-r3/contract-fixtures.json"
    ))
    .unwrap()
}

fn fixture(op: &str) -> Value {
    corpus()
        .into_iter()
        .find(|v| v["request"]["op"] == op)
        .unwrap()
}

fn fork_request() -> Value {
    json!({
        "method": "host_exchange",
        "revision": 3,
        "request_id": "00000000-0000-4000-8000-000000000001",
        "op": "session.fork_latest",
        "target": {"session_id": "parent-session", "binding_id": "parent-binding"},
        "body": {},
        "if_match": {"profile_epoch": "p"}
    })
}

fn decode(mut value: Value) -> Exchange {
    assert_eq!(
        value.as_object_mut().unwrap().remove("method"),
        Some(json!("host_exchange"))
    );
    serde_json::from_value(value).unwrap()
}

fn validate_after(mutate: impl FnOnce(&mut Value)) -> Result<(), &'static str> {
    let mut value = fork_request();
    mutate(&mut value);
    let method = value.as_object_mut().and_then(|o| o.remove("method"));
    if method != Some(json!("host_exchange")) {
        return Err("invalid_request");
    }
    match serde_json::from_value::<Exchange>(value) {
        Ok(request) => request.validate(),
        Err(_) => Err("invalid_request"),
    }
}

#[test]
fn fork_latest_request_is_a_closed_anchorless_mutation() {
    let request = decode(fork_request());
    assert_eq!(request.validate(), Ok(()));
    assert!(request.is_mutation());
    assert!(request.matches(&fixture("session.fork_latest")["data"]));

    // closed body: no caller-chosen anchor, migration flag or other field
    assert_eq!(
        validate_after(|v| {
            v["body"] = json!({"anchor": {"kind": "head", "ref": "h", "revision": "1", "boundary": "at-head"}});
        }),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| v["body"]["allow_migration"] = json!(false)),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| v["body"] = json!([])),
        Err("invalid_request")
    );
    // if_match is required and admits only profile_epoch (no head)
    assert_eq!(
        validate_after(|v| {
            v.as_object_mut().unwrap().remove("if_match");
        }),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| v["if_match"]["head"] = json!("0")),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| {
            v["if_match"]
                .as_object_mut()
                .unwrap()
                .remove("profile_epoch");
        }),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| v["if_match"] = json!("p")),
        Err("invalid_request")
    );
    // target is the bound-session target B only
    assert_eq!(
        validate_after(|v| {
            v["target"].as_object_mut().unwrap().remove("binding_id");
        }),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| {
            v["target"].as_object_mut().unwrap().remove("session_id");
        }),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| v["target"]["host_ref"] = json!("dsh:local")),
        Err("invalid_request")
    );
    assert_eq!(
        validate_after(|v| {
            v.as_object_mut().unwrap().remove("body");
        }),
        Err("invalid_request")
    );
}

#[test]
fn fork_latest_response_requires_completed_open_with_parent_session() {
    let vector = fixture("session.fork_latest");
    let request = decode(vector["request"].clone());
    let good = vector["data"].clone();
    assert!(request.matches(&good));

    let mut missing_parent = good.clone();
    missing_parent["result"]
        .as_object_mut()
        .unwrap()
        .remove("parent_session_id");
    assert!(!request.matches(&missing_parent));

    let mut bad_parent = good.clone();
    bad_parent["result"]["parent_session_id"] = json!(7);
    assert!(!request.matches(&bad_parent));

    let mut anchored = good.clone();
    anchored["result"]["anchor"] =
        json!({"kind": "head", "ref": "h", "revision": "1", "boundary": "at-head"});
    assert!(!request.matches(&anchored));

    let mut missing_session = good.clone();
    missing_session["result"]
        .as_object_mut()
        .unwrap()
        .remove("session");
    assert!(!request.matches(&missing_session));

    let mut admitted = good.clone();
    admitted["result"]["receipt"]["state"] = json!("accepted");
    admitted["result"]["receipt"]["effect"] = json!("admitted");
    assert!(!request.matches(&admitted));

    let mut wrong_id = good.clone();
    wrong_id["result"]["receipt"]["receipt_id"] = json!("00000000-0000-4000-8000-000000000002");
    assert!(!request.matches(&wrong_id));

    let mut wrong_mode = good.clone();
    wrong_mode["result"]["mode"] = json!("write");
    assert!(!request.matches(&wrong_mode));

    // The gateway overwrites parent_session_id when publishing; a client-side
    // echo is not required to equal the request target, only to be a valid I.
    let mut adapter_echo = good.clone();
    adapter_echo["result"]["parent_session_id"] = json!("adapter-parent");
    assert!(request.matches(&adapter_echo));
}

#[test]
fn fork_origin_is_optional_but_closed_on_entry_and_state() {
    let vector = fixture("session.fork_latest");
    let request = decode(vector["request"].clone());
    let mut good = vector["data"].clone();
    good["result"]["session"]["forked_from"] = json!({"title": "parent session"});
    assert!(request.matches(&good));
    good["result"]["session"]["forked_from"] =
        json!({"title": "parent session", "native_id": "parent-native"});
    assert!(request.matches(&good));
    for bad in [
        json!({"native_id": "parent-native"}),
        json!({"title": 7}),
        json!({"title": "parent session", "native_id": 7}),
        json!({"title": "parent session", "extra": true}),
        json!("parent session"),
        json!(null),
    ] {
        good["result"]["session"]["forked_from"] = bad;
        assert!(!request.matches(&good));
    }

    let vector = fixture("state.read");
    let request = decode(vector["request"].clone());
    let mut state = vector["data"].clone();
    assert!(request.matches(&state));
    state["result"]["forked_from"] =
        json!({"title": "parent session", "native_id": "parent-native"});
    assert!(request.matches(&state));
    state["result"]["forked_from"] = json!({"title": "parent session", "extra": true});
    assert!(!request.matches(&state));
    state["result"]["forked_from"] = json!({"native_id": "parent-native"});
    assert!(!request.matches(&state));
}
