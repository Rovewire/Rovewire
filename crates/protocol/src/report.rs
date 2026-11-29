use serde::Deserialize;
use serde_json::{Map, Value};

/// Named fields carried by a terminal report manifest.
#[derive(Debug, Deserialize, PartialEq)]
pub struct ReportManifest {
    pub task: String,
    pub attempt: String,
    pub exit_code: i32,
    pub artifact: ReportArtifact,
    #[serde(flatten)]
    extensions: Map<String, Value>,
}

#[derive(Debug, Deserialize, PartialEq)]
pub struct ReportArtifact {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    #[serde(flatten)]
    extensions: Map<String, Value>,
}

impl ReportManifest {
    pub fn decode(wire: &str) -> serde_json::Result<Self> {
        serde_json::from_str(wire)
    }
}

#[cfg(test)]
mod tests {
    use super::ReportManifest;

    #[test]
    fn decode_requires_named_fields_and_rejects_duplicate_known_fields() {
        let artifact = r#"{"name":"report.json","size":1,"sha256":"digest"}"#;
        let wire = format!(r#"{{"task":"t","attempt":"a","exit_code":0,"artifact":{artifact}}}"#);
        assert!(ReportManifest::decode(&wire).is_ok());
        for invalid in [
            format!(r#"["t","a",0,{artifact}]"#),
            wire.replace(r#""size":1"#, r#""size":null"#),
            wire.replace(r#""size":1"#, r#""size":"1""#),
            wire.replace(r#""size":1"#, r#""size":-1"#),
            wire.replace(artifact, r#"["report.json",1,"digest"]"#),
            wire.replace(r#""exit_code":0"#, r#""exit_code":1,"exit_code":0"#),
            wire.replace(r#""size":1"#, r#""size":2,"size":1"#),
        ] {
            assert!(ReportManifest::decode(&invalid).is_err(), "{invalid}");
        }
    }
}
