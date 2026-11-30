//! Host Adapter boundary: projection of native host events into the three
//! event classes fixed by the R1-A design.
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

use crate::CoreError;
use rovewire_protocol::session::HostEventEnvelope;
use serde_json::Value;

#[derive(Clone, Debug)]
pub struct RawHostEvent {
    pub name: String,
    pub payload: Value,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ToolCallProjection {
    pub tool_call_id: String,
    pub name: String,
    pub operation: Option<String>,
    pub status: String,
    pub summary: Value,
    pub detail_ref: Option<String>,
    pub step_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum CanonicalEvent {
    Reasoning { text: String },
    Output { text: String },
    StepStarted { step_id: String },
    StepCompleted { step_id: String },
    ToolCall(ToolCallProjection),
    ArtifactRef { name: String, detail_ref: String },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Projection {
    Canonical(CanonicalEvent),
    OptionalHost(HostEventEnvelope),
    HostOnly,
}

pub struct AttemptContext {
    pub session_id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub prompt: String,
}

/// Sink receiving events already classified by the adapter at projection
/// time. Err(CoreError::AdaptationGap) marks an unknown host event that
/// carries canonical semantics and must not be silently omitted.
pub type EventSink<'a> = &'a mut dyn FnMut(Result<Projection, CoreError>);

/// A Host Adapter maps one host Agent Core onto the shared domain model.
/// Core never sees Cordis, DSH UI or MCP-specific internals.
pub trait HostAdapter {
    /// Execute one admitted attempt, streaming classified events to the sink.
    /// Host-only events are omitted before any cursor exists; unknown events
    /// carrying canonical semantics surface Err(AdaptationGap). Network
    /// retries are never Attempts; this runs once per actual execution.
    fn run(&mut self, context: &AttemptContext, sink: EventSink<'_>) -> Result<(), CoreError>;
}
