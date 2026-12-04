#[cfg(feature = "node-core")]
use rovewire_core::{
    CoreError,
    store::{EventBatch, LookupResult, SnapshotPage},
};
use rovewire_protocol::session::{AgentAttemptOutcome, AgentTaskState, SessionLogEntry};
use serde::{Deserialize, Serialize};

pub const NATIVE_API: &str = "native_api";
pub const SESSION_PULL: &str = "session_pull";
pub(crate) const SUPPORTED: &[&str] = &[NATIVE_API, SESSION_PULL];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloOffer {
    pub revision: String,
    pub required: Vec<String>,
    pub optional: Vec<String>,
}

impl Default for HelloOffer {
    fn default() -> Self {
        Self {
            revision: "1".into(),
            required: SUPPORTED.iter().map(ToString::to_string).collect(),
            optional: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "method", rename_all = "snake_case", deny_unknown_fields)]
pub enum ApiRequest {
    DshSession {
        request: crate::DshSessionRequest,
    },
    CreateSession {
        request_id: String,
        workspace_id: String,
        profile_json: String,
    },
    SubmitTurn {
        request_id: String,
        session_id: String,
        prompt: String,
    },
    EventsAfter {
        session_id: String,
        saved_cursor: u64,
        max_entries: u32,
    },
    AckCursor {
        session_id: String,
        cursor: u64,
    },
    /// One bounded, resumable snapshot page. Resume with
    /// `after_cursor = next_cursor` until the reply reports `has_more = false`.
    GetSessionSnapshot {
        session_id: String,
        after_cursor: u64,
        max_entries: u32,
    },
    GetDetail {
        session_id: String,
        detail_ref: String,
    },
    Lookup {
        request_id: String,
    },
}

impl ApiRequest {
    pub(crate) fn check_capabilities(&self, selected: &[String]) -> Result<(), GatewayError> {
        require(selected, NATIVE_API)?;
        if matches!(self, Self::DshSession { .. }) {
            require(selected, crate::DSH_SESSION_V1)?;
        }
        if matches!(self, Self::EventsAfter { .. } | Self::AckCursor { .. }) {
            require(selected, SESSION_PULL)?;
        }
        Ok(())
    }
}

fn require(selected: &[String], name: &str) -> Result<(), GatewayError> {
    if selected.iter().any(|capability| capability == name) {
        Ok(())
    } else {
        Err(GatewayError::new(ErrorCode::UnsupportedCapability, name))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "data", rename_all = "snake_case")]
pub enum ApiResponse {
    DshSession(serde_json::Value),
    CreateSession(SessionRecord),
    SubmitTurn(TurnOutcome),
    EventsAfter(PullBatch),
    AckCursor,
    GetSessionSnapshot(Snapshot),
    GetDetail(String),
    Lookup(Lookup),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PullBatch {
    pub entries: Vec<SessionLogEntry>,
    pub latest_cursor: u64,
}

#[cfg(feature = "node-core")]
impl From<EventBatch> for PullBatch {
    fn from(batch: EventBatch) -> Self {
        Self {
            entries: batch.entries,
            latest_cursor: batch.latest_cursor,
        }
    }
}

/// One snapshot page. `log` holds exactly the cursors
/// `(after_cursor, next_cursor]`; `snapshot_cursor` is the watermark of the
/// same consistent read and `has_more` is true while entries past
/// `next_cursor` exist. The request carries the same `session`, `tasks` and
/// watermark on every page; only `log`, `next_cursor` and `has_more` change.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    pub session: SessionRecord,
    pub tasks: Vec<TaskView>,
    pub log: Vec<SessionLogEntry>,
    pub next_cursor: u64,
    pub snapshot_cursor: u64,
    pub has_more: bool,
}

#[cfg(feature = "node-core")]
impl From<SnapshotPage> for Snapshot {
    fn from(page: SnapshotPage) -> Self {
        Self {
            session: page.session.into(),
            tasks: page.tasks.into_iter().map(Into::into).collect(),
            log: page.log,
            next_cursor: page.next_cursor,
            snapshot_cursor: page.snapshot_cursor,
            has_more: page.has_more,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "record", rename_all = "snake_case")]
pub enum Lookup {
    SessionCreated(SessionRecord),
    Task(AgentTaskReceipt),
    NotFound,
}

#[cfg(feature = "node-core")]
impl From<LookupResult> for Lookup {
    fn from(result: LookupResult) -> Self {
        match result {
            LookupResult::SessionCreated(session) => Self::SessionCreated(session.into()),
            LookupResult::Task(receipt) => Self::Task(receipt.into()),
            LookupResult::NotFound => Self::NotFound,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionRecord {
    pub schema: String,
    pub session_id: String,
    pub owner: String,
    pub workspace_id: String,
    pub profile_digest: String,
    pub created_at: u64,
    pub busy: bool,
}

#[cfg(feature = "node-core")]
impl From<rovewire_core::store::SessionRecord> for SessionRecord {
    fn from(value: rovewire_core::store::SessionRecord) -> Self {
        Self {
            schema: value.schema,
            session_id: value.session_id,
            owner: value.owner,
            workspace_id: value.workspace_id,
            profile_digest: value.profile_digest,
            created_at: value.created_at,
            busy: value.busy,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TurnOutcome {
    pub task_id: String,
    pub attempt_id: Option<String>,
    pub state: AgentTaskState,
}

#[cfg(feature = "node-core")]
impl From<rovewire_core::store::TurnOutcome> for TurnOutcome {
    fn from(value: rovewire_core::store::TurnOutcome) -> Self {
        Self {
            task_id: value.task_id,
            attempt_id: value.attempt_id,
            state: value.state,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentTaskReceipt {
    pub schema: String,
    pub task_id: String,
    pub session_id: String,
    pub request_id: String,
    pub state: AgentTaskState,
}

#[cfg(feature = "node-core")]
impl From<rovewire_core::store::AgentTaskReceipt> for AgentTaskReceipt {
    fn from(value: rovewire_core::store::AgentTaskReceipt) -> Self {
        Self {
            schema: value.schema,
            task_id: value.task_id,
            session_id: value.session_id,
            request_id: value.request_id,
            state: value.state,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskView {
    pub task_id: String,
    pub state: AgentTaskState,
    pub attempts: Vec<AttemptView>,
}

#[cfg(feature = "node-core")]
impl From<rovewire_core::store::TaskView> for TaskView {
    fn from(value: rovewire_core::store::TaskView) -> Self {
        Self {
            task_id: value.task_id,
            state: value.state,
            attempts: value.attempts.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AttemptView {
    pub attempt_id: String,
    pub outcome: AgentAttemptOutcome,
    pub resumes_attempt_id: Option<String>,
}

#[cfg(feature = "node-core")]
impl From<rovewire_core::store::AttemptView> for AttemptView {
    fn from(value: rovewire_core::store::AttemptView) -> Self {
        Self {
            attempt_id: value.attempt_id,
            outcome: value.outcome,
            resumes_attempt_id: value.resumes_attempt_id,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Disconnected,
    Timeout,
    Authentication,
    /// The requester was authenticated but its authorization was withdrawn.
    Revoked,
    GrantDenied,
    StaleCursor,
    UnsupportedCapability,
    GatewayUnavailable,
    Backpressure,
    InvalidRequest,
    PayloadTooLarge,
    NotFound,
    Conflict,
    ExecutionFailed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct GatewayError {
    pub code: ErrorCode,
    pub message: String,
}

impl GatewayError {
    pub(crate) fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(crate) fn disconnected() -> Self {
        Self::new(ErrorCode::Disconnected, "transport disconnected")
    }

    pub(crate) fn timeout() -> Self {
        Self::new(ErrorCode::Timeout, "gateway deadline expired")
    }

    pub(crate) fn authentication() -> Self {
        Self::new(ErrorCode::Authentication, "peer identity is not allowed")
    }

    pub(crate) fn unavailable() -> Self {
        Self::new(ErrorCode::GatewayUnavailable, "gateway service unavailable")
    }

    pub(crate) fn overloaded(message: &'static str) -> Self {
        Self::new(ErrorCode::Backpressure, message)
    }
}

impl std::fmt::Display for GatewayError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for GatewayError {}

#[cfg(feature = "node-core")]
impl From<CoreError> for GatewayError {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::MemberUnknown => Self::authentication(),
            CoreError::Revoked => {
                Self::new(ErrorCode::Revoked, "requester authorization was revoked")
            }
            CoreError::IngressRejected => Self::new(
                ErrorCode::ExecutionFailed,
                "ingress identity rejected by the node core",
            ),
            CoreError::WorkspaceDenied
            | CoreError::ProfileRejected
            | CoreError::ProfileEscalated
            | CoreError::Forbidden => {
                Self::new(ErrorCode::GrantDenied, "core denied the operation")
            }
            CoreError::InvalidCursor => Self::new(ErrorCode::StaleCursor, "cursor is invalid"),
            CoreError::SessionNotFound | CoreError::NotFound => {
                Self::new(ErrorCode::NotFound, "record not found")
            }
            CoreError::Conflict => Self::new(ErrorCode::Conflict, "request identifier conflict"),
            CoreError::AdaptationGap(_) | CoreError::HostFailed(_) => {
                Self::new(ErrorCode::ExecutionFailed, "executor failed the attempt")
            }
            CoreError::Integrity | CoreError::Storage(_) => Self::unavailable(),
        }
    }
}
