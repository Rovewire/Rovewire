//! Cross-check a recovered task record against the original submission and lookup receipt.

use crate::events::canonical_uuid;
use crate::receipt::{LookupReceipt, TaskOutcome};
use serde_json::Value;
use std::io::{Error, ErrorKind};

pub fn validate_binding(
    record: &Value,
    request: &str,
    submission_digest: &str,
    receipt: LookupReceipt<'_>,
) -> Result<(), Error> {
    let invalid = |message| Error::new(ErrorKind::InvalidData, message);
    let LookupReceipt::Task { id, outcome } = receipt else {
        return Err(invalid("unexpected task record for missing task"));
    };
    if record["version"] != 1 || record["request"] != request || record["task"] != id {
        return Err(invalid("task record binding mismatch"));
    }
    if record["submission_digest"].as_str() != Some(submission_digest) {
        return Err(invalid("task record submission digest mismatch"));
    }
    match record.get("attempt") {
        Some(Value::Null) => {}
        Some(Value::String(attempt)) if canonical_uuid(attempt) && attempt != id => {}
        _ => return Err(invalid("missing or invalid attempt identity")),
    }
    let state = match outcome {
        TaskOutcome::Running => "running",
        TaskOutcome::OutcomeUnknown => "outcome_unknown",
        TaskOutcome::DispatchDenied => "dispatch_denied",
        TaskOutcome::Exited(code) => {
            if record["exit_code"].as_i64() != Some(i64::from(code)) {
                return Err(invalid("task record differs from exit receipt"));
            }
            "exited"
        }
    };
    if record["state"] != state || (state != "exited" && record.get("exit_code").is_some()) {
        return Err(invalid("task record differs from lookup receipt"));
    }
    Ok(())
}
