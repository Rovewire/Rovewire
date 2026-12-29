pub mod events;
pub mod exchange;
pub mod manifest;
pub mod receipt;
pub mod report;
pub mod session;
pub mod task_record;

use serde::Deserialize;

/// Experimental hello profile. The receiver supplies the features it implements.
#[derive(Deserialize)]
pub struct Hello {
    revision: String,
    required: Vec<String>,
    optional: Vec<String>,
}

impl Hello {
    pub fn requires(&self, name: &str) -> bool {
        self.required.iter().any(|required| required == name)
    }

    pub fn offers(&self, name: &str) -> bool {
        self.required
            .iter()
            .chain(&self.optional)
            .any(|offered| offered == name)
    }
}

fn parse_hello(payload: &[u8]) -> Option<Hello> {
    // Serde also decodes structs from positional arrays. The wire format uses named fields.
    let first = payload.iter().find(|byte| !byte.is_ascii_whitespace());
    if first != Some(&b'{') {
        return None;
    }
    serde_json::from_str(std::str::from_utf8(payload).ok()?).ok()
}

#[derive(Debug, PartialEq)]
pub enum Decision {
    Accepted(Vec<String>),
    UnsupportedRevision,
    UnsupportedFeature(String),
    InvalidHello,
}

pub fn negotiate(hello: &Hello, supported: &[&str]) -> Decision {
    let mut seen = std::collections::HashSet::new();
    for name in hello.required.iter().chain(&hello.optional) {
        if name.is_empty() || !seen.insert(name) {
            return Decision::InvalidHello;
        }
    }
    if hello.revision.is_empty() {
        return Decision::InvalidHello;
    }
    if hello.revision != "1" {
        return Decision::UnsupportedRevision;
    }
    if let Some(name) = hello
        .required
        .iter()
        .find(|name| !supported.contains(&name.as_str()))
    {
        return Decision::UnsupportedFeature(name.clone());
    }
    Decision::Accepted(
        hello
            .required
            .iter()
            .chain(&hello.optional)
            .filter(|name| supported.contains(&name.as_str()))
            .cloned()
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn matches_shared_vectors() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../fixtures/vectors.json")).unwrap();
        for case in cases {
            let supported: Vec<String> = serde_json::from_value(case["supported"].clone()).unwrap();
            let supported: Vec<_> = supported.iter().map(String::as_str).collect();
            let decision = parse_hello(&serde_json::to_vec(&case["hello"]).unwrap())
                .map(|hello| negotiate(&hello, &supported))
                .unwrap_or(Decision::InvalidHello);
            let actual = match decision {
                Decision::Accepted(names) => json!(["accepted", names]),
                Decision::UnsupportedRevision => json!(["unsupported_revision"]),
                Decision::UnsupportedFeature(name) => json!(["unsupported_feature", name]),
                Decision::InvalidHello => json!(["invalid_hello"]),
            };
            assert_eq!(actual, case["expect"], "{}", case["name"]);
        }
    }
}

pub mod frame;
