use serde_json::{Value, json};
pub fn profile(host: &str, mode: &str) -> Value {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../../docs/schemas/host-session-r3/contract-fixtures.json"
    ))
    .unwrap();
    let mut m = fixtures[3]["data"]["result"]["manifest"].clone();
    m["host_ref"] = json!(host);
    m["profile_epoch"] = json!("p");
    m["content"] = json!(["text", "file"]);
    m["limits"]["transfer_bytes"] = json!(8 * 1024 * 1024);
    m["limits"]["transfer_count"] = json!(2);
    for op in [
        "host.describe",
        "catalog.list",
        "session.bind",
        "message.submit",
        "history.page",
        "sync.snapshot",
        "sync.pull",
        "resource.begin",
        "resource.write",
        "resource.finish",
        "request.lookup",
    ] {
        let spec = &rovewire_protocol::manifest::operations()[op];
        let f = &mut m["operations"][op];
        f["enabled"] = json!(true);
        f["directions"] = json!([match op {
            "sync.pull" => "subscribe",
            _ if spec["kind"] == "R" => "read",
            _ => "write",
        }]);
        f["receipts"] = spec["receipts"].clone();
    }
    m["operations"]["resource.begin"]["kinds"] = json!(["file"]);
    let send = &mut m["operations"]["message.submit"];
    send["modes"] = json!([mode]);
    if mode == "queue" {
        send["placements"] = json!([{"mode":"queue","placement":"next_turn","persistence":"ephemeral","requires_turn":false,"requires_queue_revision":true}]);
    }
    m
}
