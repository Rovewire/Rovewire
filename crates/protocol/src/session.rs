//! Additive Agent Session wire helpers (agent-session-event-v1.json).
//!
//! These types extend the protocol crate without changing the project.test
//! task-attempt-event-v1 semantics. Agent outcomes never reuse exit codes.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Error, ErrorKind};

pub const SESSION_EVENT_SCHEMA: &str = "roverire.session-event.v1";
pub const SESSION_SNAPSHOT_SCHEMA: &str = "roverire.session-snapshot.v1";
pub const AGENT_RECEIPT_SCHEMA: &str = "roverire.agent-receipt.v1";
pub const MAX_BATCH_ENTRIES: usize = 256;
pub const INLINE_SUMMARY_MAX_BYTES: usize = 1024;

/// Agent Task states; terminal states are completed/failed/cancelled.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTaskState {
    Accepted,
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
    OutcomeUnknown,
}

/// Attempt outcomes. A future version may add steered continuations; v1 does
/// not emit them.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentAttemptOutcome {
    Running,
    Completed,
    Failed,
    Cancelled,
    OutcomeUnknown,
}

/// One session-log entry. Cursors are session-scoped, start at 1 and are
/// strictly contiguous. Host-Only internal events never appear here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionLogEntry {
    pub schema: String,
    pub session_id: String,
    pub session_cursor: u64,
    pub event_kind: String,
    pub occurred_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    pub payload: Value,
}

/// Optional host extension envelope (payload of a host.event entry).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HostEventEnvelope {
    pub host: String,
    pub event: String,
    #[serde(default)]
    pub summary: Option<Value>,
    #[serde(default)]
    pub detail_ref: Option<String>,
    pub optional: bool,
    #[serde(default)]
    pub render_hint: Option<String>,
}

impl HostEventEnvelope {
    /// An unrecognized optional host event may be ignored by the requester,
    /// but its cursor must still advance so replay never wedges.
    pub fn is_skippable(&self) -> bool {
        self.optional
    }
}

/// Validate an incremental batch for events_after(session_id, saved_cursor).
/// Every entry must belong to the session and continue the cursor exactly.
pub fn validate_increment(
    entries: &[SessionLogEntry],
    session_id: &str,
    saved_cursor: u64,
) -> Result<(), Error> {
    let invalid = |reason| Error::new(ErrorKind::InvalidData, reason);
    for (index, entry) in entries.iter().enumerate() {
        if entry.schema != SESSION_EVENT_SCHEMA {
            return Err(invalid("unexpected session event schema"));
        }
        if entry.session_id != session_id {
            return Err(invalid("session mismatch in event batch"));
        }
        if entry.session_cursor != saved_cursor + index as u64 + 1 {
            return Err(invalid("non-contiguous session cursor"));
        }
        if entry.event_kind == "host.event" {
            let envelope: HostEventEnvelope = serde_json::from_value(entry.payload.clone())
                .map_err(|_| invalid("malformed host.event envelope"))?;
            if !envelope.optional {
                return Err(invalid("host.event envelope must be optional"));
            }
        }
    }
    Ok(())
}

/// Validate that a snapshot's log prefix and snapshot_cursor watermark come
/// from the same consistent read: contiguous cursors from 1 and a watermark
/// equal to the newest included entry (0 for an empty log).
pub fn validate_snapshot(log: &[SessionLogEntry], snapshot_cursor: u64) -> Result<(), Error> {
    let invalid = |reason| Error::new(ErrorKind::InvalidData, reason);
    validate_increment(
        log,
        &log.first()
            .map(|e| e.session_id.clone())
            .unwrap_or_default(),
        0,
    )
    .map_err(|_| invalid("snapshot log prefix is not contiguous"))?;
    let newest = log.last().map(|entry| entry.session_cursor).unwrap_or(0);
    if snapshot_cursor != newest {
        return Err(invalid("snapshot watermark differs from log prefix"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(session: &str, cursor: u64, kind: &str) -> SessionLogEntry {
        SessionLogEntry {
            schema: SESSION_EVENT_SCHEMA.into(),
            session_id: session.into(),
            session_cursor: cursor,
            event_kind: kind.into(),
            occurred_at: 1,
            task_id: None,
            attempt_id: None,
            step_id: None,
            payload: json!({}),
        }
    }

    #[test]
    fn increments_are_contiguous_and_session_scoped() {
        let entries = vec![entry("s", 1, "user_input"), entry("s", 2, "agent_output")];
        validate_increment(&entries, "s", 0).unwrap();
        assert!(validate_increment(&entries, "s", 1).is_err());
        assert!(validate_increment(&entries, "other", 0).is_err());
        let mut gap = entries.clone();
        gap[1].session_cursor = 3;
        assert!(validate_increment(&gap, "s", 0).is_err());
        let empty: Vec<SessionLogEntry> = vec![];
        validate_increment(&empty, "s", 7).unwrap();
    }

    #[test]
    fn optional_host_events_advance_the_cursor_when_ignored() {
        let mut host = entry("s", 1, "host.event");
        host.payload =
            json!({"host":"dsh","event":"context.injected","optional":true,"render_hint":"omit"});
        let envelope: HostEventEnvelope = serde_json::from_value(host.payload.clone()).unwrap();
        assert!(envelope.is_skippable());
        validate_increment(&[host.clone(), entry("s", 2, "agent_output")], "s", 0).unwrap();
        host.payload = json!({"host":"dsh","event":"x","optional":false});
        assert!(validate_increment(&[host], "s", 0).is_err());
    }

    #[test]
    fn shared_session_fixtures_validate() {
        let fixture: Value =
            serde_json::from_str(include_str!("../fixtures/agent-session-v1.json")).unwrap();
        let log: Vec<SessionLogEntry> = serde_json::from_value(fixture["log"].clone()).unwrap();
        validate_increment(&log, fixture["session"]["session_id"].as_str().unwrap(), 0).unwrap();
        validate_snapshot(&log, fixture["snapshot_cursor"].as_u64().unwrap()).unwrap();
        assert!(
            validate_snapshot(
                &log,
                fixture["invalid"]["watermarkMismatch"].as_u64().unwrap()
            )
            .is_err()
        );
        assert!(
            validate_increment(
                &log,
                fixture["invalid"]["wrongSession"].as_str().unwrap(),
                0
            )
            .is_err()
        );
        // Replayed text, order and host envelope survive serialization intact.
        let round: Vec<SessionLogEntry> =
            serde_json::from_str(&serde_json::to_string(&log).unwrap()).unwrap();
        assert_eq!(round[3].payload["text"], json!("Done."));
        assert_eq!(round[2].payload["summary"]["target"], json!("127.0.0.1"));
        assert_eq!(round[1].payload["event"], json!("context.injected"));
        // Agent receipts never carry an exit code field.
        assert!(fixture["receipt"].get("exit_code").is_none());
    }

    #[test]
    fn snapshot_watermark_matches_the_log_prefix() {
        let log = vec![entry("s", 1, "user_input"), entry("s", 2, "agent_output")];
        validate_snapshot(&log, 2).unwrap();
        assert!(validate_snapshot(&log, 1).is_err());
        validate_snapshot(&[], 0).unwrap();
        assert!(validate_snapshot(&[], 1).is_err());
    }
}
