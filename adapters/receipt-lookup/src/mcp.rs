//! Stateless MCP receipt lookup. The caller supplies a scoped source and a
//! decoded JSON-RPC request. No protocol fields select a worker or a requester.

use crate::{Receipt, ScopedLookup, TaskOutcome, valid_request_id};
use serde_json::{Value, json};

pub const REVISION: &str = "2026-07-28";
pub const TOOL_NAME: &str = "rovewire.lookup";

fn tool() -> Value {
    json!({
        "name": TOOL_NAME,
        "description": "Read an existing task receipt using the original Rovewire request ID.",
        "annotations": { "readOnlyHint": true },
        "inputSchema": {
            "type": "object",
            "properties": {
                "requestId": {
                    "type": "string", "minLength": 1, "maxLength": 128,
                    "pattern": "^[A-Za-z0-9._:-]+$"
                }
            },
            "required": ["requestId"],
            "additionalProperties": false
        }
    })
}

fn tool_result(data: Value, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": data.to_string() }],
        "structuredContent": data,
        "isError": is_error
    })
}

fn project(request: &str, receipt: Receipt<'_>) -> Value {
    let mut data = json!({ "requestId": request, "taskId": receipt.task });
    if let Some(attempt) = receipt.attempt {
        data["attemptId"] = json!(attempt);
    }
    let (state, is_error) = match receipt.outcome {
        TaskOutcome::Running => ("running", false),
        TaskOutcome::Exited(code) => {
            data["exitCode"] = json!(code.to_string());
            ("exited", false)
        }
        TaskOutcome::DispatchDenied => ("dispatch_denied", true),
        TaskOutcome::OutcomeUnknown => {
            data["reconcileRequired"] = json!(true);
            ("outcome_unknown", true)
        }
    };
    data["receiptState"] = json!(state);
    tool_result(data, is_error)
}

fn call(source: &impl ScopedLookup, arguments: &Value) -> Value {
    let request = arguments
        .as_object()
        .filter(|object| object.len() == 1)
        .and_then(|object| object.get("requestId"))
        .and_then(Value::as_str)
        .filter(|id| valid_request_id(id));
    let Some(request) = request else {
        return tool_result(json!({ "code": "invalid_arguments" }), true);
    };

    let failure = |code: &str| tool_result(json!({ "requestId": request, "code": code }), true);
    match source.lookup(request) {
        Ok(None) => failure("request_missing"),
        Ok(Some(reply)) => match reply.verify(request) {
            Some(receipt) => project(request, receipt),
            None => failure("receipt_malformed"),
        },
        Err(_) => failure("lookup_unavailable"),
    }
}

/// Handle one decoded message from an enrolled client. Notifications have no
/// response and cannot reach the lookup. The host owns framing and size limits.
pub fn reply(source: &impl ScopedLookup, message: &Value) -> Option<Value> {
    let id = message.get("id")?;
    if message["jsonrpc"] != "2.0"
        || !message["method"].is_string()
        || !(id.is_string() || id.is_i64() || id.is_u64())
    {
        return Some(json!({
            "jsonrpc": "2.0", "id": null,
            "error": { "code": -32600, "message": "Invalid Request" }
        }));
    }
    let params = &message["params"];
    let meta = &params["_meta"];
    let version = &meta["io.modelcontextprotocol/protocolVersion"];
    let error = |code, message: &str| {
        json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": code, "message": message }
        })
    };
    if !version.is_string() || !meta["io.modelcontextprotocol/clientCapabilities"].is_object() {
        return Some(error(-32602, "Invalid MCP request metadata"));
    }
    if version != REVISION {
        let mut rejection = error(-32022, "Unsupported protocol version");
        rejection["error"]["data"] = json!({ "supported": [REVISION], "requested": version });
        return Some(rejection);
    }

    let mut result = match message["method"].as_str()? {
        "server/discover" => json!({
            "supportedVersions": [REVISION],
            "capabilities": { "tools": {} }
        }),
        "ping" => json!({}),
        "tools/list" if params.get("cursor").is_some() => {
            return Some(error(-32602, "Unknown tools cursor"));
        }
        "tools/list" => json!({ "tools": [tool()], "cacheScope": "private", "ttlMs": 0 }),
        "tools/call" if params["name"] == TOOL_NAME => call(source, &params["arguments"]),
        "tools/call" => return Some(error(-32602, "Unknown tool")),
        _ => return Some(error(-32601, "Method not found")),
    };
    result["resultType"] = json!("complete");
    result["_meta"] = json!({
        "io.modelcontextprotocol/serverInfo": {
            "name": "rovewire-receipts", "version": env!("CARGO_PKG_VERSION")
        }
    });
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}
