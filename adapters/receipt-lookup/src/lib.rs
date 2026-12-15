//! Read-only receipt views for external clients. Enrollment and peer selection
//! belong to the host, before it exposes a lookup handle to an adapter.

use rovewire_protocol::receipt::{LookupReceipt, TaskOutcome};
use rovewire_protocol::task_record;
use serde_json::Value;
use std::io;

pub mod a2a;
pub mod mcp;

/// An authenticated requester's read handle. A miss includes requests owned
/// only by another peer. An unreachable worker must return an I/O error.
pub trait ScopedLookup {
    fn lookup(&self, request_id: &str) -> io::Result<Option<WorkerReply>>;
}

pub struct WorkerReply {
    /// The fingerprint retained at submission, independent of the recovered record.
    pub expected_digest: String,
    pub wire: String,
    pub record: Value,
}

struct Receipt<'a> {
    task: &'a str,
    attempt: Option<&'a str>,
    outcome: TaskOutcome,
}

impl WorkerReply {
    fn verify(&self, request: &str) -> Option<Receipt<'_>> {
        let digest = &self.expected_digest;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return None;
        }
        let receipt = LookupReceipt::decode(&self.wire).ok()?;
        let LookupReceipt::Task { id, outcome } = receipt else {
            return None;
        };
        task_record::validate_binding(&self.record, request, digest, receipt).ok()?;
        Some(Receipt {
            task: id,
            attempt: self.record["attempt"].as_str(),
            outcome,
        })
    }
}

fn valid_request_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
