//! R3 capabilities. Installation names never participate in policy decisions.
use serde_json::Value;
use std::{collections::HashSet, sync::OnceLock};

pub fn operations() -> &'static Value {
    static OPS: OnceLock<Value> = OnceLock::new();
    OPS.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../docs/schemas/host-session-r3/operations.json"
        ))
        .expect("operations")
    })
}
pub fn includes(array: &Value, name: &str) -> bool {
    array
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == name))
}
pub fn enabled(manifest: &Value, op: &str) -> bool {
    manifest["operations"][op]["enabled"] == true
}
pub fn validate(manifest: &Value) -> bool {
    if !crate::exchange::valid_record("Manifest", manifest) {
        return false;
    }
    fn visit<'a>(
        ops: &'a Value,
        key: &'a str,
        stack: &mut HashSet<&'a str>,
        seen: &mut HashSet<&'a str>,
    ) -> bool {
        if seen.contains(key) {
            return true;
        }
        let feature = &ops[key];
        if feature.is_null() || !stack.insert(key) {
            return false;
        }
        if feature["enabled"] == true {
            let direction = match key {
                "interaction.respond" => "respond",
                "live.pull" | "sync.pull" | "state.wait" => "subscribe",
                _ if matches!(operations()[key]["kind"].as_str(), Some("R" | "K")) => "read",
                _ => "write",
            };
            if !includes(&feature["directions"], direction)
                || feature["receipts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|s| !includes(&operations()[key]["receipts"], s.as_str().unwrap()))
            {
                return false;
            }
        }
        for dep in feature["requires"].as_array().unwrap() {
            let dep = dep.as_str().unwrap();
            if !visit(ops, dep, stack, seen)
                || feature["enabled"] == true && ops[dep]["enabled"] != true
            {
                return false;
            }
        }
        stack.remove(key);
        seen.insert(key);
        true
    }
    let mut seen = HashSet::new();
    let ops = &manifest["operations"];
    ops.as_object()
        .unwrap()
        .keys()
        .all(|k| visit(ops, k, &mut HashSet::new(), &mut seen))
}

/// Remove denied features and close the remaining set under dependencies.
pub fn restrict(profile: &mut Value, allowed: impl Fn(&str) -> bool) {
    let Some(ops) = profile["operations"].as_object_mut() else {
        return;
    };
    loop {
        let remove: Vec<_> = ops
            .iter()
            .filter(|(name, f)| {
                f["enabled"] == true
                    && (!allowed(name)
                        || f["requires"].as_array().into_iter().flatten().any(|key| {
                            ops.get(key.as_str().unwrap_or(""))
                                .is_none_or(|dep| dep["enabled"] != true)
                        }))
            })
            .map(|(name, _)| name.clone())
            .collect();
        if remove.is_empty() {
            break;
        }
        for key in remove {
            ops.get_mut(&key).unwrap()["enabled"] = Value::Bool(false);
        }
    }
}
