//! A2A 1.0 GetTask for existing requester-scoped bindings.

use crate::{Receipt, ScopedLookup, TaskOutcome, valid_request_id};
use rovewire_protocol::report::ReportManifest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use std::io::{self, Read};

/// The server persists these associations at admission. Message metadata and
/// client-supplied context IDs cannot create or replace a binding.
pub struct TaskBinding {
    pub task_id: String,
    pub context_id: String,
    pub request_id: String,
    pub worker_task: String,
}

/// A private snapshot of the published bytes and their authenticated manifest.
/// The host serves the same bytes at the digest URL under its own access policy.
pub struct PublishedReport {
    pub manifest: ReportManifest,
    pub content: Box<dyn Read>,
}

pub trait TaskLookup: ScopedLookup {
    /// Resolve within the same authenticated scope as ScopedLookup::lookup.
    fn binding(&self, task_id: &str) -> io::Result<Option<TaskBinding>>;

    /// None means this task has no report. An expected but unreadable report
    /// must return an error, so a partial result cannot pass for a complete one.
    fn report(&self, task: &TaskBinding) -> io::Result<Option<PublishedReport>>;
}

// The byte length crosses a JSON number boundary in SDK clients.
const MAX_SAFE_LENGTH: u64 = (1 << 53) - 1;

fn artifact(report: PublishedReport, receipt: &Receipt<'_>, base: &str) -> Option<Value> {
    let manifest = report.manifest;
    let output = manifest.artifact;
    if manifest.task != receipt.task
        || Some(manifest.attempt.as_str()) != receipt.attempt
        || receipt.outcome != TaskOutcome::Exited(manifest.exit_code)
        || output.name.is_empty()
        || output.size > MAX_SAFE_LENGTH
    {
        return None;
    }
    // A valid prefix followed by unexpected data must fail the length check.
    let mut bytes = report.content;
    let mut length = 0;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 16384];
    loop {
        let count = match bytes.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        };
        length += count as u64;
        if length > output.size {
            return None;
        }
        digest.update(&buffer[..count]);
    }
    let mut hex = String::with_capacity(64);
    for byte in digest.finalize() {
        write!(hex, "{byte:02x}").ok()?;
    }
    if length != output.size || hex != output.sha256 {
        return None;
    }
    let url = format!("{}/sha256/{}", base.trim_end_matches('/'), output.sha256);
    Some(json!({
        "artifactId": output.sha256, "name": output.name,
        "parts": [{ "url": url }],
        "metadata": {
            "rovewire.digestSha256": output.sha256,
            "rovewire.byteLength": output.size,
            "rovewire.name": output.name,
        },
    }))
}

fn project(binding: &TaskBinding, receipt: &Receipt<'_>) -> Value {
    let mut metadata = json!({});
    if let Some(attempt) = receipt.attempt {
        metadata["rovewire.attemptId"] = json!(attempt);
    }
    let state = match receipt.outcome {
        TaskOutcome::Running => "TASK_STATE_WORKING",
        TaskOutcome::DispatchDenied => "TASK_STATE_REJECTED",
        TaskOutcome::OutcomeUnknown => {
            metadata["rovewire.receiptState"] = json!("outcome_unknown");
            "TASK_STATE_FAILED"
        }
        TaskOutcome::Exited(code) => {
            metadata["rovewire.exitCode"] = json!(code.to_string());
            if code == 0 {
                "TASK_STATE_COMPLETED"
            } else {
                "TASK_STATE_FAILED"
            }
        }
    };
    json!({
        "id": binding.task_id, "contextId": binding.context_id,
        "status": { "state": state }, "metadata": metadata
    })
}

#[derive(Clone, Copy)]
enum ReadError {
    Missing,
    Unavailable,
    InvalidReceipt,
    UnverifiedReport,
}

fn read_task(
    source: &impl TaskLookup,
    task_id: &str,
    artifact_base: &str,
) -> Result<Value, ReadError> {
    use ReadError::*;

    let binding = source
        .binding(task_id)
        .map_err(|_| Unavailable)?
        .ok_or(Missing)?;
    if binding.task_id != task_id
        || binding.context_id.is_empty()
        || !valid_request_id(&binding.request_id)
    {
        return Err(InvalidReceipt);
    }
    let worker = source
        .lookup(&binding.request_id)
        .map_err(|_| Unavailable)?
        .ok_or(Missing)?;
    let receipt = worker.verify(&binding.request_id).ok_or(InvalidReceipt)?;
    if receipt.task != binding.worker_task {
        return Err(InvalidReceipt);
    }
    let mut task = project(&binding, &receipt);
    if matches!(receipt.outcome, TaskOutcome::Exited(_))
        && let Some(report) = source.report(&binding).map_err(|_| UnverifiedReport)?
    {
        let output = artifact(report, &receipt, artifact_base).ok_or(UnverifiedReport)?;
        task["artifacts"] = json!([output]);
    }
    Ok(task)
}

/// Resolve one decoded JSON-RPC request. The transport supplies the A2A-Version
/// service parameter and the host's authenticated artifact URL prefix.
pub fn reply(
    source: &impl TaskLookup,
    version: &str,
    message: &Value,
    artifact_base: &str,
) -> Option<Value> {
    let id = message.get("id")?;
    let error = |code, message: &str| {
        Some(json!({
            "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message },
        }))
    };
    if message["jsonrpc"] != "2.0"
        || !message["method"].is_string()
        || !(id.is_string() || id.is_i64() || id.is_u64())
    {
        return Some(json!({
            "jsonrpc": "2.0", "id": null,
            "error": { "code": -32600, "message": "Invalid Request" },
        }));
    }
    if version != "1.0" || message["method"] == "tasks/get" {
        return error(-32009, "unsupported_revision");
    }
    if message["method"] != "GetTask" {
        return error(-32601, "Method not found");
    }
    let params = &message["params"];
    let Some(task_id) = params["id"].as_str().filter(|s| !s.is_empty()) else {
        return error(-32602, "Invalid task ID");
    };
    if params
        .get("historyLength")
        .is_some_and(|n| n.as_u64().is_none_or(|length| length > i32::MAX as u64))
        || params.get("tenant").is_some_and(|s| s != "")
    {
        return error(-32602, "Invalid GetTask parameters");
    }
    match read_task(source, task_id, artifact_base) {
        Ok(task) => Some(json!({ "jsonrpc": "2.0", "id": id, "result": task })),
        Err(ReadError::Missing) => error(-32001, "Task not found"),
        Err(ReadError::Unavailable) => error(-32603, "lookup_unavailable"),
        Err(ReadError::InvalidReceipt) => error(-32006, "receipt_malformed"),
        Err(ReadError::UnverifiedReport) => error(-32006, "artifact_unverified"),
    }
}
