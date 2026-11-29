//! Decoding for the worker's request-ID lookup response.

use crate::events::canonical_uuid;
use std::io::{Error, ErrorKind};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TaskOutcome {
    Running,
    OutcomeUnknown,
    DispatchDenied,
    Exited(i32),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LookupReceipt<'a> {
    NotFound,
    Task { id: &'a str, outcome: TaskOutcome },
}

impl<'a> LookupReceipt<'a> {
    pub fn decode(wire: &'a str) -> Result<Self, Error> {
        if wire == "not_found" {
            return Ok(Self::NotFound);
        }
        let invalid = |message| Error::new(ErrorKind::InvalidData, message);
        let (id, status) = wire
            .split_once(' ')
            .ok_or_else(|| invalid("missing task status"))?;
        if !canonical_uuid(id) {
            return Err(invalid("invalid task identifier in receipt"));
        }
        let outcome = match status {
            "running" => TaskOutcome::Running,
            "outcome_unknown" => TaskOutcome::OutcomeUnknown,
            "dispatch_denied" => TaskOutcome::DispatchDenied,
            _ => {
                let code: i32 = status.parse().map_err(|_| invalid("invalid exit status"))?;
                if code.to_string() != status {
                    return Err(invalid("noncanonical exit status"));
                }
                TaskOutcome::Exited(code)
            }
        };
        Ok(Self::Task { id, outcome })
    }

    pub fn exit(self) -> Option<(&'a str, i32)> {
        match self {
            Self::Task {
                id,
                outcome: TaskOutcome::Exited(code),
            } => Some((id, code)),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lookup_vectors_preserve_distinct_worker_outcomes() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../experiments/authorization/lookup-receipts-v1.json"
        ))
        .unwrap();
        let id = vectors["task"].as_str().unwrap();
        for (name, outcome) in [
            ("success", TaskOutcome::Exited(0)),
            ("failure", TaskOutcome::Exited(17)),
            ("cooperativeStopExit", TaskOutcome::Exited(125)),
            ("signal", TaskOutcome::Exited(-9)),
            ("running", TaskOutcome::Running),
            ("uncertain", TaskOutcome::OutcomeUnknown),
            ("denied", TaskOutcome::DispatchDenied),
        ] {
            let wire = vectors["receipts"][name].as_str().unwrap();
            assert_eq!(
                LookupReceipt::decode(wire).unwrap(),
                LookupReceipt::Task { id, outcome }
            );
        }
        assert_eq!(
            LookupReceipt::decode("not_found").unwrap(),
            LookupReceipt::NotFound
        );
        for wire in vectors["invalidReceipts"].as_array().unwrap() {
            assert!(
                LookupReceipt::decode(wire.as_str().unwrap()).is_err(),
                "{wire}"
            );
        }
    }
}
