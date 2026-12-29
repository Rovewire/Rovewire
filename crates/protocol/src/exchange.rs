//! The session revision is independent of the transport Hello revision.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::OnceLock};

mod r4;

pub const CAPABILITY_R4: &str = "host_session_v1_r4";
pub const CAPABILITY: &str = "host_session_v1_r3";
pub const REQUEST_SCHEMA: &str =
    include_str!("../../../docs/schemas/host-session-r3-request.schema.json");

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Exchange {
    pub revision: u8,
    pub request_id: String,
    pub op: String,
    pub target: Value,
    pub body: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<String>,
    #[serde(
        default,
        deserialize_with = "nonnull",
        skip_serializing_if = "Value::is_null"
    )]
    pub if_match: Value,
}

pub fn id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
}
fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit() && !c.is_ascii_uppercase()
            }
        })
}
pub fn decimal(v: &Value) -> Option<u64> {
    let s = v.as_str()?;
    let n = s.parse::<u64>().ok()?;
    (n <= i64::MAX as u64 && n.to_string() == s).then_some(n)
}

/// Envelope validation is independent of registry support. Unknown critical
/// semantics must stop progress before the complete watermark advances.
pub fn extensions(items: &[Value]) -> Result<(), &'static str> {
    if items.len() > 16 || serde_json::to_vec(items).map_or(true, |v| v.len() > 16384) {
        return Err("payload_too_large");
    }
    for item in items {
        let Some(fields) = item.as_object() else {
            return Err("invalid_request");
        };
        if fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "namespace"
                    | "version"
                    | "kind"
                    | "critical"
                    | "encoding"
                    | "value"
                    | "resource_id"
                    | "schema_digest"
            )
        }) || !item["namespace"].as_str().is_some_and(|s| {
            id(s)
                && s.contains('.')
                && s.split('.').all(|p| {
                    !p.is_empty()
                        && !p.starts_with('-')
                        && !p.ends_with('-')
                        && p.bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                })
        }) || !item["kind"].as_str().is_some_and(id)
            || !item["version"]
                .as_u64()
                .is_some_and(|n| n > 0 && n <= 9007199254740991)
            || !item["critical"].is_boolean()
            || item
                .get("schema_digest")
                .is_some_and(|d| !d.as_str().is_some_and(id))
            || match item["encoding"].as_str() {
                Some("json") => !fields.contains_key("value") || fields.contains_key("resource_id"),
                Some("resource") => {
                    fields.contains_key("value") || !item["resource_id"].as_str().is_some_and(id)
                }
                _ => true,
            }
        {
            return Err("invalid_request");
        }
        if item["critical"] == true {
            return Err("unsupported_capability");
        }
    }
    Ok(())
}

pub fn durable(event: &Value) -> Result<(), &'static str> {
    if !["event_id", "view_id", "session_id", "entity_id", "kind"]
        .iter()
        .all(|k| event[k].as_str().is_some_and(id))
        || !["cursor", "entity_revision"]
            .iter()
            .all(|k| decimal(&event[k]).is_some_and(|n| n > 0))
        || decimal(&event["occurred_at"]).is_none()
        || !event["payload"].is_object()
        || event.get("required").is_some_and(|v| !v.is_boolean())
    {
        return Err("invalid_request");
    }
    if let Some(list) = event.get("extensions") {
        extensions(list.as_array().ok_or("invalid_request")?)?;
    }
    if !valid_record("Event", event)
        || event["kind"] == "gap.recorded" && event["payload"]["required"] == true
    {
        return Err("adaptation_incomplete");
    }
    Ok(())
}

fn request_schema() -> &'static Value {
    static REQUEST: OnceLock<Value> = OnceLock::new();
    REQUEST.get_or_init(|| serde_json::from_str(REQUEST_SCHEMA).expect("embedded request schema"))
}
fn response_schema() -> &'static Value {
    static RESPONSE: OnceLock<Value> = OnceLock::new();
    RESPONSE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../docs/schemas/host-session-r3-response.schema.json"
        ))
        .expect("embedded response schema")
    })
}
pub fn valid_record(name: &str, value: &Value) -> bool {
    let doc = response_schema();
    valid(doc, &doc["$defs"][name], value)
}

// The compiler in schema.py emits only these keywords. Unknown forms fail closed.
fn valid(doc: &Value, s: &Value, v: &Value) -> bool {
    if let Some(path) = s["$ref"].as_str() {
        return match path {
            "#/$defs/I" => v.as_str().is_some_and(id),
            "#/$defs/U" => v.as_str().is_some_and(uuid),
            "#/$defs/D" => decimal(v).is_some(),
            _ => path
                .strip_prefix('#')
                .and_then(|p| doc.pointer(p))
                .is_some_and(|r| valid(doc, r, v)),
        };
    }
    if let Some(c) = s.get("const") {
        return c == v;
    }
    if let Some(opts) = s["enum"].as_array() {
        return opts.contains(v);
    }
    if let Some(opts) = s["oneOf"].as_array() {
        return opts.iter().filter(|p| valid(doc, p, v)).take(2).count() == 1;
    }
    if let Some(opts) = s["anyOf"].as_array() {
        return opts.iter().any(|p| valid(doc, p, v));
    }
    let bounds = |k: &str, d: u64| s[k].as_u64().unwrap_or(d);
    match s["type"].as_str() {
        Some("object") => v.as_object().is_some_and(|o| {
            s["required"]
                .as_array()
                .into_iter()
                .flatten()
                .all(|k| o.contains_key(k.as_str().unwrap()))
                && o.iter().all(|(key, value)| {
                    let spec = s["properties"]
                        .get(key)
                        .unwrap_or(&s["additionalProperties"]);
                    (s.get("propertyNames").is_none() || id(key)) && valid(doc, spec, value)
                })
        }),
        Some("array") => v.as_array().is_some_and(|a| {
            let mut set = HashSet::new();
            (bounds("minItems", 0)..=bounds("maxItems", u64::MAX)).contains(&(a.len() as u64))
                && a.iter().all(|item| {
                    valid(doc, &s["items"], item) && (s["uniqueItems"] != true || set.insert(item))
                })
        }),
        Some("string") => v.as_str().is_some_and(|text| match s["pattern"].as_str() {
            None => true,
            Some("^[a-f0-9]{64}$") => {
                text.len() == 64
                    && text
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            }
            _ => false,
        }),
        Some("integer") if s.get("minimum").is_none() => v
            .as_i64()
            .is_some_and(|n| n.unsigned_abs() <= 9007199254740991),
        Some("integer") => v.as_u64().is_some_and(|n| {
            (bounds("minimum", 0)..=bounds("maximum", 9007199254740991)).contains(&n)
        }),
        Some("number") => v.is_number(),
        Some("boolean") => v.is_boolean(),
        _ => false,
    }
}

fn nonnull<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    let value = Value::deserialize(d)?;
    if value.is_null() {
        return Err(serde::de::Error::custom("null match"));
    }
    Ok(value)
}
impl Exchange {
    pub fn is_mutation(&self) -> bool {
        self.if_match.is_object() && self.body["preview"] != true
    }
    pub fn validate(&self) -> Result<(), &'static str> {
        match self.revision {
            3 => (),
            4 => r4::request(self)?,
            _ => return Err("unsupported_capability"),
        }
        let doc = request_schema();
        let rule = doc["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["properties"]["op"]["const"] == self.op)
            .ok_or("unsupported_capability")?;
        let mut data = serde_json::to_value(self).map_err(|_| "invalid_request")?;
        data["method"] = json!("host_exchange");
        // R4 adds no operation fields to the closed R3 request grammar.
        data["revision"] = json!(3);
        if !valid(doc, rule, &data) {
            return Err("invalid_request");
        }
        if data.to_string().len() > 65536 {
            return Err("payload_too_large");
        }
        let m = &self.if_match;
        let b = &self.body;
        let has = |s: &str| m.get(s).is_some();
        let turn = has("turn_id") && has("attempt_id");
        let same = |a: &str, c: &str| b[a] == m[c];
        let ok = match self.op.as_str() {
            "session.create" => b.get("model_id").is_none() || b.get("provider_id").is_some(),
            "history.page" => {
                b.get("before").is_some() == b.get("through").is_some()
                    && b.get("before").is_some() == b.get("view_id").is_some()
            }
            "message.submit" => {
                let mut seen = HashSet::new();
                let mode = b["mode"].as_str().unwrap();
                b["content"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|p| seen.insert(&p["id"]))
                    && has("turn_id") == has("attempt_id")
                    && match mode {
                        "start" => !turn && !has("queue_revision"),
                        "queue" => has("queue_revision"),
                        _ => turn,
                    }
            }
            "attempt.retry" | "attempt.cancel" => same("attempt_id", "attempt_id"),
            "interaction.respond" => same("revision", "interaction_revision"),
            "queue.update" => {
                has("attempt_id") == has("turn_id")
                    && turn == (b["action"] == "steer")
                    && (b["action"] == "edit") == b.get("content").is_some()
                    && b["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .all(|p| p["type"] == "text")
            }
            "model.select" | "reasoning.select" | "permission.select" => {
                has("attempt_id") == has("turn_id") && turn == (b["scope"] == "current_turn")
            }
            "plan.update" => {
                let mut seen = HashSet::new();
                let items = b["plan"]["items"].as_array().unwrap();
                same("revision", "entity_revision")
                    && items.iter().filter(|p| p["state"] == "in_progress").count() <= 1
                    && items.iter().all(|p| {
                        let t = p["text"].as_str().unwrap();
                        !t.trim().is_empty() && t.len() <= 4096 && seen.insert(t)
                    })
            }
            "input.candidates" => b["query"].as_str().is_some_and(|q| {
                q.len() <= 512
                    && !q.chars().any(char::is_control)
                    && !q.split(['/', '\\']).any(|s| s == "..")
            }),
            "command.invoke" => !b["arguments"]
                .as_str()
                .unwrap()
                .chars()
                .any(char::is_control),
            _ => true,
        };
        ok.then_some(()).ok_or("invalid_request")
    }
    pub fn reply(&self, result: Result<Value, &str>) -> Value {
        let result = match result {
            Ok(result) => result,
            Err(code) => return error_reply(self.revision, &self.op, &self.request_id, code),
        };
        let mut v = json!({"revision":self.revision,"request_id":self.request_id,"op":self.op});
        if self.revision == 4
            && let Some(source) = r4::source(&self.op)
        {
            if r4::request(self).is_err() {
                return error_reply(self.revision, &self.op, &self.request_id, "invalid_request");
            }
            v["projection"] = json!({"version":1,"source":source,
                "session_id":self.target["session_id"],"binding_id":self.target["binding_id"]});
        }
        v["result"] = result;
        v
    }
}

/// Even an invalid operation body can have an unambiguous correlation header.
pub fn error_reply(revision: u8, op: &str, request_id: &str, code: &str) -> Value {
    let unknown = matches!(code, "outcome_unknown" | "release_pending");
    let stage = match code {
        "grant_denied" | "stale_binding" => "authorization",
        "unsupported_capability" => "negotiation",
        "invalid_request" | "unsupported_semantics" | "payload_too_large" => "validation",
        "outcome_unknown" | "release_pending" => "recovery",
        "execution_failed" => "dispatch",
        _ => "admission",
    };
    json!({"revision":revision,"op":op,"request_id":request_id,
        "error":{"code":code,"stage":stage,"message":code,"effect":if unknown{"unknown"}else{"none"},
        "retryable":matches!(code,"backpressure"|"rate_limited")}})
}

impl Exchange {
    pub fn matches(&self, v: &Value) -> bool {
        self.matches_inner(v, self.revision == 4)
    }

    /// Check an R3 result before the Gateway attests to it on an R4 link.
    pub fn matches_for_projection(&self, v: &Value) -> bool {
        self.revision == 3 && self.matches_inner(v, true)
    }

    fn matches_inner(&self, v: &Value, check_read: bool) -> bool {
        if v["op"] != self.op || v["request_id"] != self.request_id {
            return false;
        }
        let doc = response_schema();
        let options = match self.revision {
            3 => doc["$defs"]["Data"]["oneOf"].as_array().unwrap(),
            4 => r4::response_rules(),
            _ => return false,
        };
        if v.get("error").is_some() {
            let e = &v["error"];
            return valid(doc, options.last().unwrap(), v)
                && (e["retryable"] != true || e["effect"] == "none")
                && (!matches!(
                    e["code"].as_str(),
                    Some("outcome_unknown" | "release_pending")
                ) || e["effect"] == "unknown");
        }
        if !options
            .iter()
            .any(|p| p["properties"]["op"]["const"] == self.op && valid(doc, p, v))
        {
            return false;
        }
        let result = &v["result"];
        if check_read && !r4::consistent(self, v) {
            return false;
        }
        if self.op == "request.lookup" {
            return result.get("receipt").is_none_or(|r| {
                r["receipt_id"] == self.body["original_request_id"]
                    && receipt_valid(r)
                    && (self.revision == 3
                        || result.get("result").is_none_or(|original| {
                            ["receipt_id", "state", "effect"]
                                .iter()
                                .all(|k| original["receipt"][k] == r[k])
                        }))
            });
        }
        if result.get("has_more").is_some()
            && result.get("records").is_some()
            && (result["has_more"] == true) != result.get("next").is_some()
        {
            return false;
        }
        if !self.is_mutation() {
            return result.get("receipt").is_none();
        }
        let r = &result["receipt"];
        let state = r["state"].as_str().unwrap_or("");
        if r["receipt_id"] != self.request_id
            || !receipt_valid(r)
            || !crate::manifest::includes(
                &crate::manifest::operations()[&self.op]["receipts"],
                state,
            )
        {
            return false;
        }
        match self.op.as_str() {
            "message.submit" => r["client_message_id"] == self.body["client_message_id"],
            "attempt.cancel" => {
                ["attempt_id", "turn_id"].iter().all(|k| {
                    r[k] == self.if_match[k] && (state != "completed" || r["evidence"][k] == r[k])
                }) && (state != "completed"
                    || matches!(
                        r["evidence"]["kind"].as_str(),
                        Some("interrupted" | "aborted_by_user")
                    ))
            }
            "model.select" | "permission.select" | "reasoning.select" | "mode.select" => {
                result["scope_effect"] == self.body["scope"]
                    && result["revision"] == result["current"]["revision"]
                    && (self.op != "mode.select"
                        || result["current"]["mode_id"] == self.body["mode_id"])
            }
            "session.release" => state != "completed" || r["evidence"]["kind"] == "process_exit",
            _ => true,
        }
    }
}
fn receipt_valid(r: &Value) -> bool {
    matches!(
        (r["state"].as_str(), r["effect"].as_str()),
        (Some("accepted" | "queued"), Some("admitted"))
            | (Some("completed"), Some("applied"))
            | (Some("outcome_unknown"), Some("unknown"))
            | (Some("expired"), Some("none" | "unknown"))
            | (Some("failed"), Some("none" | "admitted" | "applied"))
    )
}
// Check raw object members before serde_json::Value can collapse a duplicate.
pub fn strict_json(bytes: &[u8]) -> bool {
    use serde::de::{self, DeserializeSeed, Visitor};
    struct Check(u8);
    impl<'de> DeserializeSeed<'de> for Check {
        type Value = ();
        fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
            if self.0 > 32 {
                return Err(de::Error::custom("nesting limit"));
            }
            d.deserialize_any(self)
        }
    }
    impl<'de> Visitor<'de> for Check {
        type Value = ();
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("bounded JSON")
        }
        fn visit_map<A: de::MapAccess<'de>>(self, mut a: A) -> Result<(), A::Error> {
            let mut keys = HashSet::new();
            while let Some(k) = a.next_key::<String>()? {
                if !keys.insert(k) {
                    return Err(de::Error::custom("duplicate key"));
                }
                a.next_value_seed(Check(self.0 + 1))?;
            }
            Ok(())
        }
        fn visit_seq<A: de::SeqAccess<'de>>(self, mut a: A) -> Result<(), A::Error> {
            while a.next_element_seed(Check(self.0 + 1))?.is_some() {}
            Ok(())
        }
        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            Ok(())
        }
        fn visit_unit<E>(self) -> Result<(), E> {
            Ok(())
        }
        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }
        fn visit_i64<E: de::Error>(self, n: i64) -> Result<(), E> {
            self.visit_u64(n.unsigned_abs())
        }
        fn visit_u64<E: de::Error>(self, n: u64) -> Result<(), E> {
            if n > 9007199254740991 {
                Err(E::custom("unsafe integer"))
            } else {
                Ok(())
            }
        }
        fn visit_f64<E: de::Error>(self, n: f64) -> Result<(), E> {
            if n.is_finite() && n.abs() <= 9007199254740991.0 {
                Ok(())
            } else {
                Err(E::custom("unsafe number"))
            }
        }
    }
    let mut de = serde_json::Deserializer::from_slice(bytes);
    Check(0).deserialize(&mut de).is_ok() && de.end().is_ok()
}
