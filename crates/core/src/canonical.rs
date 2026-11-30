//! Canonical JSON encoding and structured request fingerprints.
//!
//! Request fingerprints are computed over a canonical JSON encoding rather than
//! a concatenated string, so the same payload always yields the same digest
//! regardless of object key order, whitespace or the serializer that produced
//! it. Array order stays significant because it carries meaning.

use serde_json::Value;
use sha2::{Digest, Sha256};

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Canonical JSON: object keys sorted, no insignificant whitespace, array order
/// preserved and numbers kept in their literal JSON form.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => out.push_str(&number.to_string()),
        Value::String(text) => {
            out.push_str(&serde_json::to_string(text).expect("string encoding is infallible"));
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("key encoding is infallible"));
                out.push(':');
                write_canonical(&map[key], out);
            }
            out.push('}');
        }
    }
}

/// Fingerprint of one operation payload: SHA-256 over the canonical JSON
/// envelope `{"operation": ..., "payload": ...}`.
pub fn fingerprint(operation: &str, payload: &Value) -> String {
    let envelope = serde_json::json!({ "operation": operation, "payload": payload });
    sha256_hex(canonical_json(&envelope).as_bytes())
}

/// Pre-hardening fingerprint format (`operation|field|field` concatenation).
/// Used only to recognize idempotency rows written before canonical
/// fingerprints existed; never used for new writes. Rows are re-stamped with
/// the canonical fingerprint on first replay.
pub fn legacy_fingerprint(operation: &str, fields: &[&str]) -> String {
    let mut material = String::from(operation);
    for field in fields {
        material.push('|');
        material.push_str(field);
    }
    sha256_hex(material.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn key_order_and_whitespace_do_not_change_the_encoding() {
        let a: Value = serde_json::from_str(r#"{"b":1,"a":{"y":true,"x":[1,2]}}"#).unwrap();
        let b: Value =
            serde_json::from_str("{\n  \"a\": {\"x\": [1, 2], \"y\": true},\n  \"b\": 1\n}")
                .unwrap();
        assert_eq!(canonical_json(&a), canonical_json(&b));
        assert_eq!(canonical_json(&a), r#"{"a":{"x":[1,2],"y":true},"b":1}"#);
    }

    #[test]
    fn array_order_and_values_stay_significant() {
        assert_ne!(
            canonical_json(&json!({"a": [1, 2]})),
            canonical_json(&json!({"a": [2, 1]}))
        );
        assert_ne!(
            canonical_json(&json!({"a": 1})),
            canonical_json(&json!({"a": "1"}))
        );
        assert_ne!(
            canonical_json(&json!({"a": null})),
            canonical_json(&json!({}))
        );
        assert_eq!(canonical_json(&json!("a\"b")), "\"a\\\"b\"");
    }

    #[test]
    fn fingerprints_are_stable_and_operation_scoped() {
        let payload = json!({"session_id": "s", "prompt": "hello"});
        assert_eq!(
            fingerprint("submit_turn", &payload),
            fingerprint("submit_turn", &payload)
        );
        assert_ne!(
            fingerprint("submit_turn", &payload),
            fingerprint("create_session", &payload)
        );
        // Ordering never matters, but payload content always does.
        assert_eq!(
            fingerprint(
                "submit_turn",
                &json!({"prompt": "hello", "session_id": "s"})
            ),
            fingerprint("submit_turn", &payload)
        );
        assert_ne!(
            fingerprint("submit_turn", &payload),
            fingerprint(
                "submit_turn",
                &json!({"session_id": "s", "prompt": "hello!"})
            )
        );
        assert_ne!(
            fingerprint("submit_turn", &payload),
            legacy_fingerprint("submit_turn", &["s", "hello"])
        );
        assert_eq!(legacy_fingerprint("submit_turn", &["s", "hello"]).len(), 64);
    }
}
