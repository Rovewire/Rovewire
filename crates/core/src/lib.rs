//! Rovewire Node Core: requester-scoped idempotency, Session/Task/Attempt/Step
//! state, the session-cursor Session Log, fail-closed authority checks and
//! outcome_unknown crash recovery. Host-neutral by construction (ADR 003/004,
//! docs/design/r1-a-session-design.md).

pub mod authority;
pub mod host;
mod ids;
pub mod sqlite;
pub mod store;

#[derive(Debug, PartialEq)]
pub enum CoreError {
    MemberUnknown,
    WorkspaceDenied,
    ProfileRejected,
    ProfileEscalated,
    SessionNotFound,
    Forbidden,
    Conflict,
    NotFound,
    InvalidCursor,
    Integrity,
    AdaptationGap(String),
    HostFailed(String),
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
