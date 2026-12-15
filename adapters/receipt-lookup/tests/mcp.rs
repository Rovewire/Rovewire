use rovewire_receipt_adapter::{ScopedLookup, WorkerReply, mcp};
use serde_json::{Value, json};
use std::io;

struct Source<F>(F);

impl<F: Fn(&str) -> io::Result<Option<WorkerReply>>> ScopedLookup for Source<F> {
    fn lookup(&self, id: &str) -> io::Result<Option<WorkerReply>> {
        (self.0)(id)
    }
}

fn no_read(_: &str) -> io::Result<Option<WorkerReply>> {
    panic!("unexpected worker read");
}

fn request() -> Value {
    json!({
        "jsonrpc": "2.0", "id": 7, "method": "tools/call",
        "params": {
            "name": "rovewire.lookup", "arguments": { "requestId": "test:9" },
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        }
    })
}

fn result(source: &impl ScopedLookup, input: &Value) -> Value {
    let response = mcp::reply(source, input).unwrap();
    assert_eq!(response["id"], input["id"]);
    assert_eq!(response["result"]["resultType"], "complete");
    response["result"].clone()
}

fn read(source: &impl ScopedLookup, error: bool) -> Value {
    let value = result(source, &request());
    assert_eq!(value["isError"], error);
    let text = value["content"][0]["text"].as_str().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(text).unwrap(),
        value["structuredContent"]
    );
    value["structuredContent"].clone()
}

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../experiments/authorization/lookup-receipts-v1.json"
    ))
    .unwrap()
}

fn recorded(wire: &str, state: &str) -> WorkerReply {
    WorkerReply {
        wire: wire.into(),
        expected_digest: "a".repeat(64),
        record: json!({
            "request": "test:9", "task": fixture()["task"], "version": 1,
            "attempt": null, "state": state, "submission_digest": "a".repeat(64)
        }),
    }
}

#[test]
fn discovery_offers_one_private_read_only_tool() {
    let mut msg = request();
    msg["params"]
        .as_object_mut()
        .unwrap()
        .retain(|key, _| key == "_meta");
    msg["method"] = json!("server/discover");
    let discover = result(&Source(no_read), &msg);
    assert_eq!(discover["supportedVersions"], json!(["2026-07-28"]));
    assert_eq!(discover["capabilities"], json!({"tools": {}}));
    msg["method"] = json!("tools/list");
    let list = result(&Source(no_read), &msg);
    assert_eq!(list["ttlMs"], 0);
    assert_eq!(list["cacheScope"], "private");
    let tools = list["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["name"], "rovewire.lookup");
    assert_eq!(tools[0]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[0]["inputSchema"]["additionalProperties"], false);
    assert_eq!(tools[0]["inputSchema"]["required"], json!(["requestId"]));
}

#[test]
fn negotiation_and_method_errors_never_read_the_store() {
    let mut msg = request();
    let meta = &mut msg["params"]["_meta"];
    meta["io.modelcontextprotocol/protocolVersion"] = json!("2025-11-25");
    let rejected = mcp::reply(&Source(no_read), &msg).unwrap();
    assert_eq!(rejected["error"]["code"], -32022);
    assert_eq!(
        rejected["error"]["data"],
        json!({
            "requested": "2025-11-25", "supported": ["2026-07-28"]
        })
    );
    msg = request();
    msg["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"] = Value::Null;
    assert_eq!(
        mcp::reply(&Source(no_read), &msg).unwrap()["error"]["code"],
        -32602
    );
    msg = request();
    msg["params"]["name"] = json!("project.test");
    assert_eq!(
        mcp::reply(&Source(no_read), &msg).unwrap()["error"]["code"],
        -32602
    );
    msg = request();
    msg.as_object_mut().unwrap().remove("id");
    assert!(mcp::reply(&Source(no_read), &msg).is_none());
}

#[test]
fn a_caller_cannot_choose_a_peer_or_inject_a_task_binding() {
    for args in [
        json!(null),
        json!({}),
        json!({"requestId": 1}),
        json!({"requestId": ""}),
        json!({"requestId": "x".repeat(129)}),
        json!({"requestId": "test:9\n"}),
        json!({"requestId": "test:9", "peer": "owner"}),
        json!({"requestId": "test:9", "taskId": fixture()["task"]}),
    ] {
        let mut msg = request();
        msg["params"]["arguments"] = args;
        let error = result(&Source(no_read), &msg);
        assert_eq!(error["isError"], true);
        assert_eq!(
            error["structuredContent"],
            json!({"code": "invalid_arguments"})
        );
    }
}

#[test]
fn the_tool_returns_the_program_exit_as_data() {
    let vectors = fixture();
    for (key, code) in [
        ("success", 0),
        ("failure", 17),
        ("signal", -9),
        ("cooperativeStopExit", 125),
    ] {
        let attempt = "4ede65e4-0411-41a4-8bbc-49ce68aeb6a3";
        let source = Source(|id: &str| {
            assert_eq!(id, "test:9");
            let mut reply = recorded(vectors["receipts"][key].as_str().unwrap(), "exited");
            reply.record["exit_code"] = json!(code);
            reply.record["attempt"] = json!(attempt);
            Ok(Some(reply))
        });
        assert_eq!(
            read(&source, false),
            json!({
                "requestId": "test:9", "taskId": vectors["task"], "attemptId": attempt,
                "receiptState": "exited", "exitCode": code.to_string(),
            })
        );
    }
}

#[test]
fn only_uncertain_results_require_reconciliation() {
    let vectors = fixture();
    for (key, state) in [
        ("running", "running"),
        ("uncertain", "outcome_unknown"),
        ("denied", "dispatch_denied"),
    ] {
        let source = Source(|_: &str| {
            Ok(Some(recorded(
                vectors["receipts"][key].as_str().unwrap(),
                state,
            )))
        });
        let mut expected =
            json!({"requestId":"test:9", "taskId":vectors["task"], "receiptState":state});
        if key == "uncertain" {
            expected["reconcileRequired"] = json!(true);
        }
        assert_eq!(read(&source, key != "running"), expected);
    }
}

#[test]
fn worker_outage_is_distinct_from_an_authorized_miss() {
    let missing = Source(|_: &str| Ok(None));
    let unavailable = Source(|_: &str| Err(io::Error::other("private detail")));
    assert_eq!(
        read(&missing, true),
        json!({"requestId":"test:9", "code":"request_missing"})
    );
    assert_eq!(
        read(&unavailable, true),
        json!({"requestId":"test:9", "code":"lookup_unavailable"})
    );
}

#[test]
fn malformed_wire_and_mismatched_records_disclose_no_task() {
    let vectors = fixture();
    let invalid = json!({"requestId":"test:9", "code":"receipt_malformed"});
    for wire in vectors["invalidReceipts"].as_array().unwrap() {
        let source = Source(|_: &str| Ok(Some(recorded(wire.as_str().unwrap(), "running"))));
        assert_eq!(read(&source, true), invalid);
    }
    for (field, value) in [
        ("request", json!("test:8")),
        ("task", json!("another-task")),
        ("submission_digest", json!("b".repeat(64))),
        ("attempt", vectors["task"].clone()),
        ("exit_code", json!(0)),
        ("state", json!("running")),
    ] {
        let source = Source(|_: &str| {
            let mut reply = recorded(vectors["receipts"]["failure"].as_str().unwrap(), "exited");
            reply.record["exit_code"] = json!(17);
            reply.record[field] = value.clone();
            Ok(Some(reply))
        });
        assert_eq!(read(&source, true), invalid);
    }
}
