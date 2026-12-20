//! Rovewire Node Core: requester-scoped idempotency, Session/Task/Attempt/Step
//! state, the session-cursor Session Log, fail-closed authority checks and
//! outcome_unknown crash recovery. Host-neutral by construction (ADR 003/004,
//! docs/design/r1-a-session-design.md, docs/design/r1-a-core-hardening.md).
//!
//! Storage is one SQLite engine built from the bundled amalgamation on every
//! target; identifiers are UUID v4; request fingerprints are SHA-256 over a
//! canonical JSON encoding.

pub mod authority;
pub mod canonical;
pub mod exchange;
pub mod executor;
pub mod host;
mod ids;
pub mod sqlite;
pub mod store;
pub mod workspaces;

#[derive(Debug, PartialEq)]
pub enum CoreError {
    MemberUnknown,
    WorkspaceDenied,
    ProfileRejected,
    ProfileEscalated,
    SessionNotFound,
    Forbidden,
    /// Authorization was withdrawn after it had been granted. Reads fail
    /// closed; already delivered replica data is not claimed to be erased.
    Revoked,
    /// The ingress identity attached by a Host Adapter is missing or unusable.
    IngressRejected,
    Conflict,
    NotFound,
    InvalidCursor,
    /// A bound host session is already executing a turn. Host-session v1
    /// rejects rather than queues.
    SessionBusy,
    Integrity,
    AdaptationGap(String),
    HostFailed(String),
    HostOutcomeUnknown,
    Storage(String),
}

impl std::fmt::Display for CoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for CoreError {}

impl From<String> for CoreError {
    fn from(value: String) -> Self {
        Self::Storage(value)
    }
}
