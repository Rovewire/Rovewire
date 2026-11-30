//! Requester-side persistent Session Replica and the R1-A sync contract.

mod bindings;
mod detail;
mod store;
mod sync;

pub use bindings::{BindingKey, BindingState, RecoveryBinding};
pub use detail::{DetailPayload, DetailRef, DetailView, MAX_DETAIL_BYTES, ToolCall};
pub use sync::{PullReport, SourceError, SyncSource};

use rovewire_protocol::session::{AgentAttemptOutcome, AgentTaskState, SessionLogEntry};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::Path, sync::Mutex};

pub const CONTRACT_VERSION: u32 = 1;
pub const MAX_IN_FLIGHT_SESSIONS: usize = 8;
pub const SESSION_SCHEMA: &str = "roverire.session.v1";

#[derive(Debug, thiserror::Error)]
pub enum ReplicaError {
    #[error("replica is busy; retry the operation")]
    Busy,
    #[error("invalid replica input: {0}")]
    Invalid(&'static str),
    #[error("detail failed integrity verification")]
    DetailIntegrity,
    #[error("recovery binding not found")]
    BindingNotFound,
    #[error("recovery binding conflicts with its saved identity or state")]
    BindingConflict,
    #[error(transparent)]
    Source(#[from] SourceError),
    #[error(transparent)]
    Storage(#[from] rusqlite::Error),
    #[error(transparent)]
    Encoding(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, ReplicaError>;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct SessionMetadata {
    pub schema: String,
    pub session_id: String,
    pub owner: String,
    pub workspace_id: String,
    pub profile_digest: String,
    pub created_at: u64,
    pub busy: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct AttemptView {
    pub attempt_id: String,
    pub outcome: AgentAttemptOutcome,
    pub resumes_attempt_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TaskView {
    pub task_id: String,
    pub state: AgentTaskState,
    pub attempts: Vec<AttemptView>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct SessionView {
    pub metadata: Option<SessionMetadata>,
    pub confirmed_cursor: u64,
    pub tasks: Vec<TaskView>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct EventBatch {
    pub entries: Vec<SessionLogEntry>,
    pub latest_cursor: u64,
}

/// Transitional full-prefix snapshot from the cb03de1 baseline.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct FullSnapshot {
    pub schema: String,
    pub session: SessionMetadata,
    pub tasks: Vec<TaskView>,
    pub log: Vec<SessionLogEntry>,
    pub snapshot_cursor: u64,
}

/// Share one handle for all operations on a requester/executor replica file.
pub struct Replica {
    conn: Mutex<Connection>,
    active: Mutex<HashSet<String>>,
}

impl Replica {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Ok(Self {
            conn: Mutex::new(store::open(path.as_ref())?),
            active: Mutex::default(),
        })
    }
}
