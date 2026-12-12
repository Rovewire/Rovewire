//! The session revision is independent of the transport Hello revision.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::OnceLock};

pub const CAPABILITY: &str = "host_session_v1_r2";
pub const REQUEST_SCHEMA: &str =
    include_str!("../../../docs/schemas/host-session-r2-request.schema.json");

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
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub if_match: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accept_loss: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<Value>,
}

pub fn id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256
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
    (n.to_string() == s).then_some(n)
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
    let known = matches!(
        event["kind"].as_str(),
        Some(
            "message.committed"
                | "message.withdrawn"
                | "history.replaced"
                | "task.changed"
                | "attempt.changed"
                | "step.changed"
                | "tool.changed"
                | "tool.result"
                | "interaction.changed"
                | "queue.changed"
                | "resource.changed"
                | "usage.reported"
                | "lineage.changed"
                | "job.changed"
                | "projection.changed"
                | "receipt.changed"
                | "gap.recorded"
        )
    );
    if (!known || event["version"] != 1) && event["required"] != false
        || event["kind"] == "gap.recorded" && event["payload"]["required"] == true
    {
        return Err("adaptation_incomplete");
    }
    Ok(())
}

fn valid(s: &Value, v: &Value) -> bool {
    match s["type"].as_str() {
        Some("string") => v.as_str().is_some_and(|t| {
            if let Some(p) = s["pattern"].as_str() {
                return if p.contains("a-f") {
                    uuid(t)
                } else {
                    decimal(v).is_some()
                };
            }
            s.get("maxLength").is_none() || id(t)
        }),
        Some("object") => v.as_object().is_some_and(|o| {
            if let Some(p) = s["properties"].as_object() {
                o.iter()
                    .all(|(k, f)| p.get(k).is_some_and(|spec| valid(spec, f)))
                    && s["required"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .all(|k| o.contains_key(k.as_str().unwrap()))
            } else {
                true
            }
        }),
        Some("array") => v
            .as_array()
            .is_some_and(|a| a.iter().all(|x| valid(&s["items"], x))),
        Some("boolean") => v.is_boolean(),
        Some("integer") => v.as_u64().is_some_and(|n| {
            n >= s["minimum"].as_u64().unwrap_or(0)
                && n <= s["maximum"].as_u64().unwrap_or(u64::MAX)
        }),
        _ => true,
    }
}
impl Exchange {
    pub fn validate(&self) -> Result<(), &'static str> {
        static SPEC: OnceLock<Value> = OnceLock::new();
        let spec =
            SPEC.get_or_init(|| serde_json::from_str(REQUEST_SCHEMA).expect("embedded R2 schema"));
        let fields = &spec["properties"];
        extensions(&self.extensions)?;
        if self.revision != 2
            || !uuid(&self.request_id)
            || !valid(&fields["target"], &self.target)
            || (!self.if_match.is_null() && !valid(&fields["if_match"], &self.if_match))
            || self.requires.iter().any(|s| !id(s))
            || self.requires.iter().collect::<HashSet<_>>().len() != self.requires.len()
            || self.accept_loss.iter().any(|v| !v.is_object())
        {
            return Err("invalid_request");
        }
        let variant = spec["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["properties"]["op"]["const"] == self.op)
            .ok_or("unsupported_capability")?;
        if !valid(&variant["properties"]["body"], &self.body) {
            return Err("invalid_request");
        }
        let t = &self.target;
        let has = |k: &str| t.get(k).is_some();
        let bound = has("binding_id") && has("session_id");
        let unbound = !has("binding_id") && !has("session_id");
        let b = &self.body;
        let correct = match self.op.as_str() {
            "host.describe" => t == &json!({}),
            "catalog.list" | "catalog.search" | "session.bind" => unbound && has("host_ref"),
            "session.create" => unbound && has("host_ref") && has("workspace_id"),
            "request.lookup" => bound || unbound,
            "interaction.respond" => {
                bound
                    && ["decision", "answers", "value"]
                        .iter()
                        .filter(|k| b.get(**k).is_some())
                        .count()
                        == 1
            }
            "message.submit" => {
                bound
                    && matches!(
                        b["mode"].as_str(),
                        Some("start" | "steer" | "follow_up" | "queue")
                    )
                    && b["content"].as_array().is_some_and(|a| {
                        let mut ids = HashSet::new();
                        !a.is_empty()
                            && a.iter().all(|x| {
                                x["id"].as_str().is_some_and(|s| id(s) && ids.insert(s))
                                    && x["type"].as_str().is_some_and(id)
                            })
                    })
            }
            "resource.read" => {
                bound
                    && b["max_bytes"]
                        .as_u64()
                        .is_some_and(|n| (1..=262144).contains(&n))
            }
            _ => bound,
        };
        if !correct
            || (self.op == "session.bind"
                && !matches!(b["mode"].as_str(), Some("read" | "continue")))
        {
            return Err("invalid_request");
        }
        Ok(())
    }
    pub fn reply(&self, result: Result<Value, &str>) -> Value {
        let mut v = json!({"revision":2,"request_id":self.request_id,"op":self.op});
        match result {
            Ok(body) => v["result"] = body,
            Err(code) => {
                v["error"] = json!({"code":code,"stage":"exchange","message":code,"effect":if code=="outcome_unknown"{"unknown"}else{"none"},"retryable":matches!(code,"backpressure"|"rate_limited")})
            }
        }
        v
    }
    pub fn matches(&self, v: &Value) -> bool {
        v.as_object().is_some_and(|fields| {
            fields.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "revision" | "op" | "request_id" | "result" | "error" | "gaps" | "extensions"
                )
            })
        }) && v
            .get("extensions")
            .is_none_or(|items| items.as_array().is_some_and(|a| extensions(a).is_ok()))
            && v.get("gaps").is_none_or(Value::is_array)
            && v["revision"] == 2
            && v["request_id"] == self.request_id
            && v["op"] == self.op
            && match (v.get("result"), v.get("error")) {
                (Some(r), None) => r.is_object(),
                (None, Some(e)) => {
                    ["code", "message", "stage", "effect"]
                        .iter()
                        .all(|k| e[k].is_string())
                        && e["retryable"].is_boolean()
                        && matches!(
                            e["effect"].as_str(),
                            Some("none" | "unknown" | "admitted" | "applied")
                        )
                }
                _ => false,
            }
    }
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
