//! The peer envelope changes independently of the local RPC and journal.
use super::{Exchange, decimal, id, response_schema};
use serde_json::{Value, json};
use std::sync::OnceLock;

pub(super) fn source(op: &str) -> Option<&'static str> {
    match op {
        "history.page" | "sync.pull" => Some("gateway"),
        "live.baseline" | "live.pull" => Some("connector"),
        _ => None,
    }
}

pub(super) fn request(x: &Exchange) -> Result<(), &'static str> {
    if source(&x.op).is_some()
        && !["binding_id", "session_id"].iter().all(|k| {
            x.target[k]
                .as_str()
                .is_some_and(|v| id(v) && !v.trim().is_empty())
        })
    {
        return Err("invalid_request");
    }
    if x.op == "history.page"
        && let Some(before) = decimal(&x.body["before"])
        && (before == 0 || decimal(&x.body["through"]).is_none_or(|cut| before - 1 > cut))
    {
        return Err("invalid_request");
    }
    Ok(())
}

// Derive only the outer alternatives once. All payload references still resolve
// against R3, without copying a potentially multi-megabyte response for validation.
pub(super) fn response_rules() -> &'static [Value] {
    static RULES: OnceLock<Vec<Value>> = OnceLock::new();
    RULES.get_or_init(|| {
        let delta: Value = serde_json::from_str(include_str!(
            "../../../../docs/schemas/host-session-r4.schema.json"
        ))
        .expect("embedded R4 delta");
        let mut rules = response_schema()["$defs"]["Data"]["oneOf"]
            .as_array()
            .unwrap()
            .clone();
        for rule in &mut rules {
            let props = &mut rule["properties"];
            props["revision"] = json!({"const":4});
            if let Some(origin) = props["op"]["const"].as_str().and_then(source) {
                props["projection"] = delta["$defs"]["Projection"].clone();
                props["projection"]["properties"]["source"] = json!({"const":origin});
                rule["required"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("projection"));
            }
        }
        rules
    })
}

/// Called after the closed success alternative has validated the result.
pub(super) fn consistent(x: &Exchange, reply: &Value) -> bool {
    if source(&x.op).is_none() {
        return true;
    }
    if request(x).is_err()
        || x.revision == 4
            && ["session_id", "binding_id"]
                .iter()
                .any(|k| reply["projection"][k] != x.target[k])
    {
        return false;
    }
    let result = &reply["result"];
    match x.op.as_str() {
        "history.page" | "sync.pull" => page(x, result),
        "live.baseline" => {
            if result["active"] == true {
                result["epoch"].is_string()
                    && result["turn_id"].is_string()
                    && result["attempt_id"].is_string()
            } else {
                result["epoch"].is_null()
                    && result["after"] == "0"
                    && result.get("turn_id").is_none()
                    && result.get("attempt_id").is_none()
                    && result["blocks"].as_array().is_some_and(Vec::is_empty)
            }
        }
        "live.pull" => live(x, result),
        _ => false,
    }
}

fn page(x: &Exchange, result: &Value) -> bool {
    let body = &x.body;
    let view = &result["view_id"];
    if result["resync_required"] == true {
        // A reset is the sole successful transition to a different view.
        return body.get("view_id") != Some(view);
    }
    if body.get("view_id").is_some_and(|v| v != view) {
        return false;
    }
    let history = x.op == "history.page";
    let records = result[if history { "records" } else { "events" }]
        .as_array()
        .unwrap();
    if records.len() as u64
        > body["limit"]
            .as_u64()
            .unwrap_or(if history { 50 } else { 64 })
    {
        return false;
    }
    let mut cursor = if history {
        let cut = decimal(&result["cut"]).unwrap();
        if body.get("through").is_some_and(|v| v != &result["cut"]) {
            return false;
        }
        let end = decimal(&body["before"]).unwrap_or(cut + 1);
        let Some(start) = end.checked_sub(1 + records.len() as u64) else {
            return false;
        };
        // Tail-anchored histories use an interior cursor origin. They can
        // end above one after the reader discovers the first real record.
        let more = result["has_more"] == true;
        let anchored = (1 << 47..1 << 49).contains(&cut) && start + 1 >= 1 << 47;
        if end > cut + 1
            || (records.is_empty() && start != 0)
            || (more && (start == 0 || decimal(&result["next"]) != Some(start + 1)))
            || (!more && start > 0 && !anchored)
        {
            return false;
        }
        start
    } else {
        let Some(after) = decimal(&body["after"]) else {
            return false;
        };
        if body.get("view_id") != Some(view) || (records.is_empty() && result["has_more"] == true) {
            return false;
        }
        after
    };
    for event in records {
        cursor += 1;
        if event["session_id"] != x.target["session_id"]
            || &event["view_id"] != view
            || decimal(&event["cursor"]) != Some(cursor)
        {
            return false;
        }
    }
    history || decimal(&result["latest_cursor"]) == Some(cursor)
}

fn live(x: &Exchange, result: &Value) -> bool {
    if result["rebaseline_required"] == true {
        return true;
    }
    let Some(mut after) = decimal(&x.body["after"]) else {
        return false;
    };
    let frames = result["frames"].as_array().unwrap();
    if result["epoch"] != x.body["epoch"]
        || frames.len() as u64 > x.body["limit"].as_u64().unwrap_or(64)
        || (frames.is_empty() && result["has_more"] == true)
    {
        return false;
    }
    for frame in frames {
        let through = decimal(&frame["through_index"]).unwrap();
        if frame["epoch"] != result["epoch"]
            || frame["turn_id"] != frames[0]["turn_id"]
            || frame["attempt_id"] != frames[0]["attempt_id"]
            || decimal(&frame["index"]) != Some(after + 1)
            || through <= after
        {
            return false;
        }
        after = through;
    }
    decimal(&result["next"]) == Some(after)
}
