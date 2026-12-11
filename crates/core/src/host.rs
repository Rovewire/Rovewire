//! Host Adapter boundary: projection of native host events into the three
//! event classes fixed by the R1-A design, plus the durable ingress identity.
//!
//! Classification happens before any shared cursor is assigned:
//! - Canonical events enter the Session Log;
//! - Optional host events use the versioned host.event envelope and may be
//!   ignored by requesters while the cursor still advances;
//! - Host-only internal events (context injection, dynamic tool loading,
//!   runtime initialization) are omitted without consuming a cursor.
//!
//! An unknown host event that actually carries final answer text, tool call
//! status, terminal state, a receipt or an authorization outcome must not be
//! silently dropped: the adapter returns CoreError::AdaptationGap instead.
//!
//! Every projected event carries an adapter-minted `ingress_id` that stays
//! stable across transport retries and adapter restarts. Core keys
//! de-duplication on (session_id, ingress_id) and answers a re-delivery with
//! the cursor assigned to the original delivery instead of appending a second
//! entry.

use crate::CoreError;
use rovewire_protocol::session::{AgentAttemptOutcome, HostEventEnvelope};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Upper bound on the byte length of one ingress identity.
pub const INGRESS_ID_MAX_BYTES: usize = 128;

#[derive(Clone, Debug)]
pub struct RawHostEvent {
    pub name: String,
    pub payload: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCallProjection {
    pub tool_call_id: String,
    pub name: String,
    pub operation: Option<String>,
    pub status: String,
    pub summary: Value,
    pub detail_ref: Option<String>,
    pub step_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum CanonicalEvent {
    Input { text: String },
    Reasoning { text: String },
    Output { text: String },
    StepStarted { step_id: String },
    StepCompleted { step_id: String },
    ToolCall(ToolCallProjection),
    ArtifactRef { name: String, detail_ref: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum Projection {
    Canonical(CanonicalEvent),
    OptionalHost(HostEventEnvelope),
    HostOnly,
    Terminal(AgentAttemptOutcome),
}

/// One classified host event with its durable ingress identity.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct IngressEvent {
    /// Stable identity minted by the adapter for this logical event. It must be
    /// unique within a Session and survive adapter restarts.
    pub ingress_id: String,
    pub projection: Projection,
}

impl IngressEvent {
    pub fn new(ingress_id: impl Into<String>, projection: Projection) -> Self {
        Self {
            ingress_id: ingress_id.into(),
            projection,
        }
    }

    pub fn belongs_to(&self, attempt_id: &str) -> bool {
        Self::is_valid_id(&self.ingress_id)
            && self
                .ingress_id
                .split_once('/')
                .is_some_and(|(prefix, sequence)| {
                    prefix == attempt_id
                        && !sequence.starts_with('0')
                        && !sequence.starts_with('+')
                        && sequence.parse::<u64>().is_ok()
                })
    }

    pub fn is_valid_id(ingress_id: &str) -> bool {
        !ingress_id.is_empty()
            && ingress_id.len() <= INGRESS_ID_MAX_BYTES
            && !ingress_id.chars().any(char::is_control)
    }
}

#[derive(Clone, Debug)]
pub struct AttemptContext {
    pub session_id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub prompt: String,
    pub attachments: Vec<AttemptAttachment>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct AttemptAttachment {
    pub path: std::path::PathBuf,
    pub sha256: String,
    pub bytes: u64,
    pub media_type: String,
    pub name: String,
}

/// Sink receiving events already classified by the adapter at projection
/// time. The returned cursor is the Session Log cursor assigned to that
/// ingress event (0 for an omitted host-only event), or the cursor of the
/// original delivery when the same ingress identity is re-delivered.
/// Err(CoreError::AdaptationGap) marks an unknown host event that carries
/// canonical semantics and must not be silently omitted.
pub type EventSink<'a> =
    &'a mut dyn FnMut(Result<IngressEvent, CoreError>) -> Result<u64, CoreError>;

/// A Host Adapter maps one host Agent Core onto the shared domain model.
/// Core never sees Cordis, DSH UI or MCP-specific internals.
pub trait HostAdapter {
    /// Execute one admitted attempt, streaming classified events to the sink.
    /// Host-only events are omitted before any cursor exists; unknown events
    /// carrying canonical semantics surface Err(AdaptationGap). Network
    /// retries are never Attempts; this runs once per actual execution.
    fn run(&mut self, context: &AttemptContext, sink: EventSink<'_>) -> Result<(), CoreError>;
}
