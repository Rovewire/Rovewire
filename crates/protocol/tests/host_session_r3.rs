use rovewire_protocol::exchange::{Exchange, strict_json};
use serde_json::{Value, json};

fn corpus() -> Vec<Value> {
    serde_json::from_str(include_str!(
        "../../../docs/schemas/host-session-r3/contract-fixtures.json"
    ))
    .unwrap()
}
fn decode(mut x: Value) -> Exchange {
    assert_eq!(
        x.as_object_mut().unwrap().remove("method"),
        Some(json!("host_exchange"))
    );
    serde_json::from_value(x).unwrap()
}

#[test]
fn paired_contracts_are_closed_and_correlated() {
    let vectors = corpus();
    assert_eq!(vectors.len(), 54);
    for v in vectors {
        let mut request = decode(v["request"].clone());
        let mut answer = v["data"].clone();
        assert_eq!(request.validate(), Ok(()), "{}", request.op);
        assert!(request.matches(&answer), "{}", request.op);
        assert!(request.matches(&request.reply(Err("grant_denied"))));
        answer["result"]["unexpected"] = json!(true);
        assert!(!request.matches(&answer), "{}", request.op);
        answer = v["data"].clone();
        answer["request_id"] = json!("00000000-0000-4000-8000-000000000002");
        assert!(!request.matches(&answer));
        request.body["unexpected"] = json!(true);
        assert!(request.validate().is_err());
        request.revision = 2;
        assert_eq!(request.validate(), Err("unsupported_capability"));
    }
}

#[test]
fn cancellation_needs_evidence_for_this_attempt_and_turn() {
    let v = corpus()
        .into_iter()
        .find(|v| v["request"]["op"] == "attempt.cancel")
        .unwrap();
    let x = decode(v["request"].clone());
    let mut reply = v["data"].clone();
    reply["result"]["receipt"]["state"] = json!("completed");
    assert!(!x.matches(&reply));
    reply["result"]["receipt"]["effect"] = json!("applied");
    assert!(!x.matches(&reply));
    reply["result"]["receipt"]["evidence"] = json!({"kind":"interrupted","entity_id":"x","attempt_id":"x","turn_id":"other","revision":"2"});
    assert!(!x.matches(&reply));
    reply["result"]["receipt"]["evidence"]["turn_id"] = json!("x");
    assert!(x.matches(&reply));
    let mut error = x.reply(Err("outcome_unknown"));
    error["error"]["effect"] = json!("none");
    assert!(!x.matches(&error));
    assert!(!strict_json(br#"{"op":1,"\u006fp":2}"#));
}

#[test]
fn durable_event_discriminates_payloads_and_never_accepts_stream_deltas() {
    use rovewire_protocol::exchange::durable;
    let mut event = json!({"version":1,"view_id":"v","session_id":"s","event_id":"e","cursor":"1","entity_id":"m","entity_revision":"1","kind":"message.committed","occurred_at":"0","time_source":"host","payload":{"message_id":"m","role":"assistant","blocks":[{"block_id":"b","order":"0","kind":"text","text":"hello","revision":"1","availability":"available","truncated":false}]}});
    assert_eq!(durable(&event), Ok(()));
    event["kind"] = json!("content.delta");
    assert!(durable(&event).is_err());
    event["kind"] = json!("message.committed");
    event["payload"]["blocks"][0]["encrypted_content"] = json!("restricted");
    assert!(durable(&event).is_err());
}

#[test]
fn execution_mode_is_session_scoped_and_cannot_acknowledge_a_different_mode() {
    let example = corpus()
        .into_iter()
        .find(|v| v["request"]["op"] == "mode.select")
        .unwrap();
    let mut request = decode(example["request"].clone());
    let mut answer = example["data"].clone();
    assert!(request.matches(&answer));
    answer["result"]["current"]["mode_id"] = json!("unrelated");
    assert!(!request.matches(&answer));
    request.body["scope"] = json!("host_default");
    assert!(request.validate().is_err());
}

#[test]
fn current_model_image_support_is_an_optional_boolean() {
    let case = corpus()
        .into_iter()
        .find(|v| v["request"]["op"] == "model.select")
        .unwrap();
    let request = decode(case["request"].clone());
    let mut reply = case["data"].clone();
    assert!(request.matches(&reply));
    for supported in [true, false] {
        reply["result"]["current"]["image_input"] = json!(supported);
        assert!(request.matches(&reply));
    }
    for invalid in [json!(null), json!("true"), json!(1)] {
        reply["result"]["current"]["image_input"] = invalid;
        assert!(!request.matches(&reply));
    }
}
